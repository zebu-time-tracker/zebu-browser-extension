// Thin client for the Zebu workspace API — the same endpoints the desktop
// app uses. The workspace base URL and the Sanctum token come from settings;
// requests only run from the service worker and the extension pages.
import { toDateString } from './dates';
import { getSettings, saveSettings } from './storage';
import type { IdleAction, IdleSpan, IdleState } from './idle';
import type { Entry, ProjectOption, ProjectStats, Summary } from './types';

/** GET /api/timesheet, the shape the desktop's src/api.ts reads. */
export interface Timesheet {
    week_start: string;
    entries: Entry[];
    running: Entry | null;
    /** The entry the server says is current (board #49); absent on older workspaces. */
    active?: Entry | null;
    active_as_of?: string | null;
    projects: ProjectOption[];
    week_locked: boolean;
    project_stats: Record<string, ProjectStats>;
    /** The pulse token this payload answers to; see `api.pulse()`. */
    pulse_token?: string;
    /** The server's clock at this response, for correcting the browser's. */
    server_time?: string;
}

/** "Has my active timer changed?" — a token and whether a clock is running. */
export interface Pulse {
    token: string;
    running: boolean;
    /**
     * An outage the server announced ahead of time. Present only while one is
     * announced and not yet over; never on a self-hosted workspace, which has
     * no operator to announce one (board #216).
     */
    maintenance?: MaintenanceWindow | null;
}

/** A planned outage. Both times are ISO 8601, as the server writes them. */
export interface MaintenanceWindow {
    starts_at: string;
    ends_at: string;
}

/**
 * The seconds a `Retry-After` header asks for, or null when it says nothing
 * usable — missing, junk, zero, or the HTTP-date form, which this server does
 * not send. Null means "unknown"; reading any of those as zero would mean
 * coming straight back at a box that is deliberately down.
 */
export const retryAfterSeconds = (header: string | null): number | null => {
    const seconds = Number(header);

    return header !== null && header.trim() !== '' && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
};

export class ApiError extends Error {
    constructor(
        message: string,
        public status: number,
        /**
         * On a 503, the server's own `Retry-After` in seconds — or null when
         * it did not send a usable one, which means "unknown", never "come
         * straight back".
         */
        public retryAfter: number | null = null,
    ) {
        super(message);
    }
}

/**
 * The zone this device's clock is in, for a person whose profile says
 * "automatic": without it the server takes "today" and "this week" from UTC.
 */
export function timeZoneHeader(): Record<string, string> {
    try {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return zone ? { 'X-Timezone': zone } : {};
    } catch {
        return {};
    }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const settings = await getSettings();
    if (!settings.workspace || !settings.token) throw new ApiError('not connected', 401);

    let response: Response;
    try {
        response = await fetch(`${settings.workspace}/api${path}`, {
            method,
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                Authorization: `Bearer ${settings.token}`,
                ...timeZoneHeader(),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch {
        throw new ApiError('unreachable', 0);
    }

    if (response.status === 401) {
        await saveSettings({ token: '', user: null });
        throw new ApiError('unauthenticated', 401);
    }
    // Deliberately down, not broken: kept apart so the caller waits as the
    // server asked rather than falling back to the expensive refetch, which
    // would be refused too (board #216).
    if (response.status === 503) {
        throw new ApiError('maintenance', 503, retryAfterSeconds(response.headers.get('Retry-After')));
    }
    if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new ApiError(data?.message ?? `request failed (${response.status})`, response.status);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
}

// The local day, as the popup counts it: toISOString() is UTC, which is
// yesterday or tomorrow for hours around midnight anywhere but London.
const today = () => toDateString(new Date());

export const api = {
    deviceStart: async (workspace: string) => {
        const response = await fetch(`${workspace}/api/device/start`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ device_name: 'Zebu for Chrome' }),
        }).catch(() => {
            throw new ApiError('unreachable', 0);
        });
        if (!response.ok) throw new ApiError(`unreachable (${response.status})`, response.status);
        return response.json() as Promise<{ device_code: string; verification_url: string; interval: number; expires_in: number }>;
    },

    devicePoll: async (workspace: string, deviceCode: string) => {
        const response = await fetch(`${workspace}/api/device/poll`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ device_code: deviceCode }),
        });
        return { status: response.status, data: (await response.json().catch(() => ({}))) as { status?: string; token?: string } };
    },

    /** `broadcast` is the raw block; src/live.ts readBroadcast() makes it safe. */
    me: () => request<{ name: string; email: string; broadcast?: unknown }>('GET', '/me'),
    /** Authorise this socket for a private channel with the bearer token (board #279), as the browser does with its session. */
    broadcastingAuth: (socketId: string, channelName: string) =>
        request<{ auth: string }>('POST', '/broadcasting/auth', { socket_id: socketId, channel_name: channelName }),
    // banked=1: stored minutes only. The popup adds the running stretch itself on
    // each tick (statsFor, liveSummary); without it the server adds it too.
    timesheet: (date = today()) => request<Timesheet>('GET', `/timesheet?date=${date}&banked=1`),
    /**
     * One aggregate query and about forty bytes: the version of the answer to
     * "which timer is active". Polled instead of refetching the timesheet, so
     * a timer started elsewhere shows up in seconds rather than a minute.
     */
    pulse: () => request<Pulse>('GET', '/timer/pulse'),
    /** `entry_id` resumes that entry instead of creating one; either way any running timer stops first.
     * An earlier day's entry is only resumed on its own day with `keep_date`; without it the server starts a fresh one today. */
    startTimer: (payload: { project_id: string; task_id?: string | null; notes?: string | null; entry_id?: string; keep_date?: boolean }) =>
        request<{ entry: Entry }>('POST', '/timer/start', payload),
    stopTimer: () => request<{ entry: Entry | null }>('POST', '/timer/stop', {}),
    /** This machine saw input while a timer runs (board #333); the server throttles, a report a minute is plenty. Always 204. */
    reportActivity: (at?: string) => request<void>('POST', '/timer/activity', at ? { at } : {}),
    /**
     * What to ask about (board #333): every absence nobody has answered for,
     * added up, else the open stretch since the person was last seen on any
     * device. `thresholdSeconds` is this device's own setting: absences
     * shorter than it are left out of the total.
     */
    idleState: (thresholdSeconds?: number) =>
        request<IdleState>('GET', thresholdSeconds === undefined ? '/timer/idle' : `/timer/idle?threshold_seconds=${Math.round(thresholdSeconds)}`),
    /**
     * Answer an idle prompt (board #269, #333). `entry_id` makes a stale
     * answer do nothing; so does a second answer to the same stretch.
     * `idle_seconds` is the total the prompt showed: when more is pending by
     * now, nothing changes and the reply is `stale` (ask again).
     */
    idleTimer: (payload: { idle_started_at: string; action: IdleAction; entry_id?: string; threshold_seconds?: number; idle_seconds?: number }) =>
        request<{ applied?: boolean; stale?: boolean; entry: Entry | null; idle?: IdleSpan | null }>('POST', '/timer/idle', payload),
    summary: () => request<Summary>('GET', '/summary?banked=1'),
    /** One's own minutes a day between two dates; days with none are left out, and no days at all may come as []. */
    report: (from: string, to: string) => request<{ days: Record<string, number> | [] }>('GET', `/companion/report?from=${from}&to=${to}`),
    // Finished blocks, the same calls the desktop makes (board #267). The
    // server refuses edits to locked entries and approved weeks.
    addEntry: (payload: { project_id: string; task_id?: string | null; date: string; minutes: number; notes?: string | null; idle?: { entry_id: string; idle_started_at: string; idle_seconds: number; threshold_seconds: number } }) =>
        request<{ entry: Entry }>('POST', '/time', payload),
    updateEntry: (id: string, payload: { project_id?: string; task_id?: string | null; notes?: string | null; date?: string; minutes?: number }) =>
        request<{ entry: Entry }>('PUT', `/time/${id}`, payload),
    deleteEntry: (id: string) => request<{ ok: boolean }>('DELETE', `/time/${id}`),
};
