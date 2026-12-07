# Restaurant website: catering, events, and requests

A website for a restaurant that does catering and private events. Guests see the packages and spaces, send a catering or event request with the exact address, and ask the chatbot questions. Staff manage requests and chats in the admin.

## What is in the app
- **Website** (`/`): packages, event spaces, offers, how it works, address and hours, and a chat button.
- **Request an event** (`/request`): name, phone, email, event type, package, date, times, guest count, space, the exact address for the event or delivery, and allergies.
- **Chatbot** ("Vi" by default): answers from the restaurant's packages, spaces, offers, and `knowledge/faq.json`. It cannot take bookings and does not ask for addresses; it points guests to the request form. Allergy questions and requests for a person go to staff.
- **Staff admin** (`/admin`): dashboard (requests waiting, next 7 days, chats needing a person), bookings with a map link for each address, customers, packages and spaces, offers, chat inbox, and settings.

## Setup
1. Create a new Supabase project for this restaurant. Put its transaction pooler connection string in `.env` as `DATABASE_URL`, and set `ADMIN_PASSWORD`. Copy `.env.example` to start.
2. `npm install`, then `npm start`. Tables and starter data are created on the first run (`supabase/schema.sql`).
3. Website: `/`. Request form: `/request`. Staff admin: `/admin`.

## Before going live: replace these placeholders
Everything marked PLACEHOLDER is a stand-in and must be replaced:
- **Restaurant name, address, phone** (Admin > Settings).
- **Hours and open days** (Admin > Settings). The starter values are 10:00 to 22:00, every day.
- **Days of notice** for a request (starter value: 3).
- **Packages, prices, and minimum guests** (Admin > Menu & spaces). Starter packages are named "PLACEHOLDER".
- **Spaces and capacities** (Admin > Menu & spaces).
- **Chatbot knowledge** (`knowledge/faq.json`): replace the answers with the restaurant's real policies (delivery area, fees, cancellation, allergy policy). Restart the server after editing.
- **Photos**: the site has no photos yet. Add the restaurant's own images.
- **Timezone** (`TZ` in `src/booking.js`, starter value America/Chicago). Set it to the restaurant's timezone.
- **Privacy**: the request form collects names, phone numbers, emails, and exact addresses. Add a privacy policy and get consent wording approved before launch. Confirm the hosting, database, and Gemini vendor agreements.

## Design notes
- **Requests, not automatic bookings.** A request is saved as `requested` and staff confirms it. The app shows a warning when another request uses the same space on the same day, but does not block it.
- **Location.** The guest enters the exact address in the form. Coordinates fields exist in the database but are not filled yet; add geocoding later if the client wants a map of all events.
- **Staff entries** can be made on shorter notice than guest requests.

## Tests
`npm test` runs checks on request validation and the chatbot's allergy and handoff rules. These do not need a database.

## Files
- `src/booking.js`: request validation, saving requests and customers, dashboard lists, status changes
- `src/ai.js`: chatbot persona, knowledge-base prompt, allergy and handoff rules
- `src/chat.js`: chat storage, the visitor details form, staff replies
- `src/server.js`: public API, admin API, login, static pages
- `public/index.html`: website (GSAP and Lenis for animation and smooth scrolling)
- `public/request.html`: event request form
- `public/admin.html`: staff admin
- `supabase/schema.sql`: tables and placeholder starter data
- `knowledge/faq.json`: chatbot answers
