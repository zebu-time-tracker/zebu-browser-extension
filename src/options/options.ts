// Options page: connect a workspace (device flow — approve in Zebu, no
// password typed into the extension), choose how timer notes are composed,
// add self-hosted trackers, forget learned suggestions.
import { api, ApiError } from '../api';
import { t } from '../messaging';
import { getSettings, saveMappings, saveSettings, setConnecting } from '../storage';
import { ADAPTERS } from '../content/adapters';
import { readBroadcast } from '../live';
import { hasIdle, hostPermissionIsOptional, shortcutsPage } from '../platform';
import type { Settings } from '../types';
import { DEFAULT_DOMAIN, isWorkspaceName, resolveWorkspace, workspaceName } from '../workspace';

const app = document.getElementById('app')!;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, children: (Node | string)[] = []): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else node.setAttribute(k, v);
    }
    for (const child of children) node.append(child);
    return node;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ensureHostPermission(origin: string): Promise<boolean> {
    const pattern = `${origin}/*`;
    // Chrome grants the zebu.work hosts at install; Firefox only lists them
    // as optional and asks the user here, inside the click (src/platform.ts).
    if (/\.zebu\.work$/.test(new URL(origin).hostname) && !hostPermissionIsOptional()) return true;
    if (await chrome.permissions.contains({ origins: [pattern] })) return true;
    return chrome.permissions.request({ origins: [pattern] });
}

// The popup's connect screen hands its workspace over here (`?workspace=…&connect=1`),
// because this tab stays open while the approval happens in another.
const params = new URLSearchParams(location.search);

function workspaceCard(settings: Settings): HTMLElement {
    // the field is the workspace's name; .zebu.work is fixed beside it
    const remembered = settings.workspace ? workspaceName(settings.workspace) : '';
    const input = el('input', { type: 'text', autocapitalize: 'none', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false', placeholder: t('options_workspace_placeholder'), value: settings.token ? remembered : params.get('workspace') || remembered }) as HTMLInputElement;
    const button = el('button', { class: 'btn', text: settings.token ? t('options_disconnect') : t('options_connect') }) as HTMLButtonElement;
    const status = el('p', { class: 'status' });

    if (settings.token && settings.user) {
        status.className = 'status ok';
        status.textContent = t('options_connected_as', settings.user.name, settings.user.email);
        input.disabled = true;
    }

    button.addEventListener('click', async () => {
        if (settings.token) {
            await saveSettings({ token: '', user: null, broadcast: null });
            location.reload();
            return;
        }

        const name = workspaceName(input.value);
        const resolved = resolveWorkspace(name);
        status.className = 'status error';
        if (!isWorkspaceName(name) || !resolved.ok) {
            status.textContent = t(resolved.ok === false && resolved.reason === 'central' ? 'options_error_central' : 'options_error_workspace');
            return;
        }
        input.value = name;
        const workspace = resolved.origin;
        if (!(await ensureHostPermission(workspace))) {
            status.textContent = t('options_sites_permission_denied');
            return;
        }

        button.disabled = true;
        status.className = 'status';
        // the popup shows "waiting" while this runs, not the workspace field again
        await setConnecting({ workspace, until: Date.now() + 60_000 });
        try {
            const started = await api.deviceStart(workspace);
            status.textContent = t('options_connecting');
            const deadline = Date.now() + started.expires_in * 1000;
            await setConnecting({ workspace, until: deadline });
            const tab = await chrome.tabs.create({ url: started.verification_url });
            if (typeof tab?.id === 'number') await setConnecting({ workspace, until: deadline, tabId: tab.id });

            while (Date.now() < deadline) {
                await sleep(Math.max(2, started.interval) * 1000);
                const { status: code, data } = await api.devicePoll(workspace, started.device_code);
                if (code === 200 && data.status === 'approved' && data.token) {
                    await saveSettings({ workspace, token: data.token });
                    const me = await api.me();
                    await saveSettings({ user: { name: me.name, email: me.email }, broadcast: readBroadcast(me.broadcast) });
                    await setConnecting(null);
                    location.reload();
                    return;
                }
                if (code === 403) throw new ApiError('denied', 403);
                if (code === 410) throw new ApiError('expired', 410);
            }
            throw new ApiError('expired', 410);
        } catch (error) {
            await setConnecting(null);
            status.className = 'status error';
            const code = error instanceof ApiError ? error.status : -1;
            status.textContent = code === 403 ? t('options_error_denied') : code === 410 ? t('options_error_expired') : t('options_error_unreachable');
            button.disabled = false;
        }
    });

    if (!settings.token && params.get('connect') && input.value.trim()) queueMicrotask(() => button.click());

    return el('section', { class: 'card' }, [
        el('h2', { text: t('options_workspace_heading') }),
        el('p', { class: 'hint', text: t('options_workspace_hint') }),
        el('div', { class: 'inline' }, [input, el('span', { class: 'field-suffix', text: `.${DEFAULT_DOMAIN}` }), button]),
        status,
    ]);
}

function notesCard(settings: Settings): HTMLElement {
    const radios = el('div', { class: 'radios' });
    for (const value of ['identifier_title_url', 'title_url', 'title'] as const) {
        const radio = el('input', { type: 'radio', name: 'noteFormat', value }) as HTMLInputElement;
        radio.checked = settings.noteFormat === value;
        radio.addEventListener('change', () => void saveSettings({ noteFormat: value }));
        radios.append(el('label', {}, [radio, t(`options_notes_${value}`)]));
    }
    return el('section', { class: 'card' }, [el('h2', { text: t('options_notes_heading') }), el('p', { class: 'hint', text: t('options_notes_hint') }), radios]);
}

function sitesCard(settings: Settings): HTMLElement {
    const origin = el('input', { type: 'text', placeholder: t('options_sites_origin_placeholder') }) as HTMLInputElement;
    const type = el('select') as HTMLSelectElement;
    for (const adapter of ADAPTERS) type.append(el('option', { value: adapter.id, text: adapter.label }));
    const add = el('button', { class: 'btn', text: t('options_sites_add') });
    const status = el('p', { class: 'status error' });
    const list = el('ul', { class: 'sites' });

    const renderList = () => {
        list.replaceChildren();
        if (!settings.customSites.length) {
            list.append(el('li', { text: t('options_sites_none') }));
            return;
        }
        for (const site of settings.customSites) {
            const remove = el('button', { type: 'button', text: t('options_sites_remove') });
            remove.addEventListener('click', async () => {
                settings.customSites = settings.customSites.filter((s) => s.origin !== site.origin);
                await saveSettings({ customSites: settings.customSites });
                await chrome.permissions.remove({ origins: [`${site.origin}/*`] }).catch(() => undefined);
                renderList();
            });
            list.append(el('li', {}, [el('span', { text: `${site.origin} · ${ADAPTERS.find((a) => a.id === site.adapter)?.label ?? site.adapter}` }), remove]));
        }
    };

    add.addEventListener('click', async () => {
        status.textContent = '';
        let value: string;
        try {
            const url = new URL(/^https?:\/\//.test(origin.value) ? origin.value : `https://${origin.value}`);
            value = `${url.protocol}//${url.host}`;
        } catch {
            status.textContent = t('options_error_workspace');
            return;
        }
        if (!(await chrome.permissions.request({ origins: [`${value}/*`] }))) {
            status.textContent = t('options_sites_permission_denied');
            return;
        }
        settings.customSites = [...settings.customSites.filter((s) => s.origin !== value), { origin: value, adapter: type.value }];
        await saveSettings({ customSites: settings.customSites });
        origin.value = '';
        renderList();
    });

    renderList();
    return el('section', { class: 'card' }, [
        el('h2', { text: t('options_sites_heading') }),
        el('p', { class: 'hint', text: t('options_sites_hint') }),
        el('div', { class: 'inline' }, [origin, type, add]),
        status,
        list,
    ]);
}

// Idle detection while a timer runs (board #269): on or off, and the minutes
// without input after which Chrome reports the machine idle.
function idleCard(settings: Settings): HTMLElement {
    const enabled = el('input', { type: 'checkbox' }) as HTMLInputElement;
    enabled.checked = settings.idleEnabled;
    const minutes = el('input', { type: 'number', min: '1', max: '120', class: 'minutes' }) as HTMLInputElement;
    minutes.value = String(settings.idleMinutes);
    minutes.disabled = !settings.idleEnabled;
    const status = el('p', { class: 'status ok' });
    const save = async () => {
        const value = Math.min(120, Math.max(1, Math.round(Number(minutes.value) || 10)));
        minutes.value = String(value);
        minutes.disabled = !enabled.checked;
        await saveSettings({ idleEnabled: enabled.checked, idleMinutes: value });
        status.textContent = t('options_saved');
    };
    enabled.addEventListener('change', () => void save());
    minutes.addEventListener('change', () => void save());
    return el('section', { class: 'card' }, [
        el('h2', { text: t('options_idle_heading') }),
        el('p', { class: 'hint', text: t('options_idle_hint') }),
        el('label', { class: 'idle-row' }, [enabled, t('options_idle_after'), minutes, t('options_idle_minutes')]),
        status,
    ]);
}

// The three commands and what they are bound to. Chrome owns the bindings
// (board #268): the button opens its shortcuts page, the only place they change.
function shortcutsCard(): HTMLElement {
    const list = el('ul', { class: 'sites' });
    void chrome.commands.getAll().then((commands) => {
        for (const command of commands) {
            list.append(el('li', {}, [el('span', { text: command.description ?? command.name ?? '' }), el('span', { class: 'shortcut', text: command.shortcut || t('options_shortcut_unbound') })]));
        }
    });
    // Only Chrome has a page to open; Firefox changes them under Add-ons → Manage Extension Shortcuts
    const page = shortcutsPage();
    const open = page ? el('button', { class: 'btn secondary', text: t('options_shortcuts_open') }) : null;
    open?.addEventListener('click', () => void chrome.tabs.create({ url: page! }));
    return el('section', { class: 'card' }, [el('h2', { text: t('options_shortcuts_heading') }), el('p', { class: 'hint', text: t('options_shortcuts_hint') }), list, ...(open ? [open] : [])]);
}

function forgetCard(): HTMLElement {
    const button = el('button', { class: 'btn secondary', text: t('options_forget') });
    const status = el('p', { class: 'status ok' });
    button.addEventListener('click', async () => {
        await saveMappings({});
        status.textContent = t('options_saved');
    });
    return el('section', { class: 'card' }, [el('h2', { text: t('options_forget_heading') }), el('p', { class: 'hint', text: t('options_forget_hint') }), button, status]);
}

(async () => {
    const settings = await getSettings();
    if (settings.appearance !== 'system') document.documentElement.dataset.theme = settings.appearance;
    // Safari has no idle API, so the card for it would promise nothing (src/platform.ts)
    app.replaceChildren(
        el('h1', { text: t('options_title') }),
        workspaceCard(settings),
        notesCard(settings),
        ...(hasIdle() ? [idleCard(settings)] : []),
        shortcutsCard(),
        sitesCard(settings),
        forgetCard(),
    );
})();
