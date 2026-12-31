// The calendar over the popup's day: which days it asks about, and when.
import { calendarPanel } from '../src/popup/calendar';
import type { Entry, Message } from '../src/types';

const entry = (date: string, over: Partial<Entry> = {}): Entry => ({ id: date, date, minutes: 90, notes: 'Brunch page', project: 'Waffle menu redesign', project_id: 'menu', task: 'Design', task_id: null, is_billable: true, locked: false, timer_started_at: null, ...over });

let messages: Message[];
let days: (value: Record<string, number>) => void;

beforeEach(() => {
    vi.useFakeTimers();
    messages = [];
    const report = new Promise<Record<string, number>>((resolve) => (days = resolve));
    vi.stubGlobal('chrome', {
        i18n: { getUILanguage: () => 'en', getMessage: (key: string) => key },
        runtime: {
            sendMessage: async (message: Message) => {
                messages.push(message);
                return { ok: true, result: message.type === 'report:get' ? await report : { entries: [entry('2026-12-09')], weekStart: '2026-12-07', weekLocked: false, projectStats: {} } };
            },
        },
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const open = (code: string | null = 'MENU') =>
    calendarPanel({
        selected: () => '2026-12-31',
        today: () => '2026-12-31',
        sheet: () => ({ entries: [entry('2026-12-31', { minutes: 10, timer_started_at: '2026-12-31T10:00:00Z' })], weekStart: '2026-12-28', weekLocked: false, projectStats: {} }),
        now: () => Date.parse('2026-12-31T10:20:00Z'),
        codeOf: () => code,
        pick: () => undefined,
        resized: () => undefined,
    });
const point = (panel: HTMLElement, date: string) => panel.querySelector(`[data-day="${date}"]`)!.dispatchEvent(new MouseEvent('mouseenter'));
const text = (panel: HTMLElement, selector: string) => panel.querySelector(selector)?.textContent;

test('a day pointed at before the totals arrive loads its items once they do', async () => {
    const { el } = open();
    point(el, '2026-12-09');
    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toEqual([{ type: 'report:get', from: '2026-12-01', to: '2026-12-31' }]);

    days({ '2026-12-09': 90, '2026-12-10': 30 });
    await vi.advanceTimersByTimeAsync(100);
    expect(messages[1]).toEqual({ type: 'sheet:get', date: '2026-12-09' });
    expect(text(el, '.cal-item-name')).toBe('[MENU] Waffle menu redesign');

    // the same week again costs nothing
    point(el, '2026-12-10');
    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toHaveLength(2);
});

test('it opens as the month alone, and a day says what it holds only while pointed at', () => {
    const { el } = open();
    const detail = el.querySelector<HTMLElement>('.cal-detail')!;
    expect(detail.hidden).toBe(true);
    point(el, '2026-12-31');
    expect(detail.hidden).toBe(false);
    el.querySelector('.cal-grid')!.dispatchEvent(new MouseEvent('mouseleave'));
    expect(detail.hidden).toBe(true);
});

test("the popup's own week is counted from its entries, a running timer included", () => {
    const { el } = open();
    expect(el.querySelector('[data-day="2026-12-31"]')!.getAttribute('aria-label')).toContain('0:30');
    point(el, '2026-12-31');
    expect(text(el, '.cal-item-time')).toBe('0:30');
});

test('without project codes the items have none', () => {
    const { el } = open(null);
    point(el, '2026-12-31');
    expect(text(el, '.cal-item-name')).toBe('Waffle menu redesign');
});
