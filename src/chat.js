const crypto = require('node:crypto');
const { respond } = require('./ai');
const booking = require('./booking');
const { normalizePhone, cleanEmail, saveCustomerDetails } = booking;

const MAX_HISTORY = 30;
const MAX_TEXT = 1000;

function nowIso() {
  return new Date().toISOString();
}

// Website visitors must send the conversation's token to continue it.
async function getOrCreateConversation(db, { conversationId, token }, channel) {
  if (conversationId) {
    const existing = await db.one('SELECT * FROM conversations WHERE id = ?', [Number(conversationId)]);
    if (existing && token && existing.token === token) return existing;
  }
  const newToken = crypto.randomBytes(16).toString('hex');
  const id = await db.insert(
    'INSERT INTO conversations (token, channel, last_message_at, created_at) VALUES (?, ?, ?, ?)',
    [newToken, channel, nowIso(), nowIso()]
  );
  return db.one('SELECT * FROM conversations WHERE id = ?', [id]);
}

async function saveMessage(db, conversationId, { direction, sender, text }) {
  const now = nowIso();
  await db.run(
    'INSERT INTO messages (conversation_id, direction, sender, text, created_at) VALUES (?, ?, ?, ?, ?)',
    [conversationId, direction, sender, text, now]
  );
  await db.run('UPDATE conversations SET last_message_at = ? WHERE id = ?', [now, conversationId]);
}

// Handles one visitor message and returns the reply to show. The chatbot answers from the knowledge base only.
async function handleVisitorMessage(db, { conversationId, token, text, channel = 'website' }) {
  const clean = String(text || '').trim().slice(0, MAX_TEXT);
  if (!clean) throw new Error('Message is empty.');

  const conv = await getOrCreateConversation(db, { conversationId, token }, channel);
  await saveMessage(db, conv.id, { direction: 'in', sender: 'patient', text: clean });

  // Staff has taken over: keep the message for staff, don't answer
  if (conv.ai_paused) {
    await db.run('UPDATE conversations SET needs_human = 1 WHERE id = ?', [conv.id]);
    return { conversationId: conv.id, token: conv.token, reply: null, paused: true };
  }

  const history = (await db.all(
    'SELECT sender, text FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?',
    [conv.id, MAX_HISTORY]
  )).reverse();

  const { text: aiText, needsHuman, pause, reason } = await respond(db, { history, conversationId: conv.id, channel });

  // After the first message from a visitor who isn't a known customer, the widget shows a details form
  let askDetails = false;
  if (!conv.customer_id && !needsHuman) {
    const visitorCount = (await db.one(
      "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND sender = 'patient'",
      [conv.id]
    )).n;
    askDetails = visitorCount === 1;
  }

  await saveMessage(db, conv.id, { direction: 'out', sender: 'ai', text: aiText });
  if (needsHuman) {
    // Allergy questions and requests for a person are flagged. Emergencies pause the AI.
    await db.run(
      'UPDATE conversations SET needs_human = 1, ai_paused = ?, handoff_reason = ? WHERE id = ?',
      [pause ? 1 : 0, reason || 'unclear', conv.id]
    );
  }
  return { conversationId: conv.id, token: conv.token, reply: aiText, paused: false, askDetails };
}

// Name and phone are required. Email and marketing consent are optional.
async function saveDetailsFromChat(db, { conversationId, token, name, phone, email, marketingConsent }) {
  const conv = await db.one('SELECT * FROM conversations WHERE id = ?', [Number(conversationId)]);
  if (!conv || !token || conv.token !== token) throw new booking.BookingError('This chat could not be found. Please refresh the page.');

  const cleanName = String(name || '').trim().slice(0, 80);
  if (cleanName.length < 2) throw new booking.BookingError('Please enter your full name.');
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) throw new booking.BookingError('Phone number must be a 10-digit US number.');
  const mail = cleanEmail(email);
  if (String(email || '').trim() && !mail) throw new booking.BookingError('Please enter a valid email address, or leave it blank.');

  let customer = await db.one('SELECT * FROM customers WHERE phone = ?', [cleanPhone]);
  if (!customer) {
    const id = await db.insert('INSERT INTO customers (full_name, phone, created_at) VALUES (?, ?, ?)', [cleanName, cleanPhone, nowIso()]);
    customer = { id };
  }
  await db.run('UPDATE conversations SET customer_id = ? WHERE id = ?', [customer.id, conv.id]);
  await saveCustomerDetails(db, customer.id, { email: mail, marketingConsent: Boolean(marketingConsent), source: 'website' });
  await saveMessage(db, conv.id, {
    direction: 'out', sender: 'ai',
    text: `Thank you, ${cleanName.split(/\s+/)[0]}. Your details are saved.`,
  });
  return { customerId: customer.id };
}

// Messages newer than `afterId`, for a visitor's open chat window.
async function messagesForVisitor(db, { conversationId, token, afterId = 0 }) {
  const conv = await db.one('SELECT * FROM conversations WHERE id = ?', [Number(conversationId)]);
  if (!conv || !token || conv.token !== token) return null;
  return db.all(
    `SELECT id, sender, text, created_at FROM messages
     WHERE conversation_id = ? AND id > ? AND sender != 'patient' ORDER BY id`,
    [conv.id, Number(afterId) || 0]
  );
}

// Staff reply from the admin inbox. Pauses the AI so it doesn't answer over them.
async function staffReply(db, conversationId, text) {
  const clean = String(text || '').trim().slice(0, MAX_TEXT);
  if (!clean) throw new Error('Message is empty.');
  const conv = await db.one('SELECT * FROM conversations WHERE id = ?', [conversationId]);
  if (!conv) throw new Error('Conversation not found.');
  await saveMessage(db, conv.id, { direction: 'out', sender: 'staff', text: clean });
  await db.run('UPDATE conversations SET ai_paused = 1 WHERE id = ?', [conv.id]);
}

module.exports = { handleVisitorMessage, staffReply, messagesForVisitor, saveDetailsFromChat };
