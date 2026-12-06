// Small pieces of markup that several parts of the page use.

import { type Hand, type Resource, RESOURCES } from '../../shared/game.ts';
import { RESOURCE_COLOR } from './palette.ts';

/** Text made safe to put into markup, between tags or in an attribute. */
export const esc = (text: string) =>
  text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Names joined as a sentence says them: "Ada", "Ada and Bo", "Ada, Bo and Cy". */
export function andList(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

/** A count of one resource, on its color. */
export function chip(resource: Resource, count: number): string {
  return `<span class="chip" style="--c:${RESOURCE_COLOR[resource]}"><b>${count}</b> ${resource}</span>`;
}

/** Each resource in a bundle with its count and a square of its color. */
export function resourceMarks(bundle: Partial<Hand>, separator = ''): string {
  return RESOURCES.filter(r => bundle[r])
    .map((r, i, all) => {
      const square = `<i style="background:${RESOURCE_COLOR[r]}" aria-hidden="true"></i>`;
      const between = i < all.length - 1 ? separator : '';
      return `<span class="cost-resource">${square}${bundle[r]} ${r}${between}</span>`;
    })
    .join(' ');
}
