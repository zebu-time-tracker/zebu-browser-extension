// Groups the project picker's already-ranked results by client, the way the
// desktop's src/picker.ts does: the client is a small heading above its
// projects. Grouping never reshuffles what the ranking decided — a client's
// group sits at the position of its best-ranked project, and projects keep
// their order inside the group.
import type { ProjectOption } from './types';

export interface ProjectGroup {
    /** Client name, or '' for projects that have none. */
    client: string;
    projects: ProjectOption[];
    /** Index of the group's first project in the flattened list (keyboard nav). */
    offset: number;
}

export function groupByClient(projects: ProjectOption[]): ProjectGroup[] {
    const byClient = new Map<string, ProjectOption[]>();
    for (const p of projects) {
        const client = p.client ?? '';
        const group = byClient.get(client);
        if (group) group.push(p);
        else byClient.set(client, [p]);
    }

    let offset = 0;
    return [...byClient].map(([client, group]) => {
        const entry = { client, projects: group, offset };
        offset += group.length;
        return entry;
    });
}

// ---- the keyboard, as the desktop's src/picker.ts has it -----------------------

/** How a row was chosen; a click counts as Return. */
export type PickedBy = 'return' | 'tab';

/** What a key does to an open list; null leaves the key to the input. */
export type ListKey = 'next' | 'prev' | 'pick' | 'tab' | 'back' | 'close';

export type ListKeyPress = Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'> & Partial<Pick<KeyboardEvent, 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>>;

export const listKey = (e: ListKeyPress): ListKey | null => {
    // An input method is composing: its Return confirms the characters and its
    // arrows walk its own candidates (WebKit reports such keys as keyCode 229).
    if (e.isComposing || e.keyCode === 229) return null;
    if (e.key === 'ArrowDown') return 'next';
    if (e.key === 'ArrowUp') return 'prev';
    if (e.key === 'Enter') return 'pick';
    if (e.key === 'Escape') return 'close';
    // Tab on its own moves on and ⇧Tab goes back; with any other modifier it is the system's
    if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) return e.shiftKey ? 'back' : 'tab';
    return null;
};

/**
 * What Tab does in an open list (board #569).
 *
 * Someone who typed "des" and pressed Tab has said which project they mean:
 * Tab takes the highlighted row and moves on, exactly as Return does. It used
 * to leave the field with the old value still in it, which on a new timer is
 * the last project worked on — the timer then started against the wrong one.
 *
 *   - `pick`: take the highlighted row and move to the next field.
 *   - `stay`: something was typed and nothing matches. Moving on would keep
 *     the old value behind a query that reads as a new one, so Tab holds still
 *     beside the "no match" line.
 *   - `leave`: the list was only passed through. Nothing was typed or walked,
 *     so Tab changes nothing and goes on to the next field; a field that is
 *     still empty stays empty rather than taking whatever happens to be first.
 */
export type TabOutcome = 'pick' | 'stay' | 'leave';

export interface TabPress {
    /** The highlighted row's id; undefined when no row is. */
    id: string | undefined;
    /** The id currently chosen. */
    selected: string;
    /** What is typed in the search. */
    query: string;
    /** Whether the arrows moved the highlight since the list opened. */
    walked: boolean;
}

export const tabOutcome = ({ id, selected, query, walked }: TabPress): TabOutcome => {
    const typed = query.trim() !== '';
    if (id === undefined) return typed ? 'stay' : 'leave';
    // an untouched list still "picks" the row it opened on when that is the
    // current choice: nothing changes, and the sheet moves on as after any pick
    return typed || walked || id === selected ? 'pick' : 'leave';
};

/** The rows that can be chosen, by index; a greyed-out one is passed over, so the highlight never rests on it. */
export type CanPick = (index: number) => boolean;
const any: CanPick = () => true;

/** The first row that can be chosen, or -1. */
export const firstPick = (count: number, canPick: CanPick = any): number => {
    for (let i = 0; i < count; i++) if (canPick(i)) return i;
    return -1;
};

/** One row up or down, stopping at the ends; -1 when there are no rows. */
export const step = (index: number, delta: 1 | -1, count: number, canPick: CanPick = any): number => {
    if (index < 0) return firstPick(count, canPick);
    for (let i = index + delta; i >= 0 && i < count; i += delta) if (canPick(i)) return i;
    return Math.min(index, count - 1);
};

/** Where the highlight starts: on the current choice when it is listed, else the top. */
export const homeIndex = (ids: string[], selected: string, canPick: CanPick = any): number => {
    const at = ids.indexOf(selected);
    return at >= 0 && canPick(at) ? at : firstPick(ids.length, canPick);
};

/**
 * Whether a mousemove is the pointer moving. Scrolling the list under a still
 * pointer makes the browser report the pointer over a new row; only a move
 * that changed its screen position is the person pointing at something.
 */
export const pointerMoved = (last: { x: number; y: number } | null, now: { x: number; y: number }): boolean => !last || last.x !== now.x || last.y !== now.y;
