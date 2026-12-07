const { getSettings } = require('./db');

// Restaurant local time. PLACEHOLDER: confirm the restaurant's timezone.
const TZ = 'America/Chicago';
const STATUSES = ['requested', 'confirmed', 'completed', 'cancelled'];
const ACTIVE_STATUSES = ['requested', 'confirmed'];

class BookingError extends Error {}

// Restaurant-local "now" as { date: 'YYYY-MM-DD', time: 'HH:MM' }
function localNow(at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(at).map((p) => [p.type, p.value])
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`,
  };
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function isValidTime(s) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');
}

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function dayOfWeek(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}

// Digits only, US style: 10 digits, or 11 digits starting with 1. Returns the 10-digit number or null.
function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  return digits;
}

function cleanEmail(raw) {
  const e = String(raw || '').trim().toLowerCase().slice(0, 120);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

// Checks the request form's fields (no database). Returns the cleaned values or throws BookingError.
function cleanRequest(input, { requireEmail = true } = {}) {
  const name = String(input.name || '').trim().slice(0, 80);
  if (name.length < 2) throw new BookingError('Please enter your full name.');

  const phone = normalizePhone(input.phone);
  if (!phone) throw new BookingError('Please enter a valid 10-digit US phone number.');

  const rawEmail = String(input.email || '').trim();
  const email = cleanEmail(rawEmail);
  if (requireEmail && !email) throw new BookingError('Please enter a valid email address so we can send your confirmation.');
  if (rawEmail && !email) throw new BookingError('Please enter a valid email address, or leave it blank.');

  const eventDate = String(input.eventDate || '');
  if (!isValidDate(eventDate)) throw new BookingError('Please choose a valid event date.');

  const startTime = String(input.startTime || '');
  if (!isValidTime(startTime)) throw new BookingError('Please choose a start time.');
  const endTime = String(input.endTime || '');
  if (endTime && !isValidTime(endTime)) throw new BookingError('End time must be a valid time, or left blank.');
  if (endTime && endTime <= startTime) throw new BookingError('End time must be after the start time.');

  const guestCount = Number(input.guestCount);
  if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > 1000) {
    throw new BookingError('Please enter the number of guests (1 to 1000).');
  }

  const address = String(input.address || '').trim().slice(0, 300);
  if (address.length < 5) throw new BookingError('Please enter the exact address for the event or delivery.');

  return {
    name,
    phone,
    email,
    eventType: String(input.eventType || '').trim().slice(0, 80),
    eventDate,
    startTime,
    endTime,
    guestCount,
    address,
    dietaryNotes: String(input.dietaryNotes || '').trim().slice(0, 500),
    notes: String(input.notes || '').trim().slice(0, 1000),
    packageId: input.packageId ? Number(input.packageId) : null,
    spaceId: input.spaceId ? Number(input.spaceId) : null,
    marketingConsent: Boolean(input.marketingConsent),
  };
}

// Creates a request. Staff confirms it later from the admin. Nothing is confirmed automatically.
// Returns the booking and any other active requests for the same space on the same day (a warning for staff, not a block).
async function createRequest(db, input, { requireEmail = true, source = 'website' } = {}) {
  const f = cleanRequest(input, { requireEmail });
  const settings = await getSettings(db);
  const now = localNow();

  // Guests need notice. Staff can enter bookings on shorter notice (phone calls, walk-ins).
  if (source !== 'staff' && f.eventDate < addDays(now.date, settings.minNoticeDays)) {
    throw new BookingError(`Please request a date at least ${settings.minNoticeDays} days from today.`);
  }
  if (!settings.openDays.includes(dayOfWeek(f.eventDate))) {
    throw new BookingError('We are not open on that day. Please choose another date.');
  }

  let pkg = null;
  if (f.packageId) {
    pkg = await db.one('SELECT * FROM packages WHERE id = ? AND active = 1', [f.packageId]);
    if (!pkg) throw new BookingError('That package is no longer available. Please choose another.');
    if (pkg.min_guests && f.guestCount < pkg.min_guests) {
      throw new BookingError(`${pkg.name} needs at least ${pkg.min_guests} guests.`);
    }
  }

  let space = null;
  if (f.spaceId) {
    space = await db.one('SELECT * FROM spaces WHERE id = ? AND active = 1', [f.spaceId]);
    if (!space) throw new BookingError('That space is not available. Please choose another.');
    if (f.guestCount > space.capacity) {
      throw new BookingError(`${space.name} fits up to ${space.capacity} guests. Please choose a larger space or a smaller group.`);
    }
  }

  return db.transaction(async (tx) => {
    let customer = await tx.one('SELECT * FROM customers WHERE phone = ?', [f.phone]);
    const nowIso = new Date().toISOString();
    if (!customer) {
      const id = await tx.insert(
        'INSERT INTO customers (full_name, phone, email, created_at) VALUES (?, ?, ?, ?)',
        [f.name, f.phone, f.email, nowIso]
      );
      customer = { id, promo_consent: 0 };
    } else if (f.email) {
      await tx.run('UPDATE customers SET email = ? WHERE id = ?', [f.email, customer.id]);
    }

    const conflicts = space
      ? await tx.all(
        `SELECT b.id, b.start_time, b.end_time, b.guest_count, b.status, c.full_name AS customer_name
         FROM bookings b JOIN customers c ON c.id = b.customer_id
         WHERE b.space_id = ? AND b.event_date = ? AND b.status IN ('requested', 'confirmed')`,
        [space.id, f.eventDate]
      )
      : [];

    const bookingId = await tx.insert(
      `INSERT INTO bookings (customer_id, package_id, space_id, event_type, event_date, start_time, end_time,
                             guest_count, address, dietary_notes, notes, status, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)`,
      [customer.id, pkg ? pkg.id : null, space ? space.id : null, f.eventType, f.eventDate, f.startTime,
        f.endTime, f.guestCount, f.address, f.dietaryNotes, f.notes, source, nowIso]
    );

    if (f.marketingConsent !== Boolean(customer.promo_consent)) {
      await tx.run('UPDATE customers SET promo_consent = ? WHERE id = ?', [f.marketingConsent ? 1 : 0, customer.id]);
      await tx.run(
        'INSERT INTO consents (customer_id, kind, granted, source, created_at) VALUES (?, ?, ?, ?, ?)',
        [customer.id, 'marketing', f.marketingConsent ? 1 : 0, source === 'website' ? 'website' : 'staff', nowIso]
      );
    }

    return { bookingId, customerId: customer.id, conflicts };
  });
}

// Saves name, email, and marketing consent for a customer (used by the chat's details form).
async function saveCustomerDetails(db, customerId, { email, marketingConsent, source = 'website' }) {
  const customer = await db.one('SELECT promo_consent FROM customers WHERE id = ?', [customerId]);
  const consent = marketingConsent ? 1 : 0;
  await db.transaction(async (tx) => {
    await tx.run('UPDATE customers SET email = COALESCE(?, email), promo_consent = ? WHERE id = ?', [email || null, consent, customerId]);
    if (customer.promo_consent !== consent) {
      await tx.run(
        'INSERT INTO consents (customer_id, kind, granted, source, created_at) VALUES (?, ?, ?, ?, ?)',
        [customerId, 'marketing', consent, source, new Date().toISOString()]
      );
    }
  });
}

// Bookings whose date is between from and to (to is exclusive), optionally filtered by status
async function listBookings(db, { from, to, status = null }) {
  const params = [from, to];
  let where = 'b.event_date >= ? AND b.event_date < ?';
  if (status) {
    where += ' AND b.status = ?';
    params.push(status);
  }
  return db.all(
    `SELECT b.id, b.event_date, b.start_time, b.end_time, b.guest_count, b.address, b.event_type,
            b.dietary_notes, b.notes, b.status, b.source, b.created_at, b.space_id,
            c.id AS customer_id, c.full_name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
            p.name AS package_name, s.name AS space_name,
            (SELECT COUNT(*) FROM bookings o
              WHERE o.space_id = b.space_id AND o.event_date = b.event_date AND o.id != b.id
                AND o.status IN ('requested', 'confirmed')) AS space_conflicts
     FROM bookings b
     JOIN customers c ON c.id = b.customer_id
     LEFT JOIN packages p ON p.id = b.package_id
     LEFT JOIN spaces s ON s.id = b.space_id
     WHERE ${where}
     ORDER BY b.event_date, b.start_time`,
    params
  );
}

async function setBookingStatus(db, id, status) {
  if (!STATUSES.includes(status)) throw new BookingError('Invalid status.');
  const r = await db.run('UPDATE bookings SET status = ? WHERE id = ?', [status, id]);
  if (r.changes === 0) throw new BookingError('Booking not found.');
}

module.exports = {
  BookingError, TZ, STATUSES, ACTIVE_STATUSES, localNow, isValidDate, isValidTime, addDays, dayOfWeek,
  normalizePhone, cleanEmail, cleanRequest, createRequest, saveCustomerDetails, listBookings, setBookingStatus,
};
