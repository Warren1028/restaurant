-- Restaurant catering and events: database schema (Supabase / Postgres)
-- Safe to run more than once: tables use IF NOT EXISTS and seed rows use ON CONFLICT DO NOTHING.
-- Timestamps are stored as text in the same formats the app uses:
--   event_date : 'YYYY-MM-DD' (restaurant time)
--   start_time / end_time : 'HH:MM' (restaurant time)
--   created_at, last_message_at : ISO 8601 (UTC)

-- Catering packages and menus shown on the website and in the chatbot's answers
create table if not exists packages (
  id          bigserial primary key,
  name        text not null unique,
  category    text not null default 'Catering',  -- Catering | Events | Menu
  description text not null default '',
  price       text not null default '',           -- free text, for example "$25 per guest"
  min_guests  integer,
  active      integer not null default 1,
  sort_order  integer not null default 0
);

-- Places the restaurant hosts events (dining room, private room, patio, and so on)
create table if not exists spaces (
  id          bigserial primary key,
  name        text not null unique,
  capacity    integer not null,                   -- maximum guests
  description text not null default '',
  active      integer not null default 1
);

create table if not exists customers (
  id            bigserial primary key,
  full_name     text not null,
  phone         text unique,
  email         text,
  notes         text not null default '',
  promo_consent integer not null default 0,
  created_at    text not null
);

-- One row per catering or event request. Starts as 'requested' until staff confirms it.
create table if not exists bookings (
  id            bigserial primary key,
  customer_id   bigint not null references customers(id),
  package_id    bigint references packages(id),
  space_id      bigint references spaces(id),
  event_type    text not null default '',           -- birthday, wedding, corporate, catering pickup, and so on
  event_date    text not null,                      -- 'YYYY-MM-DD'
  start_time    text not null,                      -- 'HH:MM'
  end_time      text not null default '',
  guest_count   integer not null,
  address       text not null default '',           -- exact venue or delivery address, entered by the guest
  address_lat   double precision,                   -- optional, filled when the address is geocoded
  address_lng   double precision,
  dietary_notes text not null default '',           -- allergies and dietary needs
  notes         text not null default '',
  status        text not null default 'requested',  -- requested | confirmed | completed | cancelled
  source        text not null default 'website',    -- website | chat | staff
  created_at    text not null
);
create index if not exists idx_bookings_date on bookings (event_date);
create index if not exists idx_bookings_space_date on bookings (space_id, event_date);

-- Photos for packages and spaces (paths under /images, or full https links). Added after the first release.
alter table packages add column if not exists image text not null default '';
alter table spaces   add column if not exists image text not null default '';

create table if not exists conversations (
  id              bigserial primary key,
  token           text not null default '',         -- secret the visitor's browser keeps
  channel         text not null default 'website',
  customer_id     bigint references customers(id),
  ai_paused       integer not null default 0,
  needs_human     integer not null default 0,
  handoff_reason  text not null default '',
  last_message_at text not null,
  created_at      text not null
);

create table if not exists messages (
  id              bigserial primary key,
  conversation_id bigint not null references conversations(id),
  direction       text not null,                    -- in | out
  sender          text not null,                    -- patient | ai | staff
  text            text not null,
  created_at      text not null
);
create index if not exists idx_messages_conv on messages (conversation_id, id);

create table if not exists settings (
  key   text primary key,
  value text not null
);

-- Consent history: one row per change
create table if not exists consents (
  id          bigserial primary key,
  customer_id bigint not null references customers(id),
  kind        text not null,                        -- marketing (promotions and news)
  granted     integer not null,                     -- 1 = agreed, 0 = withdrew
  source      text not null default 'staff',        -- staff | website
  created_at  text not null
);
create index if not exists idx_consents_customer on consents (customer_id, kind);

-- Promotions the website and the chatbot can mention. Only active offers are ever shown.
create table if not exists offers (
  id          bigserial primary key,
  title       text not null,
  description text not null default '',
  terms       text not null default '',
  active      integer not null default 0,           -- 0 = draft (never shown), 1 = live
  sort_order  integer not null default 0,
  created_at  text not null
);

-- Admin login sessions. Only a hash of the cookie value is stored.
create table if not exists sessions (
  token_hash text primary key,
  expires_at text not null,
  created_at text not null
);

-- Row-level security: the public anon key cannot read or write these tables.
-- The server uses the service_role key, which bypasses RLS.
alter table packages      enable row level security;
alter table spaces        enable row level security;
alter table customers     enable row level security;
alter table bookings      enable row level security;
alter table conversations enable row level security;
alter table messages      enable row level security;
alter table settings      enable row level security;
alter table consents      enable row level security;
alter table offers        enable row level security;
alter table sessions      enable row level security;

-- ---------- Starter data ----------
-- PLACEHOLDERS: every package, space, and setting below must be replaced with the restaurant's real values in the admin.
insert into packages (name, category, description, price, min_guests, sort_order) values
  ('PLACEHOLDER Buffet Catering', 'Catering', 'Replace with the real buffet package description.', 'Price per guest, to confirm', 20, 1),
  ('PLACEHOLDER Plated Dinner',   'Events',   'Replace with the real plated dinner description.',   'Price per guest, to confirm', 30, 2),
  ('PLACEHOLDER Party Platters',  'Catering', 'Replace with the real platter description.',        'Price per platter, to confirm', null, 3)
on conflict (name) do nothing;

insert into spaces (name, capacity, description) values
  ('PLACEHOLDER Main Dining Room', 80, 'Replace with the real description and capacity.'),
  ('PLACEHOLDER Private Room',     30, 'Replace with the real description and capacity.'),
  ('PLACEHOLDER Patio',            40, 'Replace with the real description and capacity.')
on conflict (name) do nothing;

insert into settings (key, value) values
  ('restaurant_name',    'PLACEHOLDER Restaurant Name'),
  ('restaurant_address', 'PLACEHOLDER address'),
  ('restaurant_phone',   'PLACEHOLDER phone'),
  ('hours_open',         '10:00'),          -- PLACEHOLDER: confirm
  ('hours_close',        '22:00'),          -- PLACEHOLDER: confirm
  ('open_days',          '0,1,2,3,4,5,6'),  -- PLACEHOLDER: confirm (0 = Sunday)
  ('min_notice_days',    '3'),              -- PLACEHOLDER: how many days ahead a request must be
  ('assistant_name',     'Vi'),
  ('ai_instructions',    'Be warm, friendly, and concise, like a good restaurant host. Reply in English or Spanish, matching the guest.')
on conflict (key) do nothing;

-- Sample packages and spaces with photos (free Pexels photos). Names start with SAMPLE or PLACEHOLDER:
-- replace the text, prices, and photos in the admin with the restaurant's own.
insert into packages (name, category, description, price, min_guests, sort_order, image) values
  ('SAMPLE Grazing Table',     'Catering', 'Cured meats, cheeses, bruschetta, olives, and seasonal fruit on a shared table. Easy to serve and great for mingling.', 'From $18 per guest', 20, 4, '/images/food/pexels-761854.jpg'),
  ('SAMPLE Chef''s Tasting',   'Events',   'A multi-course menu from our kitchen, paired with wine. Ideal for private dinners and milestone celebrations.', 'From $85 per guest', 16, 5, '/images/food/pexels-1327393.jpg'),
  ('SAMPLE Wine Dinner',       'Events',   'A seated dinner with a sommelier-selected wine for each course, served in your chosen space.', 'From $120 per guest', 24, 6, '/images/food/pexels-8697542.jpg'),
on conflict (name) do nothing;

insert into spaces (name, capacity, description, image) values
  ('SAMPLE Terrace', 35, 'A sheltered terrace with string lights, suited to cocktail hours and small celebrations.', '/images/food/pexels-3249240.jpg'),
  ('SAMPLE Garden Room', 50, 'A bright room with wooden tables and large windows, good for brunches and showers.', '/images/food/pexels-16624438.jpg'),
  ('SAMPLE Stone Hall', 60, 'A rustic room with stone walls and wooden tables, suited to family gatherings and anniversaries.', '/images/food/pexels-14965698.jpg')
on conflict (name) do nothing;

-- Set the photos on the starter rows (only where no photo is set yet)
update packages set image = '/images/food/pexels-763934.jpg'  where name = 'PLACEHOLDER Buffet Catering' and image = '';
update packages set image = '/images/food/pexels-299348.jpg'  where name = 'PLACEHOLDER Plated Dinner' and image = '';
update packages set image = '/images/food/pexels-2814829.jpg' where name = 'PLACEHOLDER Party Platters' and image = '';
update spaces   set image = '/images/food/pexels-17578060.jpg' where name = 'PLACEHOLDER Main Dining Room' and image = '';
update spaces   set image = '/images/food/pexels-13793182.jpg' where name = 'PLACEHOLDER Private Room' and image = '';
update spaces   set image = '/images/food/pexels-5328299.jpg'  where name = 'PLACEHOLDER Patio' and image = '';
