// What is visible around a button: the context a reviewer needs to tell which thing it acts on.
//
// The area starts at the button and goes up LEVELS levels, counting only boxes that show something
// new, and further if that is needed to hold every filled-in field the button could send.
// Whatever could not be read in full is a reason to ask the person.
//
// Playwright's own snapshot is not used: it holds typed passwords, and taking one ends the element
// refs that the client is working with. Reading changes nothing on the page; the picture scrolls the
// button into view and draws a red box on it for a moment. Like action.ts this runs in the page's own
// world, so a hostile page could lie to it.

import { inTime } from './action.ts';
import { outline } from './outline.ts';

import type { Locator, Page } from 'playwright';

import type { Mark } from './outline.ts';

// shows: part when the area is larger than the window.
export type Picture = { media_type: 'image/jpeg', shows: 'all' | 'part', data: string };
export type Area = { title: string, headings: string[], levels: number, text: string, picture?: Picture };
// missing: why the area cannot go to a reviewer, in words for the person.
export type Around = Area | { missing: string };

export const LEVELS = 3;
const MAX_TEXT = 20_000;
const MAX_VALUE = 300;
const MARK = '<<< THIS IS THE BUTTON';
// In bytes. A window is normally 30 to 200 KB.
const MAX_PICTURE = 400_000;
const PADDING = 12;

// Runs in the page. It must not use anything outside its own body.
function read(start: Element, [levels, maxText, maxValue, mark]: [number, number, number, string]): { missing: string } | Area & { depth: number, secretOnPage: boolean } {
  const clean = (value: unknown) => String(value ?? '').replace(/[\s\p{C}]+/gu, ' ').trim();
  // Square brackets and the mark are ours alone, so text on the page cannot pass for a field or the button.
  const plain = (value: unknown) => clean(value).replace(/\[/g, '(').replace(/\]/g, ')').replace(/<<</g, '<');
  const quoted = (value: unknown) => `"${plain(value).replace(/"/g, "'")}"`;
  const target = start.closest('button, a, [role=button], input, select, textarea') ?? start;
  if (window.parent !== window)
    return { missing: 'the button is in a page inside the page' };

  const shown = (el: Element) => el.checkVisibility({ visibilityProperty: true });
  const isField = (el: Element) => /^(input|select|textarea)$/i.test(el.tagName) && !/^(submit|button|reset|image)$/i.test(el.getAttribute('type') ?? '') || el !== target && /^(|true|plaintext-only)$/i.test(el.getAttribute('contenteditable') ?? 'no');
  const typeOf = (el: Element) => el.tagName === 'INPUT' ? clean(el.getAttribute('type')).toLowerCase() || 'text' : el.tagName === 'SELECT' ? 'select' : 'text';
  const isToggle = (el: Element) => ['checkbox', 'radio'].includes(typeOf(el));
  const valueOf = (el: any): string => isToggle(el) ? (el.checked ? 'checked' : '')
    : typeOf(el) === 'file' ? Array.from(el.files ?? []).map((file: any) => file.name).join(', ')
      : el.tagName === 'SELECT' ? Array.from(el.selectedOptions).map((option: any) => clean(option.textContent)).join(', ')
        : 'value' in el ? String(el.value ?? '') : clean(el.innerText);
  const isSecret = (el: Element) => typeOf(el) === 'password' || /^cc-|password|one-time-code/.test(clean(el.getAttribute('autocomplete')).toLowerCase())
    || /card.?(number|num|no)\b|cvv|cvc|pass(word|wd)|ssn|otp/i.test(clean(el.getAttribute('name')));
  // A label around a select holds the text of its options too.
  const labelOf = (el: any) => {
    const label = el.labels?.[0]?.innerText ?? '';
    return clean(el.tagName === 'SELECT' && el.labels?.[0]?.contains(el) ? label.replace(el.innerText, ' ') : label);
  };
  const nameOf = (el: any) => clean(el.getAttribute('aria-label')) || labelOf(el) || clean(el.getAttribute('placeholder')) || clean(el.getAttribute('name')) || clean(el.id) || 'no name';

  const elements: Element[] = [];
  const visit = (root: Document | ShadowRoot) => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      elements.push(el);
      if (el.shadowRoot)
        visit(el.shadowRoot);
    }
  };
  visit(document);
  const fields = elements.filter(el => isField(el) && typeOf(el) !== 'hidden');
  // What the button could send: its form's fields, or without a form any filled-in one on the page.
  const button = target as HTMLButtonElement;
  const form = button.form ?? target.closest('form');
  const submits = form && (target.tagName === 'INPUT' || target.tagName === 'BUTTON' && !/^(button|reset)$/i.test(target.getAttribute('type') ?? ''));
  const needed = new Set(fields.filter(el => valueOf(el) && (submits ? (el as HTMLInputElement).form === form || form.contains(el) : shown(el))));
  if (Array.from(needed).some(el => !shown(el)))
    return { missing: 'a filled-in field that the button sends is not visible on the page' };

  let held = new Set<Element>();
  let long = false;
  let secret = false;
  let embedded = false;
  let size = 0;
  const BLOCK = /^(block|flex|grid|list-item|table|table-row|table-caption|flow-root)$/;
  const write = (root: Element): string => {
    let out = '';
    held = new Set();
    long = secret = embedded = false;
    size = 0;
    const add = (text: string) => {
      out += text;
      size += text.length;
    };
    const children = (el: Element): Node[] => el.tagName === 'SLOT' && (el as HTMLSlotElement).assignedNodes().length ? (el as HTMLSlotElement).assignedNodes() : Array.from((el.shadowRoot ?? el).childNodes);
    const walk = (node: Node) => {
      if (size > maxText)
        return;
      if (node.nodeType === 3) {
        const text = plain(node.nodeValue);
        if (text)
          add(` ${text}`);
        return;
      }
      if (node.nodeType !== 1)
        return;
      const el = node as HTMLElement;
      if (/^(script|style|template|noscript|head)$/i.test(el.tagName))
        return;
      const style = getComputedStyle(el);
      if (style.display === 'none')
        return;
      const visible = style.display === 'contents' || shown(el);
      const line = BLOCK.test(style.display);
      if (line)
        add('\n');
      if (visible && isField(el)) {
        const type = typeOf(el);
        const value = valueOf(el);
        if (type === 'hidden')
          return;
        held.add(el);
        if (value.length >= maxValue)
          long = true;
        if (isSecret(el) && value)
          secret = true;
        add(` [${/^(checkbox|radio|select|file)$/.test(type) ? type : 'text'} ${quoted(nameOf(el))}: ${isSecret(el) && value ? 'not shown' : isToggle(el) ? value || 'not checked' : quoted(value)}]${el === target ? ` ${mark}` : ''}`);
        return;
      }
      if (visible && /^(iframe|frame|object|embed)$/i.test(el.tagName)) {
        embedded = true;
        return;
      }
      const role = clean(el.getAttribute('role')).toLowerCase();
      const on = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-selected');
      if (visible && (el === target || /^(button|a)$/i.test(el.tagName) || el.tagName === 'INPUT' || /^(button|link|checkbox|radio|switch|option|tab|menuitem)$/.test(role))) {
        const kind = role || (el.tagName === 'A' ? 'link' : 'button');
        const label = clean(el.getAttribute('aria-label')) || clean(el.tagName === 'INPUT' ? (el as HTMLInputElement).value : el.innerText) || clean(el.title) || clean(el.querySelector('img')?.alt) || 'no name';
        add(` [${kind} ${quoted(label)}${on === null ? '' : `: ${on === 'true' ? 'on' : on === 'false' ? 'off' : quoted(on)}`}${(el as HTMLButtonElement).disabled ? ', disabled' : ''}]${el === target ? ` ${mark}` : ''}`);
        return;
      }
      if (visible && el.tagName === 'IMG' && (el as HTMLImageElement).alt)
        add(` [image ${quoted((el as HTMLImageElement).alt)}]`);
      if (/^h[1-6]$/i.test(el.tagName))
        add(` ${'#'.repeat(Number(el.tagName[1]))}`);
      const from = out.length;
      // Text that is not visible is left out, but something visible can still be inside.
      for (const child of children(el)) {
        if (visible || child.nodeType === 1)
          walk(child);
      }
      // A table row stays on one line, whatever boxes its cells are made of.
      if (style.display === 'table-cell') {
        out = out.slice(0, from) + out.slice(from).replace(/[\s\x01]*\n[\s\x01]*/g, ' ');
        if (el.nextElementSibling)
          add(' |');
      }
      if (line)
        add('\n');
      // A box of several lines gets an empty line around it, or nothing would show which lines are one row.
      if (line && /\S\s*\n\s*\S/.test(out.slice(from).replace(/\x01/g, '')))
        out = `${out.slice(0, from)}\n\x01\n${out.slice(from)}\n\x01\n`;
    };
    walk(root);
    return out.split('\n').map(row => row.trim()).filter(Boolean).join('\n').replace(/(\n?\x01)+\n?/g, '\n\n').trim();
  };

  const up = (el: Element): Element | null => el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null);
  const headings: string[] = [];
  let area = target;
  let text = write(target);
  let level = 0;
  // Boxes between the button and the area, for areaOf.
  let depth = 0;
  let steps = 0;
  let settled = false;
  const complete = () => Array.from(needed).every(el => held.has(el));
  let all = complete();
  for (let next = up(target); next && next !== document.documentElement; next = up(next)) {
    steps++;
    if (!settled) {
      const wider = write(next);
      if (size > maxText)
        return { missing: 'there is too much on the page around the button' };
      // A box that shows nothing new belongs to the level below it.
      if (wider !== text) {
        if (level >= levels && all)
          settled = true;
        else
          level++;
      }
      if (!settled) {
        text = wider;
        area = next;
        depth = steps;
        all = complete();
      }
    }
    if (settled) {
      // Outside the area only the titles count.
      const title = Array.from((next.shadowRoot ?? next).children).filter(el => /^h[1-3]$/i.test(el.tagName) && shown(el) && el.compareDocumentPosition(target) & 4).at(-1) as HTMLElement | undefined;
      const named = plain(next.getAttribute('aria-label') || title?.innerText).slice(0, 200);
      if (named && !headings.includes(named))
        headings.unshift(named);
    }
  }
  // The flags are those of the last area written, which can be one too wide.
  const final = write(area);
  if (secret)
    return { missing: 'a password, card or code field near the button is filled in, and the reviewer is not shown those' };
  if (long)
    return { missing: 'a value near the button is too long for the reviewer to see in full' };
  if (embedded)
    return { missing: 'a page inside the page is near the button, and its contents were not read' };
  if (!Array.from(needed).every(el => held.has(el)))
    return { missing: 'a field that the button could send could not be read' };
  if (final.split(mark).length !== 2)
    return { missing: 'the button could not be found in the text around it' };
  return { title: plain(document.title).slice(0, 200), headings, levels: level, text: final, depth, secretOnPage: fields.some(el => isSecret(el) && valueOf(el)) };
}

// Runs in the page: where the area that read() settled on is, and how big the window is.
function areaOf(start: Element, depth: number) {
  let area: Element = start.closest('button, a, [role=button], input, select, textarea') ?? start;
  for (let n = 0; n < depth; n++)
    area = area.parentElement ?? (area.getRootNode() as ShadowRoot).host;
  const { x, y, width, height } = area.getBoundingClientRect();
  return { x, y, width, height, windowWidth: innerWidth, windowHeight: innerHeight };
}

// What the window shows of the area, with the button in a red box. Undefined when there is no picture
// in time, as for a window that is not drawn: the reviewer then has the text alone.
async function pictureOf(page: Page, locator: Locator, depth: number): Promise<Picture | undefined> {
  let clear: (() => Promise<void>) | undefined;
  let element: Mark['element'] | null = null;
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1000 });
    element = await locator.elementHandle({ timeout: 1000 }) as Mark['element'] | null;
    if (!element)
      return undefined;
    const box = await inTime(locator.evaluate(areaOf, depth, { timeout: 1000 }), 1500);
    const left = Math.max(0, box.x - PADDING);
    const top = Math.max(0, box.y - PADDING);
    const right = Math.min(box.windowWidth, box.x + box.width + PADDING);
    const bottom = Math.min(box.windowHeight, box.y + box.height + PADDING);
    if (right - left < 8 || bottom - top < 8)
      return undefined;
    clear = await outline([{ element, tag: 'THIS IS THE BUTTON', isTarget: true }], 15);
    const image = await page.screenshot({ type: 'jpeg', quality: 80, scale: 'css', timeout: 3000, clip: { x: left, y: top, width: right - left, height: bottom - top } });
    if (image.length > MAX_PICTURE)
      return undefined;
    const whole = box.x >= 0 && box.y >= 0 && box.x + box.width <= box.windowWidth && box.y + box.height <= box.windowHeight;
    return { media_type: 'image/jpeg', shows: whole ? 'all' : 'part', data: image.toString('base64') };
  } catch {
    return undefined;
  } finally {
    await clear?.();
    void element?.dispose().catch(() => {});
  }
}

async function find(locator: Locator | undefined): Promise<ReturnType<typeof read>> {
  if (!locator)
    return { missing: 'the action is on no button' };
  try {
    return await inTime(locator.evaluate(read, [LEVELS, MAX_TEXT, MAX_VALUE, MARK] as [number, number, number, string], { timeout: 3000 }), 4000);
  } catch {
    return { missing: 'the page around the button could not be read' };
  }
}

// same: whether the page around the button still reads as it did. The picture is an addition to the
// text and never a condition: without one the reviewer goes by the text.
export async function readAround(locator: Locator | undefined): Promise<{ around: Around, same: () => Promise<boolean> }> {
  const found = await find(locator);
  const same = async () => JSON.stringify(await find(locator)) === JSON.stringify(found);
  if ('missing' in found)
    return { around: found, same };
  const { depth, secretOnPage, ...area } = found;
  // The text says "not shown" for a password, card or code. A picture cannot, and something can lie over the area.
  const picture = secretOnPage ? undefined : await pictureOf(locator!.page(), locator!, depth);
  return { around: { ...area, ...(picture ? { picture } : {}) }, same };
}
