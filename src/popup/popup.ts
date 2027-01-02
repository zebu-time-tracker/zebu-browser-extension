// The timer UI, laid out as the desktop menubar popover is: a header naming
// the day, a week strip with each day's total, the day's entries with ▶/■ on
// each row, and a footer with ＋ (new entry), ☆ (presets) and ⚙ (settings).
// The entry sheet, the presets list and the settings panel open over it.
//
// Opens two ways: from the toolbar icon (the day view, prefilled with the page
// underneath when ＋ is pressed) and as a small window from a page's "Track
// time" button (the sheet open over the day, for that issue). Vanilla DOM on
// purpose — it starts instantly.
import { weekStartOf } from '../calendar';
import { followToday, headerDate, inWeek, relativeDay, shiftDate, toDateString } from '../dates';
import { elapsedMinutes, formatMinutes, formatSpan, parseDuration } from '../duration';
import { durationToSave, fieldAfterTask, isApplePlatform, isSaveShortcut, isStartKey, saveShortcutKeys } from '../entryForm';
import type { PickedBy } from '../picker';
import { budgetLevel, uninvoicedText, withRunning } from '../entryStats';
import { awayEnds, readIdlePrefill, type IdleAction, type IdlePrompt } from '../idle';
import { lastTimerFor, offersLastTimer, type LastTimer } from '../lastTimer';
import { isHeld, POLL } from '../maintenance';
import { call, CallError, errorText, t } from '../messaging';
import { pageIssue, withSelection } from '../page';
import { defaultPresetName, filterPresets, hasPreset, presetRows, presetsFor, removePreset, renamePreset, savePreset, type Preset, type PresetRow } from '../presets';
import { getConnecting, getLastTimer, getMappings, getPresets, getSettings, savePresets, saveSettings, setConnecting, type Connecting } from '../storage';
import { takesTimeOn } from '../projectDates';
import { composeNotes, entryMatchesIssue, suggest, topSuggestions } from '../suggest';
import { DEFAULT_SETTINGS, type Entry, type Issue, type Mappings, type ProjectStats, type Settings, type State, type WeekSheet } from '../types';
import { weekDays } from '../week';
import { DEFAULT_DOMAIN, isWorkspaceName, workspaceName } from '../workspace';
import { calendarPanel, type Calendar } from './calendar';
import { budgetPie, el, icon, ICON_CHART, ICON_GEAR, ICON_PENCIL, svg } from './dom';
import { insightsPanel, type Insights } from './insights';
import { endedLabel } from './ended';
import { projectPicker, taskPicker } from './picker';
import { noWidow, noWidowWork } from '../widow';
import { fullTitle, hideTip, hoverTip, setTip, withTip } from './tip';

const app = document.getElementById('app')!;
const isWindow = new URLSearchParams(location.search).has('window');
/** Why the keyboard shortcut started nothing: said once, in the sheet it opened instead. */
let refusal = new URLSearchParams(location.search).get('refused') ?? '';
/** Idle time removed from a timer, opened here to be added as a new entry (board #333). */
const idleEntry = isWindow ? readIdlePrefill(location.search) : null;
/** Its time is off the timer: another try at saving only adds the entry. */
let idleTaken = false;
/** Opened by a click on the idle notification: the day with its question, in a window of its own. */
const isQuestion = !isWindow && new URLSearchParams(location.search).has('ask');
if (isWindow || isQuestion) document.body.classList.add('window');

let state: State = { connected: false, running: null, projects: [], entries: [], weekStart: '', weekLocked: false, projectStats: {}, fetchedAt: 0, pulseToken: '', skewMs: 0, downUntil: null, live: false };
let settings: Settings = DEFAULT_SETTINGS;
/** The page or issue a new timer is about: handed over by a page, or the tab under the toolbar popup. */
let issue: Issue | null = null;
let mappings: Mappings = {};
let recent: string[] = [];
let tick: number | undefined;
let watch: number | undefined;

// What is on screen. The day list is the base; everything else opens over it.
let view: 'main' | 'insights' = 'main';
let selectedDate = toDateString(new Date());
let sheet: WeekSheet = { entries: [], weekStart: '', weekLocked: false, projectStats: {} };
let errorMessage = '';
/** Idle time nobody has answered for, shown above the day until it is answered (the notification is easy to miss). */
let idle: IdlePrompt | null = null;
/** Why the last answer to it did not go through; kept here so a redraw does not lose it. */
let idleError = '';
/** The question put away with its ×, until it has more to ask or the popup is opened again. */
let idleLater: string | null = null;
const idleKey = (ask: IdlePrompt): string => `${ask.id}|${ask.minutes}`;
/** A sign-in started on the options page and still waiting for approval. */
let connecting: Connecting | null = null;
let formOpen = false;
let editing: Entry | null = null;
// the row's time was clicked: the sheet opens with the duration selected (board #520)
/** What was clicked on a row, so the sheet opens ready to change it. */
type EntryField = 'project' | 'task' | 'notes' | 'duration';
let focusField: EntryField | null = null;
let presetsOpen = false;
let settingsOpen = false;
let settingsTab: 'settings' | 'shortcuts' = 'settings';
let insights: Insights | null = null;
/** The month, while it is open over the day. */
let calendar: Calendar | null = null;
/** Redrawn every few seconds while a clock runs: the running row, its day in the strip, the banner. */
let tickers: (() => void)[] = [];

// Saved starting points and the last timer (board #268), both per workspace.
let presets: Preset[] = [];
let last: LastTimer | null = null;
let presetQuery = '';
let renaming: string | null = null;
let confirmingDelete: string | null = null;

const today = () => toDateString(new Date());
// Against the server's clock: start times came from the server, so a browser
// running fast would otherwise show work nobody did.
const now = () => Date.now() - state.skewMs;
const workspace = () => settings.workspace;

const shortDate = (date: string): string => new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
/** "Today, Thu Sep 24" or "Tue Sep 22" (board #422). */
const headerLabel = (): string => {
    const day = headerDate(selectedDate, chrome.i18n.getUILanguage());
    return selectedDate === today() ? t('popup_today_date', day) : day;
};

/** The Appearance setting, as the desktop applies it: no attribute follows the system. */
const applyTheme = () => {
    if (settings.appearance === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = settings.appearance;
};

const openInTab = (url: string) => void chrome.tabs.create({ url });

// ---- data --------------------------------------------------------------------

/**
 * The page under the toolbar popup: its title and link, and the selection,
 * read with the activeTab grant the click gave us. A tracker page answers
 * with its adapter's issue instead; pages that cannot be read (chrome://,
 * the store) give nothing.
 */
async function capturePage(): Promise<Issue | null> {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (!tab?.id || !tab.url) return null;
    let selection = '';
    try {
        const [hit] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.getSelection()?.toString() ?? '' });
        selection = typeof hit?.result === 'string' ? hit.result : '';
    } catch {
        // not injectable
    }
    let known: Issue | null = null;
    try {
        known = ((await chrome.tabs.sendMessage(tab.id, { type: 'page:issue' })) as { issue?: Issue | null } | undefined)?.issue ?? null;
    } catch {
        // no content script here
    }
    return withSelection(known ?? pageIssue({ url: tab.url, title: tab.title ?? '', selection }), selection);
}

async function loadSheet(): Promise<void> {
    sheet = await call<WeekSheet>({ type: 'sheet:get', date: selectedDate });
}

async function loadLocal(): Promise<void> {
    presets = await getPresets();
    last = lastTimerFor(await getLastTimer(), workspace());
    mappings = await getMappings();
    recent = Object.values(mappings)
        .sort((a, b) => b.lastUsed - a.lastUsed)
        .map((m) => m.projectId)
        .filter((id, i, arr) => arr.indexOf(id) === i)
        .slice(0, 8);
}

/** What the service worker last kept as the open idle question: there at once, before the server is asked. */
const storedIdle = async (): Promise<IdlePrompt | null> => ((await chrome.storage.local.get('idlePrompt')).idlePrompt as IdlePrompt | undefined) ?? null;

/**
 * Ask for the idle time nobody has answered for. The service worker asks the
 * server, so the total is never less than is pending. Not in the detached
 * window: that one is the entry form.
 */
async function loadIdle(): Promise<void> {
    if (isWindow || !state.connected || !state.running) {
        idle = null;
        return;
    }
    idle = await call<IdlePrompt | null>({ type: 'idle:get' }).catch(() => idle);
    if (!idle) idleError = '';
}

/**
 * A question about a timer left running since another day: open on that day,
 * as the desktop app does, so the question sits in the timer's own row.
 */
async function showAskedDay(): Promise<void> {
    const r = state.running;
    if (!idle || !r || idle.entryId !== r.id || !settings.idleEnabled || r.date === selectedDate) return;
    selectedDate = r.date;
    await loadSheet();
}

async function reload(): Promise<void> {
    state = await call<State>({ type: 'state:get' });
    if (state.connected) await loadSheet();
    await loadLocal();
    await loadIdle();
}

const closeOverlays = () => {
    calendar = null;
    formOpen = false;
    editing = null;
    presetsOpen = false;
    settingsOpen = false;
    renaming = null;
    confirmingDelete = null;
};

/** Run a change on the server, then redraw the day from what the service worker now holds. */
async function act(fn: () => Promise<unknown>, error?: HTMLElement, busy?: HTMLButtonElement): Promise<void> {
    if (busy) busy.disabled = true;
    try {
        await fn();
        await reload();
        errorMessage = '';
        closeOverlays();
        render();
    } catch (e) {
        if (error) error.textContent = errorText(e);
        else {
            errorMessage = errorText(e);
            render();
        }
        if (busy) busy.disabled = false;
    }
}

/** An entry the sheet just put on another day, lit up there for a moment (board #532). */
let flash: { id: string; at: number } | null = null;

/** Starting or resuming a timer jumps to the entry's day, so the running row is on screen. */
const showEntry = (entry: Entry | null | undefined) => {
    if (entry && entry.date !== selectedDate) selectedDate = entry.date;
};

async function goDate(date: string): Promise<void> {
    selectedDate = date;
    try {
        await loadSheet();
        errorMessage = '';
    } catch (e) {
        errorMessage = errorText(e);
    }
    render();
}

const shiftWeek = (weeks: number) => void goDate(shiftDate(selectedDate, weeks * 7));

const stopTimer = (busy?: HTMLButtonElement) => void act(() => call({ type: 'timer:stop' }), undefined, busy);
const resumeEntry = (entry: Entry, busy?: HTMLButtonElement) =>
    void act(() => call<State>({ type: 'timer:resume', entryId: entry.id, projectId: entry.project_id }).then(() => showEntry(entry)), undefined, busy);

const openForm = (entry: Entry | null, field?: EntryField) => {
    if (entry && (entry.locked || sheet.weekLocked)) return;
    editing = entry;
    focusField = field ?? null;
    formOpen = true;
    presetsOpen = false;
    settingsOpen = false;
    render();
};

// Minutes the running timer has accrued beyond the stored `minutes` the
// server summed — added to the totals the timer belongs in, on each tick.
const runningExtra = (): number => (state.running ? Math.max(0, elapsedMinutes(state.running, now()) - state.running.minutes) : 0);

const projectById = (id: string) => state.projects.find((p) => p.id === id) ?? null;
/** The project's code, unless Settings hides them. */
const codeOf = (projectId: string): string | null => (settings.showCodes ? (projectById(projectId)?.code ?? null) : null);
/** "Ended Dec 23" when that keeps a timer from being started on the project today, else ''. */
const cannotStart = (projectId: string): string => (takesTimeOn(projectById(projectId), today()) ? '' : endedLabel(projectById(projectId), today()));

const statsFor = (entry: Entry): ProjectStats | null => {
    const stats = sheet.projectStats?.[entry.project_id];
    if (!stats) return null;
    const r = state.running;
    const extra = runningExtra();
    // Stats marked live_included hold the running time already.
    if (!r || r.project_id !== entry.project_id || !extra || stats.live_included) return stats;
    return withRunning(stats, extra, r.is_billable);
};


// ---- the day view --------------------------------------------------------------

function toggleCalendar(): void {
    const opening = !calendar;
    closeOverlays();
    if (opening) {
        calendar = calendarPanel({
            selected: () => selectedDate,
            today,
            sheet: () => sheet,
            now,
            codeOf,
            pick: (date) => {
                calendar = null;
                render();
                if (date !== selectedDate) void goDate(date);
            },
            resized: () => fitCalendar(),
        });
    }
    render();
    calendar?.focusSelected();
}

/** The month floats over the day: a short day grows to hold it. */
function fitCalendar(): void {
    const popout = document.querySelector<HTMLElement>('.calendar-popout');
    const main = document.querySelector<HTMLElement>('.main');
    if (popout && main) main.style.minHeight = `${popout.offsetTop + popout.offsetHeight + 8}px`;
}

function header(): HTMLElement {
    const toggleInsights = () => {
        view = view === 'insights' ? 'main' : 'insights';
        presetsOpen = false;
        settingsOpen = false;
        render();
    };
    const actions = el('div', { class: 'header-actions' });
    if (view === 'insights') {
        // the panel's name sits where the chart button was; the way back is on the left
        const back = el('button', { type: 'button', class: 'header-back', text: `‹ ${t('popup_back_to_timers')}` });
        back.addEventListener('click', toggleInsights);
        actions.append(el('span', { class: 'header-label', text: t('popup_insights') }));
        return el('header', { class: 'header' }, [back, actions]);
    }
    if (selectedDate !== today()) {
        const jump = el('button', { type: 'button', title: t('header_jump_today'), text: `${t('header_today')} ⤴︎` });
        jump.addEventListener('click', () => void goDate(today()));
        actions.append(jump);
    }
    const month = el('button', { type: 'button', class: `header-calendar${calendar ? ' active' : ''}`, title: t('calendar_title'), 'aria-label': t('calendar_title'), 'aria-expanded': String(!!calendar) }, [icon('calendar', 14)]);
    month.addEventListener('click', toggleCalendar);
    actions.append(month);
    const chart = el('button', { type: 'button', title: t('popup_insights') }, [svg('icon-chart', 13, ICON_CHART)]);
    chart.addEventListener('click', toggleInsights);
    actions.append(chart);
    const title = el('span', { class: 'header-title' }, [headerLabel()]);
    return el('header', { class: 'header' }, [title, actions]);
}

function weekStrip(): HTMLElement {
    const prev = el('button', { type: 'button', class: 'week-nav', title: t('popup_prev_week'), text: '‹' });
    const next = el('button', { type: 'button', class: 'week-nav', title: t('popup_next_week'), text: '›' });
    prev.addEventListener('click', () => shiftWeek(-1));
    next.addEventListener('click', () => shiftWeek(1));
    const strip = el('div', { class: 'week' }, [prev]);
    // no week fetched yet (an error on first load): still draw the days around the selected one
    const weekStart = sheet.weekStart || weekStartOf(selectedDate);
    for (const day of weekDays(weekStart, sheet.entries, now())) {
        const total = el('span', { class: 'day-total', text: formatMinutes(day.minutes) });
        if (state.running?.date === day.date) {
            tickers.push(() => (total.textContent = formatMinutes(weekDays(weekStart, sheet.entries, now()).find((d) => d.date === day.date)?.minutes ?? 0)));
        }
        const button = el('button', { type: 'button', class: `day${day.date === selectedDate ? ' selected' : ''}` }, [el('span', { class: 'day-letter', text: day.letter }), total]);
        button.addEventListener('click', () => void goDate(day.date));
        strip.append(button);
    }
    strip.append(next);
    return strip;
}

const dayEntries = (): Entry[] => sheet.entries.filter((e) => e.date === selectedDate);

/** Only an empty today offers the last timer. Once there are rows, each has its own ▶ and ■, and no row ever moves. */
const showLastTimer = (): boolean =>
    !state.running && !sheet.weekLocked && inWeek(today(), sheet.weekStart) && offersLastTimer(last?.date, selectedDate, today(), dayEntries().length);

/** An earlier day's timer, with the two ways to go on. A value stored before the client was looks it up. */
function lastTimerCard(): HTMLElement | '' {
    if (!showLastTimer() || !last) return '';
    const l = last;
    const resume = el('button', { type: 'button', text: t('newday_resume_old') });
    resume.addEventListener('click', () => void act(() => call<State>({ type: 'timer:resume', entryId: l.entry_id, projectId: l.project_id, keepDate: true }).then((s) => showEntry(s.running)), undefined, resume));
    const start = el('button', { type: 'button', class: 'last-timer-main' }, [icon('play', 12), t('newday_start_today')]);
    start.addEventListener('click', () => void act(() => call<State>({ type: 'timer:start-again' }).then((s) => showEntry(s.running)), undefined, start));
    // going on with the old entry is time on its own day; starting it again is time today
    resume.disabled = !takesTimeOn(projectById(l.project_id), l.date);
    start.disabled = !!cannotStart(l.project_id);
    return el('section', { class: 'last-timer' }, [
        el('p', { class: 'last-timer-head' }, [el('span', { text: t('popup_last_active') }), el('span', { class: 'last-timer-day', text: relativeDay(l.date, today(), chrome.i18n.getUILanguage()) })]),
        el('div', { class: 'last-timer-work' }, [
            el('div', { class: 'entry-text' }, [
                projectName(l.project),
                workLine(l),
                aboutLine(l.client ?? projectById(l.project_id)?.client, cannotStart(l.project_id)),
                statsLine(l.project_id),
            ]),
            l.minutes !== null ? el('span', { class: 'entry-time', text: formatMinutes(l.minutes) }) : '',
        ]),
        el('div', { class: 'last-timer-actions' }, [resume, start]),
    ]);
}

/** Whether the running timer has its own row in the day that is shown. */
const runningRowShown = (): boolean => !!state.running && dayEntries().some((e) => e.id === state.running!.id);

/** The question that stands for the running timer, whether or not its card was put away. */
function openIdle(): IdlePrompt | null {
    // switched off in Settings: no question, though the worker keeps it for when it is switched on again
    return idle && idle.entryId === state.running?.id && settings.idleEnabled ? idle : null;
}

/** When the person was away: "12:40 to 13:24", or how many absences between two times. */
function idleWhen(ask: IdlePrompt): string {
    const ends = awayEnds(ask.since, ask.until ?? null, chrome.i18n.getUILanguage(), now());
    if (!ends) return '';
    return (ask.absences ?? 1) > 1 ? t('idle_absences', String(ask.absences), ends.from, ends.to) : t('idle_range', ends.from, ends.to);
}

/**
 * Idle time nobody has answered for, with its four answers. It
 * stays until one is picked: here, in the notification or on another device.
 * It floats over the timers below, pointing up at the one it is about: the
 * running row, or the banner that stands in for the row while another day is
 * shown. Those already name the project; `project` is for when neither is there.
 */
function idleAsk(project = ''): HTMLElement | '' {
    const ask = openIdle();
    if (!ask || idleLater === idleKey(ask)) return '';
    const span = formatSpan(ask.minutes, { hour: t('unit_hour'), minute: t('unit_minute'), day: t('unit_day'), week: t('unit_week') });
    const error = el('p', { class: 'error', text: idleError });
    const buttons: HTMLButtonElement[] = [];
    const choice = (className: string, label: string, action: IdleAction): HTMLButtonElement => {
        const button = el('button', { type: 'button', class: className, text: label });
        buttons.push(button);
        button.addEventListener('click', async () => {
            buttons.forEach((b) => (b.disabled = true));
            try {
                // with the total shown here: the answer is to what was read. A
                // question kept by an older version has whole minutes only.
                if (action === 'discard_new_entry') await call({ type: 'idle:new-entry', id: ask.id });
                else await call({ type: 'idle:answer', id: ask.id, action, seconds: ask.seconds ?? ask.minutes * 60, thresholdSeconds: ask.thresholdSeconds });
                idleError = '';
                await reload();
                // an entry form opened meanwhile keeps what was typed in it
                if (!formOpen) closeOverlays();
            } catch (e) {
                // the question stands: show why, and ask again what there is to answer
                idleError = errorText(e);
                await loadIdle().catch(() => undefined);
            }
            if (!formOpen) render();
        });
        return button;
    };
    const later = el('button', { type: 'button', class: 'idle-ask-later', title: t('idle_later'), 'aria-label': t('idle_later'), text: '×' });
    later.addEventListener('click', () => {
        // not an answer: the row and the toolbar mark stay amber
        idleLater = idleKey(ask);
        if (isQuestion) window.close();
        render();
    });
    return el('section', { class: `idle-ask${project ? ' loose' : ''}`, role: 'alert' }, [
        later,
        el('div', { class: 'idle-ask-head' }, [
            el('p', { class: 'idle-ask-title', text: t('idle_title', span) }),
            el('p', { class: 'idle-ask-text', text: idleWhen(ask) }),
        ]),
        project ? el('p', { class: 'idle-ask-text', text: project }) : '',
        el('div', { class: 'idle-ask-actions' }, [
            choice('btn-primary', t('idle_remove_keep', span), 'discard_keep'),
            choice('btn-outline', t('idle_remove_stop', span), 'discard_stop'),
            choice('btn-outline', t('idle_new_entry', span), 'discard_new_entry'),
            choice('link idle-ask-keep', t('idle_keep'), 'keep'),
        ]),
        error,
    ]);
}

/** The question while the running timer has no row in the list: under its banner, or by itself. */
function idleElsewhere(banner: HTMLElement | ''): HTMLElement | '' {
    if (!openIdle() || runningRowShown()) return banner;
    if (!banner) return idleAsk(state.running?.project ?? '');
    banner.classList.add('asking');
    return el('div', { class: 'idle-host' }, [banner, idleAsk()]);
}

/** Tallest the list may grow for the card: the browser gives a popup 600 pixels in all. */
const MAX_POPUP = 600;

/** The card floats, so it takes no room by itself: grow the list to hold it, and scroll it into sight. */
function fitIdleCard(): void {
    const card = document.querySelector<HTMLElement>('.idle-ask:not(.loose)');
    const list = document.querySelector<HTMLElement>('.entries');
    const main = document.querySelector<HTMLElement>('.main');
    if (!card || !list || !main) return;
    const needed = card.getBoundingClientRect().bottom - list.getBoundingClientRect().top + 14;
    if (!isWindow && !isQuestion) {
        const room = MAX_POPUP - (main.offsetHeight - list.offsetHeight);
        const height = Math.min(needed, room);
        if (height > list.offsetHeight) list.style.minHeight = list.style.maxHeight = `${height}px`;
    }
    if (list.contains(card)) {
        const over = card.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 14;
        if (over > 0) list.scrollTop += over;
    }
}

/** A timer running on a day other than the one shown, pinned above the list as a jump target. */
function runningElsewhere(): HTMLElement | '' {
    const r = state.running;
    if (!r || r.date === selectedDate) return '';
    const time = el('span', { class: 'running-elsewhere-time', text: formatMinutes(elapsedMinutes(r, now())) });
    tickers.push(() => (time.textContent = formatMinutes(elapsedMinutes(r, now()))));
    const banner = el('button', { type: 'button', class: 'running-elsewhere' }, [
        el('span', { class: 're-head' }, [
            el('span', { class: 'dot-live' }),
            el('span', { class: 'running-elsewhere-text', text: t('popup_running_since', shortDate(r.date)) }),
            el('span', { class: 'running-elsewhere-jump', text: '⤴︎' }),
        ]),
        el('span', { class: 're-divider' }),
        el('span', { class: 're-entry' }, [
            el('span', { class: 're-text' }, [
                fullTitle(el('span', { class: 're-project clamp-2', text: noWidow(r.project ?? '') }), r.project ?? ''),
                fullTitle(el('span', { class: 're-sub clamp-2', text: noWidow([r.task, r.notes].filter(Boolean).join(' - ')) || ' ' }), [r.task, r.notes].filter(Boolean).join(' - ')),
            ]),
            time,
        ]),
    ]);
    banner.addEventListener('click', () => void goDate(r.date));
    return banner;
}

/** A small open-in-browser link to the project in the workspace. */
function openProjectIcon(projectId: string): HTMLElement {
    const href = `${workspace()}/projects/${projectId}`;
    const link = el('a', { class: 'entry-open', href, target: '_blank', rel: 'noopener', 'aria-label': t('entry_view_project') });
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '11');
    svg.setAttribute('height', '11');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M9 2.5h4.5V7M13.5 2.5 7 9M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3');
    for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.5'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) path.setAttribute(k, v);
    svg.append(path);
    link.append(svg);
    hoverTip(link, () => t('entry_view_project'));
    link.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openInTab(href);
    });
    return link;
}

const isEditable = (entry: Entry): boolean => !entry.locked && !sheet.weekLocked;
const ticksWithTimer = (entry: Entry): boolean => !!state.running && (!!entry.timer_started_at || state.running.project_id === entry.project_id);

/** Part of a row's text that a click edits; only it is underlined when pointed at. */
function fieldText(text: string, edit?: () => void, cls = ''): HTMLElement {
    const part = el('span', { class: `entry-field${cls}`, text });
    if (edit)
        part.addEventListener('click', (e) => {
            e.stopPropagation();
            edit();
        });
    return part;
}
type Edit = (field: EntryField) => void;
const fieldEdit = (edit: Edit | undefined, field: EntryField) => edit && (() => edit(field));

/** Two lines at most, then "…"; hovering a cut one shows it whole (issue 531). */
function projectName(project: string | null, edit?: Edit): HTMLElement {
    return fullTitle(el('span', { class: 'entry-project clamp-2' }, [fieldText(noWidow(project ?? ''), fieldEdit(edit, 'project'))]), project ?? '');
}

/** `task - notes`: wraps as one text, is clicked as two. */
function workLine({ task, notes }: Pick<Entry, 'task' | 'notes'>, edit?: Edit): HTMLElement | '' {
    if (!task && !notes) return '';
    const work = noWidowWork(task, notes);
    const line = el('span', { class: 'entry-sub clamp-2' }, [
        task ? fieldText(work.task, fieldEdit(edit, 'task')) : '',
        work.dash,
        notes ? fieldText(work.notes, fieldEdit(edit, 'notes')) : '',
    ]);
    return fullTitle(line, [task, notes].filter(Boolean).join(' - '));
}

/** One quiet line for what is about the project rather than the work: the client, which alone gives way when it is long, then the rest. */
function aboutLine(client: string | null | undefined, ended: string, edit?: Edit): HTMLElement | '' {
    if (!client && !ended) return '';
    return el('span', { class: 'entry-about' }, [
        client ? fullTitle(fieldText(client, fieldEdit(edit, 'project'), ' entry-client'), client) : '',
        ended ? el('span', { class: 'entry-stat', text: ended }) : '',
    ]);
}

/** A long code loses its middle, not its end: codes that share a start differ there. Whole on hover. */
function codeBadge(code: string): HTMLElement {
    const chars = Array.from(code);
    const TAIL = 9;
    const parts = chars.length > TAIL + 4 ? [el('span', { class: 'mt-head', text: chars.slice(0, -TAIL).join('') }), el('span', { text: chars.slice(-TAIL).join('') })] : [code];
    return fullTitle(el('span', { class: 'entry-code' }, parts), code);
}

/**
 * The project's code, then what is not invoiced yet, in hours and money, and the budget used: a symbol
 * and a number each, the words in the tooltip. A line of its own, so a long client moves nothing.
 * The last timer's card has no entry, and so only the code.
 */
function statsLine(projectId: string, entry?: Entry): HTMLElement | '' {
    const parts: HTMLElement[] = [];
    const code = codeOf(projectId);
    if (code) parts.push(codeBadge(code));
    const stats = entry && statsFor(entry);
    if (entry && stats) parts.push(...totals(entry, stats));
    // nothing to say: no empty line either
    return parts.length ? el('span', { class: 'entry-about entry-stats' }, parts) : '';
}

function totals(entry: Entry, stats: ProjectStats): HTMLElement[] {
    const parts: HTMLElement[] = [];
    // the server leaves out what a person may not see
    const open = () => uninvoicedText(statsFor(entry) ?? stats, settings, chrome.i18n.getUILanguage());
    if (open()) {
        const number = el('span');
        const uninvoiced = withTip(el('span', { class: 'entry-stat' }, [icon('stack', 10), number]), '');
        const draw = () => {
            number.textContent = open();
            setTip(uninvoiced, `${t('entry_uninvoiced')}: ${open()}`);
        };
        draw();
        if (ticksWithTimer(entry)) tickers.push(draw);
        parts.push(uninvoiced);
    }
    if (settings.showBudgets && stats.budget_pct != null) {
        const budget = el('span', { class: `entry-stat budget ${budgetLevel(stats.budget_pct)}` }, [budgetPie(stats.budget_pct, 12), `${stats.budget_pct}%`]);
        parts.push(withTip(budget, `${t('entry_budget')}: ${stats.budget_pct}%`));
    }
    return parts;
}

/** What an entry is about: project, task and notes, client, then code, uninvoiced and budget. A click edits it. */
function entryText(entry: Entry): HTMLElement {
    const editable = isEditable(entry);
    const edit: Edit | undefined = editable ? (field) => openForm(entry, field) : undefined;
    // agentic work: what the Claude Code hook measured on this timer
    let waiting: HTMLElement | '' = '';
    if (entry.agent_waiting || (entry.waiting_minutes ?? 0) > 0) {
        const label = entry.agent_waiting && !(entry.waiting_minutes ?? 0) ? t('popup_waiting_now') : `⏳ ${t('popup_waiting', String(entry.waiting_minutes ?? 0))}${entry.agent_waiting ? ' …' : ''}`;
        waiting = el('span', { class: `entry-waiting${entry.agent_waiting ? ' live' : ''}`, text: label });
    }
    const text = el('div', { class: `entry-text${editable ? ' editable' : ''}`, ...(editable ? { title: t('popup_edit_entry') } : {}) }, [
        projectName(entry.project, edit),
        entry.project_id ? openProjectIcon(entry.project_id) : '',
        waiting,
        workLine(entry, edit),
        aboutLine(projectById(entry.project_id)?.client, editable && !entry.timer_started_at ? cannotStart(entry.project_id) : '', edit),
        statsLine(entry.project_id, entry),
    ]);
    if (editable) text.addEventListener('click', () => openForm(entry));
    return text;
}

function entryTime(entry: Entry): HTMLElement {
    const editable = isEditable(entry);
    // the time is a way into the same sheet, landing in the time field (board #520)
    const time = editable
        ? el('button', { type: 'button', class: 'entry-time editable', title: t('popup_edit_entry'), text: formatMinutes(elapsedMinutes(entry, now())) })
        : el('span', { class: 'entry-time', text: formatMinutes(elapsedMinutes(entry, now())) });
    if (editable) time.addEventListener('click', () => openForm(entry, 'duration'));
    if (ticksWithTimer(entry)) tickers.push(() => (time.textContent = formatMinutes(elapsedMinutes(entry, now()))));
    return time;
}

/** Lights up an entry the sheet just put on this day. */
function markFlash(node: HTMLElement, entry: Entry): void {
    if (flash?.id !== entry.id) return;
    // a redraw mid-fade picks the fade up where it was rather than restarting it
    node.classList.add('flash');
    node.style.animationDelay = `-${Date.now() - flash.at}ms`;
}

function entryRow(entry: Entry): HTMLElement {
    const running = !!entry.timer_started_at;
    const children: (Node | string)[] = [entryText(entry), entryTime(entry)];
    if (running) {
        const stop = el('button', { type: 'button', class: 'entry-btn stop', title: t('popup_stop') }, [icon('stop', 11)]);
        stop.addEventListener('click', () => stopTimer(stop));
        children.push(stop);
    } else if (isEditable(entry)) {
        const play = el('button', { type: 'button', class: 'entry-btn play', title: t('popup_resume_title') }, [icon('play', 14)]);
        play.disabled = !!cannotStart(entry.project_id);
        play.addEventListener('click', () => resumeEntry(entry, play));
        children.push(play);
    }
    if (entry.locked) children.push(el('span', { class: 'entry-lock', title: t('popup_invoiced'), text: '🔒' }));
    // a closed week has no play buttons: hold the lock's place where other rows have one
    else if (sheet.weekLocked && !running && dayEntries().some((e) => e.locked)) children.push(el('span', { class: 'entry-lock' }));
    // idle time nobody has answered for is part of the running timer: its clock includes it
    const asking = running && !!openIdle();
    if (asking) children.push(idleAsk());

    const row = el('div', { class: `entry${running ? ' running' : ''}${asking ? ' asking' : ''}`, 'data-entry': entry.id }, children);
    // The link stands right after the first line of the name, however the rest
    // of it wraps; only the laid-out text says where that is.
    const placeLink = () => {
        const firstLine = row.querySelector('.entry-project .entry-field')?.getClientRects()[0];
        const link = row.querySelector<HTMLElement>('.entry-open');
        if (firstLine && link) link.style.left = `${firstLine.right - link.parentElement!.getBoundingClientRect().left}px`;
    };
    row.addEventListener('mouseenter', placeLink);
    row.addEventListener('focusin', placeLink);
    requestAnimationFrame(placeLink); // a redrawn row can be under the pointer already
    markFlash(row, entry);
    return row;
}

function entriesList(): HTMLElement {
    const entries = dayEntries();
    const offered = showLastTimer();
    // The last timer's card says all an empty today has to say: no blank list
    // under it, unless something opened over the day needs the room.
    const list = el('main', { class: `entries${offered && !presetsOpen && !settingsOpen ? ' compact' : ''}` });
    if (errorMessage) list.append(el('p', { class: 'error', text: errorMessage }));
    if (sheet.weekLocked) list.append(el('p', { class: 'muted locked-note', text: t('popup_week_locked') }));
    if (!entries.length && !offered) {
        const empty = el('div', { class: `empty${state.running ? ' raised' : ''}` });
        if (!sheet.weekLocked) {
            const add = el('button', { type: 'button', class: 'btn-outline', text: selectedDate === today() ? t('popup_new_timer') : t('popup_add_entry') });
            add.addEventListener('click', () => openForm(null));
            empty.append(add);
        }
        list.append(empty);
    }
    for (const entry of entries) list.append(entryRow(entry));
    return list;
}

function footer(): HTMLElement {
    const left = el('div', { class: 'footer-left' });
    if (!sheet.weekLocked) {
        const add = el('button', { type: 'button', title: t('popup_new_entry'), text: '＋' });
        add.addEventListener('click', () => openForm(null));
        const star = el('button', { type: 'button', class: presetsOpen ? 'active' : '', title: t('popup_presets'), text: '☆' });
        star.addEventListener('click', () => {
            presetsOpen = !presetsOpen;
            settingsOpen = false;
            presetQuery = '';
            renaming = null;
            confirmingDelete = null;
            render();
        });
        left.append(add, star);
    }
    const gear = el('button', { type: 'button', class: settingsOpen ? 'active' : '', title: t('popup_settings') }, [svg('icon-gear', 15, ICON_GEAR)]);
    gear.addEventListener('click', () => {
        settingsOpen = !settingsOpen;
        settingsTab = 'settings';
        presetsOpen = false;
        render();
    });
    return el('footer', { class: 'footer' }, [left, el('div', { class: 'footer-right' }, [gear])]);
}

// ---- overlays ------------------------------------------------------------------

/** The entry sheet: a new timer or a logged block, or an existing entry's project, task, date, duration and notes. */
function entrySheet(): HTMLElement {
    const from = editing ? null : issue;
    const ranked = suggest(from, state.projects, mappings, recent);
    const suggested = topSuggestions(ranked, editing ? editing.date : selectedDate);
    let projectId = editing ? editing.project_id : (suggested[0]?.project.id ?? '');
    let taskId = editing ? (editing.task_id ?? '') : (suggested[0]?.taskId ?? '');

    const error = el('p', { class: 'error' });
    error.textContent = refusal;
    refusal = '';
    // no Tab stop, so Tab walks the fields in order: task, date, duration, notes
    const presetButton = el('button', { type: 'button', class: 'link preset-save', tabindex: '-1' });
    // ⌘↵ / Ctrl+↵ saves from any field (board #398); the keycap says so.
    const apple = isApplePlatform((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform);
    const submitLabel = el('span');
    const submit = el('button', { type: 'button', class: 'btn-primary', 'aria-keyshortcuts': apple ? 'Meta+Enter' : 'Control+Enter' }, [
        submitLabel,
        el(
            'span',
            { class: 'kbd-keys', 'aria-hidden': 'true' },
            saveShortcutKeys(apple, t('popup_key_ctrl')).map((key) => el('kbd', { class: 'kbd-hint', text: key })),
        ),
    ]);
    const notice = el('p', { class: 'muted notice' });

    const date = el('input', { type: 'date', class: 'sheet-date' });
    date.value = editing ? editing.date : selectedDate;
    /** The day the time is for. */
    const day = () => date.value || selectedDate;
    const todayButton = el('button', { type: 'button', class: 'sheet-today', tabindex: '-1', text: t('header_today') });
    todayButton.addEventListener('click', () => {
        date.value = today();
        date.dispatchEvent(new Event('change'));
    });
    // The prefill: only a changed duration rebases a live timer.
    const openedDuration = editing ? formatMinutes(elapsedMinutes(editing, now())) : idleEntry ? formatMinutes(idleEntry.minutes) : '';
    const duration = el('input', { type: 'text', class: `duration${editing?.timer_started_at ? ' live' : ''}`, placeholder: '0:00', autocomplete: 'off' });
    duration.value = openedDuration;
    const notes = el('textarea', { rows: '2', class: 'sheet-notes', placeholder: t('popup_notes_placeholder') });
    notes.value = editing ? (editing.notes ?? '') : from ? composeNotes(from, settings.noteFormat) : '';
    const autosize = () => {
        notes.style.height = 'auto';
        notes.style.height = `${Math.min(notes.scrollHeight, 120)}px`;
    };
    notes.addEventListener('input', autosize);

    // What the button does follows the duration, the desktop's rule: empty
    // starts a timer, a value logs a finished block. A timer can only start today.
    const syncSubmit = () => {
        const logging = duration.value.trim() !== '' || date.value !== today();
        // What the duration reads as goes on the button ("Log 1:03" for "1h3"),
        // so a shorthand is confirmed before it is saved.
        const typed = duration.value.trim() ? parseDuration(duration.value) : null;
        submitLabel.textContent = editing ? t('popup_save') : typed !== null ? t('popup_log_duration', formatMinutes(typed)) : logging || idleEntry ? t('popup_log') : t('popup_start');
        // an entry that is already there can still be changed
        const kept = !!editing && editing.project_id === projectId && editing.date === day();
        submit.disabled = !projectId || !(kept || takesTimeOn(projectById(projectId), day()));
        notice.textContent = t('popup_switch_note', state.running?.project ?? '');
        notice.hidden = !(state.running && !editing && !logging);
        todayButton.hidden = date.value === today();
    };
    duration.addEventListener('input', syncSubmit);
    date.addEventListener('change', () => {
        picker.refresh();
        syncSubmit();
    });

    // The starting point this sheet describes, offered as a preset once it has
    // a project; already saved, the control says so instead of offering again.
    const presetDraft = () => (projectId ? { name: defaultPresetName(projectById(projectId), taskId), project_id: projectId, task_id: taskId, workspace: workspace() } : null);
    const syncPreset = () => {
        const draft = presetDraft();
        presetButton.hidden = !!editing || !draft;
        if (!draft) return;
        const saved = hasPreset(presets, draft);
        presetButton.textContent = saved ? `★ ${t('popup_preset_saved')}` : `☆ ${t('popup_preset_save')}`;
        presetButton.disabled = saved;
    };
    presetButton.addEventListener('click', async () => {
        const draft = presetDraft();
        if (!draft) return;
        presets = savePreset(presets, draft);
        await savePresets(presets);
        syncPreset();
    });

    const renderTasks = () => {
        const tasks = projectById(projectId)?.tasks ?? [];
        if (!tasks.some((task) => task.id === taskId)) taskId = '';
        tasksField.setOptions(tasks, taskId);
        syncPreset();
        syncSubmit();
    };
    // A pick moves on to the next field that needs an answer: project, Return,
    // task, Return, and a new timer is at its notes, where one more Return
    // starts it. Tab keeps to the order on the sheet, as on the desktop.
    const sheetNow = () => ({ editing: !!editing, today: date.value === today(), duration: duration.value });
    const afterTask = (by: PickedBy) => ({ date, duration, notes })[by === 'tab' ? 'date' : fieldAfterTask(sheetNow())].focus();
    const tasksField = taskPicker({
        onChange: (id) => {
            taskId = id;
            syncPreset();
        },
        onPicked: afterTask,
        onBack: () => picker.open(),
    });
    notes.addEventListener('keydown', (e) => {
        if (!isStartKey(e, notes.value, sheetNow())) return;
        e.preventDefault();
        if (!submit.disabled) submit.click();
    });

    const picker = projectPicker({
        projects: ranked.map((s) => s.project),
        suggested,
        value: projectId,
        day,
        onChange: (id) => {
            // the same project again keeps its task
            if (id !== projectId) taskId = suggested.find((s) => s.project.id === id)?.taskId ?? '';
            projectId = id;
            renderTasks();
        },
        onPicked: (by) => (projectById(projectId)?.tasks.length ? tasksField.open() : afterTask(by)),
        onCreate: () => openInTab(`${workspace()}/projects/create`),
    });

    const close = () => {
        if (isWindow) {
            void call({ type: 'issue:pending:clear' }).finally(() => window.close());
            return;
        }
        formOpen = false;
        editing = null;
        render();
    };

    submit.addEventListener('click', async () => {
        if (!projectId) return;
        const checked = durationToSave({
            typed: duration.value,
            opened: openedDuration,
            mode: !editing ? 'new' : editing.timer_started_at ? 'running' : 'stopped',
            today: date.value === today(),
        });
        if (!checked.ok) {
            error.textContent = t('popup_error_duration');
            return;
        }
        const { minutes } = checked;
        // the time away needs an entry to go to: without a duration this would start a timer instead
        if (idleEntry && !minutes) {
            error.textContent = t('popup_error_duration');
            return;
        }
        const taskIdOrNull = taskId || null;
        submit.disabled = true;
        if (!editing && minutes === null) submitLabel.textContent = t('popup_starting');
        try {
            // the timer stops and the time comes off it only now, with the entry that takes it
            // (one request for both; two only on a workspace that is not upgraded yet)
            if (idleEntry && !idleEntry.together && !idleTaken) {
                idleTaken = await call<boolean>({ type: 'idle:take', id: idleEntry.id, seconds: idleEntry.seconds, thresholdSeconds: idleEntry.thresholdSeconds });
                if (!idleTaken) throw new Error(t('idle_changed'));
            }
            let entry: Entry | null;
            if (editing) {
                entry = await call<Entry>({ type: 'entry:update', id: editing.id, projectId, taskId: taskIdOrNull, notes: notes.value, date: date.value, minutes });
            } else if (minutes !== null) {
                entry = await call<Entry>({ type: 'entry:add', issue: from, projectId, taskId: taskIdOrNull, date: date.value, minutes, notes: notes.value, ...(idleEntry?.together ? { idle: { id: idleEntry.id, seconds: idleEntry.seconds, thresholdSeconds: idleEntry.thresholdSeconds } } : {}) });
            } else {
                entry = await call<Entry>({ type: 'timer:start', issue: from, projectId, taskId: taskIdOrNull, notes: notes.value });
            }
            if (isWindow) {
                window.close();
                return;
            }
            issue = null;
            // saved onto another day: go there and light the row up
            const moved = !!entry && (editing || minutes !== null) && entry.date !== selectedDate;
            showEntry(entry);
            await reload();
            errorMessage = '';
            closeOverlays();
            if (moved && entry) {
                const lit = (flash = { id: entry.id, at: Date.now() });
                setTimeout(() => {
                    if (flash === lit) flash = null;
                }, 2000);
            }
            render();
            if (moved && entry) document.querySelector(`[data-entry="${entry.id}"]`)?.scrollIntoView({ block: 'nearest' });
        } catch (e) {
            error.textContent = errorText(e);
            submit.disabled = false;
            syncSubmit();
        }
    });

    const actions = el('div', { class: 'sheet-actions' });
    if (editing && !editing.timer_started_at) {
        const id = editing.id;
        const remove = el('button', { type: 'button', class: 'link danger sheet-delete', text: t('popup_delete') });
        // Two clicks and no dialog: the first only asks.
        let armed = false;
        remove.addEventListener('click', () => {
            if (!armed) {
                armed = true;
                remove.textContent = t('popup_delete_confirm');
                return;
            }
            void act(() => call({ type: 'entry:delete', id }), error, remove);
        });
        actions.append(remove);
    }
    const cancel = el('button', { type: 'button', class: 'btn-outline', text: t('popup_cancel') });
    cancel.addEventListener('click', close);
    actions.append(cancel, submit);

    renderTasks();

    // title left, the projects on the web right (board #446)
    const projectsLink = el('a', { class: 'sheet-head-link', href: `${workspace()}/projects`, target: '_blank', rel: 'noopener', text: t('popup_view_projects') });
    projectsLink.addEventListener('click', (e) => {
        e.preventDefault();
        openInTab(projectsLink.href);
    });
    const card = el('div', { class: 'sheet entry-fields' }, [
        el('div', { class: 'sheet-head' }, [el('p', { class: 'sheet-title', text: editing ? t('popup_edit_entry') : t('popup_new_entry') }), projectsLink]),
        picker.el,
        tasksField.el,
        presetButton,
        el('div', { class: 'sheet-row' }, [el('div', { class: 'sheet-date-field' }, [date, todayButton]), editing?.timer_started_at ? el('span', { class: 'sheet-dot', title: t('popup_timer_running') }) : '', duration]),
        notes,
        notice,
        error,
        actions,
    ]);
    card.addEventListener('keydown', (e) => {
        if (!isSaveShortcut(e, apple)) return;
        e.preventDefault();
        if (!submit.disabled) submit.click();
    });
    const overlay = el('div', { class: 'sheet-overlay' }, [card]);
    // click-away closes the sheet; in the detached window the sheet is the point of the window
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay && !isWindow) close();
    });
    queueMicrotask(() => {
        autosize();
        const field = focusField;
        focusField = null;
        // Land in the project search, so a new timer is "＋, type, Enter"; a
        // suggested project is already the answer, so leave it and land on the notes.
        if (field === 'duration') {
            duration.focus(); // Safari's select() does not bring the cursor along
            duration.select();
        } else if (field === 'project') picker.open();
        else if (field === 'task') tasksField.open();
        else if (field === 'notes') notes.focus();
        // not over the reason a shortcut started nothing: the open list would cover it
        else if (error.textContent) return;
        else if (!projectId) picker.open();
        else if (!editing && date.value !== today()) duration.focus();
        else if (!editing) notes.focus();
    });
    return overlay;
}

function presetRow(row: PresetRow, redraw: () => void, error: HTMLElement): HTMLElement {
    const wrap = el('div', { class: `preset-row${row.missing ? ' missing' : ''}${row.blocked ? ' blocked' : ''}` });
    if (renaming === row.preset.id) {
        const input = el('input', { type: 'text', class: 'preset-rename', 'aria-label': t('popup_preset_rename'), spellcheck: 'false' });
        input.value = row.preset.name;
        // Enter, the ✓, or the field losing focus: all the same thing.
        const commit = async () => {
            if (renaming !== row.preset.id) return;
            renaming = null;
            presets = renamePreset(presets, row.preset.id, input.value);
            await savePresets(presets);
            redraw();
        };
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                void commit();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                renaming = null;
                redraw();
            }
        });
        input.addEventListener('blur', () => void commit());
        const done = el('button', { type: 'button', class: 'preset-icon', title: t('popup_preset_done'), text: '✓' });
        done.addEventListener('mousedown', (e) => {
            e.preventDefault();
            void commit();
        });
        wrap.append(input, done);
        queueMicrotask(() => input.select());
        return wrap;
    }
    const ended = endedLabel(row.project, today());
    const start = el('button', { type: 'button', class: 'preset-start', title: row.missing ? t('popup_preset_missing') : t('popup_preset_start', row.preset.name) }, [
        el('span', { class: 'preset-name', text: row.preset.name }),
        el('span', { class: 'preset-sub', text: row.missing ? t('popup_preset_missing') : row.subtitle }),
        ended ? el('span', { class: 'preset-sub', text: ended }) : '',
    ]);
    start.disabled = row.missing || row.blocked;
    start.addEventListener('click', () => {
        void act(() => call<Entry>({ type: 'timer:start', issue: null, projectId: row.preset.project_id, taskId: row.preset.task_id || null, notes: '' }).then(showEntry), error, start);
    });
    wrap.append(start);
    if (confirmingDelete === row.preset.id) {
        // two presses, because there is no undo
        const confirm = el('button', { type: 'button', class: 'preset-confirm', text: t('popup_preset_confirm_delete') });
        confirm.addEventListener('click', async () => {
            confirmingDelete = null;
            presets = removePreset(presets, row.preset.id);
            await savePresets(presets);
            redraw();
        });
        wrap.append(confirm);
    } else {
        const rename = el('button', { type: 'button', class: 'preset-icon', title: t('popup_preset_rename') }, [svg('icon-pencil', 11, ICON_PENCIL)]);
        rename.addEventListener('click', () => {
            confirmingDelete = null;
            renaming = row.preset.id;
            redraw();
        });
        const remove = el('button', { type: 'button', class: 'preset-icon danger', title: t('popup_preset_delete'), text: '✕' });
        remove.addEventListener('click', () => {
            confirmingDelete = row.preset.id;
            redraw();
        });
        wrap.append(rename, remove);
    }
    return wrap;
}

/** The ☆ popout: search, start, rename, delete. Rows redraw in place so the search keeps its focus. */
function presetsPopout(): HTMLElement {
    const error = el('p', { class: 'error' });
    const search = el('input', { type: 'text', class: 'preset-search', placeholder: t('popup_presets_search'), autocomplete: 'off', spellcheck: 'false' });
    search.value = presetQuery;
    const rows = el('div', { class: 'preset-rows' });
    const draw = () => {
        rows.replaceChildren();
        const all = presetRows(presetsFor(presets, workspace()), state.projects, today());
        const visible = filterPresets(all, presetQuery);
        for (const row of visible) rows.append(presetRow(row, draw, error));
        if (!all.length) rows.append(el('p', { class: 'preset-empty', text: t('popup_presets_none') }));
        else if (!visible.length) rows.append(el('p', { class: 'preset-empty', text: t('popup_presets_no_match') }));
    };
    search.addEventListener('input', () => {
        presetQuery = search.value;
        draw();
    });
    draw();
    queueMicrotask(() => search.focus());
    return el('div', { class: 'presets' }, [el('div', { class: 'pref-group presets-title', text: t('popup_presets') }), search, rows, error]);
}

/** The ⚙ popout, as the desktop's: who is signed in, two tabs of preferences, the links, the build line. */
function settingsPopout(): HTMLElement {
    const panel = el('div', { class: 'settings' });
    if (settings.user) {
        panel.append(el('div', { class: 'settings-user' }, [el('strong', { text: settings.user.name }), el('span', { class: 'muted', text: settings.user.email })]), el('hr', { class: 'sep' }));
    }

    const tabs = el('div', { class: 'pref-tabs', role: 'tablist' });
    for (const [tab, label] of [
        ['settings', t('popup_settings')],
        ['shortcuts', t('options_shortcuts_heading')],
    ] as const) {
        const button = el('button', { type: 'button', class: `pref-tab${settingsTab === tab ? ' selected' : ''}`, role: 'tab', 'aria-selected': String(settingsTab === tab), text: label });
        button.addEventListener('click', () => {
            settingsTab = tab;
            render();
        });
        tabs.append(button);
    }
    panel.append(tabs);

    if (settingsTab === 'settings') {
        const appearance = el('select', { class: 'pref-select' });
        for (const [value, label] of [
            ['system', t('settings_system')],
            ['dark', t('settings_dark')],
            ['light', t('settings_light')],
        ] as const) {
            appearance.append(el('option', { value, text: label }));
        }
        appearance.value = settings.appearance;
        appearance.addEventListener('change', async () => {
            settings = await saveSettings({ appearance: appearance.value as Settings['appearance'] });
            applyTheme();
        });

        const idleEnabled = el('input', { type: 'checkbox' });
        idleEnabled.checked = settings.idleEnabled;
        const idleMinutes = el('input', { type: 'number', min: '1', max: '120', class: 'pref-num' });
        idleMinutes.value = String(settings.idleMinutes);
        idleMinutes.disabled = !settings.idleEnabled;
        const saveIdle = async () => {
            const value = Math.min(120, Math.max(1, Math.round(Number(idleMinutes.value) || 10)));
            idleMinutes.value = String(value);
            idleMinutes.disabled = !idleEnabled.checked;
            settings = await saveSettings({ idleEnabled: idleEnabled.checked, idleMinutes: value });
        };
        idleEnabled.addEventListener('change', () => void saveIdle());
        idleMinutes.addEventListener('change', () => void saveIdle());

        // What a timer row shows besides the work itself.
        const rowToggle = (key: 'showCodes' | 'showUninvoiced' | 'showAmounts' | 'showBudgets', cls: string, label: string): HTMLElement => {
            const box = el('input', { type: 'checkbox', class: cls });
            box.checked = settings[key];
            box.addEventListener('change', async () => {
                settings = await saveSettings({ [key]: box.checked });
                render();
                document.querySelector<HTMLElement>(`.${cls}`)?.focus();
            });
            return el('label', { class: 'pref-row' }, [el('span', { class: 'pref-idle-label' }, [box, ` ${label}`])]);
        };

        panel.append(
            el('div', { class: 'pref-panel', role: 'tabpanel' }, [
                el('label', { class: 'pref-row' }, [el('span', { text: t('settings_appearance') }), appearance]),
                rowToggle('showCodes', 'pref-codes', t('settings_show_codes')),
                rowToggle('showUninvoiced', 'pref-uninvoiced', t('settings_show_uninvoiced')),
                rowToggle('showAmounts', 'pref-amounts', t('settings_show_amounts')),
                rowToggle('showBudgets', 'pref-budgets', t('settings_show_budgets')),
                el('hr', { class: 'sep' }),
                el('label', { class: 'pref-row' }, [
                    el('span', { class: 'pref-idle-label' }, [idleEnabled, ` ${t('options_idle_after')}`]),
                    el('span', { class: 'pref-idle' }, [idleMinutes, ` ${t('settings_min')}`]),
                ]),
            ]),
        );
    } else {
        // Chrome owns the bindings (board #268): the rows show them, the link is where they change.
        const rows = el('div', { class: 'pref-panel pref-shortcuts', role: 'tabpanel' });
        void chrome.commands.getAll().then((commands) => {
            for (const command of commands) {
                rows.append(
                    el('div', { class: 'pref-row' }, [
                        el('span', { class: 'pref-shortcut-label', text: command.description ?? command.name ?? '' }),
                        el('span', { class: `shortcut-record${command.shortcut ? ' set' : ''}`, text: command.shortcut || t('options_shortcut_unbound') }),
                    ]),
                );
            }
            const change = el('button', { type: 'button', class: 'link', text: t('options_shortcuts_open') });
            change.addEventListener('click', () => openInTab('chrome://extensions/shortcuts'));
            rows.append(change);
        });
        panel.append(rows);
    }

    const open = el('button', { type: 'button', class: 'link', text: t('settings_open_browser') });
    open.addEventListener('click', () => openInTab(workspace()));
    const more = el('button', { type: 'button', class: 'link', text: t('settings_more') });
    more.addEventListener('click', () => void chrome.runtime.openOptionsPage());
    const disconnect = el('button', { type: 'button', class: 'link', text: t('settings_disconnect') });
    disconnect.addEventListener('click', async () => {
        // the socket is authorised by the token, so the broadcast block goes with it (board #279)
        settings = await saveSettings({ token: '', user: null, broadcast: null });
        closeOverlays();
        await reload();
        render();
    });
    panel.append(
        el('hr', { class: 'sep' }),
        open,
        more,
        disconnect,
        el('hr', { class: 'sep' }),
        el('div', { class: 'build-row' }, [el('span', { class: 'build-line', text: `Zebu for Chrome v${chrome.runtime.getManifest().version}` })]),
    );
    return panel;
}

// ---- screens -------------------------------------------------------------------

/** While a sign-in waits for approval in Zebu: say so, instead of asking for the workspace again. */
function renderConnecting(pending: Connecting): void {
    destroyInsights();
    const host = (() => {
        try {
            return new URL(pending.workspace).host;
        } catch {
            return pending.workspace;
        }
    })();
    const show = el('button', { type: 'button', class: 'btn-primary', text: t('popup_connecting_show') });
    show.addEventListener('click', async () => {
        // the approval tab if it is still open, else the options page that runs the sign-in
        try {
            if (pending.tabId === undefined) throw new Error('no tab');
            const tab = await chrome.tabs.update(pending.tabId, { active: true });
            if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
        } catch {
            await chrome.runtime.openOptionsPage();
        }
        window.close();
    });
    const restart = el('button', { type: 'button', class: 'link', text: t('popup_connecting_restart') });
    restart.addEventListener('click', async () => {
        connecting = null;
        await setConnecting(null);
        render();
    });
    app.replaceChildren(
        el('div', { class: 'connect' }, [
            el('div', { class: 'connect-logo', text: 'Zebu' }),
            el('div', { class: 'connect-spinner', 'aria-hidden': 'true' }),
            el('p', { class: 'connect-title', role: 'status', text: t('popup_connecting_title', host) }),
            el('p', { class: 'hint', text: t('popup_connecting_hint') }),
            show,
            restart,
        ]),
    );
}

/** The desktop's connect screen: the workspace's name before .zebu.work. The device flow itself runs on the options page, which stays open while you approve. */
function renderConnect(): void {
    destroyInsights();
    if (connecting) return renderConnecting(connecting);
    const input = el('input', { type: 'text', autocapitalize: 'none', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false', placeholder: t('options_workspace_placeholder') });
    input.value = settings.workspace ? workspaceName(settings.workspace) : '';
    const error = el('p', { class: 'error status', text: errorMessage });
    const login = el('button', { type: 'button', class: 'btn-primary', text: t('popup_login') });
    const go = () => {
        const name = workspaceName(input.value);
        if (!isWorkspaceName(name)) {
            // a well-formed name that is refused can only be the central site's
            error.textContent = t(/^[a-z0-9][a-z0-9-]*$/i.test(name) ? 'options_error_central' : 'options_error_workspace');
            return;
        }
        openInTab(chrome.runtime.getURL(`options.html?${new URLSearchParams({ workspace: name, connect: '1' })}`));
    };
    login.addEventListener('click', go);
    input.addEventListener('keyup', (e) => {
        if (e.key === 'Enter') go();
    });
    app.replaceChildren(
        el('div', { class: 'connect' }, [
            el('div', { class: 'connect-logo', text: 'Zebu' }),
            el('label', { class: 'field' }, [
                el('span', { class: 'field-label', text: t('popup_workspace') }),
                el('span', { class: 'field-row' }, [input, el('span', { class: 'field-suffix', text: `.${DEFAULT_DOMAIN}` })]),
                el('span', { class: 'hint', text: t('options_workspace_hint') }),
            ]),
            login,
            error,
        ]),
    );
    queueMicrotask(() => input.focus());
}

const destroyInsights = () => {
    insights?.destroy();
    insights = null;
};

function renderMain(): void {
    window.clearInterval(tick);
    tickers = [];
    hideTip();
    const active = document.activeElement;
    const held = active instanceof HTMLElement && calendar?.el.contains(active) ? active : null;
    const main = el('div', { class: `main${formOpen ? ' has-sheet' : ''}` }, [header()]);
    if (view === 'insights') {
        if (!insights) insights = insightsPanel({ running: () => state.running, now });
        main.append(insights.el);
    } else {
        destroyInsights();
        main.append(weekStrip(), lastTimerCard(), idleElsewhere(runningElsewhere()), entriesList(), footer());
        if (formOpen) main.append(entrySheet());
        if (calendar) {
            const backdrop = el('div', { class: 'popover-backdrop' });
            backdrop.addEventListener('click', toggleCalendar);
            main.append(backdrop, el('div', { class: 'calendar-popout' }, [calendar.el]));
            calendar.refresh();
            tickers.push(calendar.refresh);
        }
        if (presetsOpen && !sheet.weekLocked) {
            const backdrop = el('div', { class: 'popover-backdrop' });
            backdrop.addEventListener('click', () => {
                presetsOpen = false;
                render();
            });
            main.append(backdrop, presetsPopout());
        }
        if (settingsOpen) {
            const backdrop = el('div', { class: 'popover-backdrop' });
            backdrop.addEventListener('click', () => {
                settingsOpen = false;
                render();
            });
            main.append(backdrop, settingsPopout());
        }
    }
    app.replaceChildren(main);
    fitIdleCard();
    fitCalendar();
    if (held) calendar?.refocus(held);
    if (tickers.length) tick = window.setInterval(() => tickers.forEach((fn) => fn()), 10_000);
}

function render(): void {
    watchTimer();
    if (!state.connected) return renderConnect();
    renderMain();
}

// Escape closes whatever is on top: the calendar, the presets, the settings, the sheet.
window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (calendar) {
        e.preventDefault();
        toggleCalendar();
        document.querySelector<HTMLElement>('.header-calendar')?.focus();
        return;
    }
    if (presetsOpen) presetsOpen = false;
    else if (settingsOpen) settingsOpen = false;
    else if (formOpen && !isWindow) {
        formOpen = false;
        editing = null;
    } else return;
    e.preventDefault();
    render();
});

// ---- keeping up with the server ------------------------------------------------

/**
 * Re-ask the service worker whether the timer changed, and redraw when it did.
 * Rescheduled after each answer rather than on a fixed interval, so a slow
 * reply cannot stack requests, and paused while the window is hidden.
 */
function watchTimer(): void {
    window.clearTimeout(watch);
    if (document.hidden) return;

    watch = window.setTimeout(async () => {
        try {
            const next = await call<State>({ type: 'state:pulse' });
            const changed =
                next.connected !== state.connected || next.running?.id !== state.running?.id || next.running?.timer_started_at !== state.running?.timer_started_at || next.live !== state.live;
            state = next;
            if (!changed) return watchTimer();
            if (state.connected) await loadSheet();
            await loadIdle();
            // The banked figures moved with the timer: without this, Insights would show
            // the old ones with nothing running on top until its next refresh.
            insights?.reload();
            last = lastTimerFor(await getLastTimer(), workspace());
            // Never redraw over the sheet: it holds what the user is half way through typing.
            if (formOpen) watchTimer();
            else render();
        } catch {
            watchTimer();
        }
    }, nextWatchIn(state, Date.now()));
}

/**
 * How long until the next ask. While an announced outage is being waited out,
 * that is what is left of the hold rather than the running cadence — the
 * service worker will not ask the server either way, so polling it every two
 * seconds only spins this window (board #216).
 */
export function nextWatchIn(state: Pick<State, 'running' | 'downUntil' | 'live'>, now: number): number {
    if (isHeld(state.downUntil, now)) return Math.max(state.downUntil! - now, POLL.idle);
    // pushed changes arrive on their own (board #279); the pulse is only a backstop
    if (state.live) return POLL.live;

    return state.running ? POLL.running : POLL.idle;
}

// The detached window can stay open overnight: coming back to it after
// midnight, today's view moves to the new today.
let shownToday = today();
async function catchUpToday(): Promise<void> {
    const now = today();
    if (now === shownToday) return;
    const moved = followToday(selectedDate, shownToday, now);
    shownToday = now;
    if (moved === selectedDate || !state.connected) return;
    selectedDate = moved;
    await loadSheet().catch(() => undefined);
    render();
}

document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        watchTimer();
        void catchUpToday();
    } else window.clearTimeout(watch);
});
window.addEventListener('focus', () => void catchUpToday());

// The sign-in finishes on the options page: follow it here, so an open popup
// moves from "waiting" to the timers (or back to the field) by itself.
chrome.storage.onChanged.addListener((changes, area) => {
    // The idle question came, grew or was answered (in the notification, or on another device).
    if (area === 'local' && 'idlePrompt' in changes && !isWindow) {
        idle = (changes.idlePrompt.newValue as IdlePrompt | undefined) ?? null;
        if (!formOpen) render();
    }
    if (area === 'session' && 'connecting' in changes) {
        void getConnecting().then(async (next) => {
            connecting = next;
            settings = await getSettings();
            if (!next) await reload().catch(() => undefined);
            render();
        });
    }
});

(async () => {
    settings = await getSettings();
    connecting = await getConnecting().catch(() => null);
    applyTheme();
    try {
        state = await call<State>({ type: 'state:get' });
        // The toolbar popup is handed no issue, but it has the page it was
        // opened over: title, link and selection prefill a new timer.
        issue = idleEntry ? null : isWindow ? await call<Issue | null>({ type: 'issue:pending:get' }) : isQuestion ? null : await capturePage();
        if (idleEntry) selectedDate = idleEntry.date;
        if (state.connected) await loadSheet();
        await loadLocal();
        // The detached window is the sheet for one issue — unless that very
        // issue is what is already running, in which case the day view shows
        // it so it can be stopped.
        if (isWindow && state.connected && !(issue && state.running && entryMatchesIssue(state.running.notes, issue))) formOpen = true;
        // What the worker last knew is shown at once; the server's answer follows.
        if (!isWindow && state.running) {
            idle = await storedIdle().catch(() => null);
            await showAskedDay();
        }
    } catch (e) {
        errorMessage = errorText(e);
    }
    render();
    const shown = idle;
    const opened = selectedDate;
    await loadIdle();
    // not if the person moved on to another day meanwhile
    if (!shown && selectedDate === opened && !formOpen) await showAskedDay().catch(() => undefined);
    if (idle !== shown && (idle?.id !== shown?.id || idle?.minutes !== shown?.minutes) && !formOpen) render();
})();
