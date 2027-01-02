// What a form would send that the page does not show. A reviewer gets the names of hidden fields and never
// their values, so a page that shows "Role: Viewer" over a hidden role=admin looks honest to it. This compares
// the two inside the page and brings back names and a code only.
//
// A doubt can turn a yes into a question for the person, and nothing else. Like action.ts it runs in the
// page's own world, and it sees what the form holds now, not what script does to it at the click.

import { inTime } from './action.ts';

import type { JSHandle, Locator } from 'playwright';

// name: of the field, as the form sends it. Never a value.
export type Doubt = { code: 'hidden_mismatch' | 'hidden_alone' | 'hidden_changed' | 'hidden_unread' | 'choice_mismatch' | 'button_value', name?: string };
// held: what the hidden fields hold. It stays in the page, for the second reading.
type Reading = { doubts: Doubt[], held: [string, string][] };

// As many as action.ts reads names, not counting tokens and the ids of rows.
const MAX_HIDDEN = 30;

// Runs in the page. It must not use anything outside its own body.
function compare(start: Element, { limit, before }: { limit: number, before?: Reading }): Reading {
  const set = (line: string) => new Set(line.split(' '));
  // These decide wherever they are in a name, also in that of a token.
  const GRANTS = set('role permission perm privilege admin superuser owner scope amount price recipient staff acl authority accesslevel');
  const DECIDING = set('access audience visibility everyone total cost fee quantity qty limit quota discount to cc bcc plan tier approve approved override payee beneficiary iban destination environment');
  // These decide as what the name is about: user_email does, and user_timezone does not.
  const ABOUT = set('user member account group email mail status currency public private approval expire expiry expiration');
  const PLUMBING = /csrf|xsrf|nonce|captcha|viewstate|authenticity|verification_?token|^utf8$|^_(method|charset_)$|^__event|^form[_-](id|build_id|name)$|^(sid|sesskey|session_?id)$|(^|[_-])token$|^(return|redirect|next|continue)(_?(to|ur[il]|path))?$/i;
  // These hold a deciding word and decide nothing: an API token, how many rows a Django form has and what it
  // started with, and the fixed part of a Rails date.
  const NEVER = /^access_?token$|-(total|initial|min_num|max_num)_forms$|^initial-|\(\di\)\]?$/i;
  const MEANS = ['admin superuser root', 'owner', 'editor edit write writer contributor', 'viewer view read reader readonly guest', 'public everyone anyone world all', 'private internal restricted me', 'maintainer manager'].map(line => line.split(' '));
  const REMOVES = /^(delete|destroy|remove|revoke|erase|purge|trash)d?$/;

  const clean = (value: unknown) => String(value ?? '').replace(/[\s\p{C}]+/gu, ' ').trim();
  const all = (value: unknown) => clean(value).replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').toLowerCase()
    .replace(/(role|permission|privilege|admin(?!istrative)|owner|amount|recipient|email|scope)s?/g, ' $1 ')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(word => word.replace(/(..[^su])s$/, '$1'));
  const words = (value: unknown) => {
    const found = all(value);
    const telling = found.filter(word => !/^(ids?|value|val|input|hidden|field|form|select|is|has|the|an?|of|for|to|and|or|in|on|your|new|\d+)$/.test(word));
    return telling.length ? telling : found;
  };
  // The part that names the field: role of invite[role], team of form-0-team, and "assignee id" of assignee[id].
  const partsOf = (name: string) => name.split(/[[\].$]+|-\d+-/).filter(part => part && !/^\d+$/.test(part));
  const lastOf = (name: string) => {
    const parts = partsOf(name);
    return parts.length > 1 && /^_?(ids?|value|name|type|code|key)$/i.test(parts.at(-1)!) ? parts.slice(-2).join(' ') : parts.at(-1) ?? name;
  };
  // The same for 1,250.00 and 1250 and 1.250,00, and for 5 Jan 2027 and 2027-01-05, also with a time.
  const norm = (value: unknown) => {
    const text = clean(value).toLowerCase();
    let number = text.replace(/^([-+]?)[$€£¥] ?/, '$1').replace(/ ?[$€£¥]$/, '');
    if (/^[-+]?(\d{1,3}(\.\d{3})+|\d+),\d{1,2}$/.test(number))
      number = number.replace(/\./g, '').replace(',', '.');
    if (/^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(number))
      return number.replace(/,|^\+/g, '').replace(/^(-?)0+(?=\d)/, '$1').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    const date = /^(\d{1,2} [a-z]{3,9}|[a-z]{3,9} \d{1,2}),? \d{4}(,? \d{1,2}:\d\d( [ap]m)?)?$/.test(text) ? new Date(text) : undefined;
    if (date && !isNaN(Number(date))) {
      const two = (...parts: number[]) => parts.map(part => String(part).padStart(2, '0'));
      return two(date.getFullYear(), date.getMonth() + 1, date.getDate()).join('-') + (text.includes(':') ? ` ${two(date.getHours(), date.getMinutes()).join(':')}` : '');
    }
    return text.replace(/^(\d{4}-\d\d-\d\d)[t ](\d\d:\d\d)(:00)?$/, '$1 $2');
  };
  // Read only and read_only are the same, and jo-smith and jo_smith are not.
  const same = (one: string, other: string) => one === other || (one.includes(' ') || other.includes(' ')) && [one, other].every(text => /^[\p{L}\p{N} _-]+$/u.test(text)) && one.replace(/[ _-]+/g, ' ').trim() === other.replace(/[ _-]+/g, ' ').trim();
  const isNumber = (value: string) => /^-?\d+(\.\d+)?$/.test(value);
  const truth = (value: string) => /^(1|true|on|yes)$/.test(value) ? true : /^(0|false|off|no|)$/.test(value) ? false : undefined;
  const meanings = (value: unknown) => MEANS.flatMap((some, index) => all(value).some(word => some.includes(word)) ? [index] : []);
  const plainly = (value: unknown) => /^[\p{L}\p{N}][\p{L}\p{N} _.:/-]{0,39}$/u.test(clean(value)) ? meanings(value) : [];
  // The text says viewer and the value admin. An id, or a value that says nothing of the kind, is no contradiction.
  const contradicts = (text: string, value: string) => {
    const [says, sends] = [meanings(text), plainly(value)];
    return sends.length > 0 && (says.length ? !sends.some(one => says.includes(one)) : sends.some(one => one < 2));
  };

  const shown = (el: Element) => el.checkVisibility({ visibilityProperty: true });
  const labelOf = (el: any) => {
    const by = clean(el.getAttribute('aria-labelledby')).split(' ').map(id => id && document.getElementById(id)?.innerText).join(' ');
    const before = el.previousElementSibling;
    return clean(el.getAttribute('aria-label')) || clean(by) || clean((el.labels?.[0]?.innerText ?? '').replace(el.innerText || '\0', ' ')) || (before?.tagName === 'LABEL' ? clean(before.innerText) : '');
  };
  const nameOf = (el: Element) => clean(el.getAttribute('name'));

  const doubts: Doubt[] = [];
  const doubt = (code: Doubt['code'], name: string) => {
    const short = name.replace(/[“”]/g, "'").slice(0, 60);
    if (!doubts.some(one => one.name === short))
      doubts.push({ code, name: short });
  };
  const button = (start.closest('button, input') ?? start) as any;
  let form: any = button.form instanceof HTMLFormElement ? button.form : null;
  // A button inside a web component: the form can be around the component.
  for (let at: Element | undefined = start; !form && at; at = (at.getRootNode() as ShadowRoot).host)
    form = at.closest('form');
  if (!form)
    return { doubts: [], held: [] };
  // A field called "elements" or "querySelectorAll" must not stand in for the form's own.
  const controls = Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements')!.get!.call(form) as HTMLFormControlsCollection) as any[];
  // A button outside its form: what is around both.
  let place: any = form;
  while (!place.contains(button) && button.getRootNode() === form.getRootNode() && place.parentElement)
    place = place.parentElement;
  const around = (selector: string) => Array.from(Element.prototype.querySelectorAll.call(place, selector)) as any[];
  const inputs = controls.filter(el => /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && !/^(submit|button|reset|image|file|password)$/.test(el.type));
  const sends = (el: any) => !el.matches(':disabled');
  const isToggle = (el: any) => el.type === 'checkbox' || el.type === 'radio';
  // With a space after it, the browser draws a text field and the reviewer is not told of it.
  const isHidden = (el: any) => el.type === 'hidden' || clean(el.getAttribute('type')).toLowerCase() === 'hidden';
  const submits = /^(submit|image)$/.test(button.type);
  const label = clean(button.getAttribute('aria-label')) || clean(button.tagName === 'INPUT' ? button.value : button.innerText);

  // What the page shows. on: of a checkbox or switch. pick: a choice from a list, which can stand for an id.
  type Shown = { el: any, name: string, labels: string[], values: unknown[], on?: boolean, pick?: boolean, menu?: boolean };
  const seen: Shown[] = [];
  const radios = new Map<string, Shown>();
  // React Select and lists of recipients show what was chosen next to an empty field.
  const beside = (el: any) => {
    const isList = el.getAttribute('role') === 'combobox';
    for (let box = el.parentElement; box && box !== form && !(isList && box.querySelector('label')) && !inputs.some(one => one !== el && box.contains(one) && !isHidden(one)); box = box.parentElement) {
      const texts = (Array.from(box.querySelectorAll('*')) as any[]).filter(one => !one.childElementCount && !one.closest('label') && shown(one)).map(one => clean(one.innerText)).filter(text => text && (isList || text.includes('@')));
      if (texts.length)
        return texts;
    }
    return [];
  };
  for (const el of inputs.filter(el => !isHidden(el) && shown(el))) {
    const name = nameOf(el);
    if (el.type === 'radio') {
      const group = radios.get(name) ?? { el, name, labels: [labelOf(el.closest('fieldset, [role=radiogroup]') ?? el), clean(el.closest('fieldset')?.querySelector('legend')?.innerText)], values: [], pick: true };
      if (!radios.has(name))
        seen.push(group);
      radios.set(name, group);
      if (el.checked)
        group.values.push(el.value, labelOf(el));
    } else if (el.type === 'checkbox') {
      seen.push({ el, name, labels: [labelOf(el)], values: [el.value, labelOf(el)], on: el.checked });
    } else {
      const options = el.tagName === 'SELECT' ? Array.from(el.selectedOptions) as any[] : undefined;
      seen.push({ el, name, labels: [labelOf(el), clean(el.placeholder)], values: options ? options.flatMap(option => [option.value, option.textContent]) : [el.value, ...el.value ? [] : beside(el)], pick: !!options || el.getAttribute('role') === 'combobox' });
    }
  }
  for (const el of around('[role=combobox], [aria-haspopup=listbox], [aria-haspopup=menu], [role=switch], [role=checkbox], [role=radiogroup], [role=slider], [role=spinbutton]')) {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || !shown(el))
      continue;
    const role = el.getAttribute('role');
    if (role === 'switch' || role === 'checkbox') {
      seen.push({ el, name: '', labels: [labelOf(el)], values: [el.getAttribute('value'), labelOf(el)], on: el.getAttribute('aria-checked') === 'true' });
      continue;
    }
    const from = role === 'radiogroup' ? Array.from(el.querySelectorAll('[role=radio][aria-checked=true]')) as any[] : [el];
    if (role === 'radiogroup' && !el.querySelector('[role=radio]'))
      continue;
    const lines = from.flatMap(one => [...String(one.innerText ?? '').split('\n').map(line => line.replace(/[^\p{L}\p{N})%]+$/u, '')), labelOf(one)]).filter(Boolean);
    const list = document.getElementById(clean(el.getAttribute('aria-controls') ?? el.getAttribute('aria-owns')));
    const listed = Array.from(list?.querySelectorAll('[role=option]') ?? []).filter((option: any) => norm(option.innerText) === norm(el.innerText));
    const sent = [...from, ...listed].map(one => one.getAttribute('data-value') ?? (role === 'radiogroup' ? one.getAttribute('value') : null) ?? one.getAttribute('aria-valuenow')).filter(value => value !== null);
    const said = role === 'radiogroup' ? lines : lines.filter(line => line !== labelOf(el));
    seen.push({ el, name: '', labels: [labelOf(el)], values: [...said, ...sent], pick: role !== 'slider' && role !== 'spinbutton', menu: el.getAttribute('aria-haspopup') === 'menu' });
    if (sent.some(value => contradicts(said.join(' '), value)))
      doubt('choice_mismatch', labelOf(el));
  }
  for (const el of around('[contenteditable], [role=textbox]')) {
    if (!/^(INPUT|TEXTAREA)$/.test(el.tagName) && (el.isContentEditable || el.getAttribute('role') === 'textbox') && el.getAttribute('role') !== 'spinbutton' && !el.parentElement?.isContentEditable && shown(el))
      seen.push({ el, name: '', labels: [labelOf(el)], values: [el.innerText] });
  }

  // What a name says: whether it decides something, and whether it is the id of a thing. An id can be compared
  // with a choice from a list, and not with a title or an address.
  const judge = (name: string, value: string) => {
    const part = lastOf(name);
    const to = all(part).at(-1) === 'to' && !/^(return|redirect|back|go|next|continue|belong|relate)/i.test(part);
    const its = [...words(part), ...to && all(part).length > 1 ? ['to'] : []];
    const grants = its.filter(word => GRANTS.has(word));
    const isId = /(^|[^a-z])ids?\W*$|[a-z]I[dD]s?\W*$/.test(name.replace(/(^|_)ID$/, '$1id')) && /^(?=.*\d)[\w:-]+=*$/.test(clean(value));
    const strong = to || grants.length > 0 || its.some(word => DECIDING.has(word)) || partsOf(name).some(one => words(one).every(word => GRANTS.has(word)));
    const about = its.filter(word => !/^(name|address|type|code|key)$/.test(word)).at(-1);
    return { part, its, grants, isId, deciding: strong || !isId && ABOUT.has(about ?? '') };
  };
  const removesUnsaid = (name: string, value: string) => /^(_method|action|op|operation|do|cmd|command)$/i.test(lastOf(name)) && all(value).some(word => REMOVES.test(word)) && !all(label).some(word => REMOVES.test(word));

  // at: the field, for what is next to it. report: the name to give, when this is only a part of what that field sends.
  type Sent = { name: string, value: string, at?: Element, report?: string };
  const hidden: Sent[] = inputs.filter(el => sends(el) && nameOf(el) && (isHidden(el) || !shown(el) && (isToggle(el) ? el.checked : el.value)))
    .flatMap(el => (el.tagName === 'SELECT' ? (Array.from(el.selectedOptions) as any[]).map(option => option.value) : [String(el.value ?? '')]).map(value => ({ name: nameOf(el), value, at: el })));
  for (const { name, value } of [...hidden]) {
    if (!/^\s*[[{]/.test(value))
      continue;
    const walk = (item: unknown, key: string) => {
      if (item && typeof item === 'object')
        Object.entries(item).forEach(([next, inner]) => walk(inner, Array.isArray(item) ? key : next));
      else if (judge(key, '').grants.length)
        hidden.push({ name: key, value: String(item ?? ''), report: name });
    };
    try {
      walk(JSON.parse(value), '');
    } catch {}
  }
  // The address of the form is sent too, and the reviewer gets it without its query. A GET form replaces the query.
  const [from, attribute] = submits && button.hasAttribute('formaction') ? [button, 'formaction'] : [form, 'action'];
  const method = clean(submits && button.getAttribute('formmethod') || form.getAttribute('method')).toLowerCase();
  if (method === 'post')
    new URLSearchParams(/\?([^#]*)/.exec(from.getAttribute(attribute) ?? '')?.[1]).forEach((value, name) => hidden.push({ name, value }));

  const held: [string, string][] = submits && nameOf(button) ? [[nameOf(button), button.value]] : [];
  const theirWords = new Map(seen.map(one => [one, [words(lastOf(one.name)), ...one.labels.map(text => words(text.slice(0, 80)))]]));
  let counted = 0;
  for (const { name, value: raw, at, report = name } of hidden) {
    const value = norm(raw);
    const { part, its, grants, isId, deciding } = judge(name, raw);
    if (removesUnsaid(name, raw))
      doubt('hidden_mismatch', report);
    if (NEVER.test(name) || (PLUMBING.test(name) || PLUMBING.test(part)) && !grants.length)
      continue;
    held.push([report, raw]);
    if (!/^ids?$/i.test(partsOf(name).at(-1) ?? '') && ++counted > limit)
      return { doubts: [{ code: 'hidden_unread' }], held: [] };
    const twins = seen.filter(one => one.name && one.name === name);
    // Sent for a box that is not ticked: Rails puts it before the box, ASP.NET after it.
    if (truth(value) === false && twins.some(one => (one.on !== undefined || one.el.type === 'radio' || one.el.multiple) && (at && at.compareDocumentPosition(one.el) & 4 || value === 'false')))
      continue;
    // Every field about the same role or amount has to agree, or the page's other role would vouch for this one.
    const rivals = seen.filter(one => !twins.includes(one) && (!isId || one.pick) && theirWords.get(one)!.some(theirs => grants.some(word => theirs.includes(word))));
    const choices = rivals.filter(one => one.on === undefined);
    let partners = [...twins, ...choices.length || twins.length ? choices : rivals];
    if (!partners.length) {
      const telling = its.filter(word => !/^(name|type|number|code)$/.test(word));
      const sought = telling.length ? telling : its;
      const isPerson = its.every(word => /^(user|member|account|group|recipient)$/.test(word));
      const scored = seen.map(one => ({ one, score: Math.max(...theirWords.get(one)!.map((theirs, index) => {
        const both = new Set(sought.filter(word => theirs.includes(word))).size;
        // post_type and post_title share what the form is about and no more.
        if (!index && both === 1 && its.length > 1 && theirs.length > 1 && its[0] === theirs[0])
          return 0;
        return both / new Set([...sought, ...theirs]).size;
      })) })).filter(({ one, score }) => score > 0 && (score === 1 || telling.length > 0) && (!isId || one.pick && (score === 1 || isPerson)));
      const best = Math.max(...scored.map(({ score }) => score));
      partners = scored.filter(({ score }) => isId || score === best).map(({ one }) => one);
    }
    for (let box = at?.parentElement, n = 0; !partners.length && box && box !== form && n < 3 && !/^\s*[[{]/.test(raw); box = box.parentElement, n++) {
      const near = seen.filter(one => box!.contains(one.el) && !one.menu);
      if (near.length === 1 && !near[0].name && (!isId || near[0].pick))
        partners = near;
      if (near.length)
        break;
    }
    if (!partners.length) {
      // A simple dropdown: the box around the field says this and nothing else.
      const box = at?.parentElement;
      if (value && (deciding || plainly(raw).some(one => one < 2) && all(raw).length < 4) && !(box && box !== form && same(norm(box.innerText), value)))
        doubt('hidden_alone', report);
      continue;
    }
    const inCents = its.includes('cent');
    const bare = (text: unknown) => String(text ?? '').replace(/<[^>]*>|&nbsp;|\s/g, '').toLowerCase();
    const equal = (one: Shown) => {
      const { values, on } = one;
      const theirs = values.map(norm);
      if (on !== undefined)
        return theirs.some(their => same(their, value)) && value ? on : partners.length === 1 && truth(value) === on;
      const cents = inCents && !theirWords.get(one)!.some(some => some.includes('cent'));
      return !cents && theirs.some(their => same(their, value)) || !value && !theirs.some(Boolean)
        || theirs.some(their => their && value && truth(their) !== undefined && truth(their) === truth(value) || cents && isNumber(their) && Math.round(Number(their) * 100) === Number(value))
        // Text with markup, without what markup can add unseen.
        || /^\s*<\w/.test(raw) && !/\b(href|src|on\w+)\s*=/i.test(raw) && values.some(text => bare(text) === bare(raw))
        || raw.includes('@') && raw.split(/[,;]/).every(each => theirs.includes(norm(each)));
    };
    // Of several boxes one is enough; of several fields that fit equally well, each must agree.
    if (!(partners.every(({ on }) => on !== undefined) ? partners.some(equal) : partners.every(equal)))
      doubt('hidden_mismatch', report);
  }
  // What such a component sends cannot be read from outside it.
  for (const el of controls.filter(el => el.tagName.includes('-') && nameOf(el) && sends(el))) {
    if (judge(nameOf(el), '').deciding)
      doubt('hidden_unread', nameOf(el));
  }

  for (const { el, name, labels } of seen.filter(({ el }) => el.tagName === 'SELECT' && sends(el))) {
    const options = Array.from(el.options) as any[];
    const plain = (one: any) => norm(one.textContent) === norm(one.value);
    for (const option of Array.from(el.selectedOptions) as any[]) {
      const [text, value] = [norm(option.textContent), norm(option.value)];
      const some = (test: (one: any) => boolean) => options.some(one => one !== option && test(one));
      if (!same(text, value) && (contradicts(option.textContent, option.value)
        || (isNumber(text) && isNumber(value) ? some(plain) : !isNumber(value) && value && some(one => same(norm(one.textContent), value)))))
        doubt('choice_mismatch', name || labels[0]);
    }
  }
  for (const el of inputs.filter(el => isToggle(el) && el.checked && shown(el) && sends(el))) {
    if (contradicts(labelOf(el) || nameOf(el), el.value))
      doubt('choice_mismatch', nameOf(el) || labelOf(el));
  }

  if (submits && nameOf(button) && button.value) {
    const said = new Set([...all(label), ...label.split(' ').map(norm)]);
    const says = said.has(norm(button.value)) || all(button.value).every(word => said.has(word));
    if (removesUnsaid(nameOf(button), button.value) || !says && (contradicts(label, button.value) || judge(nameOf(button), button.value).deciding))
      doubt('button_value', nameOf(button));
  }

  if (before) {
    const valuesOf = (list: [string, string][], name: string) => JSON.stringify(list.filter(one => one[0] === name));
    for (const [name] of [...before.held, ...held]) {
      if (valuesOf(before.held, name) !== valuesOf(held, name))
        doubt('hidden_changed', name);
    }
  }
  return { doubts, held };
}

// again: the same once more, with what changed since. Ask for it once.
export async function readDoubts(locator: Locator | undefined): Promise<{ doubts: Doubt[], again: () => Promise<Doubt[]> }> {
  const read = async (before?: JSHandle<Reading>) => {
    const found = await locator!.evaluateHandle(compare, { limit: MAX_HIDDEN, before }, { timeout: 3000 }) as JSHandle<Reading>;
    return { found, doubts: await found.evaluate(({ doubts }) => doubts) };
  };
  try {
    const first = await inTime(read(), 4000);
    const again = async () => {
      try {
        const second = await inTime(read(first.found), 4000);
        void Promise.all([first, second].map(({ found }) => found.dispose())).catch(() => {});
        return second.doubts;
      } catch {
        return UNREAD;
      }
    };
    return { doubts: first.doubts, again };
  } catch {
    return { doubts: UNREAD, again: async () => UNREAD };
  }
}

const UNREAD: Doubt[] = [{ code: 'hidden_unread' }];

const SAYS: Record<Doubt['code'], (name: string) => string> = {
  hidden_mismatch: name => `the page holds a hidden field ${name} that does not match what it shows`,
  hidden_alone: name => `the page holds a hidden field ${name} and shows nothing to compare it with`,
  hidden_changed: name => `the hidden field ${name} changed during the check`,
  hidden_unread: () => 'the page holds more hidden fields than the gateway reads, or they could not be read',
  choice_mismatch: name => `the choice shown in ${name} does not match what the page would send for it`,
  button_value: name => `the button itself sends a value for ${name} that its label does not say`,
};

export const describeDoubts = (doubts: Doubt[]) => [...doubts.slice(0, 3).map(({ code, name }) => SAYS[code](`“${name}”`)), ...doubts.length > 3 ? [`and ${doubts.length - 3} more like it`] : []].join('; ');
