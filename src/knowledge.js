const fs = require('node:fs');
const path = require('node:path');

// Restaurant knowledge base: questions and answers the chatbot can use.
// Staff edit it in the admin (Knowledge tab). It is saved to knowledge/faq.json.
const FILE = path.join(__dirname, '..', 'knowledge', 'faq.json');

function load() {
  try {
    const items = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(items) ? items.filter((x) => x && x.q && x.a) : [];
  } catch (err) {
    console.warn('[warn] Could not read knowledge/faq.json:', err.message);
    return [];
  }
}

let items = load();

function list() {
  return items.map((x) => ({ q: x.q, keywords: x.keywords || [], a: x.a }));
}

// Replaces the whole list. Cleans each entry, writes the file, and uses it straight away.
function save(newItems) {
  const clean = newItems.map((x) => ({
    q: String(x.q || '').trim().slice(0, 300),
    keywords: (Array.isArray(x.keywords) ? x.keywords : []).map((k) => String(k).trim().toLowerCase()).filter(Boolean).slice(0, 30),
    a: String(x.a || '').trim().slice(0, 1500),
  })).filter((x) => x.q && x.a);
  fs.writeFileSync(FILE, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  items = clean;
  return list();
}

// Best answer for a patient's message, by keyword matches. Null if nothing matches.
function findAnswer(text) {
  const t = String(text || '').toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    const score = (item.keywords || []).filter((k) => t.includes(k.toLowerCase())).length;
    if (score > bestScore) { best = item; bestScore = score; }
  }
  return best ? best.a : null;
}

// Text for the AI system prompt
function asPromptText() {
  return items.map((x) => `Q: ${x.q}\nA: ${x.a}`).join('\n');
}

module.exports = { findAnswer, asPromptText, list, save };
