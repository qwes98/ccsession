/**
 * Duration and timestamp formatting.
 *
 * All rendering is in UTC. Local-time formatting would make identical input produce different
 * output on different machines, which would break the determinism this tool promises.
 */

/** Rendered in place of a timestamp or duration the transcript did not record. */
export const UNKNOWN_TIME = 'unknown';

/** Strict enough to reject values `Date.parse` would otherwise accept and reinterpret. */
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Parse an ISO-8601 timestamp, returning epoch milliseconds.
 *
 * Returns `undefined` for anything that is not a well-formed ISO timestamp, including values
 * `Date.parse` would silently normalize (for example `2025-02-29`).
 */
export function parseTimestamp(iso: string | undefined): number | undefined {
  if (!iso || !ISO_PATTERN.test(iso)) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  // Reject dates the parser rolled over, e.g. February 29 in a non-leap year.
  const [datePart] = iso.split(/[T ]/);
  if (datePart) {
    const d = new Date(ms);
    const rebuilt = `${String(d.getUTCFullYear()).padStart(4, '0')}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(iso);
    if (hasZone && /Z$/.test(iso) && rebuilt !== datePart) return undefined;
  }
  return ms;
}

/** Seconds between two ISO-8601 timestamps, or `undefined` when the interval is unusable. */
export function durationSecondsBetween(start?: string, end?: string): number | undefined {
  const a = parseTimestamp(start);
  const b = parseTimestamp(end);
  if (a === undefined || b === undefined) return undefined;
  if (b < a) return undefined;
  return Math.round((b - a) / 1000);
}

/** Render a duration as `45s`, `32m`, or `1h 14m`. */
export function formatDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return UNKNOWN_TIME;
  const whole = Math.floor(seconds);
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`;
}

/** Render an ISO-8601 timestamp as `YYYY-MM-DD HH:MM` in UTC. */
export function formatTimestamp(iso?: string): string {
  const ms = parseTimestamp(iso);
  if (ms === undefined) return UNKNOWN_TIME;
  const d = new Date(ms);
  return `${year(d)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** Render the clock portion, `HH:MM:SS`, of an ISO-8601 timestamp in UTC. */
export function formatClock(iso?: string): string {
  const ms = parseTimestamp(iso);
  if (ms === undefined) return UNKNOWN_TIME;
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** Render a `Date` from filesystem metadata as `YYYY-MM-DD HH:MM` in UTC. */
export function formatDate(date?: Date): string {
  if (!date || Number.isNaN(date.getTime())) return UNKNOWN_TIME;
  return `${year(date)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function year(d: Date): string {
  return String(d.getUTCFullYear()).padStart(4, '0');
}
