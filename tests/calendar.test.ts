// The month calendar's rules, the same as the desktop's tests/calendar.test.ts.
import { addMonths, heat, monthEnds, monthGrid, weekStartOf } from '../src/calendar';

test('months step over a year end', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
});

test('a month runs from its first day to its last, leap day included', () => {
    expect(monthEnds('2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(monthEnds('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
});

test('a week starts on Monday', () => {
    expect(weekStartOf('2026-12-31')).toBe('2026-12-28');
    expect(weekStartOf('2026-12-28')).toBe('2026-12-28');
    expect(weekStartOf('2027-01-03')).toBe('2026-12-28'); // a Sunday
    expect(weekStartOf('2023-12-31')).toBe('2023-12-25'); // before the Monday it counts from
});

test('the grid is whole weeks holding only the month', () => {
    const december = monthGrid('2026-12');
    expect(december).toHaveLength(35);
    expect(december.slice(0, 3)).toEqual([null, '2026-12-01', '2026-12-02']);
    expect(december[31]).toBe('2026-12-31');
    expect(december.slice(32)).toEqual([null, null, null]);
    // February 2027 starts on a Monday and fills four weeks exactly
    expect(monthGrid('2027-02')).toHaveLength(28);
    // August 2026 starts on a Saturday
    expect(monthGrid('2026-08')).toHaveLength(42);
});

test('the tint grows with the hours', () => {
    expect([0, 1, 120, 121, 240, 420, 421, 900].map(heat)).toEqual([0, 1, 1, 2, 2, 3, 4, 4]);
});
