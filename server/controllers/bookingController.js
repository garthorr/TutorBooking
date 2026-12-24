import crypto from 'crypto';
import dbService from '../services/dbService.js';
import { loadSchools } from '../schoolsStorage.js';
import { createTravelResolver, eventPlace, addressPlace } from '../services/travelTimes.js';
import { loadCalendarConfig, bookingCalendarId } from '../calendarStorage.js';
import { loadMeetingTypes } from '../meetingTypesStorage.js';
import { CUSTOM_LOCATION_AVAILABILITY, CUSTOM_LOCATION_ID } from '../customLocationConfig.js';
import { addBooking as addBookingToDisk, loadBookings } from '../bookingsStorage.js';
import { sendConfirmation, sendReschedule, sendCancellation, notifyAdminOfBooking, manageUrl } from '../services/emailService.js';
import { normalizeGuestEmails, parseGuestEmails } from '../services/guests.js';
import { verifyCaptcha } from '../services/captchaService.js';
import {
  normalizeUsPhone, sendBookingConfirmationSms,
  sendBookingRescheduleSms, sendBookingCancellationSms
} from '../services/smsService.js';
import { getCalendar } from '../services/googleClient.js';
import { withBookingLock } from '../services/bookingLock.js';
import { loadReminderConfig, loadSmsChannels } from '../services/reminderConfig.js';
import {
  tzDate,
  toDateStr,
  dayOfWeekFromStr,
  isDateInOverrides,
  isValidTimezone,
  getAvailableSlotsForDay
} from '../services/availability.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const TIMEZONE = process.env.TIMEZONE || 'America/Chicago';
const ADMIN_ID = 1;

// Drive-time key used for custom locations. Matches what the client sends to
// the availability endpoints, so travel buffers resolve identically whether a
// slot is being listed or booked.
const CUSTOM_DRIVE_TIME_ID = 'custom';

// Google Calendar is connected but did not do what was asked. The message is
// shown to the person booking.
class CalendarUnavailableError extends Error {}

// Answer a failed request: 503 and a reason when Google Calendar is the cause,
// otherwise 500 and a generic message.
function sendFailure(res, error, message) {
  if (error instanceof CalendarUnavailableError) return res.status(503).json({ error: error.message });
  console.error(`${message}:`, error);
  return res.status(500).json({ error: message });
}

async function listEvents(calendar, calendarId, timeMin, timeMax) {
  const events = [];
  let pageToken;
  do {
    const { data } = await calendar.events.list({
      calendarId,
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 2500,
      pageToken
    });
    events.push(...(data.items || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return events;
}

// The tutor's Google events, or [] when no calendar is connected. When one is
// connected but cannot be read this throws rather than returning []: "could not
// check" must not look the same as "nothing on", or the tutor gets booked over
// their own appointments.
async function fetchEventsForPeriod(timeMin, timeMax) {
  const calendar = getCalendar();
  if (!calendar) return [];
  const { checkCalendars } = loadCalendarConfig();
  const ids = checkCalendars.length > 0 ? checkCalendars : ['primary'];
  const results = await Promise.all(ids.map(async calId => {
    try {
      return await listEvents(calendar, calId, timeMin, timeMax);
    } catch (error) {
      console.error(`[calendar] could not read calendar "${calId}":`, error.message);
      // This calendar no longer exists, so there is nothing in it to clash with.
      // Failing here would close the booking page for good.
      if (googleErrorCode(error) === 404) return [];
      throw new CalendarUnavailableError('The calendar can\u2019t be checked right now. Please try again in a few minutes.');
    }
  }));
  return tagEventPlaces(results.flat());
}

function googleErrorCode(error) {
  return Number(error?.code || error?.response?.status);
}

// Travel buffers are keyed on an event's schoolId, which only the app's own
// events carry. A session added to Google Calendar by hand has none, so it
// would block its own time but get no drive time either side. Record where it
// is instead, a matched school or its address, so travel is worked out from
// there. Events the app created keep their stored schoolId, even when it is ''
// (phone and video sessions).
function tagEventPlaces(events) {
  const schools = loadSchools();
  return events.map(event => {
    const place = eventPlace(event, schools);
    if (!place) return event;
    return {
      ...event,
      extendedProperties: {
        ...event.extendedProperties,
        private: { ...event.extendedProperties?.private, schoolId: place }
      }
    };
  });
}

/*
 * The earliest instant a session may start.
 *
 * On a day with nothing booked, this is the only thing standing between a
 * visitor and a session starting in five minutes. It is a floor on the whole
 * day and is independent of travel buffers, which space sessions apart from
 * each other; a slot has to satisfy both.
 *
 * Admin-initiated bookings pass bypass=true: the rule exists to stop the tutor
 * being ambushed, and the tutor booking someone in themselves is not an ambush.
 *
 * `noticeMinutes` is the meeting type's own notice, which overrides the global
 * one: a phone call is worth taking at short notice even when a school visit is
 * not. null means inherit.
 */
function earliestBookableStart(bypass = false, noticeMinutes = null) {
  const now = Date.now();
  if (bypass) return new Date(now);
  const minutes = noticeMinutes ?? dbService.getSettings(ADMIN_ID)?.minimum_notice_minutes ?? 120;
  return new Date(now + Math.max(0, minutes) * 60 * 1000);
}

/*
 * The latest instant a session may start, or null when unbounded.
 *
 * The booking page's calendar already stopped at 90 days, but only in the UI —
 * the API accepted any future date, so a direct request could book years out.
 * Admin bookings are unbounded for the same reason they skip the notice: the
 * limit protects the tutor from the public, not from themselves.
 */
function latestBookableStart(bypass = false) {
  if (bypass) return null;
  const days = dbService.getSettings(ADMIN_ID)?.max_advance_days ?? 90;
  return new Date(Date.now() + Math.max(1, days) * DAY_MS);
}

// The app's own confirmed bookings, shaped like Google Calendar events so the
// same conflict logic covers both.
//
// Google Calendar alone is not a safe source of truth here: with no calendar
// connected, or for a booking Google refused to add, it would leave every slot
// looking free and the same one could be booked over and over.
function bookingsAsEvents(timeMin, timeMax, excludeBookingId = null) {
  // Pad the window so bookings stored in a non-UTC ISO format are still caught;
  // hasSchedulingConflict does the precise overlap maths on parsed dates.
  const pad = DAY_MS;
  const rows = dbService.getConfirmedBookingsBetween(
    new Date(timeMin.getTime() - pad).toISOString(),
    new Date(timeMax.getTime() + pad).toISOString()
  );
  // "Other location" bookings are stored without a school, like phone calls,
  // but unlike phone calls they happen somewhere: travel is from their address.
  const inPerson = new Set(loadMeetingTypes().filter(t => t.requiresSchool).map(t => t.id));
  const events = [];
  for (const b of rows) {
    if (excludeBookingId && b.id === excludeBookingId) continue;
    const start = new Date(b.time);
    if (isNaN(start.getTime())) continue;
    events.push({
      id: `booking:${b.id}`,
      start: { dateTime: start.toISOString() },
      end: { dateTime: new Date(start.getTime() + (b.session_duration || 60) * 60 * 1000).toISOString() },
      extendedProperties: { private: {
        schoolId: b.school_id || (inPerson.has(b.meeting_type) && addressPlace(b.location)) || ''
      } }
    });
  }
  return events;
}

// Google Calendar events plus the app's own bookings for the same window.
// `exclude` names a booking being moved ({ bookingId, eventId }), so that it does
// not get in its own way.
async function fetchBusyForPeriod(timeMin, timeMax, exclude = {}) {
  const events = await fetchEventsForPeriod(timeMin, timeMax);
  return events
    .filter(e => !exclude.eventId || e.id !== exclude.eventId)
    .concat(bookingsAsEvents(timeMin, timeMax, exclude.bookingId || null));
}

// Every open slot on one day (YYYY-MM-DD) under `cfg`. Both the times shown and
// the check on a submitted time come from here, so they cannot disagree.
async function slotsForDate(cfg, dateStr, exclude = {}, bypassNotice = false) {
  if (isDateInOverrides(dateStr, cfg.unavailableDates)) return [];
  if (cfg.availableDates?.length > 0 && !isDateInOverrides(dateStr, cfg.availableDates)) return [];

  const blocks = cfg.weeklyAvailability[dayOfWeekFromStr(dateStr)] || [];
  if (blocks.length === 0) return [];

  // Noon UTC makes tzDate resolve the right calendar day in TIMEZONE.
  const noonUTC = new Date(dateStr + 'T12:00:00.000Z');
  const events = await fetchBusyForPeriod(tzDate(noonUTC, 0, 0), tzDate(noonUTC, 23, 59), exclude);
  const walkTime = dbService.getSettings(ADMIN_ID)?.walk_time ?? 5;
  const getDriveTime = await createTravelResolver(events, cfg.schoolId);
  return getAvailableSlotsForDay(
    noonUTC, blocks, cfg.sessionDuration, events, cfg.schoolId, walkTime, getDriveTime,
    earliestBookableStart(bypassNotice, cfg.minimumNoticeMinutes), latestBookableStart(bypassNotice)
  );
}

/*
 * Whose hours to show: { config, exclude } or { error }.
 *
 * The request only says what is being booked, by id. The hours, session length
 * and blocked dates come from the stored settings, because a page that could
 * send its own hours could ask for midnight to midnight and read off exactly
 * when the tutor is busy.
 *
 * Moving an existing booking is asked for by its manage token, or in the admin
 * panel by its id.
 */
function availabilityRequest(body, isAdmin) {
  const moving = body.manageToken || (isAdmin && body.bookingId);
  if (!moving) return resolveBookingConfig(body.meetingType, body.schoolId);

  const booking = body.manageToken
    ? dbService.getBookingByToken(String(body.manageToken))
    : dbService.getBookingById(ADMIN_ID, String(body.bookingId));
  if (!booking) return { error: 'Booking not found' };
  return { config: getRescheduleConfig(booking), exclude: ownEvent(booking) };
}

async function handleAvailability(req, res, isAdmin = false) {
  try {
    const { config, exclude, error } = availabilityRequest(req.body, isAdmin);
    if (error) return res.status(400).json({ error });
    // date is expected to be YYYY-MM-DD
    res.json({ slots: await slotsForDate(config, req.body.date, exclude, isAdmin) });
  } catch (error) {
    sendFailure(res, error, 'Failed to fetch availability');
  }
}

export const getAvailability = (req, res) => handleAvailability(req, res);
// Admin slot picker: shows times inside the minimum-notice window, which the
// admin is allowed to book into.
export const getAvailabilityAsAdmin = (req, res) => handleAvailability(req, res, true);

async function handleAvailableDays(req, res, isAdmin = false) {
  try {
    const { year, month } = req.body;
    const { config, exclude, error } = availabilityRequest(req.body, isAdmin);
    if (error) return res.status(400).json({ error });
    const { schoolId, sessionDuration, weeklyAvailability } = config;

    const daysInMonth = new Date(year, month + 1, 0).getDate();

    // Fetch events for a slightly larger window to account for timezone differences
    const timeMin = new Date(Date.UTC(year, month, 1, 0, 0, 0));
    timeMin.setHours(timeMin.getHours() - 24);
    const timeMax = new Date(Date.UTC(year, month, daysInMonth, 23, 59, 59));
    timeMax.setHours(timeMax.getHours() + 24);

    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
    const availableDates = [];
    const allEvents = await fetchBusyForPeriod(timeMin, timeMax, exclude);
    const walkTime = dbService.getSettings(1)?.walk_time ?? 5;
    // One drive-time resolver for the whole month, not one per day.
    const getDriveTime = await createTravelResolver(allEvents, schoolId);
    const now = earliestBookableStart(isAdmin, config.minimumNoticeMinutes);
    const latest = latestBookableStart(isAdmin);
    const latestDateStr = latest ? latest.toLocaleDateString('en-CA', { timeZone: TIMEZONE }) : null;
    // Working out which calendar day a timed event falls on costs a timezone
    // conversion, so do it once per event and bucket by day. Re-deriving it for
    // every day of the month made this the most expensive part of the request.
    const timedByDay = new Map();
    const allDayEvents = [];
    for (const e of allEvents) {
      if (e.start?.date) { allDayEvents.push(e); continue; }
      if (!e.start?.dateTime) continue;
      const key = new Date(e.start.dateTime).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
      const bucket = timedByDay.get(key);
      if (bucket) bucket.push(e); else timedByDay.set(key, [e]);
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = toDateStr(year, month, d);
      if (dateStr < todayStr) continue;
      if (latestDateStr && dateStr > latestDateStr) break;

      if (isDateInOverrides(dateStr, config.unavailableDates)) continue;
      if (config.availableDates?.length > 0 && !isDateInOverrides(dateStr, config.availableDates)) continue;

      const dayOfWeek = dayOfWeekFromStr(dateStr);
      const blocks = weeklyAvailability[dayOfWeek] || [];
      if (blocks.length === 0) continue;

      // Use noon UTC so tzDate always resolves to the correct TIMEZONE calendar day
      const date = new Date(dateStr + 'T12:00:00.000Z');
      // Timed events come from the pre-built index; all-day events span a range
      // so they are still checked per day, but there are few of them.
      const dayEvents = (timedByDay.get(dateStr) || [])
        .concat(allDayEvents.filter(e => dateStr >= e.start.date && dateStr < e.end.date));
      const slots = getAvailableSlotsForDay(date, blocks, sessionDuration, dayEvents, schoolId, walkTime, getDriveTime, now, latest);
      if (slots.length > 0) {
        availableDates.push(dateStr);
      }
    }
    res.json({ availableDates });
  } catch (error) {
    sendFailure(res, error, 'Failed to fetch available days');
  }
}

export const getAvailableDays = (req, res) => handleAvailableDays(req, res);
export const getAvailableDaysAsAdmin = (req, res) => handleAvailableDays(req, res, true);

/* ── Server-side availability rules ────────────────────────────────── */

// Resolve the availability rules governing a *requested* booking. Everything
// here comes from stored config — the request body only chooses which meeting
// type and location to look up. A caller therefore cannot invent a schedule, a
// session length, or a meeting type that is disabled or does not exist.
// Returns { config } or { error } with a client-safe message.
function resolveBookingConfig(meetingTypeId, schoolId) {
  const mt = loadMeetingTypes().find(t => t.id === meetingTypeId);
  if (!mt || !mt.enabled) return { error: 'That meeting type is not available.' };

  if (!mt.requiresSchool) {
    return {
      config: {
        schoolId: '',
        sessionDuration: mt.sessionDuration || 60,
        weeklyAvailability: mt.availability || {},
        availableDates: mt.availableDates || null,
        unavailableDates: mt.unavailableDates || null,
        minimumNoticeMinutes: mt.minimumNoticeMinutes ?? null
      }
    };
  }

  if (schoolId && schoolId !== CUSTOM_LOCATION_ID) {
    const school = loadSchools().find(s => s.id === schoolId);
    if (!school) return { error: 'That location is not available.' };
    return {
      config: {
        schoolId: school.id,
        sessionDuration: school.sessionDuration || 60,
        weeklyAvailability: school.availability || {},
        // The weekly schedule comes from the school, but the dates and the notice
        // are set on the meeting type, so they still come from there.
        availableDates: mt.availableDates || null,
        unavailableDates: mt.unavailableDates || null,
        minimumNoticeMinutes: mt.minimumNoticeMinutes ?? null
      }
    };
  }

  // "Other location" — no stored schedule, so use the shared default.
  return {
    config: {
      schoolId: CUSTOM_DRIVE_TIME_ID,
      sessionDuration: dbService.getSettings(ADMIN_ID)?.custom_location_duration || 60,
      weeklyAvailability: CUSTOM_LOCATION_AVAILABILITY,
      availableDates: mt.availableDates || null,
      unavailableDates: mt.unavailableDates || null,
      minimumNoticeMinutes: mt.minimumNoticeMinutes ?? null
    }
  };
}

// Is `startISO` a slot we would actually have offered under `cfg`? Requires an
// exact match with that day's slots, which rejects times outside the weekly
// blocks, off-grid times, overridden dates, past days and double-bookings in one
// pass.
async function isSlotAvailable(cfg, startISO, exclude = {}, bypassNotice = false) {
  const start = new Date(startISO);
  if (isNaN(start.getTime())) return false;
  const dateStr = start.toLocaleDateString('en-CA', { timeZone: TIMEZONE });
  const slots = await slotsForDate(cfg, dateStr, exclude, bypassNotice);
  return slots.some(s => new Date(s.time).getTime() === start.getTime());
}

// Basic validation/limits for the public booking endpoint.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function validateBookingInput(b) {
  if (!b.name || !b.email || !b.time || !b.meetingType) return 'Missing required booking fields';
  for (const field of ['name', 'email', 'phone', 'notes', 'location', 'schoolId', 'meetingType', 'time']) {
    if (b[field] !== undefined && b[field] !== null && typeof b[field] !== 'string') return `Invalid ${field}`;
  }
  if (b.email.length > 200 || !EMAIL_RE.test(b.email)) return 'Invalid email address';
  if (String(b.name).length > 100) return 'Name is too long';
  if (b.phone && String(b.phone).length > 40) return 'Phone number is too long';
  // Someone who ticks the box expects a text, so fail loudly here rather than
  // silently skipping them at send time. US numbers only — see smsService.
  if (b.smsConsent && !normalizeUsPhone(b.phone)) {
    return 'Text reminders need a valid US phone number';
  }
  if (b.notes && String(b.notes).length > 2000) return 'Notes are too long';
  if (b.location && String(b.location).length > 300) return 'Location is too long';
  if (isNaN(new Date(b.time).getTime())) return 'Invalid time';
  return null;
}

/*
 * The Google Calendar event for a booking.
 *
 * Guests are attendees alongside the student. They get no email from us, so the
 * manage link goes in the description as well: every attendee sees it, which
 * makes the invite the one place a parent can reschedule or cancel from.
 *
 * Exported so the event's shape can be checked without a Google connection.
 */
export function buildBookingEvent(booking, start, end) {
  const guests = booking.guestEmails || [];
  const manageLink = manageUrl(booking.manageToken);
  const event = {
    summary: `${booking.name} — Tutoring`,
    description: [
      `Client: ${booking.name}`,
      `Email: ${booking.email}`,
      guests.length > 0 ? `Guests: ${guests.join(', ')}` : null,
      booking.notes ? `Notes: ${booking.notes}` : null,
      manageLink ? `\nReschedule or cancel: ${manageLink}` : null
    ].filter(Boolean).join('\n'),
    start: { dateTime: start.toISOString(), timeZone: TIMEZONE },
    end: { dateTime: end.toISOString(), timeZone: TIMEZONE },
    attendees: [{ email: booking.email }, ...guests.map(guest => ({ email: guest }))],
    extendedProperties: { private: { schoolId: booking.schoolId || '', meetingType: booking.meetingType } }
  };
  if (booking.meetingType === 'google-meet') {
    event.conferenceData = { createRequest: { requestId: booking.id, conferenceSolutionKey: { type: 'hangoutsMeet' } } };
  } else {
    event.location = booking.location;
  }
  return event;
}

// Put a new booking on the tutor's Google Calendar, recording the event on it.
// Returns false if Google refused. The booking is kept either way: turning the
// student away over it helps nobody, and the tutor is told to add it by hand.
async function addToCalendar(booking, start, end) {
  const calendar = getCalendar();
  if (!calendar) return true;
  booking.calendarId = loadCalendarConfig().bookingCalendar || 'primary';
  try {
    const { data } = await calendar.events.insert({
      calendarId: booking.calendarId,
      resource: buildBookingEvent(booking, start, end),
      conferenceDataVersion: booking.meetingType === 'google-meet' ? 1 : 0,
      sendUpdates: 'all'
    });
    booking.calendarEventId = data.id;
    booking.meetLink = data.hangoutLink || null;
    return true;
  } catch (error) {
    console.error(`[calendar] could not add booking ${booking.id}:`, error.message);
    return false;
  }
}

// Shared by the public booking form and the admin panel. `options.bypassNotice`
// skips the minimum-notice floor, and `options.requireCaptcha` is false for the
// admin path, which is already behind authentication.
async function handleCreateBooking(req, res, options = {}) {
  const { bypassNotice = false, requireCaptcha = true, createdBy = 'public' } = options;
  try {
    const { time, meetingType, location, schoolId, name, email, phone, notes, timezone, captchaToken, smsConsent } = req.body;
    const validationError = validateBookingInput(req.body);
    if (validationError) return res.status(400).json({ error: validationError });

    // Runs after the email check above, since the student's own address is what
    // a duplicate guest entry is measured against.
    const { emails: guestEmails, error: guestError } = normalizeGuestEmails(req.body.guests, email);
    if (guestError) return res.status(400).json({ error: guestError });

    if (requireCaptcha) {
      // Gate the public endpoint behind CAPTCHA when configured. This is a
      // no-op (always passes) when no CAPTCHA provider is set up.
      const captchaOk = await verifyCaptcha(captchaToken, req.ip);
      if (!captchaOk) return res.status(400).json({ error: 'CAPTCHA verification failed. Please try again.' });
    }

    // Resolve the meeting type and location against stored config. This rejects
    // unknown and disabled meeting types, rejects unknown schools, and decides
    // the session length server-side instead of trusting the request body.
    const { config, error: configError } = resolveBookingConfig(meetingType, schoolId);
    if (configError) return res.status(400).json({ error: configError });

    const startDateTime = new Date(time);
    if (startDateTime.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'That time is in the past. Please pick another.' });
    }

    const duration = config.sessionDuration;
    const slotEnd = new Date(startDateTime.getTime() + duration * 60 * 1000);
    // Derive the calendar day from the instant in the business timezone. The
    // client's own date string is formatted in the visitor's timezone and can
    // be a day off for anyone booking from a different one.
    const bookingDate = startDateTime.toLocaleDateString('en-CA', { timeZone: TIMEZONE });

    const booking = {
      // Not Date.now(): two bookings landing in the same millisecond collide on
      // the primary key, and the loser gets a 500 instead of a booking.
      id: crypto.randomUUID(),
      date: bookingDate,
      time: startDateTime.toISOString(),
      meetingType, location, schoolId, name, email, phone, notes,
      guestEmails,
      sessionDuration: duration,
      // An unknown timezone falls back to the tutor's rather than being refused:
      // a new phone can know a zone name this server does not yet.
      timezone: isValidTimezone(timezone) ? timezone : null,
      // Coerced, never stored as whatever truthy value arrived on the wire.
      smsConsent: Boolean(smsConsent),
      status: 'confirmed',
      manageToken: crypto.randomBytes(16).toString('hex'),
      createdAt: new Date().toISOString()
    };
    // Suppress reminders that would otherwise fire immediately for a booking
    // made inside the reminder window. Marking against the configured lead
    // times, not a fixed 24h/1h, keeps a short-notice booking from triggering a
    // "your session is in 2 days" email the moment it is made.
    const reminders = loadReminderConfig();
    const msUntil = new Date(booking.time).getTime() - Date.now();
    booking.reminderFirstSent = msUntil <= reminders.firstMinutes * 60 * 1000;
    booking.reminderSecondSent = msUntil <= reminders.secondMinutes * 60 * 1000;
    // The text rides the second lead time, so it needs the same suppression:
    // without it a booking made half an hour out is told "your session is in
    // 1 hour" moments after booking — and, with confirmations on, twice.
    booking.smsSecondSent = booking.reminderSecondSent;

    // The client only ever offers real, conflict-free slots, but the public
    // endpoint must not trust that, and the slot may have gone since. Checked and
    // saved under the lock so nobody else can take it in between.
    const saved = await withBookingLock(async () => {
      if (!await isSlotAvailable(config, booking.time, {}, bypassNotice)) return null;
      const calendarFailed = !await addToCalendar(booking, startDateTime, slotEnd);
      addBookingToDisk(booking);
      return { calendarFailed };
    });
    if (!saved) {
      return res.status(409).json({ error: 'That time is no longer available. Please pick another.' });
    }

    sendConfirmation(booking);
    // Fire-and-forget, like the email above: sendSms never throws, so Twilio
    // being down cannot turn a successful booking into a 500.
    if (loadSmsChannels().confirmation) {
      sendBookingConfirmationSms(booking, businessName());
    }
    // Tell the tutor too — otherwise a booking is only visible in the calendar
    // invite, and a same-day one suppresses both reminder emails.
    notifyAdminOfBooking(booking, { createdBy, calendarFailed: saved.calendarFailed });
    // The calendar id is usually the tutor's own email address, so it stays here.
    const { calendarId, ...visible } = booking;
    res.status(201).json({ success: true, booking: visible, calendarFailed: saved.calendarFailed });
  } catch (error) {
    sendFailure(res, error, 'Failed to create booking');
  }
}

// Public booking form: CAPTCHA enforced, minimum notice applies.
export const createBooking = (req, res) => handleCreateBooking(req, res);

// Admin panel: already authenticated, and the tutor booking someone in is not
// the ambush the notice rule exists to prevent.
export const createBookingAsAdmin = (req, res) =>
  handleCreateBooking(req, res, { bypassNotice: true, requireCaptcha: false, createdBy: 'admin' });

export const getBookings = (req, res) => {
  // guest_emails is stored as JSON; hand the admin panel a real array so it
  // never has to know the storage format.
  res.json({
    bookings: loadBookings().map(b => ({ ...b, guestEmails: parseGuestEmails(b.guest_emails) }))
  });
};

/* ── Cancel & reschedule ──────────────────────────────────────────────────── */

// Resolve the availability rules (weekly blocks + date overrides) that govern a
// given booking, based on its meeting type / school. Used both to show the times
// it could move to and to validate the one picked.
function getRescheduleConfig(booking) {
  const sessionDuration = booking.session_duration || 60;
  const mt = loadMeetingTypes().find(t => t.id === booking.meeting_type);
  const minimumNoticeMinutes = mt?.minimumNoticeMinutes ?? null;
  const availableDates = mt?.availableDates || null;
  const unavailableDates = mt?.unavailableDates || null;

  if (mt && !mt.requiresSchool) {
    return {
      schoolId: '',
      sessionDuration,
      weeklyAvailability: mt.availability || {},
      availableDates,
      unavailableDates,
      minimumNoticeMinutes
    };
  }

  if (booking.school_id && booking.school_id !== CUSTOM_LOCATION_ID) {
    const school = loadSchools().find(s => s.id === booking.school_id);
    return {
      schoolId: booking.school_id,
      sessionDuration,
      weeklyAvailability: school?.availability || {},
      availableDates,
      unavailableDates,
      minimumNoticeMinutes
    };
  }

  // "Other location" booking — no stored schedule, use the shared default.
  return {
    schoolId: booking.school_id || CUSTOM_DRIVE_TIME_ID,
    sessionDuration,
    weeklyAvailability: CUSTOM_LOCATION_AVAILABILITY,
    availableDates,
    unavailableDates,
    minimumNoticeMinutes
  };
}

// What to leave out of the conflict check when moving a booking: itself.
function ownEvent(booking) {
  return { bookingId: booking.id, eventId: booking.calendar_event_id || null };
}

async function deleteCalendarEvent(booking) {
  if (!booking.calendar_event_id) return;
  const calendar = getCalendar();
  if (!calendar) return;
  try {
    await calendar.events.delete({
      calendarId: bookingCalendarId(booking),
      eventId: booking.calendar_event_id,
      sendUpdates: 'all'
    });
  } catch (error) {
    // Often it was already removed in Google Calendar. Cancel here regardless.
    console.error(`[calendar] could not remove the event for booking ${booking.id}:`, error.message);
  }
}

// Move a booking's calendar event. Throws if Google refuses, because the event
// would still be at the old time and the sync would then move the booking back.
async function moveCalendarEvent(booking, start) {
  if (!booking.calendar_event_id) return;
  const calendar = getCalendar();
  if (!calendar) return;
  const end = new Date(start.getTime() + (booking.session_duration || 60) * 60 * 1000);
  try {
    await calendar.events.patch({
      calendarId: bookingCalendarId(booking),
      eventId: booking.calendar_event_id,
      resource: {
        start: { dateTime: start.toISOString(), timeZone: TIMEZONE },
        end: { dateTime: end.toISOString(), timeZone: TIMEZONE }
      },
      sendUpdates: 'all'
    });
  } catch (error) {
    console.error(`[calendar] could not move the event for booking ${booking.id}:`, error.message);
    // The event is not in this account's calendar at all, so there is nothing to
    // move and nothing for the sync to move back.
    if ([404, 410].includes(googleErrorCode(error))) return;
    throw new CalendarUnavailableError('The calendar couldn\u2019t be updated, so the session has not been moved. Please try again in a few minutes.');
  }
}

// A minimal, client-safe view of a booking for the public manage page.
function toPublicBooking(b) {
  return {
    id: b.id,
    date: b.date,
    time: b.time,
    meetingType: b.meeting_type,
    location: b.location,
    name: b.name,
    guests: parseGuestEmails(b.guest_emails),
    sessionDuration: b.session_duration,
    status: b.status,
    meetLink: b.meet_link,
    manageToken: b.manage_token,
    timezone: b.client_timezone
  };
}

// The business name every text is signed with.
const businessName = () => dbService.getSettings(ADMIN_ID)?.business_name || '';

async function performCancel(booking) {
  await deleteCalendarEvent(booking);
  dbService.updateBookingStatus(booking.user_id, booking.id, 'cancelled');
  sendCancellation(booking);
  // Fire-and-forget beside the email. Both the admin and the student's own
  // manage page reach this, so cancelling from either end tells the student.
  if (loadSmsChannels().changes) sendBookingCancellationSms(booking, businessName());
}

async function performReschedule(booking, time, bypassNotice = false) {
  const start = new Date(time);
  if (typeof time !== 'string' || isNaN(start.getTime())) return { error: 'Invalid time', code: 400 };

  // Under the lock for the same reason as a new booking: nobody else may take the
  // slot between the check and the save.
  const moved = await withBookingLock(async () => {
    if (!await isSlotAvailable(getRescheduleConfig(booking), start.toISOString(), ownEvent(booking), bypassNotice)) return false;
    await moveCalendarEvent(booking, start);
    dbService.updateBookingSchedule(booking.user_id, booking.id, {
      date: start.toLocaleDateString('en-CA', { timeZone: TIMEZONE }),
      time: start.toISOString()
    });
    return true;
  });
  if (!moved) return { error: 'That time is no longer available. Please pick another.', code: 409 };

  // updateBookingSchedule clears sms_second_sent so the new time gets its own
  // reminder. If the new time is already inside the reminder window, though,
  // re-mark it: otherwise moving a session to start within the hour sends a
  // "rescheduled" text and a "your session is in 1 hour" text back to back.
  const reminders = loadReminderConfig();
  if (start.getTime() - Date.now() <= reminders.secondMinutes * 60 * 1000) {
    dbService.markReminderSent(booking.id, 'sms');
  }

  const updated = dbService.getBookingById(booking.user_id, booking.id);
  sendReschedule(updated);
  if (loadSmsChannels().changes) sendBookingRescheduleSms(updated, businessName());
  return { booking: updated };
}

// Admin: fetch a single booking, plus what the slot picker sends to move it.
export const getBooking = (req, res) => {
  const booking = dbService.getBookingById(ADMIN_ID, req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  res.json({ booking, reschedule: { bookingId: booking.id } });
};

// Admin: cancel a booking by id.
export const cancelBooking = async (req, res) => {
  try {
    const booking = dbService.getBookingById(ADMIN_ID, req.params.id);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    await performCancel(booking);
    res.json({ success: true });
  } catch (error) {
    sendFailure(res, error, 'Failed to cancel booking');
  }
};

// Admin: reschedule a booking by id.
export const rescheduleBooking = async (req, res) => {
  try {
    const booking = dbService.getBookingById(ADMIN_ID, req.params.id);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.status === 'cancelled') return res.status(400).json({ error: 'Cannot reschedule a cancelled booking' });
    const result = await performReschedule(booking, req.body.time, true);
    if (result.error) return res.status(result.code || 400).json({ error: result.error });
    res.json({ success: true, booking: result.booking });
  } catch (error) {
    sendFailure(res, error, 'Failed to reschedule booking');
  }
};

// Once a session has started, its record is history: the student can no longer
// move or cancel it. The tutor still can, from the admin panel.
const hasStarted = booking => new Date(booking.time).getTime() <= Date.now();

// Public (token-scoped): fetch a booking, plus what the slot picker sends to
// move it.
export const getManagedBooking = (req, res) => {
  const booking = dbService.getBookingByToken(req.params.token);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  res.json({ booking: toPublicBooking(booking), reschedule: { manageToken: booking.manage_token } });
};

// Public (token-scoped): cancel a booking.
export const cancelManagedBooking = async (req, res) => {
  try {
    const booking = dbService.getBookingByToken(req.params.token);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.status !== 'cancelled') {
      if (hasStarted(booking)) return res.status(400).json({ error: 'This session has already taken place.' });
      await performCancel(booking);
    }
    res.json({ success: true });
  } catch (error) {
    sendFailure(res, error, 'Failed to cancel booking');
  }
};

// Public (token-scoped): reschedule a booking.
export const rescheduleManagedBooking = async (req, res) => {
  try {
    const booking = dbService.getBookingByToken(req.params.token);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.status === 'cancelled') return res.status(400).json({ error: 'Cannot reschedule a cancelled booking' });
    if (hasStarted(booking)) return res.status(400).json({ error: 'This session has already taken place.' });
    const result = await performReschedule(booking, req.body.time);
    if (result.error) return res.status(result.code || 400).json({ error: result.error });
    res.json({ success: true, booking: toPublicBooking(result.booking) });
  } catch (error) {
    sendFailure(res, error, 'Failed to reschedule booking');
  }
};
