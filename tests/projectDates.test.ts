import { endedDate, takesTimeOn } from '../src/projectDates';

const blocking = { ends_on: '2026-12-23', tracking_ends_on: '2026-12-23' };
const open = { ends_on: '2026-12-23', tracking_ends_on: null };

test('a project that blocks time takes it up to and on its last day', () => {
    expect(takesTimeOn(blocking, '2026-12-22')).toBe(true);
    expect(takesTimeOn(blocking, '2026-12-23')).toBe(true);
    expect(takesTimeOn(blocking, '2026-12-24')).toBe(false);
});

test('a project that only ended, or a workspace that sends no dates, takes time on any day', () => {
    expect(takesTimeOn(open, '2027-01-01')).toBe(true);
    expect(takesTimeOn({}, '2027-01-01')).toBe(true);
    expect(takesTimeOn(null, '2027-01-01')).toBe(true);
});

test('a project reads as ended from the day after its last, blocking or not', () => {
    for (const project of [blocking, open]) {
        expect(endedDate(project, '2026-12-22', '2026-12-31', 'en-US')).toBe('');
        expect(endedDate(project, '2026-12-23', '2026-12-31', 'en-US')).toBe('');
        expect(endedDate(project, '2026-12-24', '2026-12-31', 'en-US')).toBe('Dec 23');
    }
    expect(endedDate({}, '2026-12-24', '2026-12-31', 'en-US')).toBe('');
    expect(endedDate(null, '2026-12-24', '2026-12-31', 'en-US')).toBe('');
});

test('the end date follows the locale, and carries its year once that is not this one', () => {
    expect(endedDate(open, '2026-12-31', '2026-12-31', 'de')).toBe('23. Dez.');
    expect(endedDate(open, '2027-01-02', '2027-01-02', 'en-US')).toBe('Dec 23, 2026');
});
