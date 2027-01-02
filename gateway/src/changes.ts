// What changed on a page since the client started acting on it, and the steps that led there.
//
// The gateway reads the page's form fields before the first action and again after every action,
// so a prompt can show the difference itself instead of the client's account of it. Only form
// fields are compared: text, images and list items that are not form controls are not. Like
// action.ts this reads with script in the page's own world, so a hostile page could lie to it.
//
// Nothing here is written to disk. Values of password, card and one-time-code fields never
// leave the page: a change in one is noticed by a digest and shown as "not shown".

import { capture, inTime, shortUrl } from './action.ts';
import { visiblePart } from './outline.ts';

import type { ElementHandle, Frame, Page } from 'playwright';
import type { ActionFacts, Screenshot } from './action.ts';
import type { Mark } from './outline.ts';

// section: the titled part of the page the field is in, such as the list that "URIs 3" belongs to.
export type Field = { name: string, type: string, value: string, digest: string, section?: string };
export type Change = { field: string, section?: string, kind: 'changed' | 'added' | 'removed', before?: string, after?: string };
// incomplete: a part of the page could not be read, or it has more fields than are compared.
export type ChangeSet = { changes: Change[], unchanged: number, incomplete: boolean };
export type Step = { n: number, what: string, outcome: 'ran' | 'failed' | 'refused', changes: Change[], picture?: Screenshot };
export type Trail = { changes?: ChangeSet, before?: Screenshot, steps: Step[], earlierSteps: number };

type Reading = { page: string, fields: Field[], incomplete: boolean, frames: { frame: Frame, fields: Field[] }[] };

const MAX_FIELDS = 500;
const MAX_STEPS = 40;
const MAX_PICTURES = 8;
const MAX_MARKS = 20;

// Runs in the page. It must not use anything outside its own body. The elements, in the order of
// the fields, are asked for only when they stay in the page behind a handle.
function readFields([limit, withElements]: [number, boolean]): { born: number, fields: Field[], cut: boolean, elements?: Element[] } {
  const clean = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const cut = (text: string, length: number) => text.length > length ? `${text.slice(0, length)}…` : text;
  // 53 bits, so a change past the cut, or in a value that is not shown, is still noticed.
  const digest = (text: string) => {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 2654435761);
      b = Math.imul(b ^ text.charCodeAt(i), 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  };
  // The two nearest titles above the field, the wider one first.
  const sectionOf = (el: Element) => {
    const titles: string[] = [];
    for (let box = el.parentElement; box && box !== document.body && titles.length < 2; box = box.parentElement) {
      const by = clean(box.getAttribute('aria-labelledby')).split(' ').map(id => id && document.getElementById(id)?.innerText).join(' ');
      const title = Array.from(box.children).filter(child => /^(h[1-6]|legend)$/i.test(child.tagName) && child.compareDocumentPosition(el) & 4).at(-1) as HTMLElement | undefined;
      const named = cut(clean(/^(label|button|a)$/i.test(box.tagName) ? '' : clean(box.getAttribute('aria-label')) || clean(by) || clean(title?.innerText)), 80);
      if (named && !titles.includes(named))
        titles.unshift(named);
    }
    return titles.join(' > ');
  };
  // A label around a select holds the text of its options too.
  const labelOf = (el: any) => {
    const label = el.labels?.[0]?.innerText ?? '';
    return clean(el.tagName === 'SELECT' && el.labels?.[0]?.contains(el) ? label.replace(el.innerText, ' ') : label);
  };
  const fields: Field[] = [];
  const elements: Element[] = [];
  let over = false;
  const visit = (root: Document | ShadowRoot) => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el.shadowRoot)
        visit(el.shadowRoot);
      const tag = el.tagName.toLowerCase();
      const control = tag === 'input' || tag === 'select' || tag === 'textarea';
      const editable = !control && /^(|true|plaintext-only)$/i.test(el.getAttribute('contenteditable') ?? 'no');
      if (!control && !editable)
        continue;
      const input = el as HTMLInputElement & HTMLSelectElement;
      const type = tag === 'input' ? clean(el.getAttribute('type')).toLowerCase() || 'text' : editable ? 'text' : tag;
      if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type))
        continue;
      if (fields.length >= limit) {
        over = true;
        return;
      }
      const named = clean(el.getAttribute('name'));
      const label = clean(el.getAttribute('aria-label')) || labelOf(el) || clean(el.getAttribute('placeholder')) || named || clean(el.id) || type;
      const autocomplete = clean(el.getAttribute('autocomplete')).toLowerCase();
      const secret = type === 'password' || /^cc-|password|one-time-code/.test(autocomplete) || /card.?(number|num|no)\b|cvv|cvc|pass(word|wd)|ssn|otp/i.test(named);
      const toggle = type === 'checkbox' || type === 'radio';
      const value = toggle ? (input.checked ? 'checked' : 'not checked')
        : type === 'file' ? Array.from(input.files ?? []).map(file => file.name).join(', ')
          : tag === 'select' ? Array.from(input.selectedOptions).map(option => clean(option.textContent)).join(', ')
            : editable ? clean((el as HTMLElement).innerText) : String(input.value ?? '');
      fields.push({
        name: cut(toggle && input.value && input.value !== 'on' ? `${label} (${clean(input.value)})` : label, 80),
        type,
        value: secret && value ? `not shown (${value.length} characters)` : cut(value, 300),
        digest: digest(value),
        section: sectionOf(el),
      });
      elements.push(el);
    }
  };
  visit(document);
  return { born: performance.timeOrigin, fields, cut: over, ...(withElements ? { elements } : {}) };
}

async function read(page: Page | undefined): Promise<Reading | undefined> {
  if (!page || !/^https?:/.test(page.url()))
    return undefined;
  const main = page.mainFrame();
  const frames = [main, ...page.frames().filter(frame => frame !== main)];
  const [top, ...others] = await Promise.allSettled(frames.map(frame => inTime(frame.evaluate(readFields, [MAX_FIELDS, false] as [number, boolean]), 1000)));
  if (top.status === 'rejected')
    return undefined;
  const read = [top.value, ...others.flatMap(other => other.status === 'fulfilled' ? [other.value] : [])];
  const url = new URL(page.url());
  return {
    // A reload or another address is another page: its fields are not compared with these.
    page: `${top.value.born} ${url.origin}${url.pathname}`,
    fields: read.flatMap(frame => frame.fields),
    incomplete: read.some(frame => frame.cut) || others.some(other => other.status === 'rejected'),
    frames: [top, ...others].flatMap((one, index) => one.status === 'fulfilled' ? [{ frame: frames[index], fields: one.value.fields }] : []),
  };
}

// Fields are compared in groups with the same name, where "URI 1" and "URI 2" are one group: a
// row taken out of a list then shows as one removal, not as a change to every row after it.
// `found` gets each field of `after` that differs.
export function diffFields(before: Field[], after: Field[], found?: (field: Field, kind: Change['kind']) => void): { changes: Change[], unchanged: number } {
  const groups = new Map<string, { before: Field[], after: Field[] }>();
  for (const [side, fields] of [['before', before], ['after', after]] as const) {
    for (const field of fields) {
      const key = `${field.type} ${field.type === 'checkbox' || field.type === 'radio' ? field.name : field.name.replace(/\d+/g, '#')}`;
      if (!groups.has(key))
        groups.set(key, { before: [], after: [] });
      groups.get(key)![side].push(field);
    }
  }
  const changes: Change[] = [];
  let unchanged = 0;
  for (const group of groups.values()) {
    const [a, b] = [group.before, group.after];
    // Longest common subsequence of the values, from the end.
    const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--)
        common[i][j] = a[i].digest === b[j].digest ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
    let gone: Field[] = [];
    let come: Field[] = [];
    // What was replaced in the same place is one change.
    const flush = () => {
      for (let k = 0; k < Math.max(gone.length, come.length); k++) {
        const [old, now] = [gone[k], come[k]];
        if (now)
          found?.(now, old ? 'changed' : 'added');
        changes.push({
          field: (now ?? old).name,
          ...((now ?? old).section ? { section: (now ?? old).section } : {}),
          kind: old && now ? 'changed' : now ? 'added' : 'removed',
          ...(old ? { before: old.value } : {}),
          ...(now ? { after: now.value } : {}),
        });
      }
      gone = [];
      come = [];
    };
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i].digest === b[j].digest) {
        flush();
        unchanged++;
        i++;
        j++;
      } else if (j >= b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) {
        gone.push(a[i++]);
      } else {
        come.push(b[j++]);
      }
    }
    flush();
  }
  return { changes, unchanged };
}

// A control can appear when a page opens a prefilled form. Its original
// value is unknown, and it may have been edited again before this reading.
export function addedFieldContext(changes: Change[]): string | undefined {
  return changes.some(change => change.kind === 'added')
    ? 'Added fields had no match in the initial reading. Opening a form can reveal existing values. Their appearance alone cannot establish creation or manual entry.'
    : undefined;
}

export function describeChange(change: Change): string {
  const show = (value: string | undefined) => value || 'empty';
  const field = `${change.field}${change.section ? ` (${change.section})` : ''}`;
  return change.kind === 'changed' ? `Changed ${field}: ${show(change.before)} → ${show(change.after)}`
    : `${change.kind === 'added' ? 'Added' : 'Removed'} ${field}: ${show(change.kind === 'added' ? change.after : change.before)}`;
}

export function describeStep(tool: string, facts: ActionFacts | undefined, args: Record<string, unknown>): string {
  if (tool === 'browser_navigate')
    return `Open ${shortUrl(String(args.url ?? ''))}`;
  if (facts)
    return `${facts.verb}${facts.label ? ` “${facts.label}”` : ''}`;
  return tool === 'browser_press_key' ? `Press ${String(args.key ?? '').slice(0, 20)}` : tool.replace(/^browser_/, '').replaceAll('_', ' ');
}

// The trail of one session, from its first action, or the last one the user signed off, to now.
export class ChangeTracker {
  private _start: Reading | undefined;
  private _last: Reading | undefined;
  private _before: Screenshot | undefined;
  private _steps: Step[] = [];
  private _count = 0;
  private _drawn = true;
  private _signedOff = false;

  // Called first, before the policy decides. After a sign-off the comparison starts again from the
  // page the user approved, as it is now. "Are you sure?" belongs to the action that raised it.
  async starting(page: Page | undefined, tool: string): Promise<void> {
    if (!this._signedOff || tool === 'browser_handle_dialog')
      return;
    const known = this._last?.page;
    this._signedOff = false;
    this._start = this._last = this._before = undefined;
    this._steps = [];
    this._count = 0;
    const now = await read(page);
    if (now && now.page === known)
      this._start = this._last = now;
  }

  // Before an action: notes how the page is, when this is the first action on it.
  async before(page: Page | undefined, tool: string, pictures: boolean): Promise<void> {
    if (tool === 'browser_navigate')
      return;
    const now = await read(page);
    if (!now)
      return;
    if (this._start?.page === now.page) {
      this._last = now;
      return;
    }
    this._start = this._last = now;
    this._drawn = true;
    this._before = pictures ? await this._picture(page) : undefined;
  }

  async after(page: Page | undefined, what: string, outcome: Step['outcome'], pictures: boolean): Promise<void> {
    const now = outcome === 'refused' ? undefined : await read(page);
    const changes = now && this._last?.page === now.page ? diffFields(this._last.fields, now.fields).changes : [];
    if (now)
      this._last = now;
    this._steps.push({ n: ++this._count, what, outcome, changes, picture: pictures && now ? await this._picture(page) : undefined });
    if (this._steps.length > MAX_STEPS)
      this._steps.shift();
    const older = this._steps.at(-1 - MAX_PICTURES);
    if (older)
      delete older.picture;
  }

  // The user signed off an action and it ran: what follows is a new piece of work.
  signedOff(): void {
    this._signedOff = true;
  }

  // The page now against the page before the first action. `state` is the same for as long as no
  // field changes; it is undefined when the page could not be read.
  async trail(page: Page | undefined): Promise<Trail & { state?: string }> {
    const now = await read(page);
    const same = now && this._start?.page === now.page;
    return {
      state: now && JSON.stringify([now.page, now.fields.map(field => [field.name, field.digest])]),
      changes: same ? { ...diffFields(this._start!.fields, now.fields), incomplete: now.incomplete || this._start!.incomplete } : undefined,
      before: same ? this._before : undefined,
      steps: [...this._steps],
      earlierSteps: this._count - this._steps.length,
    };
  }

  // Where the changed and added fields are on the page now. A removed one is nowhere.
  async marks(page: Page | undefined): Promise<Mark[]> {
    const now = await read(page);
    if (!now || this._start?.page !== now.page)
      return [];
    const kinds = new Map<Field, Change['kind']>();
    diffFields(this._start.fields, now.fields, (field, kind) => kinds.size < MAX_MARKS && kinds.set(field, kind));
    const marks = await Promise.all(now.frames.filter(({ fields }) => fields.some(field => kinds.has(field))).map(async ({ frame, fields }) => {
      const reading = await inTime(frame.evaluateHandle(readFields, [MAX_FIELDS, true] as [number, boolean]), 1000);
      const again = await inTime(reading.evaluate(it => it.fields.map(field => field.digest)), 1000);
      return (await Promise.all(fields.map(async (field, index) => {
        const kind = kinds.get(field);
        // The page may have moved on between the two readings: better no box than one in the wrong place.
        if (!kind || again[index] !== field.digest)
          return [];
        const element = (await inTime(reading.evaluateHandle((it, at) => it.elements![at], index), 1000)).asElement() as ElementHandle<Element> | null;
        const part = element && (await inTime(element.evaluateHandle(visiblePart), 1000)).asElement() as ElementHandle<Element> | null;
        return part ? [{ element: part, tag: kind === 'added' ? 'Added' : 'Changed' }] : [];
      }))).flat();
    }).map(found => found.catch(() => [])));
    return marks.flat();
  }

  // A window that is not drawn gives no picture. One miss ends the attempts on this page, so
  // the steps do not each wait for it.
  private async _picture(page: Page | undefined): Promise<Screenshot | undefined> {
    if (!this._drawn)
      return undefined;
    const picture = await capture(page, undefined, { quality: 45, timeout: 1500 });
    this._drawn = !!picture;
    return picture;
  }
}
