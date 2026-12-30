// The project picker's client grouping, the same rules as the desktop's tests/picker.test.ts.
import { firstPick, groupByClient, homeIndex, listKey, step, tabOutcome } from '../src/picker';
import type { ProjectOption } from '../src/types';

const project = (id: string, client: string | null): ProjectOption => ({ id, name: id, code: null, client, tasks: [] });

test('a client group sits where its best-ranked project ranked, and keeps that order inside', () => {
    const groups = groupByClient([project('a1', 'Acme'), project('b1', 'Bob'), project('a2', 'Acme'), project('b2', 'Bob')]);

    expect(groups.map((g) => [g.client, g.projects.map((p) => p.id)])).toEqual([
        ['Acme', ['a1', 'a2']],
        ['Bob', ['b1', 'b2']],
    ]);
});

test('offsets index the flattened rows, so keyboard navigation walks the groups as rendered', () => {
    const groups = groupByClient([project('a1', 'Acme'), project('b1', 'Bob'), project('a2', 'Acme')]);
    const rows = groups.flatMap((g) => g.projects);

    expect(groups.map((g) => g.offset)).toEqual([0, 2]);
    expect(rows.map((p) => p.id)).toEqual(['a1', 'a2', 'b1']);
    for (const g of groups) for (const [i, p] of g.projects.entries()) expect(rows[g.offset + i]).toBe(p);
});

test('projects without a client land in one group of their own', () => {
    const groups = groupByClient([project('loose', null), project('a1', 'Acme'), project('other', null)]);

    expect(groups.map((g) => [g.client, g.projects.map((p) => p.id)])).toEqual([
        ['', ['loose', 'other']],
        ['Acme', ['a1']],
    ]);
});

test('no projects means no groups', () => {
    expect(groupByClient([])).toEqual([]);
});

test('Tab takes what was typed or walked to, holds still on no match, and leaves an untouched list', () => {
    expect(tabOutcome({ id: 'a', selected: '', query: 'des', walked: false })).toBe('pick');
    expect(tabOutcome({ id: 'a', selected: '', query: '', walked: true })).toBe('pick');
    expect(tabOutcome({ id: undefined, selected: 'b', query: 'zzz', walked: false })).toBe('stay');
    expect(tabOutcome({ id: 'a', selected: '', query: '', walked: false })).toBe('leave');
});

test('the highlight opens on the current choice and stops at the ends', () => {
    expect(homeIndex(['', 'a', 'b'], 'b')).toBe(2);
    expect(homeIndex(['a'], 'gone')).toBe(0);
    expect(homeIndex([], '')).toBe(-1);
    expect(step(1, 1, 2)).toBe(1);
    expect(step(0, -1, 2)).toBe(0);
});

test('a Return that confirms an input method is not a pick', () => {
    expect(listKey({ key: 'Enter', isComposing: true, keyCode: 13 })).toBeNull();
    expect(listKey({ key: 'Enter', isComposing: false, keyCode: 13 })).toBe('pick');
    expect(listKey({ key: 'Tab', isComposing: false, keyCode: 9, shiftKey: true })).toBe('back');
});

test('a greyed-out row is passed over and never highlighted (issue 556)', () => {
    const not = (...blocked: number[]) => (i: number) => !blocked.includes(i);
    expect(step(0, 1, 4, not(1, 2))).toBe(3);
    expect(step(3, -1, 4, not(1, 2))).toBe(0);
    expect(step(1, 1, 4, not(2, 3))).toBe(1);
    expect(step(-1, 1, 2, not(0, 1))).toBe(-1);
    expect(firstPick(3, not(0))).toBe(1);
    expect(homeIndex(['a', 'b', 'c'], 'b', not(1))).toBe(0);
    expect(homeIndex(['a', 'b'], 'b', not(0, 1))).toBe(-1);
});
