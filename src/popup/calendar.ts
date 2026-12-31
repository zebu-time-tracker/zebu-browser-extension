// A month at a glance, the desktop's Calendar.vue: what each day holds, and
// on hover what it was spent on. The totals are one request a month. A day's
// entries come with its week, fetched when the day is first pointed at.
//
// The popup keeps the panel across its redraws, so the month, the day pointed
// at and what was fetched survive a timer starting elsewhere.
import { addMonths, heat, monthEnds, monthGrid, weekStartOf } from '../calendar';
import { headerDate, inWeek, shiftDate } from '../dates';
import { elapsedMinutes, formatMinutes } from '../duration';
import { call, errorText, t } from '../messaging';
import type { Entry, WeekSheet } from '../types';
import { el } from './dom';

export interface CalendarDeps {
    selected: () => string;
    today: () => string;
    /** The week the popup already has, with a running timer in it. */
    sheet: () => WeekSheet;
    /** The server's clock. */
    now: () => number;
    codeOf: (projectId: string) => string | null;
    pick: (date: string) => void;
    /** The month took more or fewer rows. */
    resized: () => void;
}

export interface Calendar {
    el: HTMLElement;
    /** Draw the numbers again: the clock moved, or the popup's week changed. */
    refresh: () => void;
    /** Put the keyboard back where it was, after a redraw took the panel out of the page. */
    refocus: (node: HTMLElement) => void;
    focusSelected: () => void;
}

/** Items listed for a day before the rest is a number. */
const MOST = 5;
const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

export function calendarPanel(deps: CalendarDeps): Calendar {
    const locale = chrome.i18n.getUILanguage();
    let month = deps.selected().slice(0, 7);
    let totals: Record<string, number> = {};
    let pointed: string | null = null;
    const weeks = new Map<string, Entry[]>();
    const pending = new Set<string>();

    const inHand = (date: string) => inWeek(date, deps.sheet().weekStart);
    const elapsed = (entry: Entry) => elapsedMinutes(entry, deps.now());
    /** The popup's own week is counted from its entries, so a running timer ticks here too. */
    const minutesOn = (date: string): number =>
        inHand(date)
            ? deps.sheet().entries.filter((e) => e.date === date).reduce((sum, e) => sum + elapsed(e), 0)
            : (totals[date] ?? 0);
    const shown = (): string | null => pointed ?? (deps.selected().startsWith(month) ? deps.selected() : null);

    const title = el('span', { class: 'cal-title', 'aria-live': 'polite' });
    const nav = (label: string, text: string, months: number) => {
        const button = el('button', { type: 'button', title: label, 'aria-label': label, text });
        button.addEventListener('click', () => {
            pointed = null;
            showMonth(addMonths(month, months));
        });
        return button;
    };
    const grid = el('div', { class: 'cal-grid' });
    grid.addEventListener('mouseleave', () => point(null));
    const error = el('p', { class: 'error cal-error' });
    const detail = el('div', { class: 'cal-detail' });
    const root = el('div', { class: 'calendar', role: 'dialog', 'aria-label': t('calendar_title') }, [
        el('div', { class: 'cal-month' }, [
            el('div', { class: 'cal-nav' }, [nav(t('calendar_previous_month'), '‹', -1), title, nav(t('calendar_next_month'), '›', 1)]),
            grid,
            error,
        ]),
        detail,
    ]);

    const cellOf = (date: string) => grid.querySelector<HTMLElement>(`[data-day="${date}"]`);

    const drawDays = () => {
        const tabStop = shown() ?? `${month}-01`;
        for (const cell of grid.querySelectorAll<HTMLElement>('.cal-day')) {
            const date = cell.dataset.day!;
            const minutes = minutesOn(date);
            const time = minutes ? formatMinutes(minutes) : '';
            cell.className = `cal-day heat-${heat(minutes)}${date === deps.selected() ? ' selected' : ''}${date === deps.today() ? ' today' : ''}`;
            cell.tabIndex = date === tabStop ? 0 : -1;
            cell.setAttribute('aria-label', `${headerDate(date, locale)}, ${time || t('calendar_no_time')}`);
            if (date === deps.today()) cell.setAttribute('aria-current', 'date');
            else cell.removeAttribute('aria-current');
            cell.querySelector('.cal-time')!.textContent = time;
        }
    };

    const drawDetail = () => {
        detail.replaceChildren();
        const date = shown();
        if (!date) return;
        const minutes = minutesOn(date);
        const entries = (inHand(date) ? deps.sheet().entries : weeks.get(weekStartOf(date)))?.filter((e) => e.date === date);
        detail.append(el('p', { class: 'cal-head' }, [el('span', { text: headerDate(date, locale) }), minutes ? el('span', { text: formatMinutes(minutes) }) : '']));
        if (!minutes && !entries?.length) {
            detail.append(el('p', { class: 'muted cal-none', text: t('calendar_no_time') }));
            return;
        }
        for (const entry of entries?.slice(0, MOST) ?? []) {
            const code = deps.codeOf(entry.project_id);
            detail.append(
                el('div', { class: 'cal-item' }, [
                    el('span', { class: 'cal-item-name' }, [code ? el('span', { class: 'cal-code', text: `[${code}] ` }) : '', entry.project ?? '']),
                    el('span', { class: 'cal-item-sub', text: [entry.task, entry.notes].filter(Boolean).join(' — ') }),
                    el('span', { class: 'cal-item-time', text: formatMinutes(elapsed(entry)) }),
                ]),
            );
        }
        if (entries && entries.length > MOST) detail.append(el('p', { class: 'muted cal-none', text: `+${entries.length - MOST}` }));
    };

    const refresh = () => {
        drawDays();
        drawDetail();
    };

    let settle: number | undefined;
    /** Fetch the week of the day on show, if it holds something and is not here yet. */
    const wantEntries = () => {
        window.clearTimeout(settle);
        const date = shown();
        if (!date || inHand(date) || !minutesOn(date)) return;
        const week = weekStartOf(date);
        if (weeks.has(week) || pending.has(week)) return;
        // a pointer crossing the month is not asking about every week it passes
        settle = window.setTimeout(async () => {
            pending.add(week);
            try {
                weeks.set(week, (await call<WeekSheet>({ type: 'sheet:get', date })).entries);
                drawDetail();
            } catch {
                // the day's total still stands; pointing at it again asks again
            } finally {
                pending.delete(week);
            }
        }, 60);
    };

    const point = (date: string | null) => {
        if (pointed === date) return;
        pointed = date;
        refresh();
        wantEntries();
    };

    let asked = 0;
    const load = async () => {
        const mine = ++asked;
        try {
            const days = await call<Record<string, number>>({ type: 'report:get', ...monthEnds(month) });
            if (mine !== asked) return;
            totals = days;
            error.textContent = '';
        } catch (e) {
            if (mine !== asked) return;
            error.textContent = errorText(e);
        }
        refresh();
        // a day pointed at before the month arrived is only now known to hold something
        wantEntries();
    };

    const onKey = (e: KeyboardEvent, date: string) => {
        if (!(e.key in STEPS)) return;
        e.preventDefault();
        const to = shiftDate(date, STEPS[e.key]);
        if (!to.startsWith(month)) showMonth(to.slice(0, 7));
        cellOf(to)?.focus();
    };

    const weekday = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
    const letters = Array.from({ length: 7 }, (_, i) => weekday.format(new Date(2024, 0, 1 + i))); // from a Monday

    function showMonth(next: string): void {
        month = next;
        totals = {};
        error.textContent = '';
        title.textContent = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(new Date(`${month}-01T00:00:00`));
        grid.replaceChildren(
            ...letters.map((letter) => el('span', { class: 'cal-letter', 'aria-hidden': 'true', text: letter })),
            ...monthGrid(month).map((date) => {
                if (!date) return el('span');
                const cell = el('button', { type: 'button', 'data-day': date, class: 'cal-day' }, [el('span', { class: 'cal-number', text: String(Number(date.slice(8))) }), el('span', { class: 'cal-time' })]);
                cell.addEventListener('mouseenter', () => point(date));
                cell.addEventListener('focus', () => point(date));
                cell.addEventListener('keydown', (e) => onKey(e, date));
                cell.addEventListener('click', () => deps.pick(date));
                return cell;
            }),
        );
        refresh();
        deps.resized();
        void load();
    }
    showMonth(month);

    return {
        el: root,
        refresh,
        refocus: (node) => {
            const was = pointed;
            node.focus();
            point(was);
        },
        focusSelected: () => cellOf(deps.selected())?.focus(),
    };
}
