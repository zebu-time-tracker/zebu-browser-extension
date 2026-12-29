import { cardFor, lastTimerFor, lastTimerFrom } from '../src/lastTimer';
import type { Entry, ProjectOption } from '../src/types';

const entry: Entry = { id: 'e1', date: '2026-09-18', minutes: 5, notes: 'Footer', project: 'Billing API', project_id: 'p2', task: 'Development', task_id: 't1', is_billable: true, locked: false, timer_started_at: null };

test('an entry is remembered with its workspace, and read back only there', () => {
    const last = lastTimerFrom(entry, 'https://studio.zebu.work');
    expect(last).toMatchObject({ entry_id: 'e1', project_id: 'p2', task_id: 't1', notes: 'Footer', project: 'Billing API', task: 'Development', date: '2026-09-18', workspace: 'https://studio.zebu.work' });
    expect(lastTimerFor(last, 'https://studio.zebu.work')).toEqual(last);
    expect(lastTimerFor(last, 'https://other.zebu.work')).toBeNull();
    expect(lastTimerFor(last, '')).toBeNull();
});

test('junk in storage is nothing to resume', () => {
    expect(lastTimerFor(null, 'w')).toBeNull();
    expect(lastTimerFor('x', 'w')).toBeNull();
    expect(lastTimerFor({ entry_id: 'e1' }, 'w')).toBeNull();
    expect(lastTimerFor({ entry_id: 'e1', project_id: 'p', date: '2026-09-18', workspace: 'w', task_id: 7 }, 'w')).toMatchObject({ task_id: null, notes: null });
});

const projects: ProjectOption[] = [{ id: 'p2', name: 'Billing API', code: null, client: 'Acme Corp', tasks: [] }];

test('the client is remembered from the project list (board #411)', () => {
    expect(lastTimerFrom(entry, 'w', projects).client).toBe('Acme Corp');
    expect(lastTimerFrom(entry, 'w').client).toBeNull();
    expect(lastTimerFrom({ ...entry, project_id: 'gone' }, 'w', projects).client).toBeNull();
});

test('the time is remembered, and a value stored without it has none', () => {
    const last = lastTimerFrom(entry, 'w');
    expect(last.minutes).toBe(5);
    expect(lastTimerFor({ ...last, minutes: undefined }, 'w')?.minutes).toBeNull();
});

test('a value stored before the client was still reads back', () => {
    const old = { entry_id: 'e1', project_id: 'p2', task_id: null, notes: null, project: 'Billing API', task: null, date: '2026-09-18', workspace: 'w' };
    expect(lastTimerFor(old, 'w')).toMatchObject({ project: 'Billing API', client: null });
});

test('the card takes its entry out of the list, so nothing is there twice (board #450)', () => {
    const e1 = { id: 'e1', locked: false };
    const e2 = { id: 'e2', locked: false };
    expect(cardFor('e1', [e1, e2], false)).toEqual({ row: e1, card: true });
    expect(cardFor('e1', [e1], false)).toEqual({ row: e1, card: true });
    // on another day, or an empty one, the card stands by itself
    expect(cardFor('e1', [e2], false)).toEqual({ row: null, card: true });
    expect(cardFor('e1', [], false)).toEqual({ row: null, card: true });
    // a locked entry keeps its row, and has no card
    expect(cardFor('e1', [{ ...e1, locked: true }, e2], false)).toEqual({ row: null, card: false });
    expect(cardFor('e1', [e1], true)).toEqual({ row: null, card: false });
});
