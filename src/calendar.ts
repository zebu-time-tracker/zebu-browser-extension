// The month calendar's rules, the desktop's src/calendar.ts. Dates are
// YYYY-MM-DD strings and months YYYY-MM. Weeks start on Monday, as the
// server's do and the week strip shows. Pure, unit-tested.
import { daysBetween, shiftDate } from './dates';

export const addMonths = (month: string, months: number): string => {
    const [y, m] = month.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1 + months, 1)).toISOString().slice(0, 7);
};

/** The first and the last day of a month. */
export const monthEnds = (month: string): { from: string; to: string } => ({ from: `${month}-01`, to: shiftDate(`${addMonths(month, 1)}-01`, -1) });

const A_MONDAY = '2024-01-01';
export const weekStartOf = (date: string): string => shiftDate(date, -(((daysBetween(A_MONDAY, date) % 7) + 7) % 7));

/** The month's days in weeks of seven, null where a week runs into another month. */
export const monthGrid = (month: string): (string | null)[] => {
    const { from, to } = monthEnds(month);
    const cells: (string | null)[] = [];
    for (let day = weekStartOf(from); day <= to || cells.length % 7; day = shiftDate(day, 1)) cells.push(day.slice(0, 7) === month ? day : null);
    return cells;
};

/** How strongly a day is tinted, 0 to 4: none, up to two hours, four, seven, more. */
export const heat = (minutes: number): 0 | 1 | 2 | 3 | 4 => (minutes <= 0 ? 0 : minutes <= 120 ? 1 : minutes <= 240 ? 2 : minutes <= 420 ? 3 : 4);
