// The entry sheet's search pickers, as the desktop's SearchSelect.vue: a button
// showing the choice, which opens into a search box over a list; type to
// filter, arrows to walk, Return or Tab to choose. One list for the project
// field and the task field, so the two cannot drift apart; the rules worth
// testing are in src/picker.ts.
//
// The project field groups by client, and has the one thing the desktop does
// not: the "Suggested" group on top (the projects the page or issue points
// at), shown while nothing is typed.
import { fuzzyFilter } from '../fuzzy';
import { t } from '../messaging';
import { firstPick, groupByClient, homeIndex, listKey, pointerMoved, step, tabOutcome, type PickedBy } from '../picker';
import { takesTimeOn } from '../projectDates';
import type { Suggestion } from '../suggest';
import type { ProjectOption } from '../types';
import { el } from './dom';
import { endedLabel } from './ended';

interface Section<T> {
    /** The small heading above the rows; none for a plain list. */
    heading?: string;
    items: T[];
    badge?: (item: T) => string | undefined;
}

interface SelectOptions<T> {
    options: T[];
    value: string;
    /** The matches for a query as they are shown, top to bottom. */
    sections: (options: T[], query: string) => Section<T>[];
    /** The whole row in words, for its tooltip. */
    label: (item: T) => string;
    content: (item: T) => HTMLElement;
    /** A small word at the end of the row and of the closed field, '' for none. */
    note?: (item: T) => string;
    /** A row that is shown but cannot be chosen; its note says why. */
    blocked?: (item: T) => boolean;
    /** The closed field with nothing chosen. */
    placeholder: () => string;
    searchPlaceholder: string;
    empty: string;
    /** A first row that clears the choice, shown while nothing is typed. */
    noneLabel?: string;
    /** The footer link. */
    create?: { label: string; onClick: () => void };
    onChange: (id: string) => void;
    /** A row was chosen: the sheet moves focus on. */
    onPicked: (by: PickedBy) => void;
    /** ⇧Tab in the search goes to the field before; without it, that is left to the browser. */
    onBack?: () => void;
}

export interface Picker {
    el: HTMLElement;
    /** Open straight into the search, so the first keystroke is a name. */
    open: () => void;
    /** Redraw the closed field: the day changed, and what is said about the choice with it. */
    refresh: () => void;
}

function searchSelect<T extends { id: string }>(opts: SelectOptions<T>) {
    const root = el('div', { class: 'picker' });
    let { options, value } = opts;
    let open = false;
    let query = '';
    let active = -1;
    /** Whether the arrows moved the highlight since the list opened: Tab then takes that row. */
    let walked = false;
    let pointer: { x: number; y: number } | null = null;
    /** The rows as shown, top to bottom, by id ('' is the none row): what `active` indexes into. */
    let ids: string[] = [];
    /** The ids that cannot be chosen, as of the last drawing. */
    let blocked = new Set<string>();
    const canPick = (index: number) => !blocked.has(ids[index]);
    const noteOf = (item: T): HTMLElement[] => {
        const note = opts.note?.(item);
        return note ? [el('span', { class: 'picker-ended', text: note })] : [];
    };

    const choose = (id: string, by: PickedBy = 'return') => {
        if (blocked.has(id)) return;
        value = id;
        open = false;
        render();
        opts.onChange(id);
        opts.onPicked(by);
    };

    const show = () => {
        if (!options.length) return;
        open = true;
        query = '';
        walked = false;
        pointer = null;
        render();
    };

    const hide = () => {
        open = false;
        render();
    };

    const renderClosed = () => {
        const s = options.find((o) => o.id === value);
        const button = el('button', { type: 'button', class: `picker-button${s ? '' : ' placeholder'}` });
        if (s) {
            button.append(opts.content(s), ...noteOf(s));
            // the field cuts a long name short; its whole label is the tooltip (issue 531)
            button.title = opts.label(s);
        } else {
            button.textContent = opts.placeholder();
        }
        button.disabled = !options.length;
        button.addEventListener('click', show);
        root.append(button);
    };

    const renderOpen = () => {
        const input = el('input', { type: 'text', placeholder: opts.searchPlaceholder, autocomplete: 'off', spellcheck: 'false' });
        // neither the list nor its rows take a Tab stop: Tab chooses, or leaves for the next field
        const list = el('div', { class: 'picker-list', role: 'listbox', tabindex: '-1' });
        // a press on a heading or the scrollbar keeps focus in the search, and the list open
        list.addEventListener('mousedown', (e) => e.preventDefault());

        const highlight = (scroll = true) => {
            const rows = list.querySelectorAll<HTMLElement>('[role="option"]');
            rows.forEach((row, i) => row.classList.toggle('active', i === active));
            if (scroll) rows[active]?.scrollIntoView({ block: 'nearest' });
        };

        /** Appended in the order drawn, so a row's index is where its id lands in `ids`. */
        const row = (id: string, className: string, children: (Node | string)[], title = '') => {
            const index = ids.push(id) - 1;
            const button = el(
                'button',
                { type: 'button', tabindex: '-1', class: `picker-row${className}${id === value ? ' current' : ''}${blocked.has(id) ? ' blocked' : ''}`, role: 'option', ...(blocked.has(id) ? { 'aria-disabled': 'true' } : {}), 'aria-selected': String(id === value), ...(title ? { title } : {}) },
                children,
            );
            button.addEventListener('mousedown', () => choose(id));
            // only a pointer that moves highlights: scrolling the list under a resting one must not
            button.addEventListener('mousemove', (e) => {
                if (!canPick(index)) return;
                const at = { x: e.screenX, y: e.screenY };
                if (!pointerMoved(pointer, at)) return;
                pointer = at;
                active = index;
                highlight(false);
            });
            return button;
        };

        const draw = () => {
            ids = [];
            blocked = new Set(opts.blocked ? options.filter(opts.blocked).map((o) => o.id) : []);
            list.replaceChildren();
            if (opts.noneLabel && !query.trim()) list.append(row('', ' picker-none', [opts.noneLabel]));
            const sections = opts.sections(options, query).filter((s) => s.items.length);
            for (const { heading, items, badge } of sections) {
                const wrap = el('div', { class: 'picker-group', role: 'group', ...(heading ? { 'aria-label': heading } : {}) });
                if (heading) wrap.append(el('p', { class: 'picker-group-name', text: heading }));
                for (const item of items) {
                    const pill = badge?.(item);
                    wrap.append(row(item.id, '', [opts.content(item), ...noteOf(item), ...(pill ? [el('span', { class: 'pill', text: pill })] : [])], opts.label(item)));
                }
                list.append(wrap);
            }
            if (!sections.length) list.append(el('p', { class: 'picker-empty', text: opts.empty }));
            if (opts.create) {
                const create = el('button', { type: 'button', tabindex: '-1', class: 'picker-row picker-create', text: opts.create.label });
                create.addEventListener('mousedown', opts.create.onClick);
                list.append(create);
            }
            // the best match for what is typed, else the current choice
            active = query.trim() ? firstPick(ids.length, canPick) : homeIndex(ids, value, canPick);
            highlight();
        };

        input.addEventListener('input', () => {
            query = input.value;
            draw();
        });
        input.addEventListener('keydown', (e) => {
            const action = listKey(e);
            if (!action) return;
            const id = ids[active];
            if (action === 'back') {
                if (!opts.onBack) return;
                e.preventDefault();
                hide();
                opts.onBack();
                return;
            }
            if (action === 'tab') {
                const outcome = tabOutcome({ id, selected: value, query, walked });
                // `leave` is the browser's own Tab: on to the next field, and the list closes behind it
                if (outcome === 'leave') return;
                e.preventDefault();
                if (outcome === 'pick' && id !== undefined) choose(id, 'tab');
                return;
            }
            e.preventDefault();
            if (action === 'next' || action === 'prev') {
                active = step(active, action === 'next' ? 1 : -1, ids.length, canPick);
                walked = true;
                highlight();
            } else if (action === 'pick') {
                // a held Return would choose here too, right after it chose in the field before
                if (id !== undefined && !e.repeat) choose(id);
            } else {
                // and on to the sheet underneath, which closes too: the search
                // opens with the sheet, so one Escape closes both (board #532)
                hide();
            }
        });

        root.append(input, list);
        draw();
        input.focus();
    };

    const render = () => {
        root.replaceChildren();
        if (open) renderOpen();
        else renderClosed();
    };

    // Click-away closes the list. Decided a tick later rather than from the
    // event's relatedTarget: opening replaces the focused button with the
    // search box, and the focusout that removal fires would otherwise close
    // the list before it is seen.
    root.addEventListener('focusout', () => {
        setTimeout(() => {
            if (open && !root.contains(document.activeElement)) hide();
        }, 0);
    });

    render();
    return {
        el: root,
        open: show,
        refresh: () => {
            if (!open) render();
        },
        setOptions: (next: T[], chosen: string) => {
            options = next;
            value = chosen;
            open = false;
            render();
        },
    };
}

export interface ProjectPickerOptions {
    /** Every project, best first; the groups keep this order. */
    projects: ProjectOption[];
    /** Shown above the clients while the search is empty. */
    suggested: Suggestion[];
    /** The chosen project's id, or '' for none yet. */
    value: string;
    /** The day the time is for: a project that takes no time on it is greyed out. */
    day: () => string;
    onChange: (projectId: string) => void;
    onPicked: (by: PickedBy) => void;
    /** The footer link: the timer stays a timer, new projects are made in the web app. */
    onCreate: () => void;
}

export function projectPicker(opts: ProjectPickerOptions): Picker {
    const badge = (p: ProjectOption) => (opts.suggested.find((s) => s.project === p)?.reason === 'remembered' ? t('popup_remembered') : undefined);
    return searchSelect<ProjectOption>({
        options: opts.projects,
        value: opts.value,
        sections: (projects, query) => {
            const suggested = query.trim() ? [] : opts.suggested.map((s) => s.project).filter((p) => takesTimeOn(p, opts.day()));
            const rest = fuzzyFilter(projects, query, (p) => `${p.code ?? ''} ${p.name} ${p.client ?? ''}`).filter((p) => !suggested.includes(p));
            return [{ heading: t('popup_suggested'), items: suggested, badge }, ...groupByClient(rest).map((g) => ({ heading: g.client || t('popup_no_client'), items: g.projects }))];
        },
        label: (p) => `${p.code ? `[${p.code}] ` : ''}${p.name}${p.client ? ` (${p.client})` : ''}`,
        content: (p) => {
            const heading = el('span', { class: 'picker-project-heading' });
            if (p.code) heading.append(el('span', { class: 'picker-code', text: `[${p.code}]` }));
            heading.append(el('span', { class: 'picker-title', text: p.name }));
            return el('span', { class: 'picker-project' }, [heading, p.client ? el('span', { class: 'picker-client', text: p.client }) : '']);
        },
        note: (p) => endedLabel(p, opts.day()),
        blocked: (p) => !takesTimeOn(p, opts.day()),
        placeholder: () => t('popup_select_project'),
        searchPlaceholder: t('popup_project_search'),
        empty: t('popup_no_projects'),
        create: { label: t('popup_new_project_link'), onClick: opts.onCreate },
        onChange: opts.onChange,
        onPicked: opts.onPicked,
    });
}

type Task = ProjectOption['tasks'][number];

export interface TaskPickerOptions {
    onChange: (taskId: string) => void;
    onPicked: (by: PickedBy) => void;
    onBack: () => void;
}

/** Starts empty: the tasks come with the project, through `setOptions`. */
export function taskPicker(opts: TaskPickerOptions): Picker & { setOptions: (tasks: Task[], taskId: string) => void } {
    let any = false;
    const select = searchSelect<Task>({
        options: [],
        value: '',
        sections: (tasks, query) => [{ items: fuzzyFilter(tasks, query, (task) => task.name) }],
        label: (task) => task.name,
        content: (task) => el('span', { class: 'picker-title picker-task', text: task.name }),
        // a project without tasks has none to select
        placeholder: () => t(any ? 'popup_task_select' : 'popup_task_none'),
        searchPlaceholder: t('popup_task_select'),
        empty: t('popup_no_tasks'),
        noneLabel: t('popup_task_none'),
        ...opts,
    });
    return {
        ...select,
        setOptions: (tasks, taskId) => {
            any = tasks.length > 0;
            select.setOptions(tasks, taskId);
        },
    };
}
