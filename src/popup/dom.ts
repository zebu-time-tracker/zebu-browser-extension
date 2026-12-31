// The one DOM helper the popup is written with: a tag, its attributes, its children.
import { pie } from '../budgetPie';

export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, children: (Node | string)[] = []): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else node.setAttribute(k, v);
    }
    for (const child of children) node.append(child);
    return node;
};

/** An inline SVG icon drawn from `paths`, so it never picks up an emoji face the way a glyph can. */
export const svg = (className: string, size: number, inner: string, box = 14): SVGSVGElement => {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', className);
    icon.setAttribute('viewBox', `0 0 ${box} ${box}`);
    icon.setAttribute('width', String(size));
    icon.setAttribute('height', String(size));
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = inner;
    return icon;
};

export const ICON_CHART = '<rect x="1" y="7" width="3" height="6" rx="1"/><rect x="5.5" y="4" width="3" height="9" rx="1"/><rect x="10" y="1" width="3" height="12" rx="1"/>';
// outlined, like the ☆ beside it, and drawn to the same size (board #359): the ⚙ glyph came out at two thirds of it
export const ICON_GEAR =
    '<path d="M11.68 5.55L13.17 5.75L13.17 8.25L11.68 8.45L11.33 9.29L12.25 10.48L10.48 12.25L9.29 11.33L8.45 11.68L8.25 13.17L5.75 13.17L5.55 11.68L4.71 11.33L3.52 12.25L1.75 10.48L2.67 9.29L2.32 8.45L0.83 8.25L0.83 5.75L2.32 5.55L2.67 4.71L1.75 3.52L3.52 1.75L4.71 2.67L5.55 2.32L5.75 0.83L8.25 0.83L8.45 2.32L9.29 2.67L10.48 1.75L12.25 3.52L11.33 4.71Z"/><circle cx="7" cy="7" r="2"/>';
export const ICON_PENCIL = '<path d="M9.55 1.35a1.35 1.35 0 0 1 1.9 1.9l-.62.62-1.9-1.9.62-.62ZM8.22 2.68l1.9 1.9-5.26 5.26-2.4.5.5-2.4 5.26-5.26Z"/>';

// The desktop's drawings (its src/Icon.vue), on a grid of 16.
const filled = (d: string) => `<path d="${d}" fill="currentColor"/>`;
const ICONS = {
    play: filled('M4.2 2.6v10.8a.6.6 0 0 0 .92.5l8.4-5.4a.6.6 0 0 0 0-1L5.12 2.1a.6.6 0 0 0-.92.5Z'),
    stop: filled('M4.6 3.2h6.8a1.4 1.4 0 0 1 1.4 1.4v6.8a1.4 1.4 0 0 1-1.4 1.4H4.6a1.4 1.4 0 0 1-1.4-1.4V4.6a1.4 1.4 0 0 1 1.4-1.4Z'),
    /** Hours not invoiced yet: a dotted stack, piling up. */
    stack: '<path d="M6.95 1.31L8 0.75L9.05 1.31M10.57 2.12L12.68 3.23M14.2 4.04L15.25 4.6L14.2 5.16M12.68 5.97L10.57 7.08M9.05 7.89L8 8.45L6.95 7.89M5.43 7.08L3.32 5.97M1.8 5.16L0.75 4.6L1.8 4.04M3.32 3.23L5.43 2.12M0.75 8L1.8 8.56M3.32 9.37L5.43 10.48M6.95 11.29L8 11.85L9.05 11.29M10.57 10.48L12.68 9.37M14.2 8.56L15.25 8M0.75 11.4L1.8 11.96M3.32 12.77L5.43 13.88M6.95 14.69L8 15.25L9.05 14.69M10.57 13.88L12.68 12.77M14.2 11.96L15.25 11.4" fill="none" stroke="currentColor" stroke-width="1.1"/>',
    calendar: '<path d="M3.6 3.4h8.8a1.1 1.1 0 0 1 1.1 1.1v7.9a1.1 1.1 0 0 1-1.1 1.1H3.6a1.1 1.1 0 0 1-1.1-1.1V4.5a1.1 1.1 0 0 1 1.1-1.1ZM2.5 6.8h11M5.4 1.9v2.4M10.6 1.9v2.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
};
/** What is used of a budget: a dotted slice of a faint dotted circle. */
export const budgetPie = (pct: number, size: number): SVGSVGElement => {
    const { d, dash } = pie(pct);
    const line = 'fill="none" stroke="currentColor" stroke-width="1.1"';
    const rest = pct < 100 ? `<circle cx="8" cy="8" r="7" stroke-dasharray="1.93 1.45" ${line} opacity="0.4"/>` : '';
    return svg('icon', size, `${rest}<path d="${d}" stroke-dasharray="${dash}" ${line}/>`, 16);
};
export const icon = (name: keyof typeof ICONS, size: number): SVGSVGElement => svg('icon', size, ICONS[name], 16);

/**
 * The full text as a tooltip, but only while the line is cut short (issue 531:
 * "DevOps Development - Overtime Weekend" and "… Holiday" read the same once
 * cut). Asked on each hover, so a line that fits has no title and its row's
 * own tooltip ("Edit") still shows.
 */
export const fullTitle = <T extends HTMLElement>(node: T, text: string): T => {
    node.addEventListener('mouseenter', () => {
        const cut = node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1;
        if (text && cut) node.title = text;
        else node.removeAttribute('title');
    });
    return node;
};
