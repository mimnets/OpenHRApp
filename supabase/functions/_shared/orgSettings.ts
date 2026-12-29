// Reads settings that an organization writes itself.
//
// settings.value is free text and ADMIN/HR may store anything there, so the scheduled jobs, which
// handle all organizations in one run, must never rely on its shape.
//
// No Deno APIs here, so it can be unit tested (src/test/cronTenantIsolation.test.ts).

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

/** The stored object, or {} when the value is missing or not an object. */
export function readObject(value: unknown): Record<string, unknown> {
  const v = parse(value);
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

/** The stored holidays that have a date. */
export function readHolidays(value: unknown): Array<{ date: string; name: string }> {
  const v = parse(value);
  if (!Array.isArray(v)) return [];
  return v
    .filter((h) => h && typeof h === 'object' && typeof h.date === 'string')
    .map((h) => ({ date: h.date, name: typeof h.name === 'string' ? h.name : 'Holiday' }));
}

/** A valid HH:MM time, or the fallback. */
export function readTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
}

/** A time zone this runtime knows, or UTC. */
export function readTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return 'UTC';
  }
}

/** The stored day names, or the fallback when the value is not a list of texts. */
export function readDays(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((d) => typeof d === 'string') ? value : fallback;
}
