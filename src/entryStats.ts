// The meta line under an entry row (board #420): hours not invoiced yet
// and the budget used, as the desktop app shows them. Pure, unit-tested.

import type { ProjectStats } from './types';

/**
 * Uninvoiced time as a plain hour count: one decimal under 10h ("9.5h"),
 * whole hours from 10h ("32h"), "0h" when there is none. Anything above
 * zero shows at least 0.1h, so a few minutes never read as nothing.
 */
export function formatHoursShort(minutes: number, locale?: string): string {
    if (minutes <= 0) return '0h';
    const hours = minutes / 60;
    const shown = hours < 10 ? Math.max(0.1, Math.round(hours * 10) / 10) : Math.round(hours);
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(shown)}h`;
}

/**
 * "13h · €1,172", or the one of the two Settings shows; '' for neither. The
 * amount is in whole units of its own currency, and left out when there is
 * nothing to bill or the server did not send one.
 */
export function uninvoicedText(stats: Pick<ProjectStats, 'uninvoiced_minutes' | 'uninvoiced_amount' | 'currency'>, show: { showUninvoiced: boolean; showAmounts: boolean }, locale?: string): string {
    const parts: string[] = [];
    if (show.showUninvoiced && stats.uninvoiced_minutes != null) parts.push(formatHoursShort(stats.uninvoiced_minutes, locale));
    // under half a unit it would read "0"
    if (show.showAmounts && stats.currency && (stats.uninvoiced_amount ?? 0) >= 50) {
        parts.push(new Intl.NumberFormat(locale, { style: 'currency', currency: stats.currency, maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(stats.uninvoiced_amount! / 100));
    }
    return parts.join('\u00a0\u2009·\u00a0\u2009');
}

/** The totals with the minutes the timer has run since the server banked them. */
export const withRunning = (stats: ProjectStats, extra: number, billable: boolean): ProjectStats => ({
    ...stats,
    total_minutes: stats.total_minutes + extra,
    ...(stats.uninvoiced_minutes == null ? {} : { uninvoiced_minutes: stats.uninvoiced_minutes + (billable ? extra : 0) }),
    ...(stats.uninvoiced_amount == null ? {} : { uninvoiced_amount: stats.uninvoiced_amount + Math.round((extra * (stats.running_rate_amount ?? 0)) / 60) }),
});

/** How loudly a budget reads: amber from 60% used, red from 80%. */
export const budgetLevel = (pct: number): 'ok' | 'warn' | 'over' => (pct >= 80 ? 'over' : pct >= 60 ? 'warn' : 'ok');
