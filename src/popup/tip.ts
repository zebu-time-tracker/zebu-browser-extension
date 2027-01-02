// A tooltip that is there the moment the pointer or the keyboard is. The
// browser's own (`title`) waits a second or more, too long for a number whose
// meaning is only in its tooltip. One element on <body>, so no scrolling list
// or `overflow: hidden` line cuts it off.
import { el } from './dom';

let tip: HTMLElement | null = null;
let owner: HTMLElement | null = null;
/** The row's own "Edit entry", put away meanwhile so two are never up at once. */
let quieted: { node: HTMLElement; title: string } | null = null;

const GAP = 5;
const EDGE = 6;

const place = (node: HTMLElement) => {
    if (!tip) return;
    const at = node.getBoundingClientRect();
    const left = Math.min(Math.max(EDGE, at.left + at.width / 2 - tip.offsetWidth / 2), innerWidth - tip.offsetWidth - EDGE);
    const above = at.top - tip.offsetHeight - GAP;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(above >= EDGE ? above : at.bottom + GAP)}px`;
};

/** Also called when the popup is redrawn: the node under the pointer goes without a mouseleave. */
export const hideTip = () => {
    tip?.remove();
    tip = owner = null;
    if (quieted) quieted.node.title = quieted.title;
    quieted = null;
    removeEventListener('scroll', hideTip, true);
};

const show = (node: HTMLElement, text = node.getAttribute('aria-label') ?? '') => {
    hideTip();
    owner = node;
    tip = el('div', { class: 'tip', 'aria-hidden': 'true', text });
    document.body.append(tip);
    place(node);
    const titled = node.closest<HTMLElement>('[title]');
    if (titled) {
        quieted = { node: titled, title: titled.title };
        titled.removeAttribute('title');
    }
    addEventListener('scroll', hideTip, true);
};

/** The words for `node`, read out and shown on hover or focus. Safe to call again: a running timer moves the number while it is read. */
export const setTip = (node: HTMLElement, text: string): void => {
    node.setAttribute('aria-label', text);
    if (owner !== node || !tip || tip.textContent === text) return;
    tip.textContent = text;
    place(node);
};

/** Gives `node` a tooltip; its words come from `setTip`. */
export const withTip = <T extends HTMLElement>(node: T, text: string): T => {
    node.setAttribute('role', 'img');
    node.tabIndex = 0;
    setTip(node, text);
    node.addEventListener('mouseenter', () => show(node));
    node.addEventListener('mouseleave', hideTip);
    node.addEventListener('focus', () => node.matches(':focus-visible') && show(node));
    node.addEventListener('blur', hideTip);
    return node;
};

/** A tooltip for something that already has its own role and name, or that only sometimes needs one: '' shows none. */
export const hoverTip = <T extends HTMLElement>(node: T, text: () => string): T => {
    node.addEventListener('mouseenter', () => {
        const words = text();
        if (words) show(node, words);
    });
    node.addEventListener('mouseleave', () => owner === node && hideTip());
    return node;
};

/**
 * The full text, but only while the line is cut short (issue 531: "DevOps
 * Development - Overtime Weekend" and "… Holiday" read the same once cut).
 * Asked on each hover, so a line that fits has none and its row's own tooltip
 * ("Edit") still shows.
 */
export const fullTitle = <T extends HTMLElement>(node: T, text: string): T =>
    hoverTip(node, () => ([node, ...node.querySelectorAll<HTMLElement>('.mt-head')].some((n) => n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1) ? text : ''));
