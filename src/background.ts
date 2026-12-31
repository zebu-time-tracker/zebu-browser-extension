// Service worker: the only piece that talks to Zebu. Keeps a short-lived
// cache of the running timer and the project list for the content scripts
// and the popup, opens the timer window for a page's issue, and shows a
// clock in the toolbar icon while a timer runs.
import { api, ApiError } from "./api";
import { inWeek, toDateString } from "./dates";
import { elapsedMinutes, formatMinutes, formatSpan } from "./duration";
import { CLOCK_GREEN, clockImages } from "./icon";
import {
  detectionInterval,
  awayEnds,
  idleActionForButton,
  idlePrefillQuery,
  idlePrompt,
  onInput,
  promptOutdated,
  thresholdSeconds,
  promptStands,
  type ActivityMarks,
  type IdleAction,
  type IdlePrompt,
  type IdleState,
} from "./idle";
import { lastTimerFor, lastTimerFrom } from "./lastTimer";
import {
  backoffMs,
  KEEPALIVE_MS,
  parseFrame,
  PING,
  PONG,
  readBroadcast,
  shouldRefetch,
  socketIdOf,
  socketUrl,
  subscribeFrame,
  timerChangedOf,
} from "./live";
import { holdAfterRefusal, holdUntil, isHeld, POLL } from "./maintenance";
import { t } from "./messaging";
import { pageIssue, withSelection } from "./page";
import { hasIdle, hasNotifications, notificationOptions } from "./platform";
import {
  getLastTimer,
  getMappings,
  getPendingIssue,
  getSettings,
  saveMappings,
  saveSettings,
  setLastTimer,
  setPendingIssue,
} from "./storage";
import { composeNotes, remember } from "./suggest";
import type { Entry, Issue, Message, State, WeekSheet } from "./types";

/**
 * How long a cached timesheet is served without asking again. It used to be
 * five minutes, which meant a timer stopped on the web could still be ticking
 * in the popup long after (board #49). Freshness now comes from the pulse —
 * this is only the floor that stops a burst of messages refetching — so it can
 * be short without costing anything.
 */
const CACHE_MS = 15 * 1000;

const empty = (): State => ({
  connected: false,
  running: null,
  projects: [],
  entries: [],
  weekStart: "",
  weekLocked: false,
  projectStats: {},
  fetchedAt: Date.now(),
  pulseToken: "",
  skewMs: 0,
  downUntil: null,
  live: false,
});

let cache: State = { ...empty(), fetchedAt: 0 };

export async function refresh(force = false): Promise<State> {
  const settings = await getSettings();
  if (!settings.workspace || !settings.token) {
    cache = empty();
    await badge(null);
    return cache;
  }
  if (!force && Date.now() - cache.fetchedAt < CACHE_MS && cache.connected)
    return cache;

  try {
    const sheet = await api.timesheet();
    const moved = (sheet.pulse_token ?? "") !== cache.pulseToken;
    cache = {
      connected: true,
      running: sheet.running,
      projects: sheet.projects,
      entries: sheet.entries,
      weekStart: sheet.week_start,
      weekLocked: sheet.week_locked,
      projectStats: sheet.project_stats ?? {},
      fetchedAt: Date.now(),
      pulseToken: sheet.pulse_token ?? "",
      // Measured the moment the reply lands, so the round trip is not
      // counted as drift. Only a real difference survives.
      skewMs: sheet.server_time
        ? Date.now() - new Date(sheet.server_time).getTime()
        : 0,
      // The server answered, so whatever hold was in force is over.
      downUntil: null,
      live: cache.live,
    };
    // The server's own "current timer" is what Resume offers (board #268):
    // the running one, else the entry touched last. Older workspaces do
    // not send `active`; the running entry is the next best answer.
    const current = sheet.active ?? sheet.running;
    if (current) await setLastTimer(lastTimerFrom(current, settings.workspace, sheet.projects));
    // Something changed (here, elsewhere, or pushed): an open idle prompt
    // may have been answered on another device (board #333).
    if (moved) void recheckIdlePrompt();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      cache = empty();
    } else {
      // Network blip: keep what we had, but mark it stale so the next call retries.
      cache = { ...cache, fetchedAt: 0 };
    }
  }
  await badge(cache.running);
  return cache;
}

/**
 * Ask only whether anything changed, and refetch when it did. This is what an
 * open popup or the detached timer window polls: the cheap question, several
 * times a minute, instead of the whole timesheet once a minute.
 *
 * A pulse that cannot be answered falls through to a full refresh rather than
 * leaving the caller with a stopped clock still ticking.
 */
export async function pulse(): Promise<State> {
  const settings = await getSettings();
  if (!settings.workspace || !settings.token) return refresh();

  // Down for the announced window: do not ask, and above all do not fall
  // through to the refetch — the timesheet is refused too, and asking for it
  // is the hammering Retry-After exists to stop (board #216).
  if (isHeld(cache.downUntil, Date.now())) return cache;

  if (!cache.connected || !cache.pulseToken) return refresh(true);

  try {
    const { token, maintenance } = await api.pulse();
    cache = {
      ...cache,
      downUntil: holdUntil(maintenance, Date.now(), POLL.running),
    };
    if (token === cache.pulseToken) {
      await badge(cache.running);
      return cache;
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 503) {
      cache = {
        ...cache,
        downUntil: holdAfterRefusal(e.retryAfter, Date.now(), POLL.idle),
      };
      return cache;
    }
    // No pulse (old workspace, network blip): fall back to the refetch.
  }
  return refresh(true);
}

/**
 * The week holding `date`, for the popup's day list (board #267). The current
 * week is what the cache already holds; any other week is fetched and not
 * kept — the cache is the week the badge and the pulse are about.
 */
export async function weekSheet(date: string): Promise<WeekSheet> {
  const state = await refresh();
  if (!state.connected)
    return { entries: [], weekStart: "", weekLocked: false, projectStats: {} };
  if (inWeek(date, state.weekStart))
    return {
      entries: state.entries,
      weekStart: state.weekStart,
      weekLocked: state.weekLocked,
      projectStats: state.projectStats,
    };
  const sheet = await api.timesheet(date);
  return {
    entries: sheet.entries,
    weekStart: sheet.week_start,
    weekLocked: sheet.week_locked,
    projectStats: sheet.project_stats ?? {},
  };
}

/** After a change on the server: refetch, and tell every page. */
async function changed(): Promise<State> {
  const state = await refresh(true);
  await broadcast(state);
  return state;
}

/**
 * The mark, hollow, as Alan drew it (board #353): what the toolbar shows
 * while no timer runs, and what the manifest hands Chrome before this worker
 * has woken, so the two are the same picture rather than nearly the same.
 * Generated from the drawing by `npm run icons`.
 */
const IDLE_ICON = {
  16: "icons/idle-16.png",
  32: "icons/idle-32.png",
  48: "icons/idle-48.png",
  128: "icons/idle-128.png",
};
/** What the icon last showed, so a pulse every two seconds redraws nothing; 'unset' so the first call always applies. */
let shownClock = "unset";
/** The badge behind the "!" that says idle time is waiting for an answer. */
const IDLE_AMBER = "#d97706";

/**
 * The toolbar icon is the running timer's clock (board #268): hours over
 * minutes, drawn into the green square, as the menubar pill shows it. Nothing
 * running: the mark hollow, shipped as PNGs rather than drawn, so a filled
 * square always means a timer. The badge is the fallback where the worker
 * cannot draw the clock.
 */
async function badge(running: Entry | null): Promise<void> {
  // Whole minutes passed, as the popup's clock shows them (formatMinutes).
  const minutes = running
    ? Math.floor(elapsedMinutes(running, Date.now() - cache.skewMs))
    : null;
  // Idle time nobody has answered for: a mark on the icon until it is
  // answered, because the notification can be missed or leave the screen.
  // Not with idle detection off: the popup then offers no way to answer.
  const asking = running && (await getSettings()).idleEnabled ? await storedPrompt() : null;
  const ask = asking && asking.entryId === running?.id ? asking : null;
  const key = running ? `${running.id}:${minutes}:${ask ? ask.minutes : ""}` : "";
  if (key === shownClock) return;
  shownClock = key;
  if (!running || minutes === null) {
    await chrome.action.setIcon({ path: IDLE_ICON });
    await chrome.action.setBadgeText({ text: "" });
    await chrome.action.setTitle({ title: "Zebu" });
    return;
  }
  const images = clockImages(minutes);
  if (images) {
    await chrome.action.setIcon({ imageData: images });
    await chrome.action.setBadgeText({ text: "" });
  } else {
    await chrome.action.setBadgeText({ text: formatMinutes(minutes) });
    await chrome.action.setBadgeBackgroundColor({ color: CLOCK_GREEN });
  }
  if (ask) {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: IDLE_AMBER });
  }
  const title = `${[running.project, running.task].filter(Boolean).join(", ") || "Zebu"}, ${formatMinutes(minutes)}`;
  await chrome.action.setTitle({
    title: ask ? `${t("idle_title", idleSpan(ask.minutes))}\n${title}` : title,
  });
}

/**
 * Resume the last timer (board #268). Today's entry is resumed as itself; an
 * older one starts a fresh timer today with the same project, task and notes,
 * never back-dated onto the old day. Nothing remembered: nothing happens.
 */
export async function resumeLast(): Promise<State> {
  const settings = await getSettings();
  const last = lastTimerFor(await getLastTimer(), settings.workspace);
  if (!last) return refresh();
  if (last.date === toDateString(new Date()))
    await api.startTimer({
      project_id: last.project_id,
      entry_id: last.entry_id,
    });
  else return startAgain();
  return changed();
}

/** A fresh entry today for the last timer's project, task and notes, also when that timer is today's. */
export async function startAgain(): Promise<State> {
  const settings = await getSettings();
  const last = lastTimerFor(await getLastTimer(), settings.workspace);
  if (!last) return refresh();
  await api.startTimer({
    project_id: last.project_id,
    task_id: last.task_id,
    notes: last.notes,
  });
  return changed();
}

async function broadcast(state: State): Promise<void> {
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.map((tab) =>
      tab.id
        ? chrome.tabs
            .sendMessage(tab.id, { type: "state:changed", state })
            .catch(() => undefined)
        : undefined,
    ),
  );
}

// One timer window at a time: its id is kept in session storage (no "tabs"
// permission needed to find it again) and reused if it is still open.
async function openTimerWindow(query = "window=1"): Promise<void> {
  const url = chrome.runtime.getURL(`popup.html?${query}`);
  const { timerWindowId } = await chrome.storage.session.get("timerWindowId");
  if (typeof timerWindowId === "number") {
    try {
      const existing = await chrome.windows.get(timerWindowId, {
        populate: true,
      });
      await chrome.windows.update(existing.id!, { focused: true });
      const tab = existing.tabs?.[0];
      if (tab?.id) await chrome.tabs.update(tab.id, { url });
      return;
    } catch {
      // closed since
    }
  }
  const created = await chrome.windows.create({
    url,
    type: "popup",
    width: 550,
    height: 620,
    focused: true,
  });
  await chrome.storage.session.set({ timerWindowId: created?.id });
}

// Any page can be tracked from the right-click menu: the page itself, or a
// selection that becomes the timer's description (board #266). Chrome fills
// %s in the selection entry's title with the selected text.
async function installContextMenus(): Promise<void> {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "zebu-page",
    title: t("context_track_page"),
    contexts: ["page"],
  });
  chrome.contextMenus.create({
    id: "zebu-selection",
    title: t("context_track_selection"),
    contexts: ["selection"],
  });
}

/** What a tab's content script says the page is, when there is one (tracker pages); null elsewhere. */
async function issueFromTab(tabId: number): Promise<Issue | null> {
  try {
    const reply = (await chrome.tabs.sendMessage(tabId, {
      type: "page:issue",
    })) as { issue?: Issue | null } | undefined;
    return reply?.issue ?? null;
  } catch {
    return null; // no content script on this page
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    const url = info.pageUrl ?? tab?.url ?? "";
    const known = tab?.id ? await issueFromTab(tab.id) : null;
    const issue = withSelection(
      known ??
        pageIssue({
          url,
          title: tab?.title ?? "",
          selection: info.selectionText,
        }),
      info.selectionText,
    );
    if (!issue) return;
    await setPendingIssue(issue);
    await openTimerWindow();
  })();
});

chrome.runtime.onMessage.addListener(
  (message: Message, _sender, sendResponse) => {
    (async () => {
      switch (message.type) {
        case "state:get":
          return refresh();
        case "state:refresh":
          return refresh(true);
        case "state:pulse":
          return pulse();
        case "issue:pending:get":
          return getPendingIssue();
        case "issue:pending:clear":
          await setPendingIssue(null);
          return null;
        case "timer:open":
          await setPendingIssue(message.issue);
          await openTimerWindow();
          return null;
        case "timer:start": {
          const settings = await getSettings();
          const notes =
            message.notes ||
            (message.issue
              ? composeNotes(message.issue, settings.noteFormat)
              : "");
          const { entry } = await api.startTimer({
            project_id: message.projectId,
            task_id: message.taskId,
            notes,
          });
          if (message.issue) {
            await saveMappings(
              remember(
                await getMappings(),
                message.issue,
                message.projectId,
                message.taskId,
              ),
            );
          }
          await setPendingIssue(null);
          const state = await refresh(true);
          await broadcast(state);
          return entry;
        }
        case "timer:stop": {
          await api.stopTimer();
          return changed();
        }
        case "sheet:get":
          return weekSheet(message.date);
        case "timer:resume": {
          await api.startTimer({
            project_id: message.projectId,
            entry_id: message.entryId,
            keep_date: message.keepDate,
          });
          return changed();
        }
        case "timer:start-again":
          return startAgain();
        case "idle:get":
          return idleForPopup();
        case "idle:answer":
          await answerPrompt(message.id, message.action, { seconds: message.seconds, thresholdSeconds: message.thresholdSeconds });
          return idleForPopup();
        case "idle:new-entry": {
          const prompt = await storedPrompt();
          if (prompt?.id !== message.id) return false;
          await putPromptAway(message.id);
          await setPendingIssue(null);
          await openTimerWindow(idlePrefillQuery(prompt));
          return true;
        }
        case "idle:take":
          return answerPrompt(message.id, "discard_new_entry", { seconds: message.seconds, thresholdSeconds: message.thresholdSeconds });
        case "summary:get":
          return api.summary();
        case "report:get":
          return { ...(await api.report(message.from, message.to)).days };
        case "entry:add": {
          const settings = await getSettings();
          const notes =
            message.notes ||
            (message.issue
              ? composeNotes(message.issue, settings.noteFormat)
              : "");
          const fields = {
            project_id: message.projectId,
            task_id: message.taskId,
            date: message.date,
            minutes: message.minutes,
            notes,
          };
          const { entry } = message.idle
            ? await addIdleEntry(fields, message.idle)
            : await api.addEntry(fields);
          if (message.issue) {
            await saveMappings(
              remember(
                await getMappings(),
                message.issue,
                message.projectId,
                message.taskId,
              ),
            );
          }
          await setPendingIssue(null);
          await changed();
          return entry;
        }
        case "entry:update": {
          const { entry } = await api.updateEntry(message.id, {
            project_id: message.projectId,
            task_id: message.taskId,
            notes: message.notes,
            date: message.date,
            // null means the duration was not touched: leave a running clock alone
            ...(message.minutes === null ? {} : { minutes: message.minutes }),
          });
          await changed();
          return entry;
        }
        case "entry:delete": {
          await api.deleteEntry(message.id);
          return changed();
        }
      }
    })().then(
      (result) => sendResponse({ ok: true, result }),
      (error: unknown) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          status: (error as ApiError)?.status,
        }),
    );
    return true; // async response
  },
);

// Keep the badge honest while timers are started/stopped elsewhere (web app,
// desktop). A minute is the floor MV3 allows an alarm, and it is only the
// backstop for the badge; anything looking at a timer polls the pulse instead.
//
// Created once, not on every service-worker start: the worker wakes for every
// message and every alarm, and re-creating an alarm resets its schedule, so
// the old unconditional call could push the next fire away indefinitely on a
// busy browser.
export async function ensureRefreshAlarm(): Promise<void> {
  if (await chrome.alarms.get("refresh")) return;
  await chrome.alarms.create("refresh", { periodInMinutes: 1 });
}
void ensureRefreshAlarm();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "refresh") {
    void refresh(true).then(broadcast);
    void relearnBroadcast().then(connectLive);
    void watchInput();
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") await chrome.runtime.openOptionsPage();
  await registerCustomSites();
  await installContextMenus();
  await applyIdleSettings();
});
chrome.runtime.onStartup.addListener(() => {
  void refresh(true);
  void applyIdleSettings();
});

// ---- idle detection (board #269, #333) ---------------------------------------
//
// The server decides (web app PR 303, docs/idle-detection.md): while a timer
// runs, this machine reports input at most once a minute, and every device's
// reports together say when the person was last seen. On coming back —
// Chrome says "active" after "idle", the minute alarm finds input after a
// silence, the worker or the browser starts — it first asks the server what
// there is to ask about, and only then reports, so its own report cannot end
// the stretch unasked. The prompt is a notification: continue timing and
// remove the time, stop and remove it, click it to add the time as a new
// entry, or close it to keep the time. Every answer goes to the server, which
// tells the other devices; a change pushed back makes an open prompt check
// whether it still stands. Safari has no idle API: nothing here runs there.
//
// The server's answer is the total of every absence nobody has answered for
// (a notification can go unanswered: on some desktops it leaves the screen by
// itself). So a prompt already showing is replaced when the total has grown,
// and an answer carries the total it showed: the server refuses one that is
// out of date, and the fresh prompt is shown instead.

/** Session storage: when this machine last saw input and last reported it. Tick bookkeeping only; the absence itself is the server's. */
const ACTIVITY = "idleActivity";
/** Local storage: the prompt on screen, so an answer after a worker restart still knows what it is about. */
const PROMPT = "idlePrompt";

export async function applyIdleSettings(): Promise<void> {
  if (!hasIdle()) return; // Safari: no idle API, no permission asked for
  const { idleMinutes: minutes } = await getSettings();
  chrome.idle.setDetectionInterval(detectionInterval(minutes));
}

/** One sighting at a time: Chrome's "active" and the alarm can land together. */
let inputQueue: Promise<void> = Promise.resolve();

/** The alarm's (and a waking worker's) look at the machine: input in the last minute counts. */
async function watchInput(): Promise<void> {
  if (!hasIdle()) return;
  try {
    if ((await chrome.idle.queryState(60)) === "active") await sawInput(false);
  } catch {
    // no idle API after all, or the worker is going away
  }
}

function sawInput(returned: boolean): Promise<void> {
  inputQueue = inputQueue.then(() => handleInput(returned)).catch(() => undefined);
  return inputQueue;
}

async function handleInput(returned: boolean): Promise<void> {
  const settings = await getSettings();
  if (!settings.workspace || !settings.token) return;
  const now = Date.now();
  const marks = ((await chrome.storage.session.get(ACTIVITY))[ACTIVITY] ?? {}) as ActivityMarks;
  const plan = onInput(marks, now, returned);
  let running: boolean | null = null;
  // Only this device's prompt needs the question; with the setting off it
  // still reports below.
  if (plan.check && settings.idleEnabled && hasNotifications()) {
    const state = await idleState(thresholdSeconds(settings.idleMinutes));
    // Unreachable straight after a wake: leave the marks, so the next tick
    // asks again before anything is reported.
    if (state === undefined) return;
    if (state) {
      running = state.entry_id !== null;
      const prompt = idlePrompt(state, settings.idleMinutes);
      if (prompt) await showIdlePrompt(prompt);
    }
  }
  const next: ActivityMarks = { ...marks, activeAt: now };
  // Reported whether or not this device prompts: the others rely on it.
  if (plan.report && (running ?? !!(await refresh()).running)) {
    try {
      await api.reportActivity(new Date(now).toISOString());
      next.sentAt = now;
    } catch {
      // the next minute tries again
    }
  }
  await chrome.storage.session.set({ [ACTIVITY]: next });
}

/**
 * The server's answer, retried once after a few seconds (the network is
 * often not back the moment the machine wakes). Undefined when unreachable;
 * null when the workspace answered but has no idle route (not upgraded yet).
 */
async function idleState(threshold: number): Promise<IdleState | null | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await api.idleState(threshold);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 0) return null;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  return undefined;
}

async function storedPrompt(): Promise<IdlePrompt | null> {
  return ((await chrome.storage.local.get(PROMPT))[PROMPT] as IdlePrompt | undefined) ?? null;
}

/** An absence as the prompt words it: "8h 27m". */
const idleSpan = (minutes: number): string =>
  formatSpan(minutes, {
    hour: t("unit_hour"),
    minute: t("unit_minute"),
    day: t("unit_day"),
    week: t("unit_week"),
  });

/** When the person was away, as the prompt words it: "12:40 to 13:24". */
function idleWhen(prompt: IdlePrompt): string {
  const ends = awayEnds(prompt.since, prompt.until ?? null, chrome.i18n.getUILanguage());
  if (!ends) return "";
  return (prompt.absences ?? 1) > 1
    ? t("idle_absences", String(prompt.absences), ends.from, ends.to)
    : t("idle_range", ends.from, ends.to);
}

/** The notifications on screen, or still in the desktop's notification list. */
const notificationsShown = (): Promise<object> =>
  hasNotifications()
    ? new Promise<object>((resolve) =>
        chrome.notifications.getAll((all) => resolve(all ?? {})),
      ).catch(() => ({}))
    : Promise.resolve({});

/** Keep the question, and mark the toolbar icon with it. */
async function storePrompt(prompt: IdlePrompt): Promise<void> {
  await chrome.storage.local.set({ [PROMPT]: prompt });
  // The mark is an extra: when it cannot be drawn, the caller still goes on
  // (a notification with the old total must still be replaced).
  await badge(cache.running).catch(() => undefined);
}

async function showIdlePrompt(prompt: IdlePrompt): Promise<void> {
  const open = await storedPrompt();
  if (open?.id === prompt.id) {
    // Already on screen with the same total: leave it be rather than pop it
    // up again. With a total that has grown (the person went away again
    // before answering), it is replaced: creating a notification under an
    // id that is showing takes the old one down first.
    const shown = await notificationsShown();
    // One the person closed stays away too, until there is more to ask about.
    if ((prompt.id in shown || open.putAway) && !promptOutdated(open, prompt)) return;
  } else if (open) {
    await forgetPrompt(open.id);
  }
  await storePrompt(prompt);
  const span = idleSpan(prompt.minutes);
  const running = cache.running?.id === prompt.entryId ? cache.running : null;
  await chrome.notifications.create(
    prompt.id,
    notificationOptions(
      {
        type: "basic" as const,
        iconUrl: "icons/128.png",
        title: t("idle_title", span),
        message: [running?.project, idleWhen(prompt)].filter(Boolean).join("\n"),
        contextMessage: t("idle_click"),
        requireInteraction: true,
        priority: 2,
      },
      // Firefox refuses a notification that carries buttons (src/platform.ts):
      // there, clicking it opens the question with its answers.
      [
        { title: t("idle_remove_keep", span) },
        { title: t("idle_remove_stop", span) },
      ],
    ),
  );
}

/** Take the prompt off screen without answering it. Forgotten first, so onClosed does not read it as "keep". */
async function forgetPrompt(id: string): Promise<void> {
  const open = await storedPrompt();
  if (open?.id === id) await chrome.storage.local.remove(PROMPT);
  if (hasNotifications()) await chrome.notifications.clear(id);
  await badge(cache.running);
}

/**
 * The idle time nobody has answered for, for the popup. The notification is
 * easy to miss: on macOS it leaves the screen after a few seconds, and it
 * can arrive while the screen is locked. So the popup shows the same
 * question, asked afresh each time it opens: it never says less than is
 * pending, and it goes once the question was answered on another device.
 * A notification still up with an older total is brought up to date too.
 */
async function idleForPopup(): Promise<IdlePrompt | null> {
  const settings = await getSettings();
  if (!hasIdle() || !settings.idleEnabled || !settings.workspace || !settings.token) return null;
  const open = await storedPrompt();
  const threshold = open?.thresholdSeconds ?? thresholdSeconds(settings.idleMinutes);
  let state: IdleState;
  try {
    state = await api.idleState(threshold);
  } catch (e) {
    // Unreachable: what was last known. A workspace without the idle route has nothing to ask.
    return e instanceof ApiError && e.status === 0 ? open : null;
  }
  // While the server was asked, the question changed (answered, or another
  // timer's notification went up): that one is newer than this answer.
  const now = await storedPrompt();
  if ((now?.id ?? null) !== (open?.id ?? null)) return now;
  const fresh = idlePrompt(state, threshold / 60);
  if (!fresh) {
    if (open) await forgetPrompt(open.id);
    return null;
  }
  if (fresh.id in (await notificationsShown())) {
    await showIdlePrompt(fresh); // replaces it only when its total is out of date
  } else {
    if (open && open.id !== fresh.id) await forgetPrompt(open.id);
    if (!open || open.id !== fresh.id || promptOutdated(open, fresh)) await storePrompt(fresh);
  }
  return (await storedPrompt()) ?? fresh;
}

/** One answer at a time: the first to claim the prompt answers it, and a second finds it gone. */
let answerQueue: Promise<void> = Promise.resolve();

/** Answer the prompt `id` with `action`; a new entry opens the form with the removed stretch. */
function answerPrompt(
  id: string,
  action: IdleAction,
  shown: { seconds?: number; thresholdSeconds?: number } = {},
): Promise<boolean> {
  const answer = answerQueue.then(() => sendAnswer(id, action, shown));
  answerQueue = answer.then(() => undefined, () => undefined);
  return answer;
}

/**
 * The notification went without an answer: the question stands (the popup and
 * the toolbar mark still show it) and is not popped up again as it is. In the
 * answer queue, because GNOME closes a notification whose button was pressed
 * and Chrome reports that close as the person's, before or after the button:
 * here it can neither overtake the button's answer nor bring the prompt back.
 */
function putPromptAway(id: string): Promise<void> {
  answerQueue = answerQueue
    .then(async () => {
      const open = await storedPrompt();
      if (open?.id === id) await chrome.storage.local.set({ [PROMPT]: { ...open, putAway: true } });
    })
    .catch(() => undefined);
  return answerQueue;
}

/** Put the notification away and open the question with all its answers. */
async function openQuestion(id: string): Promise<void> {
  await putPromptAway(id);
  await chrome.notifications.clear(id);
  await openTimerWindow("ask=1");
}

/**
 * A new entry that takes its time off the running timer: the server saves
 * both or neither. In the answer queue, so it cannot cross another answer.
 */
function addIdleEntry(
  fields: Parameters<typeof api.addEntry>[0],
  shown: { id: string; seconds: number; thresholdSeconds?: number },
): Promise<{ entry: Entry }> {
  const saved = answerQueue.then(async () => {
    const prompt = await storedPrompt();
    if (prompt?.id !== shown.id) throw new Error(t("idle_changed"));
    const settings = await getSettings();
    const result = await api
      .addEntry({
        ...fields,
        idle: {
          entry_id: prompt.entryId,
          idle_started_at: prompt.since,
          idle_seconds: shown.seconds,
          threshold_seconds: shown.thresholdSeconds ?? prompt.thresholdSeconds ?? thresholdSeconds(settings.idleMinutes),
        },
      })
      .catch((e) => {
        throw e instanceof ApiError && e.status === 409 ? new Error(t("idle_changed")) : e;
      });
    await forgetPrompt(shown.id);
    return result;
  });
  answerQueue = saved.then(() => undefined, () => undefined);
  return saved;
}

async function sendAnswer(
  id: string,
  action: IdleAction,
  shown: { seconds?: number; thresholdSeconds?: number },
): Promise<boolean> {
  const prompt = await storedPrompt();
  if (!prompt || prompt.id !== id) return false;
  // The popup says which total it showed: the stored prompt may have grown
  // under the same id between the click and here, and the answer is to
  // what was read. The server refuses a total that is out of date.
  const seconds = shown.seconds ?? prompt.seconds;
  const threshold = shown.thresholdSeconds ?? prompt.thresholdSeconds;
  const listed = id in (await notificationsShown());
  await forgetPrompt(id);
  try {
    const answer = await api.idleTimer({
      idle_started_at: prompt.since,
      action,
      entry_id: prompt.entryId,
      ...(threshold === undefined ? {} : { threshold_seconds: threshold }),
      ...(seconds === undefined ? {} : { idle_seconds: seconds }),
    });
    // More is pending than this prompt said (it was left on screen through
    // another absence): nothing was changed. Show what there is to ask now.
    // If the server cannot be asked just now, the prompt goes back up as it
    // was, so the absence is not left without a question. Not over a prompt
    // that something else put up meanwhile: that one is newer.
    if (answer.stale) {
      if (!(await askAgain()) && !(await storedPrompt())) await showIdlePrompt(prompt);
      return false;
    }
    return answer.applied !== false;
  } catch (e) {
    // The answer did not reach the server: the question stands, so it is
    // kept (the popup and the toolbar mark show it) for another try.
    // A notification that was up goes back up with its choices.
    if (!(await storedPrompt())) {
      await storePrompt(prompt);
      if (listed) await showIdlePrompt(prompt).catch(() => undefined);
    }
    throw e;
  } finally {
    await changed();
  }
}

/**
 * Ask the server afresh and show its prompt, if there is one to show.
 * False when the server could not be reached, so nothing is known.
 */
async function askAgain(): Promise<boolean> {
  const settings = await getSettings();
  if (!settings.idleEnabled || !hasNotifications()) return true;
  const state = await idleState(thresholdSeconds(settings.idleMinutes));
  if (state === undefined) return false;
  const prompt = state ? idlePrompt(state, settings.idleMinutes) : null;
  if (prompt) await showIdlePrompt(prompt);
  return true;
}

/**
 * After a change: close the prompt if nothing runs, another timer runs, or
 * it was answered elsewhere. One that still stands is brought up to date.
 */
async function recheckIdlePrompt(): Promise<void> {
  const prompt = await storedPrompt();
  if (!prompt) return;
  const settings = await getSettings();
  // The threshold the prompt was asked with, for the question and for the
  // prompt built from its answer: a total always goes with the threshold
  // that produced it, even when the setting changed meanwhile.
  const threshold = prompt.thresholdSeconds ?? thresholdSeconds(settings.idleMinutes);
  let state: IdleState;
  try {
    state = await api.idleState(threshold);
  } catch {
    return; // ask again on the next change
  }
  if (!promptStands(prompt, state)) {
    await forgetPrompt(prompt.id);
    return;
  }
  const fresh = idlePrompt(state, threshold / 60);
  if (fresh && promptOutdated(prompt, fresh)) await showIdlePrompt(fresh);
}

if (hasIdle()) {
  chrome.idle.onStateChanged.addListener((state) => {
    if (state === "active") void sawInput(true);
  });
  // Every worker start may be the first sign of a return (a wake, a browser start).
  void watchInput();
}

if (hasIdle() && hasNotifications()) {
  chrome.notifications.onButtonClicked.addListener(
    (id, index) => void answerPrompt(id, idleActionForButton(index)),
  );
  chrome.notifications.onClicked.addListener((id) => void openQuestion(id));
  // Closed by the person: no answer, so nothing is sent.
  chrome.notifications.onClosed.addListener((id, byUser) => {
    if (byUser) void putPromptAway(id);
  });
}

// Keyboard shortcuts (manifest `commands`, rebindable at
// chrome://extensions/shortcuts). The popup itself is `_execute_action`,
// which Chrome opens without asking us. A shortcut press grants activeTab, so
// the page under the cursor can be read for a new timer.
chrome.commands.onCommand.addListener((command, tab) => {
  void (async () => {
    if (command === "toggle-timer") {
      const state = await refresh();
      if (!state.connected) return chrome.runtime.openOptionsPage();
      if (state.running) {
        await api.stopTimer();
        await changed();
        return;
      }
      const last = lastTimerFor(
        await getLastTimer(),
        (await getSettings()).workspace,
      );
      if (!last) return openTimerWindow();
      try {
        await resumeLast();
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 422) throw e;
        // Refused (its project has ended, say): a key that does nothing reads
        // as broken, so a new timer opens with the server's reason.
        await setPendingIssue(null);
        await openTimerWindow(
          new URLSearchParams({ window: "1", refused: e.message }).toString(),
        );
      }
    } else if (command === "new-timer") {
      const known = tab?.id ? await issueFromTab(tab.id) : null;
      await setPendingIssue(
        known ??
          (tab?.url
            ? pageIssue({ url: tab.url, title: tab.title ?? "" })
            : null),
      );
      await openTimerWindow();
    }
  })();
});

// Self-hosted trackers added on the options page get the same content script.
export async function registerCustomSites(): Promise<void> {
  const { customSites } = await getSettings();
  const existing = await chrome.scripting
    .getRegisteredContentScripts({ ids: ["zebu-custom"] })
    .catch(() => []);
  if (existing.length)
    await chrome.scripting.unregisterContentScripts({ ids: ["zebu-custom"] });
  if (!customSites.length) return;
  await chrome.scripting.registerContentScripts([
    {
      id: "zebu-custom",
      matches: customSites.map((s) => `${s.origin}/*`),
      js: ["content.js"],
      css: ["content.css"],
      runAt: "document_idle",
    },
  ]);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    void registerCustomSites();
    void applyIdleSettings();
    void refresh(true).then(broadcast);
    void connectLive();
  }
});

// ---- live updates over Reverb (board #279) ------------------------------------
//
// The workspace pushes "your timer changed" over a websocket (Pusher protocol,
// see src/live.ts); on one the cache is refetched exactly as after a pulse
// that moved, and every page and popup is told. The socket lives here, in the
// service worker, so the badge and the page buttons are live too; a ping every
// twenty seconds keeps the worker alive (Chrome 116+), and when it is killed
// anyway the next start — every message, every alarm — reconnects. Without a
// `broadcast` block from the server nothing here runs and the pulse stays as
// it is.

let socket: WebSocket | null = null;
/** What the open socket was built for; a new target replaces it. */
let liveTarget = "";
let liveAttempt = 0;
let liveTimer: ReturnType<typeof setTimeout> | undefined;
let keepalive: ReturnType<typeof setInterval> | undefined;
/** True once a socket has dropped: the next subscription refetches, since anything could have happened meanwhile. */
let liveGap = false;

async function setLive(live: boolean): Promise<void> {
  if (cache.live === live) return;
  cache = { ...cache, live };
  await broadcast(cache);
}

function closeLive(): void {
  clearTimeout(liveTimer);
  clearInterval(keepalive);
  keepalive = undefined;
  if (socket) {
    const s = socket;
    socket = null;
    s.onclose = null;
    s.onerror = null;
    s.onmessage = null;
    s.close();
  }
}

/**
 * The broadcast block is learned at login, but a workspace can switch Reverb
 * on (or off, or rotate its key) long after: while nothing is subscribed, ask
 * GET /api/me again every few minutes and save what changed — the storage
 * listener then opens or closes the socket. Nothing is asked while live.
 */
export const RELEARN_MS = 5 * 60_000;
let relearnedAt = 0;

export async function relearnBroadcast(now = Date.now()): Promise<void> {
  if (cache.live || now - relearnedAt < RELEARN_MS) return;
  const settings = await getSettings();
  if (!settings.workspace || !settings.token) return;
  relearnedAt = now;
  let learned: unknown;
  try {
    learned = (await api.me()).broadcast;
  } catch {
    return; // unreachable or revoked: the pulse path already reports that
  }
  const next = readBroadcast(learned);
  if (
    JSON.stringify(next) !== JSON.stringify(readBroadcast(settings.broadcast))
  )
    await saveSettings({ broadcast: next });
}

/** Open (or keep) the socket the settings describe; close it when they no longer describe one. */
export async function connectLive(): Promise<void> {
  if (typeof WebSocket === "undefined") return;
  const settings = await getSettings();
  const config =
    settings.workspace && settings.token
      ? readBroadcast(settings.broadcast)
      : null;
  if (!config) {
    closeLive();
    liveTarget = "";
    await setLive(false);
    return;
  }
  const url = socketUrl(
    config,
    settings.workspace,
    chrome.runtime.getManifest().version,
  );
  const target = `${url}|${config.channel}`;
  if (
    socket &&
    liveTarget === target &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  )
    return;
  closeLive();
  liveTarget = target;
  const s = new WebSocket(url);
  socket = s;
  s.onmessage = (e) => void onLiveFrame(s, config.channel, e.data);
  s.onclose = () => void onLiveClosed(s);
  s.onerror = () => s.close();
}

async function onLiveFrame(
  s: WebSocket,
  channel: string,
  raw: unknown,
): Promise<void> {
  if (s !== socket) return;
  const frame = parseFrame(raw);
  if (!frame) return;
  const socketId = socketIdOf(frame);
  if (socketId) {
    try {
      const { auth } = await api.broadcastingAuth(
        socketId,
        `private-${channel}`,
      );
      if (s === socket) s.send(subscribeFrame(channel, auth));
    } catch {
      s.close(); // reconnects with backoff; a 401 also cleared the token, so the next attempt stops
    }
    return;
  }
  if (frame.event === "pusher_internal:subscription_succeeded") {
    liveAttempt = 0;
    clearInterval(keepalive);
    keepalive = setInterval(() => {
      if (s === socket && s.readyState === WebSocket.OPEN) s.send(PING);
    }, KEEPALIVE_MS);
    await setLive(true);
    if (liveGap) {
      liveGap = false;
      await changed();
    }
    return;
  }
  if (frame.event === "pusher:ping") {
    s.send(PONG);
    return;
  }
  if (frame.event === "pusher:error") {
    s.close();
    return;
  }
  const event = timerChangedOf(frame);
  if (!event) return;
  // The server's clock rode along: the freshest reading there is.
  if (event.at) {
    const at = new Date(event.at).getTime();
    if (!Number.isNaN(at)) cache = { ...cache, skewMs: Date.now() - at };
  }
  if (shouldRefetch(event.token, cache.pulseToken)) await changed();
}

async function onLiveClosed(s: WebSocket): Promise<void> {
  if (s !== socket) return;
  socket = null;
  clearInterval(keepalive);
  keepalive = undefined;
  liveGap = true;
  await setLive(false);
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => void connectLive(), backoffMs(liveAttempt++));
}

// Every worker start is a chance the socket died with the last one.
void connectLive();
