// Sentinel the client sends, and Google events store, for the "Other location"
// tile.
export const CUSTOM_LOCATION_ID = '__CUSTOM__';

/*
 * Weekly availability for "Other location" bookings.
 *
 * Unlike schools and meeting types, a custom location has no stored schedule, so
 * this one is used both to list open times and to check the one booked.
 */
export const CUSTOM_LOCATION_AVAILABILITY = {
  1: [{ start: '09:00', end: '17:00' }],
  2: [{ start: '09:00', end: '17:00' }],
  3: [{ start: '09:00', end: '17:00' }],
  4: [{ start: '09:00', end: '17:00' }],
  5: [{ start: '09:00', end: '17:00' }]
};
