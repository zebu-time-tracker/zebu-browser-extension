import { beforeEach, describe, expect, test, vi } from 'vitest';

// The service worker's half of idle detection (board #333): the server holds
// the absence, so what matters here is the order of the calls (ask before
// reporting), that every part of the notification answers the server with
// the prompt's own stretch and entry, that a prompt answered elsewhere goes
// away, and that a prompt left on screen never says less than is pending.

const calls: string[] = [];
const idleState = vi.fn();
const idleTimer = vi.fn();
const addEntry = vi.fn();
const reportActivity = vi.fn();
const timesheet = vi.fn();

vi.mock('../src/api', () => {
    class ApiError extends Error {
        constructor(
            message: string,
            public status: number,
        ) {
            super(message);
        }
    }
    return {
        ApiError,
        api: {
            timesheet: () => (calls.push('timesheet'), timesheet()),
            pulse: async () => ({ token: 'tok-1', running: true }),
            me: async () => ({}),
            idleState: (threshold?: number) => (calls.push('idleState'), idleState(threshold)),
            idleTimer: (payload: unknown) => (calls.push('idleTimer'), idleTimer(payload)),
            addEntry: (payload: unknown) => (calls.push('addEntry'), addEntry(payload)),
            reportActivity: (at?: string) => (calls.push('activity'), reportActivity(at)),
        },
    };
});

const running = { id: '01K-A', date: '2026-09-22', minutes: 0, notes: null, project: 'Acme', project_id: 'p1', task: null, task_id: null, is_billable: true, locked: false, timer_started_at: '2026-09-22T09:00:00+00:00' };
let pulseToken = 'tok-1';
timesheet.mockImplementation(async () => ({ week_start: '2026-09-21', entries: [running], running, projects: [], pulse_token: pulseToken, week_locked: false, project_stats: {} }));

const pending = {
    entry_id: '01K-A',
    timer_started_at: '2026-09-22T09:00:00+00:00',
    last_activity_at: '2026-09-22T09:03:00+00:00',
    idle_resolved_until: null,
    pending: false,
    idle_since: '2026-09-22T09:03:00+00:00',
    idle_until: null,
    idle_seconds: 7200,
};
const PROMPT_ID = `zebu-idle-${Date.parse('2026-09-22T09:03:00Z')}`;

const local: Record<string, unknown> = { settings: { workspace: 'https://studio.zebu.work', token: 'tok', idleEnabled: true, idleMinutes: 10 } };
const session: Record<string, unknown> = {};
const area = (store: Record<string, unknown>) => ({
    get: async (key: string) => ({ [key]: store[key] }),
    set: async (obj: Record<string, unknown>) => void Object.assign(store, obj),
    remove: async (key: string) => void delete store[key],
});
const listeners: Record<string, (...args: never[]) => void> = {};
const on = (name: string) => ({ addListener: (fn: (...args: never[]) => void) => void (listeners[name] = fn) });
const shown: Record<string, { title: string; buttons?: { title: string }[] }> = {};
let badgeText = '';
/** What the popup would get back from the worker for `message`. */
const ask = <T>(message: object): Promise<T> =>
    new Promise((resolve, reject) =>
        (listeners.message as unknown as (m: object, s: object, r: (a: { ok: boolean; result?: T; error?: string }) => void) => void)(message, {}, (answer) =>
            answer.ok ? resolve(answer.result as T) : reject(new Error(answer.error)),
        ),
    );
const windows: string[] = [];
let inputState = 'locked';

(globalThis as unknown as { chrome: unknown }).chrome = {
    storage: { local: area(local), session: area(session), onChanged: { addListener: () => undefined } },
    i18n: { getMessage: (key: string, subs: string[]) => [key, ...subs].join(' '), getUILanguage: () => 'en-GB' },
    action: { setBadgeText: async (o: { text: string }) => void (badgeText = o.text), setBadgeBackgroundColor: async () => undefined, setIcon: async () => undefined, setTitle: async () => undefined },
    tabs: { query: async () => [], sendMessage: async () => undefined, update: async () => undefined },
    windows: { get: async () => Promise.reject(new Error('closed')), create: async (o: { url: string }) => (windows.push(o.url), { id: 1 }), update: async () => undefined },
    runtime: {
        getURL: (p: string) => p,
        getManifest: () => ({ version: '0.2.0' }),
        onMessage: on('message'),
        onInstalled: { addListener: () => undefined },
        onStartup: { addListener: () => undefined },
    },
    alarms: { get: async () => ({}), create: async () => undefined, onAlarm: on('alarm') },
    scripting: { getRegisteredContentScripts: async () => [], unregisterContentScripts: async () => undefined, registerContentScripts: async () => undefined },
    contextMenus: { removeAll: async () => undefined, create: () => undefined, onClicked: { addListener: () => undefined } },
    commands: { onCommand: { addListener: () => undefined } },
    idle: { setDetectionInterval: () => undefined, queryState: async () => inputState, onStateChanged: on('idle') },
    notifications: {
        create: async (id: string, options: { title: string; buttons?: { title: string }[] }) => void (shown[id] = options),
        clear: async (id: string) => {
            const had = id in shown;
            delete shown[id];
            if (had) listeners.closed?.(id as never, false as never);
        },
        getAll: (cb: (all: object) => void) => cb({ ...shown }),
        onButtonClicked: on('button'),
        onClicked: on('clicked'),
        onClosed: on('closed'),
    },
};

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

await import('../src/background');
await settle();

beforeEach(async () => {
    calls.length = 0;
    idleState.mockReset();
    idleTimer.mockReset();
    addEntry.mockReset();
    reportActivity.mockReset().mockResolvedValue(undefined);
    for (const key of Object.keys(shown)) delete shown[key];
    for (const key of Object.keys(session)) delete session[key];
    delete local.idlePrompt;
    windows.length = 0;
});

const comeBack = async () => {
    idleState.mockResolvedValue(pending);
    listeners.idle('active' as never);
    await settle();
};

describe('coming back', () => {
    test('asks the server before reporting, and prompts with the whole stretch and Harvest choices', async () => {
        await comeBack();
        expect(calls.indexOf('idleState')).toBeGreaterThanOrEqual(0);
        expect(calls.indexOf('idleState')).toBeLessThan(calls.indexOf('activity'));
        expect(idleState).toHaveBeenCalledWith(600); // this device's own threshold, ten minutes
        expect(shown[PROMPT_ID].title).toBe('idle_title 2unit_hour');
        expect(shown[PROMPT_ID].buttons?.map((b) => b.title)).toEqual(['idle_remove_keep 2unit_hour', 'idle_remove_stop 2unit_hour']);
    });

    test('a stretch shorter than the setting is not asked about, but activity is still reported', async () => {
        idleState.mockResolvedValue({ ...pending, idle_seconds: 120 });
        listeners.idle('active' as never);
        await settle();
        expect(Object.keys(shown)).toEqual([]);
        expect(calls).toContain('activity');
    });

    test('with idle detection off, nothing is asked but activity is reported for the other devices', async () => {
        local.settings = { ...(local.settings as object), idleEnabled: false };
        try {
            listeners.idle('active' as never);
            await settle();
            expect(calls).not.toContain('idleState');
            expect(calls).toContain('activity');
        } finally {
            local.settings = { ...(local.settings as object), idleEnabled: true };
        }
    });

    test('unreachable after a wake: nothing is reported, so the next tick asks again', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        try {
            const { ApiError } = await import('../src/api');
            idleState.mockRejectedValue(new ApiError('unreachable', 0));
            listeners.idle('active' as never);
            await vi.runAllTimersAsync();
        } finally {
            vi.useRealTimers();
        }
        expect(calls.filter((c) => c === 'idleState')).toHaveLength(2);
        expect(calls).not.toContain('activity');
        expect(session.idleActivity).toBeUndefined();
    });

    test('the minute alarm reports input at most once a minute, without asking again', async () => {
        await comeBack();
        calls.length = 0;
        inputState = 'active';
        try {
            listeners.alarm({ name: 'refresh' } as never);
            await settle();
        } finally {
            inputState = 'locked';
        }
        expect(calls).not.toContain('idleState');
        expect(calls).not.toContain('activity');
    });
});

describe('answering', () => {
    test('a button removes the stretch for that entry, and the prompt goes', async () => {
        await comeBack();
        idleTimer.mockResolvedValue({ applied: true, entry: running, idle: { started_at: pending.idle_since, ended_at: '2026-09-22T11:03:00+00:00', minutes: 120 } });
        listeners.button(PROMPT_ID as never, 1 as never);
        await settle();
        expect(idleTimer).toHaveBeenCalledWith({ idle_started_at: pending.idle_since, action: 'discard_stop', entry_id: '01K-A', threshold_seconds: 600, idle_seconds: 7200 });
        expect(shown[PROMPT_ID]).toBeUndefined();
        expect(local.idlePrompt).toBeUndefined();
        expect(calls.filter((c) => c === 'idleTimer')).toHaveLength(1); // clearing it is not read as "keep"
    });

    test('clicking it opens the question with all its answers, and answers nothing', async () => {
        await comeBack();
        listeners.clicked(PROMPT_ID as never);
        await settle();
        expect(idleTimer).not.toHaveBeenCalled();
        expect(windows).toEqual(['popup.html?ask=1']);
        expect(shown[PROMPT_ID]).toBeUndefined();
        expect(local.idlePrompt).toMatchObject({ id: PROMPT_ID, putAway: true });
    });

    test('add as a new entry only opens the form: nothing is sent and the question stands', async () => {
        await comeBack();
        await ask({ type: 'idle:new-entry', id: PROMPT_ID });
        expect(windows).toHaveLength(1);
        expect(windows[0]).toContain(`date=2026-09-22&minutes=120&idle=${PROMPT_ID}`);
        expect(idleTimer).not.toHaveBeenCalled();
        expect(local.idlePrompt).toMatchObject({ id: PROMPT_ID });
    });

    test('saving that form takes the time, once', async () => {
        await comeBack();
        idleTimer.mockResolvedValue({ applied: true, entry: null, idle: { started_at: '2026-09-22T09:03:00', ended_at: '2026-09-22T11:03:00', minutes: 120 } });
        const taken = await ask({ type: 'idle:take', id: PROMPT_ID, seconds: 7200, thresholdSeconds: 600 });
        expect(taken).toBe(true);
        expect(idleTimer).toHaveBeenCalledWith(expect.objectContaining({ action: 'discard_new_entry', idle_seconds: 7200 }));
        expect(local.idlePrompt).toBeUndefined();
        expect(await ask({ type: 'idle:take', id: PROMPT_ID, seconds: 7200 })).toBe(false);
        expect(idleTimer).toHaveBeenCalledTimes(1);
    });

    test('the entry and the answer go in one request where the workspace takes them together', async () => {
        await comeBack();
        const { ApiError } = await import('../src/api');
        const save = { type: 'entry:add', issue: null, projectId: 'p1', taskId: null, date: '2026-09-22', minutes: 120, notes: 'Call', idle: { id: PROMPT_ID, seconds: 7200, thresholdSeconds: 600 } };
        // refused (an approved week, more than 24 hours): the question stands
        addEntry.mockRejectedValueOnce(new ApiError('This week has been approved and is locked.', 422));
        await expect(ask(save)).rejects.toThrow('approved');
        expect(local.idlePrompt).toMatchObject({ id: PROMPT_ID });

        addEntry.mockRejectedValueOnce(new ApiError('conflict', 409));
        await expect(ask(save)).rejects.toThrow('idle_changed');

        addEntry.mockResolvedValue({ entry: { ...running, id: '01K-N', timer_started_at: null } });
        await ask(save);
        expect(addEntry).toHaveBeenLastCalledWith(
            expect.objectContaining({ minutes: 120, idle: { entry_id: '01K-A', idle_started_at: pending.idle_since, idle_seconds: 7200, threshold_seconds: 600 } }),
        );
        expect(idleTimer).not.toHaveBeenCalled();
        expect(local.idlePrompt).toBeUndefined();
        // the same question is never answered twice
        await expect(ask(save)).rejects.toThrow('idle_changed');
        expect(addEntry).toHaveBeenCalledTimes(3);
    });

    test.each([
        ['answered first elsewhere', { applied: false, entry: null, idle: null }],
        ['more is pending than the form showed', { applied: false, stale: true, entry: null, idle: null }],
    ])('the time is not taken when %s', async (_, reply) => {
        await comeBack();
        idleTimer.mockResolvedValue(reply);
        expect(await ask({ type: 'idle:take', id: PROMPT_ID, seconds: 7200 })).toBe(false);
    });

    // What the owner reported (2026-12-21, GNOME): "Stop and remove" left the
    // timer running. GNOME closes a notification whose button was pressed and
    // Chrome reports that close as the person's, so a "keep" raced the button's
    // answer to the server, and the server takes whichever arrives first.
    test.each([
        ['button, then close', true],
        ['close, then button', false],
    ])('a button that also closes the notification is answered by the button alone (%s)', async (_, buttonFirst) => {
        await comeBack();
        idleTimer.mockResolvedValue({ applied: true, entry: running, idle: null });
        if (buttonFirst) listeners.button(PROMPT_ID as never, 1 as never);
        listeners.closed(PROMPT_ID as never, true as never);
        if (!buttonFirst) listeners.button(PROMPT_ID as never, 1 as never);
        await settle();
        expect(local.idlePrompt).toBeUndefined();
        expect(idleTimer).toHaveBeenCalledTimes(1);
        expect(idleTimer).toHaveBeenCalledWith(expect.objectContaining({ action: 'discard_stop' }));
    });

    test('closing it answers nothing: the question stays, and is not popped up again until its total grows', async () => {
        await comeBack();
        delete shown[PROMPT_ID];
        listeners.closed(PROMPT_ID as never, true as never);
        await settle();
        expect(idleTimer).not.toHaveBeenCalled();
        expect(local.idlePrompt).toMatchObject({ id: PROMPT_ID });
        expect(badgeText).toBe('!');

        await comeBack();
        expect(shown[PROMPT_ID]).toBeUndefined();

        idleState.mockResolvedValue({ ...pending, idle_seconds: 9000 });
        listeners.idle('active' as never);
        await settle();
        expect(shown[PROMPT_ID].title).toBe('idle_title 2unit_hour 30unit_minute');
    });
});

// What the owner reported (2026-12-15): the prompt about a 44-minute lunch
// was never answered, and was still what he read after a night away.
describe('a prompt left unanswered through another absence', () => {
    const lunch = { ...pending, pending: true, absences: 1, idle_since: '2026-09-22T11:21:00+00:00', idle_until: '2026-09-22T12:05:00+00:00', idle_seconds: 44 * 60 };
    const withNight = { ...lunch, absences: 2, idle_until: null, idle_seconds: (44 + 1005) * 60 };
    const LUNCH_ID = `zebu-idle-${Date.parse('2026-09-22T11:21:00Z')}`;

    test('is replaced by the new total when the person comes back', async () => {
        idleState.mockResolvedValue(lunch);
        listeners.idle('active' as never);
        await settle();
        expect(shown[LUNCH_ID].title).toBe('idle_title 44unit_minute');

        idleState.mockResolvedValue(withNight);
        listeners.idle('active' as never);
        await settle();
        expect(shown[LUNCH_ID].title).toBe('idle_title 17unit_hour 29unit_minute');
        expect((local.idlePrompt as { seconds: number }).seconds).toBe(1049 * 60);
        expect(idleTimer).not.toHaveBeenCalled(); // replacing it is not an answer
    });

    test('asked again with the same total, it is left alone', async () => {
        idleState.mockResolvedValue(lunch);
        listeners.idle('active' as never);
        await settle();
        const first = shown[LUNCH_ID];
        idleState.mockResolvedValue({ ...lunch, idle_seconds: 44 * 60 + 1 });
        listeners.idle('active' as never);
        await settle();
        expect(shown[LUNCH_ID]).toBe(first);
    });

    test('an answer the server calls out of date removes nothing here and shows the fresh prompt', async () => {
        idleState.mockResolvedValue(lunch);
        listeners.idle('active' as never);
        await settle();

        idleTimer.mockResolvedValue({ applied: false, stale: true, entry: running, idle: null });
        idleState.mockResolvedValue(withNight);
        listeners.button(LUNCH_ID as never, 0 as never);
        await settle();

        expect(idleTimer).toHaveBeenCalledTimes(1);
        expect(idleTimer).toHaveBeenCalledWith(expect.objectContaining({ action: 'discard_keep', idle_seconds: 44 * 60 }));
        expect(shown[LUNCH_ID].title).toBe('idle_title 17unit_hour 29unit_minute');
        expect(windows).toEqual([]);
    });

    test('when the server cannot be asked after an out-of-date answer, the prompt goes back up', async () => {
        idleState.mockResolvedValue(lunch);
        listeners.idle('active' as never);
        await settle();

        const { ApiError } = await import('../src/api');
        idleTimer.mockResolvedValue({ applied: false, stale: true, entry: running, idle: null });
        idleState.mockRejectedValue(new ApiError('offline', 0));
        vi.useFakeTimers();
        try {
            listeners.button(LUNCH_ID as never, 0 as never);
            await vi.advanceTimersByTimeAsync(4000); // both attempts, three seconds apart
        } finally {
            vi.useRealTimers();
        }
        await settle();

        // the absence still has its question, with the total it showed before
        expect(shown[LUNCH_ID].title).toBe('idle_title 44unit_minute');
        expect((local.idlePrompt as { seconds: number }).seconds).toBe(44 * 60);
    });

    test('a refreshed prompt keeps the threshold it was asked with, whatever the setting says now', async () => {
        idleState.mockResolvedValue(lunch);
        listeners.idle('active' as never);
        await settle();
        expect((local.idlePrompt as { thresholdSeconds: number }).thresholdSeconds).toBe(600);

        const before = local.settings;
        local.settings = { ...(before as object), idleMinutes: 1 };
        try {
            idleState.mockClear();
            idleState.mockResolvedValue(withNight);
            pulseToken = 'tok-3';
            const { refresh } = await import('../src/background');
            await refresh(true);
            await settle();
        } finally {
            local.settings = before;
        }

        expect(idleState).toHaveBeenLastCalledWith(600);
        expect(shown[LUNCH_ID].title).toBe('idle_title 17unit_hour 29unit_minute');
        expect(local.idlePrompt).toMatchObject({ seconds: 1049 * 60, thresholdSeconds: 600 });
    });
});

describe('the popup shows idle time nobody has answered for (a notification is easy to miss)', () => {
    // 16 December 2026: ten minutes without input put up a small prompt that
    // was never answered; the night after it was added to the same question.
    const ten = { ...pending, pending: false, idle_since: '2026-09-22T09:34:25+00:00', idle_seconds: 600 };
    const night = { ...ten, pending: true, absences: 2, idle_seconds: 600 + 29838 };
    const ID = `zebu-idle-${Date.parse('2026-09-22T09:34:25Z')}`;
    type Prompt = { id: string; minutes: number; seconds: number } | null;

    test('with the old notification still listed, it gets the full total and so does the notification', async () => {
        idleState.mockResolvedValue(ten);
        listeners.idle('active' as never);
        await settle();
        expect(shown[ID].title).toBe('idle_title 10unit_minute');

        idleState.mockResolvedValue(night);
        const prompt = await ask<Prompt>({ type: 'idle:get' });
        expect(prompt).toMatchObject({ id: ID, minutes: 507, seconds: 30438 });
        expect(shown[ID].title).toBe('idle_title 8unit_hour 27unit_minute');
        expect(idleTimer).not.toHaveBeenCalled();
    });

    test('with no notification on screen, it still gets the question, and none is put up for it', async () => {
        idleState.mockResolvedValue(night);
        const prompt = await ask<Prompt>({ type: 'idle:get' });
        expect(prompt).toMatchObject({ id: ID, minutes: 507 });
        expect(shown[ID]).toBeUndefined();
        expect(local.idlePrompt).toMatchObject({ id: ID, seconds: 30438, thresholdSeconds: 600 });
        expect(idleState).toHaveBeenLastCalledWith(600);
        // the toolbar icon is marked until the question is answered
        const { refresh } = await import('../src/background');
        pulseToken = 'tok-4';
        await refresh(true);
        await settle();
        expect(badgeText).toBe('!');
    });

    test('an answer from the popup goes to the server with the total it showed, and the question goes', async () => {
        idleState.mockResolvedValue(night);
        await ask<Prompt>({ type: 'idle:get' });

        idleTimer.mockResolvedValue({ applied: true, entry: running, idle: { started_at: night.idle_since, ended_at: '2026-09-22T18:15:43+00:00', minutes: 507 } });
        idleState.mockResolvedValue({ ...pending, idle_since: '2026-09-22T18:15:43+00:00', idle_seconds: 4 });
        const after = await ask<Prompt>({ type: 'idle:answer', id: ID, action: 'discard_keep' });

        expect(idleTimer).toHaveBeenCalledWith(expect.objectContaining({ action: 'discard_keep', entry_id: '01K-A', idle_seconds: 30438, threshold_seconds: 600 }));
        expect(after).toBeNull();
        expect(local.idlePrompt).toBeUndefined();
        await settle();
        // back to the clock (in this test, its text fallback): the mark is gone
        expect(badgeText).not.toBe('!');
    });

    test('the answer is to the total the popup showed, even when the stored question grew meanwhile', async () => {
        idleState.mockResolvedValue(ten);
        const first = await ask<Prompt>({ type: 'idle:get' });
        expect(first).toMatchObject({ id: ID, seconds: 600 });
        // the worker learns of the night before the click arrives
        idleState.mockResolvedValue(night);
        await ask<Prompt>({ type: 'idle:get' });
        expect(local.idlePrompt).toMatchObject({ seconds: 30438 });

        idleTimer.mockResolvedValue({ applied: false, stale: true, entry: running, idle: null });
        await ask<Prompt>({ type: 'idle:answer', id: ID, action: 'discard_keep', seconds: 600, thresholdSeconds: 600 });
        expect(idleTimer).toHaveBeenCalledWith(expect.objectContaining({ idle_seconds: 600, threshold_seconds: 600 }));
    });

    test('an answer that does not reach the server leaves the question standing', async () => {
        idleState.mockResolvedValue(night);
        await ask<Prompt>({ type: 'idle:get' });
        const { ApiError } = await import('../src/api');
        idleTimer.mockRejectedValue(new ApiError('offline', 0));
        await expect(ask<Prompt>({ type: 'idle:answer', id: ID, action: 'discard_stop', seconds: 30438, thresholdSeconds: 600 })).rejects.toThrow();
        expect(local.idlePrompt).toMatchObject({ id: ID, seconds: 30438 });
    });

    test('a failed answer puts a notification that was up back up, with its choices', async () => {
        idleState.mockResolvedValue(night);
        listeners.idle('active' as never);
        await settle();
        expect(shown[ID]).toBeDefined();
        const { ApiError } = await import('../src/api');
        idleTimer.mockRejectedValue(new ApiError('offline', 0));
        await expect(ask<Prompt>({ type: 'idle:answer', id: ID, action: 'discard_stop', seconds: 30438, thresholdSeconds: 600 })).rejects.toThrow();
        expect(local.idlePrompt).toMatchObject({ id: ID, seconds: 30438 });
        expect(shown[ID].title).toBe('idle_title 8unit_hour 27unit_minute');
    });

    test('a slow answer to the popup does not replace a question that went up meanwhile', async () => {
        // the popup asks with nothing stored; before the server answers,
        // another timer's notification takes the place
        let answer: (state: object) => void = () => undefined;
        idleState.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
        const asked = ask<Prompt>({ type: 'idle:get' });
        await settle();
        const newer = { id: 'zebu-idle-newer', entryId: '01K-B', timerStartedAt: '2026-09-22T12:00:00+00:00', since: '2026-09-22T12:05:00+00:00', minutes: 20, seconds: 1200, thresholdSeconds: 600 };
        local.idlePrompt = newer;
        answer(night);
        expect(await asked).toMatchObject({ id: 'zebu-idle-newer' });
        expect(local.idlePrompt).toBe(newer);
    });

    test('with idle detection off, the toolbar icon carries no mark for a question kept from before', async () => {
        idleState.mockResolvedValue(night);
        await ask<Prompt>({ type: 'idle:get' });
        const before = local.settings;
        local.settings = { ...(before as object), idleEnabled: false };
        try {
            const { refresh } = await import('../src/background');
            pulseToken = 'tok-5';
            await refresh(true);
            await settle();
            // one more minute on the clock redraws the icon
            expect(badgeText).not.toBe('!');
        } finally {
            local.settings = before;
        }
    });

    test('answered on another device meanwhile: the popup gets nothing and the stored question goes', async () => {
        idleState.mockResolvedValue(night);
        await ask<Prompt>({ type: 'idle:get' });
        idleState.mockResolvedValue({ ...pending, idle_since: '2026-09-22T18:15:43+00:00', idle_seconds: 4 });
        expect(await ask<Prompt>({ type: 'idle:get' })).toBeNull();
        expect(local.idlePrompt).toBeUndefined();
    });

    test('with the server out of reach, it shows what was last known', async () => {
        idleState.mockResolvedValue(night);
        await ask<Prompt>({ type: 'idle:get' });
        const { ApiError } = await import('../src/api');
        idleState.mockRejectedValue(new ApiError('offline', 0));
        expect(await ask<Prompt>({ type: 'idle:get' })).toMatchObject({ id: ID, minutes: 507 });
    });

    test('with idle detection off, it asks nothing', async () => {
        const before = local.settings;
        local.settings = { ...(before as object), idleEnabled: false };
        try {
            expect(await ask<Prompt>({ type: 'idle:get' })).toBeNull();
            expect(idleState).not.toHaveBeenCalled();
        } finally {
            local.settings = before;
        }
    });
});

test('a change pushed from another device closes a prompt answered there', async () => {
    await comeBack();
    expect(shown[PROMPT_ID]).toBeDefined();
    idleState.mockResolvedValue({ ...pending, idle_since: '2026-09-22T11:05:00+00:00', idle_seconds: 3 });
    pulseToken = 'tok-2';
    const { refresh } = await import('../src/background');
    await refresh(true);
    await settle();
    expect(shown[PROMPT_ID]).toBeUndefined();
    expect(idleTimer).not.toHaveBeenCalled();
});
