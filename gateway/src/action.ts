// What a browser action is about to do, read by the gateway from the page itself.
//
// The policy uses it to decide whether the user must sign off, and the review prompt shows it
// next to the agent's own description, so the user is not asked to trust that description.
// It is read with script in the page's own world, so a hostile page could lie to it; the
// screenshot is taken by the browser and does not depend on the page's script.

import type { ElementHandle, Locator, Page } from 'playwright';
import type { Analysis } from './analysis.ts';
import type { Verdict } from './reviewer.ts';
import type { Trail } from './changes.ts';
import type { Rule } from './policy.ts';

export const ACTION_KINDS = ['submit', 'script-form', 'sensitive-form', 'upload', 'dialog', 'uninspected'] as const;
// submit          submits a form with method POST
// script-form     submits a form that names no method or address, so script in the page handles it
// sensitive-form  submits a form that holds a password or payment-card field
// upload          gives the page files
// dialog          accepts a dialog the page opened ("Are you sure?")
// uninspected     the gateway could not read the element the action targets
export type ActionKind = typeof ACTION_KINDS[number];

export type FormField = { name: string, type: string, value: string };

export type ActionFacts = {
  // "Click", "Type and press Enter", "Press Enter", ...
  verb: string;
  kinds: ActionKind[];
  // The target's label, '' when there is no target.
  label: string;
  target?: { tag: string, type: string };
  form?: { method: string, action: string, fields: FormField[], hidden: number, hiddenNames: string[], more: number };
  // The action is on a button or a link.
  button?: boolean;
  // Enter in a field presses the form's first submit button: its label.
  presses?: string;
  // What the tool itself types or uploads. A value for a password, card or one-time-code field is never included.
  input?: string;
};

export type Inspection = { facts: ActionFacts, locator?: Locator };

export type Screenshot = {
  // JPEG, base64. One image pixel per CSS pixel.
  data: string;
  width: number;
  height: number;
  // The target, in the same pixels. Absent when there is none or it is off screen.
  box?: { x: number, y: number, width: number, height: number };
};

export type Box = NonNullable<Screenshot['box']>;
export type CloseUp = Omit<Screenshot, 'box'> & { boxes: Box[], of: number };

// Everything the prompt shows that the gateway itself established.
export type Evidence = {
  plan?: { number: number, total: number, goal: string, upcoming: string[] };
  facts?: ActionFacts;
  reasons: string[];
  // The client's own words: unverified.
  claim?: string;
  screenshot?: Screenshot;
  // The changed and added fields that fit in one picture, and how many there are to show.
  closeUp?: CloseUp;
  // How the page differs from before the client's first action, and what was done to get there.
  trail?: Trail;
  // Another model's reading of the above: advice, not a fact.
  analysis?: Analysis;
  // What the review command answered. A no gets here only with on_no: ask.
  reviewer?: Verdict;
  // This is asked only because the yes did not say how serious the click is.
  stakesMissing?: boolean;
  formWarning?: boolean;
};

type Probe = {
  tag: string;
  type: string;
  label: string;
  submits: boolean;
  method: string;
  action: string;
  // The form says itself where it goes or how.
  addressed: boolean;
  fields: FormField[];
  hidden: number;
  hiddenNames: string[];
  more: number;
  button: boolean;
  presses: string;
  sensitive: boolean;
  // The element itself takes a password, a card number or a one-time code.
  secret: boolean;
};

const REF = /^(f\d+)?e\d+$/;

// Runs in the page. It must not use anything outside its own body. Attributes are read with
// getAttribute because a control named "action" or "method" shadows the form's own property.
function probe(start: Element, enter: boolean): Probe {
  // A click on the icon or the number inside a button is a click on the button.
  const inside = start.matches('input, select, textarea') ? null : start.closest('button, a, summary, [role=button], [role=link], [role=menuitem]');
  const el = inside ?? start;
  const clean = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const cut = (value: unknown, length: number) => {
    const text = clean(value);
    return text.length > length ? `${text.slice(0, length)}…` : text;
  };
  const attribute = (node: Element, name: string) => clean(node.getAttribute(name));
  const tag = el.tagName.toLowerCase();
  const type = attribute(el, 'type').toLowerCase();
  const isButtonInput = tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type);
  const typed = tag === 'textarea' || tag === 'select' || (tag === 'input' && !isButtonInput);
  const labels = (el as HTMLInputElement).labels;
  const labelOf = (el: Element, typed: boolean, isButtonInput: boolean, labels?: NodeListOf<HTMLLabelElement> | null) => cut(attribute(el, 'aria-label')
    || (typed ? clean(labels?.[0]?.innerText) || attribute(el, 'placeholder') || attribute(el, 'name') : '')
    || (isButtonInput ? clean((el as HTMLInputElement).value) || attribute(el, 'alt') : '')
    || (typed ? '' : clean((el as HTMLElement).innerText))
    || attribute(el, 'title') || attribute(el, 'alt') || attribute(el, 'name'), 120);
  const label = labelOf(el, typed, isButtonInput, labels);

  const submitter = el.closest('button, input[type=submit], input[type=image]');
  const form = (submitter as HTMLButtonElement | null)?.form ?? (el as HTMLInputElement).form ?? el.closest('form');
  let submits = false;
  if (form && submitter) {
    const submitterType = attribute(submitter, 'type').toLowerCase();
    submits = submitter.tagName === 'INPUT' || (submitterType !== 'button' && submitterType !== 'reset');
  } else if (form && enter) {
    // Enter in a one-line field submits its form.
    submits = tag === 'input' && !['checkbox', 'radio', 'file', 'button', 'reset', 'range', 'color'].includes(type);
  }
  const secret = type === 'password' || /^cc-|password|one-time-code/.test(attribute(el, 'autocomplete').toLowerCase()) || /card.?(number|num|no)\b|cvv|cvc|pass(word|wd)|ssn|otp/i.test(attribute(el, 'name'));
  // Also the controls that name the form from outside it. A control called "elements" cannot hide them.
  const controls = form ? Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements')!.get!.call(form) as HTMLFormControlsCollection) : [];
  const first = submits && !submitter ? controls.find(one => one.matches('button:not([type=button], [type=reset]), input[type=submit]')) : undefined;
  const result: Probe = { tag, type, label, submits, method: '', action: '', addressed: false, fields: [], hidden: 0, hiddenNames: [], more: 0, button: !!inside || isButtonInput, presses: first ? labelOf(first, false, first.tagName === 'INPUT') : '', sensitive: false, secret };
  if (!form || !submits)
    return result;

  const method = (attribute(submitter ?? form, 'formmethod') || attribute(form, 'method') || 'get').toLowerCase();
  result.addressed = ['action', 'method'].some(name => form.hasAttribute(name)) || !!submitter?.hasAttribute('formaction') || !!submitter?.hasAttribute('formmethod');
  result.method = method === 'post' || method === 'dialog' ? method : 'get';
  const target = (submitter && submitter.hasAttribute('formaction') ? attribute(submitter, 'formaction') : attribute(form, 'action'));
  try {
    result.action = new URL(target, document.baseURI).href;
  } catch {
    result.action = target;
  }
  for (const control of controls.filter(one => one.matches('input, select, textarea')) as (HTMLInputElement & HTMLSelectElement)[]) {
    const controlTag = control.tagName.toLowerCase();
    const controlType = controlTag === 'input' ? attribute(control, 'type').toLowerCase() || 'text' : controlTag;
    const name = attribute(control, 'name');
    const autocomplete = attribute(control, 'autocomplete').toLowerCase();
    const card = /^cc-/.test(autocomplete) || /card.?(number|num|no)\b|cvv|cvc/i.test(name);
    const secret = controlType === 'password' || card || /password|one-time-code/.test(autocomplete) || /pass(word|wd)|ssn|otp/i.test(name);
    if (controlType === 'password' || card)
      result.sensitive = true;
    if (['submit', 'button', 'reset', 'image'].includes(controlType))
      continue;
    if (controlType === 'hidden') {
      result.hidden++;
      // The name only: the value is often a token. One without a name is not sent.
      if (name && result.hiddenNames.length < 30)
        result.hiddenNames.push(cut(name, 60));
      continue;
    }
    if ((controlType === 'checkbox' || controlType === 'radio') && !control.checked)
      continue;
    let value = controlType === 'file' ? Array.from(control.files ?? []).map(file => file.name).join(', ')
      : controlTag === 'select' ? Array.from(control.selectedOptions).map(option => clean(option.textContent)).join(', ')
        : String(control.value ?? '');
    if (controlType === 'checkbox' || controlType === 'radio')
      value = value && value !== 'on' ? `checked (${value})` : 'checked';
    else if (secret && value)
      value = `not shown (${value.length} characters)`;
    if (result.fields.length >= 30) {
      result.more++;
      continue;
    }
    result.fields.push({
      name: cut(name || attribute(control, 'aria-label') || clean(control.labels?.[0]?.innerText) || attribute(control, 'placeholder') || control.id || controlType, 60),
      type: controlType,
      value: cut(value, 160),
    });
  }
  return result;
}

function factsFrom(verb: string, found: Probe, input?: string): ActionFacts {
  const kinds: ActionKind[] = [];
  if (found.submits && found.method === 'post')
    kinds.push('submit');
  if (found.submits && !found.addressed)
    kinds.push('script-form');
  if (found.submits && found.sensitive)
    kinds.push('sensitive-form');
  return {
    verb,
    kinds,
    label: found.label,
    target: { tag: found.tag, type: found.type },
    form: found.submits ? { method: found.method, action: found.action, fields: found.fields, hidden: found.hidden, hiddenNames: found.hiddenNames, more: found.more } : undefined,
    ...(found.button ? { button: true } : {}),
    ...(found.presses ? { presses: found.presses } : {}),
    input: input === undefined ? undefined : found.secret ? `not shown (${input.length} characters)` : input.slice(0, 300),
  };
}

const uninspected = (verb: string, label = ''): ActionFacts => ({ verb, kinds: ['uninspected'], label });

// Undefined means the action has nothing a rule could look at: a scroll key, a hover, or a
// target that is no longer on the page (the tool then fails by itself).
export async function inspectAction(page: Page | undefined, tool: string, args: Record<string, unknown>): Promise<Inspection | undefined> {
  if (!page)
    return undefined;
  if (tool === 'browser_file_upload') {
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    if (!paths.length)
      return undefined;
    return { facts: { verb: `Upload ${paths.length === 1 ? 'a file' : `${paths.length} files`}`, kinds: ['upload'], label: '', input: paths.map(path => path.split('/').pop()).join(', ').slice(0, 300) } };
  }
  if (tool === 'browser_handle_dialog') {
    if (args.accept !== true)
      return undefined;
    return { facts: { verb: 'Accept the dialog the page opened', kinds: ['dialog'], label: '', input: typeof args.promptText === 'string' ? args.promptText.slice(0, 300) : undefined } };
  }
  if (tool === 'browser_press_key') {
    const key = String(args.key ?? '');
    if (key !== 'Enter' && key !== ' ' && key !== 'Space')
      return undefined;
    const verb = key === 'Enter' ? 'Press Enter' : 'Press Space';
    try {
      // With nothing focused the key goes to the page as a whole: no element to judge.
      const found = await page.evaluate(`(el => el && el !== document.body ? (${probe.toString()})(el, ${key === 'Enter'}) : null)(document.activeElement)`) as Probe | null;
      return found ? { facts: factsFrom(verb, found) } : undefined;
    } catch {
      return { facts: uninspected(verb) };
    }
  }
  if (tool !== 'browser_click' && tool !== 'browser_type')
    return undefined;
  const target = typeof args.target === 'string' ? args.target : '';
  if (!target)
    return undefined;
  const submit = tool === 'browser_type' && args.submit === true;
  const verb = tool === 'browser_type' ? (submit ? 'Type and press Enter' : 'Type') : args.doubleClick === true ? 'Double-click' : 'Click';
  const input = tool === 'browser_type' ? String(args.text ?? '') : undefined;
  const isRef = REF.test(target);
  let locator: Locator;
  try {
    locator = (isRef ? page.locator(`aria-ref=${target}`) : page.locator(target)).first();
    if (await locator.count() === 0)
      return isRef ? undefined : { facts: uninspected(verb) };
  } catch {
    return isRef ? undefined : { facts: uninspected(verb) };
  }
  try {
    const found = await locator.evaluate(probe, submit, { timeout: 3000 });
    return { facts: factsFrom(verb, found, input), locator };
  } catch {
    return { facts: uninspected(verb), locator };
  }
}

// What a rule may match on. Typing into a field commits nothing, whatever the field is called,
// so its label is left out; typing and pressing Enter is judged like the key press it ends with.
export function actionOf(inspection: Inspection | undefined): { kinds: string[], label: string, presses?: string } | undefined {
  return inspection && { kinds: inspection.facts.kinds, label: inspection.facts.verb === 'Type' ? '' : inspection.facts.label, presses: inspection.facts.presses };
}

// Two inspections of the same action on an unchanged page give the same string.
export function fingerprint(facts: ActionFacts | undefined): string {
  return JSON.stringify(facts ? [facts.verb, facts.kinds, facts.label, facts.target, facts.form] : null);
}

export function reasonsFor(facts: ActionFacts, rule: Rule | undefined): string[] {
  const reasons: string[] = [];
  const listed = (kind: ActionKind) => facts.kinds.includes(kind) && (!rule?.actions || rule.actions.includes(kind));
  if (listed('submit'))
    reasons.push(`It submits a form to ${shortUrl(facts.form?.action ?? '')}.`);
  if (listed('script-form'))
    reasons.push('It submits a form that script in the page handles, so where it goes cannot be read.');
  if (listed('sensitive-form'))
    reasons.push('The form holds a password or payment-card field.');
  if (listed('upload'))
    reasons.push('It gives the page files from this machine.');
  if (listed('dialog'))
    reasons.push('It accepts a dialog the page opened, which usually confirms something.');
  if (listed('uninspected'))
    reasons.push('The gateway could not read the element this acts on, so it cannot tell what it does.');
  if (rule?.targets?.some(pattern => new RegExp(pattern, 'i').test(facts.label)))
    reasons.push(`Its label, “${facts.label}”, is one the policy wants signed off.`);
  return reasons;
}

export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`.slice(0, 120);
  } catch {
    return url.slice(0, 120) || 'this page';
  }
}

// The address with the names in its query and not what they hold, which can come from a hidden field.
export function withoutValues(address: string): string {
  const [whole, hash = ''] = address.split(/(?=#)/, 2);
  const at = whole.indexOf('?');
  const names = at < 0 ? [] : [...new Set(new URLSearchParams(whole.slice(at)).keys())];
  return (at < 0 ? whole : `${whole.slice(0, at)}?${names.map(name => `${encodeURIComponent(name)}=…`).join('&')}`) + (hash.includes('=') ? '#…' : hash);
}

// A page that shows a dialog answers no script until the dialog is closed.
export async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('too slow')), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

// A picture of the page as it is now, with where the target sits. Undefined when the browser
// does not produce one in time, for example for a window that is not being drawn.
export async function capture(page: Page | undefined, locator?: Locator, { quality = 60, timeout = 5000 } = {}): Promise<Screenshot | undefined> {
  if (!page)
    return undefined;
  try {
    if (locator)
      await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const size = await inTime(page.evaluate('({ width: innerWidth, height: innerHeight })'), 1500) as { width: number, height: number };
    const image = await page.screenshot({ type: 'jpeg', quality, scale: 'css', timeout });
    const box = locator ? await locator.boundingBox({ timeout: 2000 }).catch(() => null) : null;
    return { data: image.toString('base64'), width: size.width, height: size.height, box: box && isOnScreen(box, size) ? box : undefined };
  } catch {
    return undefined;
  }
}

function isOnScreen(box: Box, size: { width: number, height: number }): boolean {
  return box.width > 0 && box.height > 0 && box.x < size.width && box.y < size.height && box.x + box.width > 0 && box.y + box.height > 0;
}

// A second picture, with the changed fields in view: in a long list they are nowhere near the
// button. It leaves the page scrolled there, which is where the user should look.
export async function closeUp(page: Page | undefined, elements: ElementHandle[]): Promise<CloseUp | undefined> {
  if (!page || !elements.length)
    return undefined;
  await inTime(elements[0].scrollIntoViewIfNeeded({ timeout: 2000 }), 2500).catch(() => {});
  const picture = await capture(page, undefined, { quality: 80 });
  if (!picture)
    return undefined;
  const found = await Promise.all(elements.map(element => inTime(element.boundingBox(), 1500).catch(() => null)));
  const boxes = found.filter(box => box !== null).filter(box => isOnScreen(box, picture));
  return boxes.length ? { data: picture.data, width: picture.width, height: picture.height, boxes, of: elements.length } : undefined;
}
