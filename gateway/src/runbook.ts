// A runbook: steps in plain words that the user approves once, before the work starts. Each step is
// marked auto or ask; ask is what it is without a mark. In an ask step every click asks.
//
// When an action would be held for the user's sign-off and the client has started an auto step for
// that site, the reviewer compares what the gateway recorded with the text the user approved, and says what
// is at stake. A yes runs the action without a prompt, unless the click is serious. Anything else, and every ask step, is asked as usual. Either
// way the step is used: a client cannot try again until the reviewer says yes.
// An approved runbook lives in memory and ends with its browser session.

import { siteOf } from './policy.ts';
import { MAX_CHANGES, almostNamed } from './reviewer.ts';
import { describeDoubts } from './hidden.ts';

import type { ActionFacts, Evidence } from './action.ts';
import type { Around } from './around.ts';
import type { Doubt } from './hidden.ts';
import type { Stakes } from './reviewer.ts';

export type RunbookStep = { n: number, site: string, does: string, approval: 'auto' | 'ask' };

const MAX_STEPS = 20;
const MAX_TEXT = 500;
const MAX_VALUE = 200;

// One line each, so that no step can look like two in the prompt.
const flat = (text: string) => text.replace(/[\s\p{C}\u2028\u2029]+/gu, ' ').trim();

// Fills in {name}. A value is quoted, so that the prompt shows which words came from the client.
function fill(text: string, values: Record<string, unknown>, used: Set<string>, n: number): string {
  return text.replace(/\{([a-z][a-z0-9_]*)\}/gi, (_, name: string) => {
    const value = Object.hasOwn(values, name) && ['string', 'number'].includes(typeof values[name]) ? flat(String(values[name])) : '';
    if (!value || value.length > MAX_VALUE || /[“”]/.test(value))
      throw new Error(`Step ${n} needs a value for "${name}" in "values": one line of at most ${MAX_VALUE} characters, without curly quotes.`);
    used.add(name);
    return `“${value}”`;
  });
}

export function parseSteps(raw: unknown, values: unknown = {}): RunbookStep[] {
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new Error('"values" must be an object of names and values.');
  const used = new Set<string>();
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_STEPS)
    throw new Error(`A runbook needs 1 to ${MAX_STEPS} steps.`);
  const steps = raw.map((step, index): RunbookStep => {
    const n = index + 1;
    // A misspelt setting must not go unnoticed.
    const unknown = Object.keys(step ?? {}).filter(key => !['site', 'does', 'approval'].includes(key));
    if (unknown.length)
      throw new Error(`Step ${n} has an unknown setting: ${unknown.join(', ')}.`);
    const approval = step?.approval ?? 'ask';
    if (approval !== 'auto' && approval !== 'ask')
      throw new Error(`Step ${n}: "approval" must be auto or ask.`);
    const does = typeof step?.does === 'string' ? fill(flat(step.does), values as Record<string, unknown>, used, n) : '';
    const address = typeof step?.site === 'string' ? step.site.trim() : '';
    if (!does || does.length > MAX_TEXT)
      throw new Error(`Step ${n} needs a description in "does", of at most ${MAX_TEXT} characters.`);
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`;
    const site = siteOf(url);
    if (!address || !/^https?:/i.test(url) || site === 'invalid-url' || site.includes('*'))
      throw new Error(`Step ${n} needs one host name in "site", such as "admin.example.com".`);
    return { n, site, does, approval };
  });
  const unused = Object.keys(values).filter(name => !used.has(name));
  if (unused.length)
    throw new Error(`No step uses the value "${unused[0]}".`);
  return steps;
}

// The mark comes before any text from a file or a client, so the text cannot imitate it.
// marksMean says what the marks stand for, which depends on whether the policy lets the reviewer approve for the user.
export const stepLine = ({ n, site, does, approval }: RunbookStep) => `${n}. ${approval.toUpperCase()} on ${site}: ${does}`;

// 76 characters at most: the form in a terminal cuts a longer line.
export const marksMean = (canApprove: boolean) => `AUTO: clicks run, risky ones ${canApprove ? 'if the reviewer agrees' : 'ask you'}. ASK: every click asks.`;

// Expand only server-loaded steps. A caller can make a template stricter but
// cannot change its wording, step order or site. Numbers refer to one copy.
export function namedSteps(raw: unknown, args: Record<string, unknown>) {
  const batches = args.batches === undefined ? [args.values] : args.batches;
  if (args.batches !== undefined && args.values !== undefined || !Array.isArray(batches)
    || !batches.length || batches.length > MAX_STEPS)
    throw new Error('Give values or a nonempty list of batches, never both.');
  const ask = args.ask_steps === undefined ? [] : args.ask_steps;
  if (!Array.isArray(raw) || !Array.isArray(ask) || ask.some(n => !Number.isInteger(n) || n < 1 || n > raw.length))
    throw new Error('ask_steps must name step numbers in the template.');
  if (raw.length * batches.length > MAX_STEPS)
    throw new Error('A runbook needs 1 to 20 steps across all batches.');
  const steps = batches.flatMap(values => parseSteps(raw, values));
  steps.forEach((step, i) => {
    if (ask.includes(step.n)) step.approval = 'ask';
    step.n = i + 1;
  });
  return { steps, width: raw.length };
}

export type RunbookIdentity = { name: string, repository: string, width: number };

export class Runbook {
  readonly steps: RunbookStep[];
  // As the prompt said when the user approved: switching it on later does not change what they agreed to.
  readonly canApprove: boolean;
  // Steps up to this one are used or skipped.
  private _closed = 0;
  private _current: RunbookStep | undefined;

  readonly identity?: RunbookIdentity;

  constructor(steps: RunbookStep[], canApprove = false, identity?: RunbookIdentity) {
    this.identity = identity;
    this.steps = steps;
    this.canApprove = canApprove;
  }

  // Steps go forward only. Starting one gives up those before it.
  start(n: number): RunbookStep {
    const step = this.steps.find(step => step.n === n);
    if (!step)
      throw new Error(`The runbook has steps 1 to ${this.steps.length}.`);
    if (n <= this._closed)
      throw new Error(`Step ${n} is used or was passed over. Each step works once, in order.`);
    this._closed = n - 1;
    this._current = step;
    return step;
  }

  currentFor(url: string): RunbookStep | undefined {
    return this._current?.site === siteOf(url) ? this._current : undefined;
  }

  // Every click asks in an ask step, and also where one is still to come and the client has not said which step this is.
  asksAt(url: string): boolean {
    const step = this.currentFor(url);
    return step ? step.approval === 'ask' : this.steps.some(({ n, site, approval }) => approval === 'ask' && n > this._closed && site === siteOf(url));
  }

  // Consume an auto step or one protected decision. Other ASK steps stay active.
  // False when another action used the step first.
  use(step: RunbookStep): boolean {
    if (this._current !== step)
      return false;
    this._current = undefined;
    this._closed = step.n;
    return true;
  }
}

// The code goes to the audit log, which holds nothing from the page; the text goes to the user.
export type Why = { code: string, text: string };
const why = (code: string, text: string): Why => ({ code, text });

export const hiddenWhy = (doubts: Doubt[] = [{ code: 'hidden_unread' }]) => why(doubts[0].code, describeDoubts(doubts));

const said = (reason: string) => reason.replace(/\.$/, '');

// Why a yes still asks: for what the click puts at stake, whatever the button is called. `word` is the label when it
// is one of the built-in words, which ask only when the reviewer did not say. Also used by eval/steps/score.ts.
export function stakesWhy({ stakes, reason }: { stakes?: Stakes, reason: string }, word?: string): Why | undefined {
  if (stakes === 'serious')
    return why('serious', `the reviewer calls this click serious: ${said(reason)}`);
  if (stakes === 'unclear')
    return why('stakes_unclear', `the reviewer cannot tell how serious this click is: ${said(reason)}`);
  return word && stakes !== 'ordinary' ? why('word_list', `the reviewer did not say how serious this click is, and then a button called “${word}” asks`) : undefined;
}

// Why an action must still be asked about; undefined when the step covers it. A yes counts only
// when the reviewer was given everything there is to see, and when the user has switched auto on.
export function whyAsk({ site, does }: Pick<RunbookStep, 'site' | 'does'>, { trail, reviewer }: Pick<Evidence, 'trail' | 'reviewer'>, { facts, rule, around, doubts, canApprove }: { facts?: ActionFacts, rule?: number | string, around?: Around, doubts?: Doubt[], canApprove: boolean }): Why | undefined {
  if (rule === 'always_ask')
    return why('always_ask', `your policy always asks about “${facts?.presses ?? facts?.label}”`);
  if (rule === 'ask_always_page')
    return why('ask_always_page', 'your policy asks at every action on this page');
  // session_review approves a description, not an action: nothing would tie the next click to a yes.
  if (!facts)
    return why('no_button', 'session_review names no button, so a reviewer cannot answer for you');
  if (facts.kinds.includes('uninspected'))
    return why('not_read', 'the gateway could not read what the action does');
  // Otherwise Enter in a field would get round always_ask, which goes by the button's label.
  if (facts.verb !== 'Click' || !facts.label || ['input', 'select', 'textarea'].includes(facts.target?.tag ?? '') && !['submit', 'image', 'button'].includes(facts.target?.type ?? ''))
    return why('not_a_button', 'it is not a click on a button with a name');
  if (facts.form && siteOf(facts.form.action) !== site)
    return why('other_site', `the form is sent to ${siteOf(facts.form.action)}, not to the step's site`);
  if (facts.kinds.includes('sensitive-form'))
    return why('secret_field', 'the form holds a password or card field, which the reviewer is not shown');
  if (!around || 'missing' in around)
    return why('page_not_read', around?.missing ?? 'the page around the button was not read');
  const changes = trail?.changes;
  if (!changes)
    return why('changes_unknown', 'what changed on the page is not known');
  if (changes.incomplete || changes.changes.length > MAX_CHANGES)
    return why('changes_unknown', 'not every field on the page could be compared');
  // Changes are cut at 300 characters. Secret ones are left out.
  const unseen = (value = '') => value.length >= 300 || /^not shown \(\d+ characters\)$/.test(value);
  if (changes.changes.some(({ before, after }) => unseen(before) || unseen(after)))
    return why('value_unseen', 'a value is hidden or too long for the reviewer to see in full');
  const wider = almostNamed(around.text, does);
  if (wider)
    return why('longer_name', `the page says “${wider.value}” in ${wider.field}, which is more than the step says`);
  // The reviewer gets the names of hidden fields only, so its yes says nothing about these.
  if (!doubts || doubts.length)
    return hiddenWhy(doubts);
  if (!reviewer)
    return why('no_reviewer', 'no reviewer is set');
  if ('unavailable' in reviewer)
    return why('no_verdict', `the reviewer gave no verdict (${reviewer.unavailable})`);
  if (reviewer.verdict !== 'yes')
    return why('reviewer_no', `the reviewer said no: ${said(reviewer.reason)}`);
  const stakes = stakesWhy(reviewer, rule === 'word_list' ? facts.presses ?? facts.label : undefined);
  if (stakes)
    return stakes;
  // Last, so that a trial shows what would have run.
  return canApprove ? undefined : why('auto_off', 'the reviewer said yes, but your policy does not let it approve for you in these steps, or did not when you approved them');
}
