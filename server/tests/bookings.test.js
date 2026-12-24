/*
 * The booking endpoints end to end: real routes and database, with an in-memory
 * stand-in for Google Calendar that can be told to fail.
 */
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert';
import express from 'express';
import jwt from 'jsonwebtoken';

process.env.TIMEZONE = 'UTC';
process.env.GOOGLE_CLIENT_ID = 'test-client';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';

const { default: db } = await import('../db/database.js');
const { setCalendar } = await import('../services/googleClient.js');
const { runCalendarSync } = await import('../services/calendarSync.js');
const { saveCalendarConfig } = await import('../calendarStorage.js');
const { loadMeetingTypes, saveMeetingTypes, getDefaultMeetingTypes } = await import('../meetingTypesStorage.js');
const { saveSchools } = await import('../schoolsStorage.js');
const { formatTime } = await import('../services/emailService.js');
const { default: bookingRoutes } = await import('../routes/bookingRoutes.js');
const { default: authRoutes } = await import('../routes/authRoutes.js');

const app = express();
// A different address per request, so the rate limits stay out of the way.
let requests = 0;
app.set('trust proxy', true);
app.use((req, res, next) => { req.headers['x-forwarded-for'] = `10.0.${requests >> 8}.${requests++ & 255}`; next(); });
app.use(express.json());
app.use('/api', bookingRoutes);
app.use('/auth', authRoutes);
const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
after(() => server.close());

const admin = { Authorization: `Bearer ${jwt.sign({ admin: true }, process.env.JWT_SECRET)}` };
async function call(method, path, body, headers = {}) {
  const res = await fetch(`http://localhost:${server.address().port}${path}`, {
    method, redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const googleError = code => Object.assign(new Error(`Google said ${code}`), { code });

// Every call takes a moment, like the real thing, so that requests overlap.
function fakeGoogle() {
  const calendars = { primary: new Map(), work: new Map() };
  const fail = {};
  let nextId = 1;
  const answer = fn => async args => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return { data: fn(args) };
  };
  const find = ({ calendarId, eventId }) => {
    const event = calendars[calendarId]?.get(eventId);
    if (!event) throw googleError(404);
    return event;
  };
  const guard = (name, fn) => answer(args => { if (fail[name]) throw googleError(fail[name]); return fn(args); });
  return {
    calendars, fail,
    events: {
      list: guard('list', ({ calendarId, pageToken }) => {
        if (!calendars[calendarId]) throw googleError(404);
        // One event per page, so a caller that ignores nextPageToken misses some.
        const items = [...calendars[calendarId].values()];
        const page = Number(pageToken || 0);
        return { items: items.slice(page, page + 1), nextPageToken: page + 1 < items.length ? String(page + 1) : undefined };
      }),
      get: guard('get', find),
      insert: guard('insert', ({ calendarId, resource }) => {
        const event = { id: `event-${nextId++}`, status: 'confirmed', ...resource };
        calendars[calendarId].set(event.id, event);
        return event;
      }),
      patch: guard('patch', args => Object.assign(find(args), args.resource)),
      delete: guard('delete', args => { find(args).status = 'cancelled'; })
    }
  };
}

// A Wednesday at least a week away: inside every weekday schedule and the
// booking window.
const wednesday = new Date(Date.now() + 7 * 86400000);
while (wednesday.getUTCDay() !== 3) wednesday.setUTCDate(wednesday.getUTCDate() + 1);
const DAY = wednesday.toISOString().slice(0, 10);
const at = time => `${DAY}T${time}:00.000Z`;

const book = (time, over = {}) => call('POST', '/api/bookings', {
  name: 'Avery Chen', email: 'avery@example.com', meetingType: 'google-meet', location: 'Google Meet', time: at(time), ...over
});
const stored = id => db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
const timesOf = res => res.body.slots.map(s => s.time.slice(11, 16));
const openTimes = async (over = {}) => timesOf(await call('POST', '/api/availability', { date: DAY, meetingType: 'google-meet', ...over }));

let google;
beforeEach(() => {
  db.exec('DELETE FROM bookings; DELETE FROM calendar_config; DELETE FROM meeting_types; DELETE FROM schools;');
  google = fakeGoogle();
  setCalendar(google);
});

test('only one of several simultaneous requests gets a slot', async () => {
  const results = await Promise.all([book('10:00'), book('10:00'), book('10:30')]);
  assert.deepStrictEqual(results.map(r => r.status).sort(), [201, 409, 409]);
  assert.strictEqual(db.prepare('SELECT count(*) AS n FROM bookings').get().n, 1);
  assert.strictEqual(google.calendars.primary.size, 1);
});

test('a reschedule and a new booking cannot both take the same slot', async () => {
  const { manageToken } = (await book('10:00')).body.booking;
  const [moved, booked] = await Promise.all([
    call('POST', `/api/manage/${manageToken}/reschedule`, { time: at('14:00') }), book('14:00')
  ]);
  assert.ok((moved.status === 200) !== (booked.status === 201), 'exactly one succeeds');
});

test('an unknown timezone neither fails the booking nor breaks the emails', async () => {
  const unhandled = [];
  const record = err => unhandled.push(err);
  process.on('unhandledRejection', record);
  try {
    const res = await book('10:00', { timezone: 'Foo/Bar' });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(stored(res.body.booking.id).client_timezone, null);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepStrictEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
  assert.strictEqual(stored((await book('12:00', { timezone: 'Asia/Tokyo' })).body.booking.id).client_timezone, 'Asia/Tokyo');
});

test('a bad timezone already saved on a booking falls back to the default', () => {
  assert.strictEqual(formatTime(at('10:00'), 'Foo/Bar'), formatTime(at('10:00'), null));
});

test('fields that are not text are refused before anything is created', async () => {
  assert.strictEqual((await book('10:00', { name: { a: 1 } })).status, 400);
  assert.strictEqual((await book('10:00', { location: ['x'] })).status, 400);
  assert.strictEqual(google.calendars.primary.size, 0);
});

test('only the admin can start connecting a Google account', async () => {
  assert.strictEqual((await call('GET', '/auth/google')).status, 404);
  assert.strictEqual((await call('POST', '/auth/google')).status, 401);
  const res = await call('POST', '/auth/google', {}, admin);
  assert.strictEqual(res.status, 200);
  assert.match(res.body.url, /^https:\/\/accounts\.google\.com\/.*state=/);
});

test('changing the booking calendar leaves existing bookings alone', async () => {
  const { id, manageToken } = (await book('10:00')).body.booking;
  saveCalendarConfig({ checkCalendars: ['primary'], bookingCalendar: 'work' });

  assert.strictEqual((await runCalendarSync()).cancelled, 0);
  assert.strictEqual(stored(id).status, 'confirmed');

  // Moving and cancelling still reach the event where it is.
  assert.strictEqual((await call('POST', `/api/manage/${manageToken}/reschedule`, { time: at('14:00') })).status, 200);
  const [event] = google.calendars.primary.values();
  assert.strictEqual(event.start.dateTime, at('14:00'));
  await call('POST', `/api/manage/${manageToken}/cancel`);
  assert.strictEqual(event.status, 'cancelled');
});

test('connecting a different Google account does not cancel bookings, but deleting an event does', async () => {
  const { id } = (await book('10:00')).body.booking;
  const original = google;
  setCalendar(fakeGoogle());
  await runCalendarSync();
  assert.strictEqual(stored(id).status, 'confirmed');

  setCalendar(original);
  original.calendars.primary.get(stored(id).calendar_event_id).status = 'cancelled';
  await runCalendarSync();
  assert.strictEqual(stored(id).status, 'cancelled');
});

test('a reschedule Google refuses is reported, not undone later', async () => {
  const { id, manageToken } = (await book('10:00')).body.booking;
  google.fail.patch = 503;
  const res = await call('POST', `/api/manage/${manageToken}/reschedule`, { time: at('14:00') });
  assert.strictEqual(res.status, 503);
  assert.match(res.body.error, /has not been moved/);
  assert.strictEqual(stored(id).time, at('10:00'));

  google.fail.patch = null;
  assert.strictEqual((await call('POST', `/api/manage/${manageToken}/reschedule`, { time: at('14:00') })).status, 200);
  await runCalendarSync();
  assert.strictEqual(stored(id).time, at('14:00'));
});

test('a reschedule time is stored in the standard format or refused', async () => {
  const { id, manageToken } = (await book('10:00')).body.booking;
  const move = time => call('POST', `/api/manage/${manageToken}/reschedule`, { time });
  assert.strictEqual((await move(new Date(at('14:00')).getTime())).status, 400);
  assert.strictEqual((await move(`${DAY}T09:00:00-05:00`)).status, 200);
  assert.strictEqual(stored(id).time, at('14:00'));
});

test('a session that has started can only be changed by the tutor', async () => {
  const { id, manageToken } = (await book('10:00')).body.booking;
  db.prepare('UPDATE bookings SET time = ? WHERE id = ?').run('2026-01-07T10:00:00.000Z', id);
  assert.strictEqual((await call('POST', `/api/manage/${manageToken}/reschedule`, { time: at('14:00') })).status, 400);
  assert.strictEqual((await call('POST', `/api/manage/${manageToken}/cancel`)).status, 400);
  assert.strictEqual(stored(id).status, 'confirmed');
  assert.strictEqual((await call('PATCH', `/api/bookings/${id}`, { time: at('14:00') }, admin)).status, 200);
});

test('an unreadable calendar offers no times instead of every time', async () => {
  google.fail.list = 401;
  const now = new Date();
  for (const [path, body] of [
    ['/api/availability', { date: DAY }],
    ['/api/availability/days', { year: now.getFullYear(), month: now.getMonth() }]
  ]) {
    const res = await call('POST', path, { ...body, meetingType: 'google-meet' });
    assert.strictEqual(res.status, 503);
    assert.match(res.body.error, /try again/);
  }
  assert.strictEqual((await book('10:00')).status, 503);
});

test('a calendar that no longer exists does not close the booking page', async () => {
  saveCalendarConfig({ checkCalendars: ['primary', 'deleted'], bookingCalendar: 'primary' });
  assert.ok((await openTimes()).includes('10:00'));
});

test('every page of calendar events counts as busy', async () => {
  for (const [id, hour] of [['a', '09'], ['b', '11'], ['c', '15']]) {
    google.calendars.primary.set(id, { id, start: { dateTime: at(`${hour}:00`) }, end: { dateTime: at(`${hour}:59`) } });
  }
  const times = await openTimes();
  assert.ok(times.includes('12:00'));
  assert.ok(!times.includes('15:00'));
});

test('a booking survives Google refusing the event, and says so', async () => {
  google.fail.insert = 403;
  const res = await book('10:00');
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.body.calendarFailed, true);
  assert.strictEqual(res.body.booking.calendarId, undefined, 'the tutor\'s calendar id stays private');
  const row = stored(res.body.booking.id);
  assert.strictEqual(row.calendar_id, 'primary');
  assert.strictEqual(row.calendar_event_id, null);
  assert.strictEqual((await book('10:00')).status, 409, 'the slot is still taken');
});

test('open times follow the stored hours, whatever the page asks for', async () => {
  const times = await openTimes({
    sessionDuration: 5, availabilityBlocks: [{ start: '00:00', end: '23:59' }], availableDates: [DAY], unavailableDates: null
  });
  assert.strictEqual(times[0], '09:00');
  assert.strictEqual(times.at(-1), '16:00', 'the last 60-minute session before 17:00');
  assert.strictEqual((await call('POST', '/api/availability', { date: DAY })).status, 400);
});

test('dates blocked on the school meeting type apply to every school', async () => {
  saveSchools([{ id: 'lincoln', name: 'Lincoln', address: '1 Main St', availability: { 3: [{ start: '09:00', end: '12:00' }] }, sessionDuration: 60 }]);
  const visit = { meetingType: 'physical', schoolId: 'lincoln' };
  assert.ok((await openTimes(visit)).includes('09:00'));
  saveMeetingTypes(getDefaultMeetingTypes().map(t => (t.id === 'physical' ? { ...t, unavailableDates: [DAY] } : t)));
  assert.strictEqual(loadMeetingTypes().find(t => t.id === 'physical').unavailableDates.length, 1);
  assert.deepStrictEqual(await openTimes(visit), []);
  assert.strictEqual((await book('09:00', visit)).status, 409);
});

test('a booking does not block itself from moving to an overlapping time', async () => {
  const { id, manageToken } = (await book('10:00')).body.booking;
  assert.ok(!(await openTimes()).includes('10:30'));
  assert.ok((await openTimes({ meetingType: undefined, manageToken })).includes('10:30'));
  const asAdmin = await call('POST', '/api/admin/availability', { date: DAY, bookingId: id }, admin);
  assert.ok(timesOf(asAdmin).includes('10:30'));
  assert.strictEqual((await call('POST', '/api/availability', { date: DAY, bookingId: id })).status, 400, 'ids are for the admin only');
});
