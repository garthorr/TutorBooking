/*
 * Runs booking changes one at a time.
 *
 * Making a booking is "check the slot is free, then save it", with slow calls
 * to Google in between. Two requests for the same slot could both pass the
 * check before either had saved, and both were booked. Queueing the whole
 * check-and-save means the second request sees the first one's booking.
 *
 * The queue lives in memory, which is enough because the app runs as a single
 * server process on a single SQLite file.
 */
let last = Promise.resolve();

export function withBookingLock(task) {
  const result = last.then(task);
  // A failed booking must not block the ones queued behind it.
  last = result.catch(() => {});
  return result;
}
