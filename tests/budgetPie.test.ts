import { describe, expect, it } from 'vitest';
import { pie } from '../src/budgetPie';

describe('pie', () => {
    it('draws the used part, clockwise from the top', () => {
        expect(pie(75).d).toBe('M8 8V1A7 7 0 1 1 1 8Z');
        expect(pie(25).d).toBe('M8 8V1A7 7 0 0 1 15 8Z');
    });
    it('is a whole circle once the budget is used up, or past it', () => {
        expect(pie(100).d).not.toContain('V1');
        expect(pie(140)).toEqual(pie(100));
    });
    it('keeps a visible slice for nothing and for a broken number below it', () => {
        expect(pie(0)).toEqual(pie(6));
        expect(pie(-5)).toEqual(pie(6));
    });
});
