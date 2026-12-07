// Pure checks (no database needed): request validation, allergy routing, and human-handoff detection.
const test = require('node:test');
const assert = require('node:assert/strict');
const booking = require('../src/booking');
const ai = require('../src/ai');

const valid = {
  name: 'Ana Cruz',
  phone: '(214) 555-0147',
  email: 'ana@example.com',
  eventDate: '2030-06-01',
  startTime: '18:00',
  guestCount: 20,
  address: '123 Main St, Dallas TX 75201',
};

test('a complete request is cleaned and the phone is normalized', () => {
  const f = booking.cleanRequest(valid);
  assert.equal(f.phone, '2145550147');
  assert.equal(f.email, 'ana@example.com');
  assert.equal(f.guestCount, 20);
});

test('a missing or short address is rejected (exact location is required)', () => {
  assert.throws(() => booking.cleanRequest({ ...valid, address: 'x' }), booking.BookingError);
  assert.throws(() => booking.cleanRequest({ ...valid, address: '' }), booking.BookingError);
});

test('email is required for website requests but optional for staff', () => {
  assert.throws(() => booking.cleanRequest({ ...valid, email: '' }), booking.BookingError);
  assert.doesNotThrow(() => booking.cleanRequest({ ...valid, email: '' }, { requireEmail: false }));
});

test('invalid phone, date, and guest count are rejected', () => {
  assert.throws(() => booking.cleanRequest({ ...valid, phone: '123' }), booking.BookingError);
  assert.throws(() => booking.cleanRequest({ ...valid, eventDate: '2030-02-30' }), booking.BookingError);
  assert.throws(() => booking.cleanRequest({ ...valid, guestCount: 0 }), booking.BookingError);
});

test('end time must be after start time when given', () => {
  assert.throws(() => booking.cleanRequest({ ...valid, endTime: '17:00' }), booking.BookingError);
  assert.doesNotThrow(() => booking.cleanRequest({ ...valid, endTime: '21:00' }));
});

test('allergy questions are routed to staff', () => {
  assert.equal(ai.mentionsAllergy('Is the sauce gluten free?'), true);
  assert.equal(ai.mentionsAllergy('what time do you open'), false);
});

test('asking for a person is detected', () => {
  assert.equal(ai.asksForHuman('can I talk to a person'), true);
  assert.equal(ai.asksForHuman('how much is catering'), false);
});
