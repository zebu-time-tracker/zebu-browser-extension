import { budgetLevel, formatHoursShort, uninvoicedText, withRunning } from '../src/entryStats';

test('uninvoiced time reads as a plain hour count (board #420)', () => {
    expect(formatHoursShort(0, 'en')).toBe('0h');
    expect(formatHoursShort(2, 'en')).toBe('0.1h');
    expect(formatHoursShort(90, 'en')).toBe('1.5h');
    expect(formatHoursShort(120, 'en')).toBe('2h');
    expect(formatHoursShort(9 * 60 + 30, 'en')).toBe('9.5h');
    expect(formatHoursShort(9 * 60 + 58, 'en')).toBe('10h');
    expect(formatHoursShort(10 * 60 + 10, 'en')).toBe('10h');
    expect(formatHoursShort(32 * 60 + 20, 'en')).toBe('32h');
    expect(formatHoursShort(41 * 60, 'en')).toBe('41h');
    expect(formatHoursShort(90, 'de')).toBe('1,5h');
});

test('a budget turns amber from 60% and red from 80%', () => {
    expect(budgetLevel(0)).toBe('ok');
    expect(budgetLevel(59)).toBe('ok');
    expect(budgetLevel(60)).toBe('warn');
    expect(budgetLevel(79)).toBe('warn');
    expect(budgetLevel(80)).toBe('over');
    expect(budgetLevel(130)).toBe('over');
});

test('hours and amount read as one, each with its own switch', () => {
    const stats = { uninvoiced_minutes: 780, uninvoiced_amount: 117249, currency: 'EUR' };
    const both = { showUninvoiced: true, showAmounts: true };
    expect(uninvoicedText(stats, both, 'en')).toBe('13h\u00a0\u2009·\u00a0\u2009€1,172');
    expect(uninvoicedText(stats, { ...both, showUninvoiced: false }, 'en')).toBe('€1,172');
    expect(uninvoicedText(stats, { ...both, showAmounts: false }, 'en')).toBe('13h');
    expect(uninvoicedText(stats, { showUninvoiced: false, showAmounts: false }, 'en')).toBe('');
    // nothing to bill, no rate, an older server, a person who may not see it
    for (const uninvoiced_amount of [0, 49, null, undefined]) expect(uninvoicedText({ ...stats, uninvoiced_amount }, both, 'en')).toBe('13h');
    expect(uninvoicedText({}, both, 'en')).toBe('');
});

test('a running timer adds its minutes and what they are worth', () => {
    const stats = { total_minutes: 100, uninvoiced_minutes: 60, uninvoiced_amount: 10000, running_rate_amount: 9000 };
    expect(withRunning(stats, 20, true)).toEqual({ ...stats, total_minutes: 120, uninvoiced_minutes: 80, uninvoiced_amount: 13000 });
    expect(withRunning({ total_minutes: 100 }, 20, true)).toEqual({ total_minutes: 120 });
});
