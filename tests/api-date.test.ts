import { afterEach, expect, test, vi } from 'vitest';

// The background refresh asks for "today's" week without naming a date. That
// default was the UTC day, so just after midnight in Berlin it fetched
// yesterday — the week before, on a Monday.

vi.mock('../src/storage', () => ({
    getSettings: async () => ({ workspace: 'https://studio.zebu.work', token: 'tok' }),
    saveSettings: async () => {},
}));

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

test('the default timesheet date is the local day, not the UTC one', async () => {
    vi.stubEnv('TZ', 'Europe/Berlin');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T22:30:00Z')); // 00:30 on Monday 19 Oct in Berlin
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    const { api } = await import('../src/api');
    await api.timesheet();

    expect(fetch).toHaveBeenCalledWith('https://studio.zebu.work/api/timesheet?date=2026-10-19&banked=1', expect.anything());
});

test('every request names the device time zone, so "today" is the person\'s day and not the UTC one', async () => {
    vi.stubEnv('TZ', 'Europe/Berlin');
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    const { api } = await import('../src/api');
    await api.summary();

    const [url, init] = fetch.mock.calls[0];
    // Banked figures: the popup adds the running stretch itself.
    expect(url).toBe('https://studio.zebu.work/api/summary?banked=1');
    expect((init.headers as Record<string, string>)['X-Timezone']).toBe('Europe/Berlin');
});

test('a month of day totals is asked for by its first and last day', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"days":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    const { api } = await import('../src/api');
    await api.report('2026-12-01', '2026-12-31');

    expect(fetch.mock.calls[0][0]).toBe('https://studio.zebu.work/api/companion/report?from=2026-12-01&to=2026-12-31');
});
