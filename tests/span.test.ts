import { expect, test } from 'vitest';
import { formatSpan } from '../src/duration';

test('the idle question says hours and minutes, never days', () => {
    const units = { hour: 'h', minute: 'm', day: 'd', week: 'w' };
    expect([44, 120, 63 * 60 + 20, 0].map((m) => formatSpan(m, units))).toEqual(['44m', '2h', '63h 20m', '0m']);
});
