export const schema = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS schools (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  availability TEXT NOT NULL, -- JSON string
  session_duration INTEGER DEFAULT 60,
  logo_url TEXT,
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  meeting_type TEXT NOT NULL,
  location TEXT,
  school_id TEXT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  notes TEXT,
  guest_emails TEXT, -- JSON string array of extra attendee emails
  session_duration INTEGER NOT NULL,
  calendar_event_id TEXT,
  -- The Google calendar the event was sent to. Set with no calendar_event_id when
  -- Google refused the event, so the admin panel can flag it.
  calendar_id TEXT,
  meet_link TEXT,
  status TEXT DEFAULT 'confirmed',
  manage_token TEXT,
  reminder_first_sent INTEGER DEFAULT 0,
  reminder_second_sent INTEGER DEFAULT 0,
  -- The student ticked the "text me a reminder" box. No tick, no text.
  sms_consent INTEGER DEFAULT 0,
  -- Its own flag, not a reuse of reminder_second_sent: sharing one would mean a
  -- booking whose email already went out silently never gets a text.
  sms_second_sent INTEGER DEFAULT 0,
  client_timezone TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (school_id) REFERENCES schools (id)
);

CREATE TABLE IF NOT EXISTS meeting_types (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  description TEXT,
  icon TEXT,
  enabled INTEGER DEFAULT 1,
  sort_order INTEGER DEFAULT 0,
  session_duration INTEGER,
  availability TEXT, -- JSON string
  available_dates TEXT, -- JSON string (array of dates/ranges)
  unavailable_dates TEXT, -- JSON string (array of dates/ranges)
  is_builtin INTEGER DEFAULT 0,
  requires_school INTEGER DEFAULT 0,
  is_secret INTEGER DEFAULT 0,
  minimum_notice_minutes INTEGER, -- NULL = inherit the global setting
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS settings (
  user_id INTEGER PRIMARY KEY,
  google_meet_duration INTEGER DEFAULT 60,
  custom_location_duration INTEGER DEFAULT 60,
  walk_time INTEGER DEFAULT 5,
  minimum_notice_minutes INTEGER DEFAULT 120,
  max_advance_days INTEGER DEFAULT 90,
  theme_color TEXT DEFAULT '#4f46e5',
  business_name TEXT,
  business_description TEXT,
  reminders_enabled INTEGER DEFAULT 1,
  reminder_first_minutes INTEGER DEFAULT 1440, -- 0 = this reminder is off
  reminder_second_minutes INTEGER DEFAULT 60,  -- 0 = this reminder is off
  -- Both off by default: upgrading the app must never start texting people.
  sms_reminders_enabled INTEGER DEFAULT 0,
  -- Independent of the reminder schedule: this one fires when a booking is made.
  sms_confirmation_enabled INTEGER DEFAULT 0,
  -- Reschedules and cancellations together: wanting one without the other is
  -- not a real preference, and four SMS switches would be clutter.
  sms_changes_enabled INTEGER DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  user_id INTEGER PRIMARY KEY,
  tokens TEXT NOT NULL, -- Encrypted JSON string
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS drive_times (
  user_id INTEGER NOT NULL,
  from_school_id TEXT NOT NULL,
  to_school_id TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  PRIMARY KEY (user_id, from_school_id, to_school_id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (from_school_id) REFERENCES schools (id),
  FOREIGN KEY (to_school_id) REFERENCES schools (id)
);

-- Google Maps drive times between a calendar event's address and a school's,
-- cached so each pair is looked up once. NULL minutes means Maps found no
-- route, which is cached too so an unfindable address is not paid for again.
CREATE TABLE IF NOT EXISTS address_drive_times (
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  minutes INTEGER,
  fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (from_address, to_address)
);

CREATE TABLE IF NOT EXISTS calendar_config (
  user_id INTEGER PRIMARY KEY,
  check_calendars TEXT NOT NULL, -- JSON string array
  booking_calendar TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS logo (
  user_id INTEGER PRIMARY KEY,
  data_url TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id)
);

-- Indexes for the app's hot-path lookups. Without these, each query below is a
-- full table scan of bookings, which grows linearly with booking volume.
CREATE INDEX IF NOT EXISTS idx_bookings_manage_token ON bookings (manage_token);
CREATE INDEX IF NOT EXISTS idx_bookings_status_time ON bookings (status, time);
CREATE INDEX IF NOT EXISTS idx_bookings_user_id ON bookings (user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_calendar_event_id ON bookings (calendar_event_id);
`;
