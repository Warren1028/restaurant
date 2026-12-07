const { getSettings } = require('./db');
const knowledge = require('./knowledge');

// The chatbot answers questions from the knowledge base only. It takes no bookings and collects no addresses:
// guests make requests and give their exact location in the request form.

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Allergy questions are safety questions: the bot gives the general answer and staff follow up.
const ALLERGY_WORDS = ['allerg', 'alergia', 'alérgic', 'celiac', 'celíac', 'gluten', 'peanut', 'nut-free', 'shellfish', 'dairy-free', 'vegan'];

const HUMAN_WORDS = [
  'talk to a human', 'talk to a person', 'talk to someone', 'real person', 'speak to staff', 'speak to someone',
  'talk to staff', 'speak to a person', 'representative', 'call me back', 'have someone call',
  'hablar con alguien', 'persona real', 'hablar con una persona',
];

function asksForHuman(text) {
  const t = String(text || '').toLowerCase();
  return HUMAN_WORDS.some((w) => t.includes(w));
}

function mentionsAllergy(text) {
  const t = String(text || '').toLowerCase();
  return ALLERGY_WORDS.some((w) => t.includes(w));
}

const ALLERGY_REPLY = 'Thank you for asking. For allergies, please tell us in the request form under "Dietary notes", and call us directly so our team can confirm what is safe for you. A staff member has been notified.';
const HUMAN_REPLY = 'Of course. I have asked a staff member to reply to you here shortly.';

async function buildSystemPrompt(db) {
  const s = await getSettings(db);
  const packages = await db.all('SELECT name, category, description, price, min_guests FROM packages WHERE active = 1 ORDER BY sort_order, name');
  const spaces = await db.all('SELECT name, capacity, description FROM spaces WHERE active = 1 ORDER BY name');
  const offers = await db.all('SELECT title, description, terms FROM offers WHERE active = 1 ORDER BY sort_order, id');
  const openDays = s.openDays.map((d) => DAY_NAMES[d]).join(', ');

  return [
    `You are ${s.assistantName}, the virtual assistant for ${s.restaurantName}. You answer guests' questions on the website, 24 hours a day.`,
    '',
    'Restaurant info:',
    `- Address: ${s.restaurantAddress}`,
    `- Phone: ${s.restaurantPhone}`,
    `- Hours: ${openDays || 'to be confirmed'}, ${s.hoursOpen} to ${s.hoursClose}`,
    '',
    'Catering packages (prices are a guide; the team confirms the final quote):',
    ...(packages.length
      ? packages.map((p) => `  - ${p.name} (${p.category})${p.min_guests ? `, minimum ${p.min_guests} guests` : ''}${p.price ? `, ${p.price}` : ''}: ${p.description}`)
      : ['  - none listed']),
    '',
    'Event spaces:',
    ...(spaces.length ? spaces.map((x) => `  - ${x.name}, up to ${x.capacity} guests: ${x.description}`) : ['  - none listed']),
    '',
    'Current offers (mention at most one, only when it fits, and always with its terms):',
    ...(offers.length
      ? offers.map((o) => `  - ${o.title}: ${o.description || ''}${o.terms ? ` Terms: ${o.terms}` : ''}`)
      : ['  - none right now. Do not mention any offer or discount.']),
    '',
    'Knowledge base (answer questions from this when it applies):',
    knowledge.asPromptText() || 'none',
    '',
    'How to answer:',
    '- Be warm, brief, and friendly. Keep replies to about 60 words unless you are listing options.',
    '- Reply in the language the guest writes in (English or Spanish).',
    '- Answer only from the information above. If something is not listed, say the team will confirm it and suggest calling the restaurant.',
    '- Do not invent prices, menu items, dates, availability, or offers.',
    '- You cannot check availability or make bookings. For catering or events, direct the guest to the "Request an event" form on the website, where they enter the date, guest count, and exact address. Do not ask for their address in the chat.',
    '- Our team confirms every request by email or phone. Say so when relevant.',
    '- If you cannot help, say a staff member will follow up.',
    s.aiInstructions ? `- Restaurant instructions: ${s.aiInstructions}` : '',
  ].filter((line) => line !== '').join('\n');
}

// Stored messages -> Gemini contents. Staff messages go in as model text,
// consecutive same-role messages are merged, and the list starts with a user turn.
function toApiMessages(history) {
  const out = [];
  for (const m of history) {
    const role = m.sender === 'patient' ? 'user' : 'model';
    const text = m.sender === 'staff' ? `[Restaurant staff] ${m.text}` : m.text;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts[0].text += `\n${text}`;
    else out.push({ role, parts: [{ text }] });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

async function callGemini(model, body) {
  const res = await fetch(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': process.env.GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${await res.text()}`);
  return res.json();
}

// Returns { text, needsHuman, pause, reason }
async function respond(db, { history }) {
  const text = history.length ? history[history.length - 1].text : '';
  if (asksForHuman(text)) return { text: HUMAN_REPLY, needsHuman: true, pause: true, reason: 'human_request' };
  if (mentionsAllergy(text)) return { text: ALLERGY_REPLY, needsHuman: true, pause: false, reason: 'allergy' };

  if (!process.env.GEMINI_API_KEY) return fallbackReply(db, text);

  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const contents = toApiMessages(history);
  if (contents.length === 0) {
    return { text: 'Hi, I can answer questions about our menu, catering packages, event spaces, and hours. How can I help?', needsHuman: false };
  }

  try {
    const systemText = await buildSystemPrompt(db);
    const resp = await callGemini(model, {
      systemInstruction: { parts: [{ text: systemText }] },
      generationConfig: { maxOutputTokens: 1024 },
      contents,
    });
    const candidate = (resp.candidates || [])[0];
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    const reply = parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n').trim();
    return { text: reply || 'Sorry, could you say that again?', needsHuman: false };
  } catch (err) {
    console.error('[ai] error:', err.message);
    return { text: 'Sorry, I am having trouble right now. A staff member will follow up with you.', needsHuman: true, pause: false, reason: 'unclear' };
  }
}

// Used when no API key is configured: keyword answers from the knowledge base only.
async function fallbackReply(db, text) {
  const s = await getSettings(db);
  const answer = knowledge.findAnswer(text.toLowerCase());
  if (answer) return { text: answer, needsHuman: false };
  if (/hour|open|close|horario|abierto/i.test(text)) {
    return { text: `We are open ${s.hoursOpen} to ${s.hoursClose}. Call ${s.restaurantPhone} to confirm holiday hours.`, needsHuman: false };
  }
  if (/where|address|location|direccion|donde/i.test(text)) {
    return { text: `${s.restaurantName}, ${s.restaurantAddress}. Phone: ${s.restaurantPhone}.`, needsHuman: false };
  }
  if (/event|catering|party|cater|evento/i.test(text)) {
    return { text: 'For catering and events, use the "Request an event" button on this page. Our team will confirm your request.', needsHuman: false };
  }
  return { text: 'Thanks for reaching out! A team member will reply shortly. You can also call us or use the "Request an event" form.', needsHuman: true, reason: 'unclear' };
}

module.exports = { respond, buildSystemPrompt, toApiMessages, mentionsAllergy, asksForHuman };
