// Durations as the popup shows and reads them, the same rules as the desktop
// app's src/duration.ts (board #267). Pure functions, unit-tested.

/**
 * Clock-style "h:mm" — entry rows and the day total.
 *
 * A running clock shows the whole minutes that have passed, never the nearest
 * one: the server, the web app and the desktop app do the same, so the same
 * timer reads the same everywhere. A correction is negative and keeps its
 * sign ("−0:30"), as in the web app, so a day's rows add up to its total.
 */
export function formatMinutes(minutes: number): string {
    // Down to the whole minute on both sides of zero, so a correction of −30
    // and a clock 30 seconds old read "−0:30" and "0:00" and total "−0:30".
    const whole = Math.floor(minutes);
    const m = Math.abs(whole);
    return `${whole < 0 ? '\u2212' : ''}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

// A number of hours: "1", "1.5", "1,5", ".5".
const HOURS = String.raw`(\d+(?:[.,]\d*)?|[.,]\d+)`;
const HOUR_UNIT = String.raw`h(?:ours?|rs?)?`;
const MINUTE_UNIT = String.raw`m(?:in(?:ute)?s?)?`;

const CLOCK = /^(\d*):(\d{0,2})$/;
const HOURS_AND_MINUTES = new RegExp(String.raw`^${HOURS}\s*${HOUR_UNIT}(?:\s*(\d+)\s*(?:${MINUTE_UNIT})?)?$`);
const MINUTES_ONLY = new RegExp(String.raw`^(\d+)\s*${MINUTE_UNIT}$`);
const BARE_HOURS = new RegExp(`^${HOURS}$`);

const hoursToMinutes = (h: string) => Math.round(parseFloat(h.replace(',', '.')) * 60);

/**
 * What a person types in a duration field -> minutes, or null if it is not
 * a duration. Accepts:
 *
 *   clock          "1:30", ":30" (30m), "2:" (2h)
 *   units          "1h", "1h30", "1h3" (1:03), "1h 30m", "1.5h", "2 hrs 5 mins"
 *   minutes        "30m", "30 min", "45 minutes"
 *   bare number    "2", "1.5", "1,5", ".5" — hours, as always
 *
 * Keep in step with the desktop app's src/duration.ts and the web app's
 * resources/js/lib/format.ts.
 */
export function parseDuration(input: string): number | null {
    const s = input.trim().toLowerCase();
    if (!s) return null;

    let m = s.match(CLOCK);
    if (m) return m[1] || m[2] ? Number(m[1] || 0) * 60 + Number(m[2] || 0) : null;

    m = s.match(HOURS_AND_MINUTES);
    if (m) return hoursToMinutes(m[1]) + Number(m[2] || 0);

    m = s.match(MINUTES_ONLY);
    if (m) return Number(m[1]);

    m = s.match(BARE_HOURS);
    if (m) return hoursToMinutes(m[1]);

    return null;
}

/**
 * An entry's minutes as of `now`: the banked total, plus what a running timer
 * has added since it started. `now` is the server's clock (see State.skewMs).
 */
export function elapsedMinutes(entry: { minutes: number; timer_started_at: string | null }, now: number): number {
    if (!entry.timer_started_at) return entry.minutes;
    return entry.minutes + Math.max(0, (now - new Date(entry.timer_started_at).getTime()) / 60000);
}

export interface DurationUnits {
    hour: string;
    minute: string;
    day: string;
    week: string;
}

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/**
 * Totals at two units of precision, stepping up as they grow so a long
 * absence or an uninvoiced pile never reads "500h 9m": "4h 5m", "2d 3h",
 * "1w 2d". Days are calendar days and weeks seven of them. The unit labels
 * come from the locale.
 */
export function formatDurationHuman(minutes: number, units: DurationUnits): string {
    // Whole minutes passed, as formatMinutes: 4 h 59 min 40 s is "4h 59m", not "5h".
    const total = Math.max(0, Math.floor(minutes));
    const pair = (big: number, bigUnit: string, small: number, smallUnit: string) => (small > 0 ? `${big}${bigUnit} ${small}${smallUnit}` : `${big}${bigUnit}`);

    if (total >= WEEK) return pair(Math.floor(total / WEEK), units.week, Math.floor((total % WEEK) / DAY), units.day);
    if (total >= DAY) return pair(Math.floor(total / DAY), units.day, Math.floor((total % DAY) / HOUR), units.hour);
    if (total >= HOUR) return pair(Math.floor(total / HOUR), units.hour, total % HOUR, units.minute);
    return `${total}${units.minute}`;
}

/**
 * A length of time in the idle question: "44m", "2h", "63h 20m". Hours are
 * never folded into days there, because the question is about removing exactly
 * this much. The web app words it the same way.
 */
export function formatSpan(minutes: number, units: DurationUnits): string {
    const total = Math.max(0, Math.round(minutes));
    const hours = Math.floor(total / 60);
    const rest = total % 60;
    return [hours && `${hours}${units.hour}`, (rest || !hours) && `${rest}${units.minute}`].filter(Boolean).join(' ');
}
