// All scheduling rules are written in IST, no matter where the server runs.
// India has no daylight saving, so IST is always UTC+05:30. We do the maths on
// plain UTC milliseconds and never rely on the server's TZ setting.

export const IST_OFFSET_MS = 330 * 60 * 1000;
export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// "20:00" -> 1200 (minutes after midnight)
export function parseHHMM(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  if (!m) throw new Error(`Bad time "${text}", expected HH:MM`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`Bad time "${text}"`);
  return h * 60 + min;
}

// Minutes after IST midnight for a moment in time.
export function istMinuteOfDay(ms) {
  return Math.floor(((ms + IST_OFFSET_MS) % DAY) / MINUTE);
}

// UTC milliseconds of IST midnight on the IST day that contains `ms`.
export function istMidnight(ms) {
  return Math.floor((ms + IST_OFFSET_MS) / DAY) * DAY - IST_OFFSET_MS;
}

// "2026-12-15T17:30" (a time typed in IST) -> UTC milliseconds, or null.
export function parseIstLocal(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(String(text).trim());
  if (!m) return null;
  const [, y, mo, d, h, min] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, min) - IST_OFFSET_MS;
}

// "2026-12-14" for the IST calendar day of `ms`.
export function istDate(ms) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// The UTC moment for the next time the IST clock shows HH:MM (strictly after `ms`).
export function nextIstTime(ms, hhmm) {
  const t = istMidnight(ms) + parseHHMM(hhmm) * MINUTE;
  return t > ms ? t : t + DAY;
}

// Quiet hours are a window like { start: "20:00", end: "08:00" }.
// The window can wrap past midnight (the normal case) or sit inside one day.
export function isQuiet(ms, quiet) {
  const start = parseHHMM(quiet.start);
  const end = parseHHMM(quiet.end);
  if (start === end) return false; // no quiet hours configured
  const m = istMinuteOfDay(ms);
  return start > end ? m >= start || m < end : m >= start && m < end;
}

// If `ms` falls in quiet hours, push it to the moment quiet hours end.
// Nothing is ever skipped: it is only moved later.
export function nextAllowed(ms, quiet) {
  if (!isQuiet(ms, quiet)) return ms;
  let t = istMidnight(ms) + parseHHMM(quiet.end) * MINUTE;
  if (t <= ms) t += DAY; // we are in the evening part, so it is tomorrow morning
  return t;
}

// "Mon 14 Dec, 10:00 PM IST", built by hand so it looks the same on every machine.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function formatIst(ms) {
  if (ms == null) return '';
  const d = new Date(ms + IST_OFFSET_MS); // read the UTC fields of this shifted date as IST
  const h = d.getUTCHours();
  const time = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${time} IST`;
}

// "3h 20m" style durations for "time stuck in stage".
export function formatDuration(ms) {
  if (ms < MINUTE) return 'just now';
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  const m = Math.floor((ms % HOUR) / MINUTE);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}
