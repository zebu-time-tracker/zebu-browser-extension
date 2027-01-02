import { expect, test } from 'vitest';
import { noWidow, noWidowWork } from '../src/widow';

const shown = (text: string) => noWidow(text).replaceAll('\u00a0', '_').replaceAll('\u2060', '^');

test('the last word keeps the one before it', () => {
    expect(shown('Kafka cluster upgrade')).toBe('Kafka cluster_upgrade');
});

test('a dash does not count as a word, and no line breaks after it', () => {
    expect(shown('DevOps Data Engineering Project - 2026')).toBe('DevOps Data Engineering Project_-^_2026');
});

test('one or two words, and long last words, are left alone', () => {
    for (const text of ['', 'Internal', 'Mobile app', 'Design - Review', 'The Donaudampfschifffahrt Elektrizitäten']) expect(noWidow(text)).toBe(text);
});

test('a task and its notes are tied as one text and given back as two', () => {
    const shownWork = (task: string | null, notes: string | null) => Object.values(noWidowWork(task, notes)).map((x) => x.replaceAll('\u00a0', '_').replaceAll('\u2060', '^'));
    expect(shownWork('Backend Development', 'Review')).toEqual(['Backend Development', '_-^_', 'Review']);
    expect(shownWork('Meetings', 'Sprint planning  for 2027')).toEqual(['Meetings', ' - ', 'Sprint planning  for_2027']);
    expect(shownWork('Print and design', null)).toEqual(['Print and_design', '', '']);
    expect(shownWork(null, 'Cover layout draft')).toEqual(['', '', 'Cover layout_draft']);
});
