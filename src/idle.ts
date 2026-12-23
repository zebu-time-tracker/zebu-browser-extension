// Idle detection (board #269), now decided by the server (board #333).
//
// The extension used to keep "idle since" to itself in session storage, lost
// when Chrome quit — which is how a night away came back as ten minutes. The
// server now holds it for every device (web app PR 303): each client reports
// activity while a timer runs, and on coming back asks the server what to
// prompt about. What is left here is the decision logic, unit-tested: when a
// tick means "the person just came back", when to report, whether the
// server's answer is worth a prompt, whether an open prompt still stands, and
// what each part of the notification answers.
//
// The server adds up every absence nobody has answered for (web app,
// 2026-12-15). It used to keep only the longest, so a day-long timer came
// back from a night away asking about the previous day's 44-minute lunch.
// This device sends its own threshold with the question, so pauses it would
// never ask about stay out of the total, and sends back the total it showed,
// so a prompt that has since grown stale cannot remove more than it said.

import { toDateString } from './dates';

/** GET /api/timer/idle. */
export interface IdleState {
    entry_id: string | null;
    timer_started_at: string | null;
    last_activity_at: string | null;
    idle_resolved_until: string | null;
    idle_since: string | null;
    idle_until: string | null;
    /** The total of every absence nobody has answered for (or the open stretch when there is none). */
    idle_seconds: number;
    pending: boolean;
    /** How many absences `idle_seconds` adds up; absent on a workspace not upgraded yet. */
    absences?: number;
    /** The workspace takes the answer together with the new entry (`idle` on POST /api/time); absent on one not upgraded yet. */
    entry_takes_idle?: boolean;
    server_time?: string;
}

export type IdleAction = 'keep' | 'discard_keep' | 'discard_stop' | 'discard_new_entry';

/** The stretch an answer covered (POST /api/timer/idle `idle`). */
export interface IdleSpan {
    started_at: string;
    ended_at: string;
    minutes: number;
}

/** An idle prompt on screen: what the answer is about, kept so it survives the worker. */
export interface IdlePrompt {
    id: string;
    entryId: string;
    timerStartedAt: string | null;
    /** The server's `idle_since`, sent back as `idle_started_at`. */
    since: string;
    minutes: number;
    /** The total the prompt shows, sent back so the server can refuse an answer to an outdated prompt. Absent on a prompt stored by an older version. */
    seconds?: number;
    /** The threshold the question was asked with; the answer must cover the same absences. */
    thresholdSeconds?: number;
    /**
     * Where the last absence ended. While the server still counts the person
     * as away, that is when it was asked, since the extension asks as they
     * come back; kept, so a question shown again later does not stretch to now.
     */
    until?: string | null;
    /** Whether the new entry and this answer can be saved in one request. */
    entryTakesIdle?: boolean;
    /** How many absences the total adds up. */
    absences?: number;
    /** The notification was closed or clicked: the question stands, but is not popped up again until its total grows. */
    putAway?: boolean;
}

/** The worker's own record of this machine's input: when it last saw some, and when it last told the server. */
export interface ActivityMarks {
    activeAt?: number;
    sentAt?: number;
}

/** The server takes a report at most once a minute. */
export const REPORT_EVERY_MS = 60_000;

/**
 * Input is checked on the once-a-minute alarm; a longer silence than this
 * between two sightings means the machine was idle, asleep, or Chrome was
 * closed, so the person has just come back.
 */
export const RETURN_GAP_MS = 3 * 60_000;

/**
 * What to do on seeing input: ask the server about the absence first
 * (`check`, always before any report, so the report cannot end the stretch
 * unasked), and whether to report. `returned` is Chrome saying "active" after
 * "idle" or "locked", which is a return however recent the last sighting.
 */
export const onInput = (marks: ActivityMarks, now: number, returned = false): { check: boolean; report: boolean } => ({
    check: returned || marks.activeAt === undefined || now - marks.activeAt > RETURN_GAP_MS,
    report: marks.sentAt === undefined || now - marks.sentAt >= REPORT_EVERY_MS,
});

/** This device's threshold as the server takes it (`threshold_seconds`). */
export const thresholdSeconds = (minutes: number): number => Math.max(60, Math.round(minutes * 60));

/** Whole minutes away, as the prompt words it — an absence is never "0 minutes". */
export const idleMinutes = (seconds: number): number => Math.max(1, Math.round(seconds / 60));

/**
 * The prompt the server's answer calls for, or null. Asked only while a
 * timer runs, with a stretch to ask about, at least as long as this user's
 * own threshold (the server's gap is shorter and the same for everyone).
 */
export const idlePrompt = (state: IdleState, thresholdMinutes: number): IdlePrompt | null => {
    if (!state.entry_id || !state.idle_since) return null;
    if (state.idle_seconds < thresholdSeconds(thresholdMinutes)) return null;
    const since = Date.parse(state.idle_since);
    if (Number.isNaN(since)) return null;
    return {
        id: `zebu-idle-${since}`,
        entryId: state.entry_id,
        timerStartedAt: state.timer_started_at,
        since: state.idle_since,
        minutes: idleMinutes(state.idle_seconds),
        seconds: state.idle_seconds,
        thresholdSeconds: thresholdSeconds(thresholdMinutes),
        until: state.idle_until ?? state.server_time ?? new Date().toISOString(),
        entryTakesIdle: state.entry_takes_idle === true,
        absences: Math.max(1, state.absences ?? 1),
    };
};

/**
 * The two ends of the time away as people read them: "12:40", or "Tue 18:20"
 * when it did not start and end today. A stretch with no end yet ends now.
 */
export const awayEnds = (since: string, until: string | null, locale: string, nowMs = Date.now()): { from: string; to: string } | null => {
    const from = new Date(since);
    const to = until ? new Date(until) : new Date(nowMs);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
    const today = new Date(nowMs).toDateString();
    const near = nowMs - from.getTime() < 6 * 86_400_000;
    const day: Intl.DateTimeFormatOptions | null = from.toDateString() === today && to.toDateString() === today ? null : near ? { weekday: 'short' } : { day: 'numeric', month: 'short' };
    const text = (d: Date) => `${day ? `${d.toLocaleDateString(locale, day)} ` : ''}${d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })}`;
    return { from: text(from), to: text(to) };
};

/**
 * Whether a prompt already on screen should be replaced by a fresh one about
 * the same stretch: only when the total moved by a minute or more (another
 * absence was added). A second or two of drift must not pop it up again.
 */
export const promptOutdated = (open: IdlePrompt, fresh: IdlePrompt): boolean =>
    open.seconds === undefined || fresh.seconds === undefined ? open.minutes !== fresh.minutes : Math.abs(fresh.seconds - open.seconds) >= 60;

const sameInstant = (a: string | null, b: string | null): boolean => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));

/**
 * Whether an open prompt still stands after something changed: not when
 * nothing runs, when another timer runs (or the same entry was restarted),
 * or when the stretch starts elsewhere — someone answered on another device.
 */
export const promptStands = (prompt: IdlePrompt, state: IdleState): boolean =>
    state.entry_id === prompt.entryId && sameInstant(state.timer_started_at, prompt.timerStartedAt) && sameInstant(state.idle_since, prompt.since);

/**
 * The notification's two buttons are the first two answers of the question,
 * in its order: continue timing, or stop, each removing the time. Clicking
 * the notification opens the question with all four. Closing it answers
 * nothing: a night on the clock must not be kept by a stray click.
 */
export const idleActionForButton = (index: number): 'discard_keep' | 'discard_stop' => (index === 1 ? 'discard_stop' : 'discard_keep');

/** Chrome accepts no interval under 15 seconds; the setting is in minutes. */
export const detectionInterval = (minutes: number): number => Math.max(15, Math.round(minutes * 60));

/**
 * "Add X as new entry and stop timer": what the form opens with, and the
 * question it answers. Nothing is sent until the entry is saved, so closing
 * the form leaves the timer and the question as they were.
 */
export interface IdlePrefill {
    date: string;
    minutes: number;
    id: string;
    seconds: number;
    thresholdSeconds?: number;
    /** The entry and the answer go in one request. */
    together?: boolean;
}

/** The timer window's query for that form, and its reading back. */
export const idlePrefillQuery = (ask: Pick<IdlePrompt, 'id' | 'since' | 'minutes' | 'seconds' | 'thresholdSeconds' | 'entryTakesIdle'>): string =>
    new URLSearchParams({
        window: '1',
        date: toDateString(new Date(ask.since)),
        minutes: String(ask.minutes),
        idle: ask.id,
        seconds: String(ask.seconds ?? ask.minutes * 60),
        ...(ask.thresholdSeconds === undefined ? {} : { threshold: String(ask.thresholdSeconds) }),
        ...(ask.entryTakesIdle ? { together: '1' } : {}),
    }).toString();

export const readIdlePrefill = (search: string): IdlePrefill | null => {
    const params = new URLSearchParams(search);
    const date = params.get('date') ?? '';
    const id = params.get('idle') ?? '';
    const minutes = Number(params.get('minutes'));
    const seconds = Number(params.get('seconds'));
    const threshold = Number(params.get('threshold'));
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(minutes) || minutes <= 0 || !(seconds > 0)) return null;
    return { date, minutes, id, seconds, ...(threshold > 0 ? { thresholdSeconds: threshold } : {}), ...(params.get('together') === '1' ? { together: true } : {}) };
};
