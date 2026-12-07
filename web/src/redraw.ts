// Drawing the page again around a list the player is choosing from.
//
// The page is drawn whole from its markup whenever something changes, and
// what it held before is thrown away. That will not do for a list that has
// the focus. A browser closes a list that leaves the page, and a phone's may
// open the one drawn in its place as that is given the focus, so a list
// replaced as the player chooses from it closes and comes up again. Such a
// list stays the element it is, and the page is drawn again around it.

/** Gives an element the attributes of the one drawn in its place. */
function takeAttributes(element: Element, drawn: Element): void {
  for (const name of element.getAttributeNames()) {
    if (!drawn.hasAttribute(name)) element.removeAttribute(name);
  }
  for (const name of drawn.getAttributeNames()) {
    const value = drawn.getAttribute(name)!;
    if (element.getAttribute(name) !== value) element.setAttribute(name, value);
  }
}

/** Whether two lists offer the same choices, whichever is chosen in each. */
function sameChoices(list: HTMLSelectElement, drawn: HTMLSelectElement): boolean {
  const unchosen = (from: HTMLSelectElement) => {
    const copy = from.cloneNode(true) as HTMLSelectElement;
    for (const option of Array.from(copy.options)) option.removeAttribute('selected');
    return copy;
  };
  return unchosen(list).isEqualNode(unchosen(drawn));
}

/** The elements `element` is inside, from the one that `root` holds down to `element` itself. */
function pathTo(element: Element, root: Element): Element[] {
  const path: Element[] = [];
  for (let at: Element | null = element; at && at !== root; at = at.parentElement) path.unshift(at);
  return path;
}

/**
 * Makes what `root` holds what `html` draws, without taking `list` off the
 * page. The list and each element it is inside stay, with the attributes of
 * the elements drawn in their places, and everything beside them is replaced.
 * The list's choices are replaced only if they have changed, and otherwise it
 * is only told which of them is chosen.
 *
 * `key` finds the list in what `html` draws. False, with the page as it was,
 * if the list is not drawn or is drawn inside other elements: the page is
 * then to be drawn whole.
 */
export function redrawAround(root: HTMLElement, list: HTMLSelectElement, key: string, html: string): boolean {
  const drawn = root.cloneNode(false) as HTMLElement;
  drawn.innerHTML = html;
  const twin = drawn.querySelector<HTMLSelectElement>(key);
  if (!twin) return false;
  const kept = pathTo(list, root);
  const twins = pathTo(twin, drawn);
  if (kept.length !== twins.length || kept.some((element, i) => element.tagName !== twins[i].tagName)) return false;
  kept.forEach((element, i) => {
    const beside = Array.from(twins[i].parentNode!.childNodes);
    const at = beside.indexOf(twins[i] as ChildNode);
    while (element.previousSibling) element.previousSibling.remove();
    while (element.nextSibling) element.nextSibling.remove();
    element.before(...beside.slice(0, at));
    element.after(...beside.slice(at + 1));
    takeAttributes(element, twins[i]);
  });
  if (!sameChoices(list, twin)) {
    // A list that loses the option it shows takes up the next, so options moved
    // out of one list one at a time all arrive chosen, and the last of them wins.
    const chosen = twin.selectedIndex;
    list.replaceChildren(...Array.from(twin.childNodes));
    list.selectedIndex = chosen;
  } else if (list.value !== twin.value) list.value = twin.value;
  return true;
}
