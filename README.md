# TutorBooking

Self-hosted tutor booking app with Google Calendar integration.

Designed for a scalable tutor/admin workflow:
- students book from a public page
- you manage everything from `/admin`
- bookings are written to Google Calendar with travel-time-aware availability

## What the app does today

- **Relational Data Persistence**
  - Powered by **SQLite** for reliable, concurrent data management.
  - Multi-user ready schema with `user_id` tracking.

- **Meeting types** (built-in + custom)
  - Built-ins: **Phone Call**, **Google Meet**, **School Location**
  - Create/edit/reorder/enable/disable meeting types in Admin

- **School/location scheduling**
  - Per-school session length and weekly availability blocks
  - Optional custom location bookings
  - Configurable "Other Location" session duration

- **Availability engine**
  - Pulls events from one or more Google calendars. Events shown as "Free" are
    ignored; only "Busy" ones block time. Google makes new all-day events "Free",
    so set a day off to "Busy"
  - If a connected calendar cannot be read, the booking page says so and offers
    no times, rather than risk booking over your own events
  - Applies drive-time buffers between school locations
  - Also applies them around sessions added to Google Calendar by hand: the
    event is matched to a school by its location or title, or else its address
    is looked up with Google Maps (cached; 20 min when it cannot be found)
  - Automatic conflict detection with double-booking prevention

- **Booking flow**
  - Student chooses meeting type, location (if needed), date/time, and contact info
  - Event is created in the selected booking calendar with proper timezone. If
    Google refuses it, the booking is kept and marked "Not on Google Calendar" in
    the admin panel, so you can add it by hand
  - Google Meet links generated automatically for online meetings
  - **Timezone-aware**: visitors pick/auto-detect their timezone and all slots,
    summaries, and emails are shown in it

- **Guests** (up to 5 per booking)
  - A student can invite parents or guardians while booking; the tutor can do
    the same from the admin panel's New booking form
  - Guests go on the Google Calendar event as attendees, so Google sends them
    the invite and, later, any reschedule or cancellation
  - They get no separate email from this app. The invite carries the booking's
    manage link in its description instead, which is how a guest reschedules or
    cancels — so set `PUBLIC_BASE_URL` if you want that to work
  - Guests are set at booking time and cannot be edited afterwards

- **Admin dashboard** (`/admin`)
  - View, search, cancel, and reschedule upcoming and past bookings
  - Cancel/reschedule push the change to Google Calendar and notify the student

- **Self-service manage links**
  - Every booking gets a private, token-scoped manage page (`/manage/:token`)
  - Students can reschedule or cancel themselves until the session starts — no
    login required
  - The link is included in confirmation/reschedule/reminder emails, and in the
    calendar invite's description so invited guests can use it too

- **Email notifications** (optional, via SMTP)
  - Confirmation, reschedule, and cancellation emails
  - Automatic 24-hour and 1-hour appointment reminders
  - Entirely no-op until SMTP is configured, so the app works without it
    (relying on Google Calendar invites)

- **Two-way Google Calendar sync**
  - App-initiated cancel/reschedule push to Google
  - A background job (5-min interval) reconciles the other direction: events
    deleted or moved directly in Google Calendar are reflected back into the
    app's database (and the student is notified by email)
  - Each booking remembers which calendar its event is in, so changing the
    booking calendar only affects new bookings

- **Abuse protection on the public booking endpoint**
  - Rate limiting plus optional CAPTCHA (Cloudflare Turnstile or hCaptcha)
  - CAPTCHA is disabled until configured, so local development is unaffected

- **White-label branding**
  - Custom business name and description
  - Theme color picker (4 presets: Indigo, Blue, Teal, Purple + custom hex)
  - Logo upload support

- **Admin auth + config**
  - bcrypt password login, JWT session tokens (24hr expiry)
  - Protected admin APIs with middleware
  - Manage branding, calendar selection, schools, drive times, meeting types

- **Security & performance**
  - Server-side validation for all inputs (availability and booking payloads)
  - Rate limiting on availability checks (90/min) and bookings (12/15min)
  - CORS whitelisting for production domains
  - HTTP security headers via helmet (CSP, X-Frame-Options, etc.). The booking
    and manage pages can be embedded on other sites; `/admin` cannot
  - Google Calendar can only be connected by a logged-in admin, with
    time-limited OAuth state tokens
  - Error message sanitization (no sensitive details leaked to clients)

---

## Security

This application implements multiple layers of security:

### Authentication & Access Control
- **Password hashing**: bcrypt with 12 rounds
- **Session management**: JWT tokens with 24-hour expiry
- **Admin password changes**: Available in admin panel at `/admin` → Change Password
- **Rate limiting**:
  - Login: 10 attempts per 15 minutes
  - Availability checks: 90 requests per minute
  - Bookings: 12 attempts per 15 minutes

### Input Validation & Sanitization
- All API endpoints validate input types, formats, and lengths
- Email validation with regex
- Meeting type validation ensures only enabled types are bookable
- React auto-escapes all output (XSS protection)

### Public booking abuse protection
- Per-IP rate limiting on the booking endpoint (12 / 15 min)
- Optional CAPTCHA (Cloudflare Turnstile or hCaptcha) verified server-side
  before any calendar event or email is created (see `CAPTCHA_*` env vars)

### Network Security
- **CORS**: Whitelist-based origin validation (configure `CORS_ORIGINS` in production)
- **CSP headers**: Helmet-enforced Content Security Policy
- **HTTPS**: Automatic TLS via Traefik or Caddy in production
- **Trust proxy**: Configured for proper IP handling behind proxies (set `TRUST_PROXY=2` for Traefik)

### Data Protection
- **OAuth tokens**: Encrypted at rest in SQLite using `ENCRYPTION_KEY`
- **Secrets**: All sensitive data stored in environment variables (never committed)
- **Admin passwords**: Persisted as bcrypt hashes in secure SQLite volume
- **.gitignore**: Prevents accidental commit of `.env`, database, and runtime data

### OAuth Security
- **CSRF protection**: Time-limited state tokens (10-minute TTL)
- **State validation**: Single-use tokens prevent replay attacks

---

## Architecture

- `client/`: React (Vite), served by nginx
- `server/`: Express API + Google integrations
  - **Modular structure**: Separated into `Routes`, `Controllers`, `Services`, and `DB` layers.
  - **Persistence**: Relational SQLite database (`better-sqlite3`).
- `docker-compose.yml`: Unified production deployment with Traefik support.

---

## Performance & Resource Optimization

### Optimized for Low-RAM Instances (1GB RAM)

This application is optimized to run on resource-constrained instances like **Oracle Cloud Free Tier** (1 CPU, 1GB RAM):

#### Memory Management
- **Docker memory limits**: Enforced per-container limits prevent OOM kills
  - Server: 400MB (main backend process)
  - Client (nginx): 150MB (lightweight static file server)

#### Resource Limits in docker-compose.yml
```yaml
services:
  server:
    mem_limit: 400m        # Hard limit
    mem_reservation: 300m  # Soft limit
  client:
    mem_limit: 150m
    mem_reservation: 100m
```

#### Scaling Considerations
The move to **SQLite** provides a significant performance boost over the previous file-based storage, allowing for better concurrency and data integrity as the number of bookings increases.

---

## Quick start (Docker)

```bash
git clone <your-repo-url>
cd TutorBooking
cp server/.env.example server/.env
# Fill in ADMIN_PASSWORD_HASH, JWT_SECRET and ENCRYPTION_KEY at minimum —
# the server refuses to start in production without the last two, and refuses
# to seed an admin user without the first. Each .env entry says how.
docker compose up -d --build
```

`docker-compose.yml` publishes **no host ports**: the client container is
reached through Traefik on the network named in its labels (see *Production
deployment* below). To browse it directly on a machine with no Traefik, add a
port mapping to the `client` service:

```yaml
  client:
    ports:
      - "5500:80"
```

Then the booking page is at `http://localhost:5500/` and the admin page at
`http://localhost:5500/admin`.

---

## Production deployment with Traefik

The application is pre-configured to run behind a **Traefik** reverse proxy.

### Setup steps

1. **Update docker-compose.yml**:
   Ensure the Traefik host rule matches your domain:
   ```yaml
   - "traefik.http.routers.tutorbooking.rule=Host(`booking.example.com`)"
   ```

   The labels live on the **client** service, which also proxies `/api` and
   `/auth` through to the server. If that container is not running, Traefik has
   no route for the host and answers every request — including the admin
   panel's — with its own `404 page not found`.

2. **Configure environment variables in `server/.env`**:
```bash
# Google OAuth redirect URI
GOOGLE_REDIRECT_URI=https://booking.example.com/auth/google/callback

# CORS origins
CORS_ORIGINS=https://booking.example.com

# Trust proxy
TRUST_PROXY=2
```

3. **Deploy**:
```bash
docker compose up -d --build
```

---

## Required environment variables

Set these in `server/.env`:

- `ADMIN_PASSWORD_HASH` - bcrypt hash for the admin login password. Production
  refuses to seed an admin user without it, rather than falling back to a
  password that is public in this repository. Only used when creating the user
  on a fresh database; after that the password lives in the database and is
  changed at `/admin`.
- `JWT_SECRET` - signs admin session tokens. At least 16 characters and unique;
  the server refuses to start in production otherwise. Changing it logs every
  admin session out.
- `ENCRYPTION_KEY` - encrypts the stored Google OAuth tokens. Same rules.
  **Do not change it on a running deployment**: the stored tokens were
  encrypted with the old value and become unreadable, which silently drops the
  Google Calendar connection until you reconnect at `/admin`.
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI` - e.g. `https://booking.example.com/auth/google/callback`

Optional:
- `TIMEZONE` (default `America/Chicago`)
- `GOOGLE_MAPS_API_KEY` (enables address autocomplete, the drive-time matrix, and drive times from calendar event addresses)
- `PORT` (default `5000`)
- `DATA_DIR` (defaults to /app/data in Docker)
- `TRUST_PROXY` - number of proxies in front of the app, counted outwards.
  `docker-compose.yml` sets `2` (nginx + Traefik). Per-IP rate limiting depends
  on this being exact: too high and clients can forge their own address, too low
  and every visitor is rate limited as one. Never set it to `true`, which the
  server rejects at startup.
- `CORS_ORIGINS` - comma-separated extra origins allowed to call the API.
  A single-domain deployment needs nothing here: requests whose `Origin` matches
  the host they arrived on are same-origin and always allowed, as are localhost
  and 127.0.0.1. Set it only when a *different* origin must call the API.

**Email / reminders** (optional — all email features are disabled unless `SMTP_HOST` is set):
- `SMTP_HOST` - SMTP server hostname
- `SMTP_PORT` - SMTP port (default `587`)
- `SMTP_SECURE` - `true` for port 465, `false` for STARTTLS on 587 (default `false`)
- `SMTP_USER`, `SMTP_PASS` - SMTP credentials
- `EMAIL_FROM` - from address, e.g. `Tutoring <no-reply@example.com>` (falls back to `SMTP_USER`)
- `PUBLIC_BASE_URL` - public site URL, used to build manage links in emails and in
  the calendar invite's description, e.g. `https://booking.example.com`. Unset, the
  link is left out rather than written as an unusable relative path.
- `ADMIN_EMAIL` - where your own new-booking notifications go. Falls back to
  `EMAIL_FROM`, then `SMTP_USER`.

**Text messages** (optional — disabled unless all three are set):
- `TWILIO_ACCOUNT_SID` - Twilio account SID
- `TWILIO_AUTH_TOKEN` - Twilio auth token
- `TWILIO_FROM_NUMBER` - the sending number in E.164, e.g. `+15551234567`. It must
  be a number your Twilio account actually owns; a wrong one fails with Twilio
  error `21606`.

**Reminders** are sent automatically to the student before a session. Two emails
go out per booking, by default 1 day and 1 hour beforehand; turn them off or
change either lead time in `/admin` → Settings → Reminders. Setting one lead time
to "Off" sends a single reminder. Each reminder fires at most once per booking,
rescheduling resets them so they fire again against the new time, and a booking
made inside one of these windows skips the reminder it is already past.

**Texts** are three separate channels, each with its own switch in `/admin` →
Settings → Text Messages. All start off, and none does anything until the three
Twilio variables above are set.

- **A confirmation** when a booking is made, sent once, straight away, carrying
  the date, time and the reschedule link.
- **A change notice** when a booking is rescheduled or cancelled, however the
  change was made — by you in the admin panel, or by the student on their own
  manage page. A reschedule carries the new time and keeps the manage link; a
  cancellation names the session that is off and offers the booking page.
- **A reminder** before the session. This one has no lead time of its own — it
  uses the **second reminder's**, so changing that select moves the text with it
  and setting it to "Off" stops the text too.

The first two are independent of the reminder schedule entirely.

All three apply the same rules:

- They go only to students who **ticked the opt-in box** when they booked, which
  is what US law (TCPA) expects before an automated text. The wording of that box
  matches whichever texts you have switched on. Twilio handles `STOP` and `HELP`
  replies itself, so opting out needs nothing from this app.
- **US numbers only.** The stored phone is free text, so it is normalized to
  E.164 before sending; anything that is not a dialable North American number is
  skipped silently rather than guessed at.
- They are **independent of email** — texts go out with `SMTP_HOST` unset and no
  mail server configured at all, and either channel works without the other.
- A failure is logged and dropped rather than retried, so a bad number cannot
  produce a text at 6am.

The reminder text has two extra protections. Immediately before sending, the
booking is re-read and, when a Google Calendar is connected, re-checked against
the calendar event, because a text cannot be recalled — a cancelled or moved
session is not texted about. And a booking made or moved *inside* the reminder
window is marked as already reminded, so it gets the confirmation or reschedule
notice only, rather than two texts seconds apart.

The reminder *email* does not do that second part: a booking rescheduled to
start within the hour gets both a reschedule email and a reminder email.

### Using a Gmail account for SMTP

A personal Gmail or Google Workspace account works as the mail server — no code
changes needed, just these env vars:

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=you@gmail.com
SMTP_PASS=your16charapppassword
EMAIL_FROM=Tutoring <you@gmail.com>
ADMIN_EMAIL=you@gmail.com
```

`SMTP_PASS` must be an **App Password**, not your normal account password —
Google rejects account passwords over SMTP. To create one, turn on 2-Step
Verification for the account (App Passwords are unavailable without it), then
visit https://myaccount.google.com/apppasswords and generate a 16-character
password. Spaces in it are ignored.

Notes:
- `EMAIL_FROM` must use the same address as `SMTP_USER`. Gmail rewrites the From
  header to the authenticated account, so a `no-reply@` address is replaced
  anyway. The upside is that student replies come back to your inbox.
- Free Gmail allows roughly 500 messages a day (2,000 on Workspace). A booking
  costs up to 4 (confirmation, your notification, two reminders).
- Port 465 also works: set `SMTP_PORT=465` and `SMTP_SECURE=true`.
- App Passwords are blocked on accounts with Advanced Protection enrolled, or
  where a Workspace admin has disabled them.

**Booking rules** (set in `/admin` → Settings):
- **Reminder emails** (default 1 day and 1 hour before) - whether reminders are
  sent at all, and how long before a session each of the two goes out. Setting a
  lead time to "Off" drops that reminder. Reminders need SMTP configured; the
  panel says so when it is missing.
- **Minimum booking notice** (default 2 hours) - students cannot book inside this
  window, so on an empty day the earliest slot offered is this far from now. It
  is a floor on the whole day and is separate from travel buffers, which space
  sessions apart from one another; a slot must satisfy both. Bookings you create
  from the admin panel ignore it. Each meeting type can override this under
  Meeting Types → Details, so a quick phone call can stay bookable at short
  notice while a school visit needs hours of warning; leaving a type on "use the
  global setting" inherits the value above.
- **Booking window** (default 90 days) - how far ahead students can book. The
  calendar stops here and the API refuses anything beyond it; previously only the
  calendar limited it, so a direct request could book years out. Admin bookings
  are not limited.

**CAPTCHA on the public booking form** (optional — disabled unless both keys are set):
- `CAPTCHA_PROVIDER` - `turnstile` (default) or `hcaptcha`
- `CAPTCHA_SITE_KEY` - public site key (served to the browser)
- `CAPTCHA_SECRET_KEY` - private secret (used server-side to verify tokens)

See `server/.env.example` for an annotated, copy-paste template of all variables.

---

## Admin password setup

### Initial Setup

Generate a bcrypt hash:

```bash
node -e "require('bcryptjs').hash('your-password-here', 12).then(console.log)"
```

Put the hash into `ADMIN_PASSWORD_HASH` in `server/.env`.

### Changing Your Password

After initial setup, you can change your admin password from the web interface:

1. Log in to `/admin`
2. Click the **"Change Password"** button
3. The new password is saved directly to the SQLite database.

---

## Data storage

Docker Compose volumes for persistent data:

**Application data** (`token-data` volume → `/app/data` inside server container):
- `database.sqlite`: All schools, drive times, config, and bookings.
- Logo and settings are also stored within the database.

The database is created automatically on first run and is **not** committed to
the repository (it is gitignored, see `server/data/`). A fresh start seeds a
default `admin` user — change its password immediately via `/admin`.

---

## Testing

A test suite (Node's built-in `node:test`, no extra dependencies) covers the
availability and scheduling logic, the two-way calendar sync, the schools and
database layers, and the CAPTCHA helpers:

```bash
cd server
npm test
```

`tests/setup.js` runs before any test module and points `DATA_DIR` at a fresh
temporary database, seeded with the admin user the schools, settings and
bookings tables reference. Each test file gets its own, so the suite never
touches `server/data` or leaks state between files.

The availability and reschedule logic lives in `server/services/availability.js`
as pure functions so it can be tested without a database or network.

---

## Troubleshooting

### Connectivity Check
Verify the backend is responding from inside the client container:
```bash
docker exec tutor-booking-client curl -v http://server:5000/api/health
```

### Database Logs
Check the server logs to ensure the database is initialized:
```bash
docker compose logs -f server
```
Expected output:
`✓ Database initialized`
`🚀 Server running on http://localhost:5000`

### CORS Errors
Same-origin requests are allowed automatically, so this should not happen on a
normal single-domain deployment. If a genuinely different origin needs to call
the API, add it to `CORS_ORIGINS`. A rejected origin returns `403` and names
itself in the error.

### `Error loading tokens: unable to authenticate data`
`ENCRYPTION_KEY` no longer matches the one the stored Google OAuth tokens were
encrypted with. Nothing is lost — the encrypted row is intact — so either put
the previous key back and restart, or keep the new key and reconnect Google
Calendar at `/admin`, which overwrites the unreadable row.

Until it is resolved the site keeps working, but new bookings get no calendar
event and events already in your Google Calendar stop blocking slots. Bookings
still block each other, because the app checks its own database as well.

### Traefik returns `404 page not found`
That 404 comes from Traefik, not the app: Express answers with HTML and nginx
with its own page, while `404 page not found` in `text/plain` is Go's. It means
no Traefik router matched the request.

The Traefik labels are on the **client** service, so the usual cause is that the
client container is not running — check `docker compose ps` and
`docker logs tutor-booking-client`. A failed client build leaves the whole host
unrouted, including the API, because `/api` and `/auth` are proxied through that
same container.
