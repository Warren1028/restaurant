const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, ensureSchema, getSettings } = require('./db');
const booking = require('./booking');
const knowledge = require('./knowledge');
const { handleVisitorMessage, staffReply, messagesForVisitor, saveDetailsFromChat } = require('./chat');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 64 * 1024;
// Sessions live in the database, so every server copy sees the same login. Only a SHA-256 hash of the cookie is stored.
const SECURE_COOKIE = process.env.VERCEL ? '; Secure' : '';
const SESSION_MS = 12 * 60 * 60 * 1000;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const PAGES = { '/': '/index.html', '/index.html': '/index.html', '/request': '/request.html', '/request/': '/request.html', '/admin': '/admin.html', '/admin/': '/admin.html' };

function cleanOffer(body) {
  const title = String(body.title || '').trim().slice(0, 120);
  if (title.length < 3) throw httpError(400, 'Offer title must be at least 3 characters');
  const order = Number(body.sort_order || 0);
  return {
    title,
    description: String(body.description || '').trim().slice(0, 400),
    terms: String(body.terms || '').trim().slice(0, 400),
    active: body.active ? 1 : 0,
    sort_order: Number.isInteger(order) ? order : 0,
  };
}

function cleanPackage(body) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (name.length < 2) throw httpError(400, 'Package name is required');
  const category = ['Catering', 'Events', 'Menu'].includes(body.category) ? body.category : 'Catering';
  const minGuests = body.min_guests === '' || body.min_guests === null || body.min_guests === undefined ? null : Number(body.min_guests);
  if (minGuests !== null && (!Number.isInteger(minGuests) || minGuests < 1 || minGuests > 1000)) throw httpError(400, 'Minimum guests must be 1 to 1000, or empty');
  return {
    name,
    category,
    description: String(body.description || '').trim().slice(0, 1000),
    price: String(body.price || '').trim().slice(0, 80),
    min_guests: minGuests,
    active: body.active ? 1 : 0,
    sort_order: Number.isInteger(Number(body.sort_order)) ? Number(body.sort_order) : 0,
    image: cleanImage(body.image),
  };
}

// A photo is a path under /images or a full https link. Anything else is dropped.
// undefined = field not sent (keep the current photo); '' or an invalid path = no photo.
function cleanImage(raw) {
  if (raw === undefined) return null;
  const v = String(raw || '').trim().slice(0, 300);
  return /^(\/images\/|https:\/\/)/.test(v) ? v : '';
}

function cleanSpace(body) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (name.length < 2) throw httpError(400, 'Space name is required');
  const capacity = Number(body.capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000) throw httpError(400, 'Capacity must be 1 to 1000 guests');
  return {
    name,
    capacity,
    description: String(body.description || '').trim().slice(0, 500),
    active: body.active ? 1 : 0,
    image: cleanImage(body.image),
  };
}

function createServer({ db, adminPassword }) {
  const routes = [];
  const route = (method, pattern, handler, { auth = false } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth });
  };

  // ---- Public API (website) ----
  route('GET', '/api/public/info', async () => {
    const s = await getSettings(db);
    const packages = await db.all('SELECT id, name, category, description, price, min_guests, image FROM packages WHERE active = 1 ORDER BY sort_order, name');
    const spaces = await db.all('SELECT id, name, capacity, description, image FROM spaces WHERE active = 1 ORDER BY name');
    const offers = await db.all('SELECT id, title, description, terms FROM offers WHERE active = 1 ORDER BY sort_order, id');
    return {
      restaurant: { name: s.restaurantName, address: s.restaurantAddress, phone: s.restaurantPhone, hours: `${s.hoursOpen} - ${s.hoursClose}`, openDays: s.openDays, minNoticeDays: s.minNoticeDays },
      packages, spaces, offers,
    };
  });

  // Event or catering request from the website form. Staff confirms it later.
  route('POST', '/api/public/request', async (req, params, query, body) => {
    try {
      const result = await booking.createRequest(db, body, { requireEmail: true, source: 'website' });
      return { ok: true, bookingId: result.bookingId, message: 'Thank you. We received your request and will confirm it by email or phone.' };
    } catch (err) {
      if (err instanceof booking.BookingError) throw httpError(400, err.message);
      throw err;
    }
  });

  route('POST', '/api/chat', async (req, params, query, body) => {
    return handleVisitorMessage(db, {
      conversationId: body.conversationId,
      token: body.token,
      text: body.message,
      channel: 'website',
    });
  });

  route('POST', '/api/chat/:id/details', async (req, params, query, body) => {
    try {
      await saveDetailsFromChat(db, {
        conversationId: params.id,
        token: body.token,
        name: body.name,
        phone: body.phone,
        email: body.email,
        marketingConsent: body.marketingConsent,
      });
      return { ok: true, message: 'Thank you. Your details are saved.' };
    } catch (err) {
      if (err instanceof booking.BookingError) throw httpError(400, err.message);
      throw err;
    }
  });

  route('GET', '/api/chat/:id/messages', async (req, params, query) => {
    const msgs = await messagesForVisitor(db, {
      conversationId: params.id,
      token: query.get('token'),
      afterId: query.get('after'),
    });
    if (msgs === null) throw httpError(404, 'Conversation not found');
    return { messages: msgs };
  });

  // ---- Admin login ----
  route('POST', '/api/admin/login', async (req, params, query, body) => {
    const given = Buffer.from(String(body.password || ''));
    const want = Buffer.from(adminPassword);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      throw httpError(401, 'Wrong password');
    }
    const token = crypto.randomBytes(24).toString('hex');
    const now = new Date();
    await db.run('DELETE FROM sessions WHERE expires_at < ?', [now.toISOString()]);
    await db.run('INSERT INTO sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)',
      [hashToken(token), new Date(now.getTime() + SESSION_MS).toISOString(), now.toISOString()]);
    return [{ ok: true }, { 'Set-Cookie': `admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${SECURE_COOKIE}` }];
  });
  route('POST', '/api/admin/logout', async (req) => {
    const token = getCookie(req, 'admin_session');
    if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
    return [{ ok: true }, { 'Set-Cookie': `admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${SECURE_COOKIE}` }];
  });
  route('GET', '/api/admin/me', async (req) => ({ authed: await isAuthed(req) }));

  // ---- Admin API ----
  route('GET', '/api/admin/meta', async () => ({
    aiEnabled: Boolean(process.env.GEMINI_API_KEY),
    settings: await getSettings(db),
    packages: await db.all('SELECT id, name, category, active FROM packages WHERE active = 1 ORDER BY sort_order, name'),
    spaces: await db.all('SELECT id, name, capacity FROM spaces WHERE active = 1 ORDER BY name'),
    statuses: booking.STATUSES,
  }), { auth: true });

  // Chatbot knowledge base: questions and answers the chatbot uses (staff edit it here)
  route('GET', '/api/admin/knowledge', async () => ({ items: knowledge.list() }), { auth: true });
  route('PUT', '/api/admin/knowledge', async (req, params, query, body) => {
    if (!Array.isArray(body.items)) throw httpError(400, 'Send a list of questions.');
    if (body.items.length > 200) throw httpError(400, 'Keep the list to 200 questions or fewer.');
    return { items: knowledge.save(body.items) };
  }, { auth: true });

  // Dashboard: requests waiting for confirmation, this week's events, and chats that need a person
  route('GET', '/api/admin/dashboard', async () => {
    const now = booking.localNow();
    const weekEnd = booking.addDays(now.date, 7);
    const upcoming = await booking.listBookings(db, { from: now.date, to: weekEnd });
    const waiting = await db.one("SELECT COUNT(*) AS n FROM bookings WHERE status = 'requested'");
    const needsHuman = await db.all(
      `SELECT c.id, c.channel, c.last_message_at, c.handoff_reason, cu.full_name
       FROM conversations c LEFT JOIN customers cu ON cu.id = c.customer_id
       WHERE c.needs_human = 1 ORDER BY c.last_message_at DESC LIMIT 5`
    );
    const customersTotal = await db.one('SELECT COUNT(*) AS n FROM customers');
    return {
      today: now.date,
      waitingCount: waiting.n,
      upcoming,
      needsHuman,
      customersTotal: customersTotal.n,
    };
  }, { auth: true });

  // ---- Bookings (catering and event requests) ----
  route('GET', '/api/admin/bookings', async (req, params, query) => {
    const now = booking.localNow();
    const from = query.get('from') || now.date;
    const to = query.get('to') || booking.addDays(from, 7);
    const status = query.get('status') || null;
    if (!booking.isValidDate(from) || !booking.isValidDate(to)) throw httpError(400, 'Invalid date range');
    if (status && !booking.STATUSES.includes(status)) throw httpError(400, 'Invalid status');
    return { bookings: await booking.listBookings(db, { from, to, status }) };
  }, { auth: true });

  // Staff-entered booking (phone or walk-in). Staff can set the status afterwards.
  route('POST', '/api/admin/bookings', async (req, params, query, body) => {
    try {
      const result = await booking.createRequest(db, {
        name: body.customer_name,
        phone: body.phone,
        email: body.email,
        eventType: body.event_type,
        eventDate: body.event_date,
        startTime: body.start_time,
        endTime: body.end_time,
        guestCount: body.guest_count,
        address: body.address,
        dietaryNotes: body.dietary_notes,
        notes: body.notes,
        packageId: body.package_id,
        spaceId: body.space_id,
        marketingConsent: body.marketing_consent,
      }, { requireEmail: false, source: 'staff' });
      if (body.status && body.status !== 'requested') await booking.setBookingStatus(db, result.bookingId, body.status);
      return { ok: true, ...result };
    } catch (err) {
      if (err instanceof booking.BookingError) throw httpError(400, err.message);
      throw err;
    }
  }, { auth: true });

  route('PATCH', '/api/admin/bookings/:id', async (req, params, query, body) => {
    try {
      await booking.setBookingStatus(db, Number(params.id), body.status);
      return { ok: true };
    } catch (err) {
      if (err instanceof booking.BookingError) throw httpError(400, err.message);
      throw err;
    }
  }, { auth: true });

  // ---- Customers ----
  route('GET', '/api/admin/customers', async (req, params, query) => {
    const q = `%${(query.get('q') || '').trim()}%`;
    const customers = await db.all(
      `SELECT c.id, c.full_name, c.phone, c.email,
              (SELECT COUNT(*) FROM bookings b WHERE b.customer_id = c.id) AS bookings
       FROM customers c WHERE c.full_name ILIKE ? OR c.phone LIKE ? ORDER BY c.full_name LIMIT 200`,
      [q, q]
    );
    return { customers };
  }, { auth: true });

  route('GET', '/api/admin/customers/:id', async (req, params) => {
    const customer = await db.one('SELECT id, full_name, phone, email, notes, promo_consent, created_at FROM customers WHERE id = ?', [Number(params.id)]);
    if (!customer) throw httpError(404, 'Customer not found');
    const bookings = await booking.listBookings(db, { from: '0001-01-01', to: '9999-12-31' });
    const mine = bookings.filter((b) => b.customer_id === customer.id);
    const conv = await db.one('SELECT id FROM conversations WHERE customer_id = ? ORDER BY id DESC LIMIT 1', [customer.id]);
    return { customer, bookings: mine, conversationId: conv ? conv.id : null };
  }, { auth: true });

  // ---- Packages and spaces (menu for the website and chatbot) ----
  route('GET', '/api/admin/packages', async () => ({
    packages: await db.all('SELECT * FROM packages ORDER BY sort_order, name'),
  }), { auth: true });



  route('GET', '/api/admin/spaces', async () => ({
    spaces: await db.all('SELECT * FROM spaces ORDER BY name'),
  }), { auth: true });



  // ---- Offers (promotions the website and chatbot can mention) ----
  route('GET', '/api/admin/offers', async () => ({
    offers: await db.all('SELECT * FROM offers ORDER BY sort_order, id'),
  }), { auth: true });




  // ---- Chats (inbox) ----
  route('GET', '/api/admin/conversations', async () => {
    const conversations = await db.all(
      `SELECT c.id, c.channel, c.ai_paused, c.needs_human, c.handoff_reason, c.last_message_at, cu.full_name,
              (SELECT text FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_text
       FROM conversations c LEFT JOIN customers cu ON cu.id = c.customer_id
       ORDER BY c.last_message_at DESC LIMIT 100`
    );
    return { conversations };
  }, { auth: true });

  route('GET', '/api/admin/conversations/:id', async (req, params) => {
    const conv = await db.one(
      'SELECT c.*, cu.full_name, cu.phone FROM conversations c LEFT JOIN customers cu ON cu.id = c.customer_id WHERE c.id = ?',
      [Number(params.id)]
    );
    if (!conv) throw httpError(404, 'Conversation not found');
    const messages = await db.all(
      'SELECT id, direction, sender, text, created_at FROM messages WHERE conversation_id = ? ORDER BY id',
      [conv.id]
    );
    return { conversation: { id: conv.id, channel: conv.channel, ai_paused: conv.ai_paused, needs_human: conv.needs_human, full_name: conv.full_name, phone: conv.phone }, messages };
  }, { auth: true });

  route('POST', '/api/admin/conversations/:id/reply', async (req, params, query, body) => {
    await staffReply(db, Number(params.id), body.text);
    return { ok: true };
  }, { auth: true });

  route('POST', '/api/admin/conversations/:id/pause', async (req, params) => {
    await db.run('UPDATE conversations SET ai_paused = 1 WHERE id = ?', [Number(params.id)]);
    return { ok: true };
  }, { auth: true });

  route('POST', '/api/admin/conversations/:id/resume', async (req, params) => {
    await db.run("UPDATE conversations SET ai_paused = 0, needs_human = 0, handoff_reason = '' WHERE id = ?", [Number(params.id)]);
    return { ok: true };
  }, { auth: true });

  // Deletes the chat and its messages. The customer record is kept.
  route('DELETE', '/api/admin/conversations/:id', async (req, params) => {
    const id = Number(params.id);
    if (!(await db.one('SELECT id FROM conversations WHERE id = ?', [id]))) throw httpError(404, 'Conversation not found');
    await db.transaction(async (tx) => {
      await tx.run('DELETE FROM messages WHERE conversation_id = ?', [id]);
      await tx.run('DELETE FROM conversations WHERE id = ?', [id]);
    });
    return { ok: true };
  }, { auth: true });

  async function isAuthed(req) {
    const token = getCookie(req, 'admin_session');
    if (!token) return false;
    const row = await db.one('SELECT expires_at FROM sessions WHERE token_hash = ?', [hashToken(token)]);
    return Boolean(row) && row.expires_at > new Date().toISOString();
  }

  // ---- HTTP plumbing ----
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // Vercel's rewrite (vercel.json) sends every request to /api/index?p=<real path>. Put the real path back.
      if (url.pathname === '/api/index' && url.searchParams.has('p')) {
        const real = '/' + url.searchParams.get('p').replace(/^\/+/, '');
        url.searchParams.delete('p');
        url.pathname = real;
        req.url = url.pathname + url.search;
      }
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      return serveStatic(req, res, url);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      sendJson(res, status, { error: status === 500 ? 'Server error' : err.message });
    }
  });

  async function handleApi(req, res, url) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      if (r.auth && !(await isAuthed(req))) throw httpError(401, 'Please log in');
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      const result = await r.handler(req, params, url.searchParams, body);
      const [data, headers] = Array.isArray(result) ? result : [result, {}];
      return sendJson(res, 200, data, headers);
    }
    throw httpError(404, 'Not found');
  }

  function serveStatic(req, res, url) {
    let p = PAGES[url.pathname] || url.pathname;
    const file = path.normalize(path.join(PUBLIC_DIR, p));
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function getCookie(req, name) {
  const header = req.headers.cookie || '';
  const m = header.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(httpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(data));
}

async function start({ port = 3000 } = {}) {
  const db = openDb();
  const created = await ensureSchema(db);
  if (created) console.log('Created the database tables and starter data.');
  const adminPassword = process.env.ADMIN_PASSWORD || 'changeme';
  if (!process.env.ADMIN_PASSWORD) console.warn('[warn] ADMIN_PASSWORD not set, using the default "changeme". Set it before going live.');
  if (!process.env.GEMINI_API_KEY) console.warn('[warn] GEMINI_API_KEY not set, the chatbot runs in basic keyword mode.');
  const server = createServer({ db, adminPassword });
  server.listen(port, () => console.log(`Restaurant app running at http://localhost:${port}  (admin: /admin)`));
  return server;
}

module.exports = { createServer, start };
