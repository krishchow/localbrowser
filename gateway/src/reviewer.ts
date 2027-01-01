// The reviewer: a shell command you supply that answers yes or no before a person is asked to
// sign off a change. It gets one JSON object on stdin and prints one on stdout:
// {"verdict": "yes" or "no", "reason": "one line"}. The contract is in approval/README.md.
//
// A "no" stops the action before anyone is asked, or with on_no: ask is shown to the person. A "yes" goes on to the person, who decides,
// except for a runbook step that person approved beforehand (see runbook.ts). A failure or an unusable answer also goes to the person, and the prompt says so.
//
// The command comes from reviewer.command in the policy file and nothing a page or a client sends is ever part of it.
// Page text is in the JSON, so a hostile page could mislead a model behind it.

import { spawn } from 'node:child_process';

import { describeStep } from './changes.ts';

import type { AnalysisInput } from './analysis.ts';
import type { Around } from './around.ts';
import type { Change } from './changes.ts';

export type ReviewerConfig = { command: string, timeout_seconds: number, on_no: 'stop' | 'ask', auto_steps?: boolean };
export type Verdict = { verdict: 'yes' | 'no', reason: string } | { unavailable: string };
// step: an auto step of a runbook, where a yes runs the action without a person.
export type ReviewInput = AnalysisInput & { task?: string, openedAt: number, step?: { does: string, around: Exclude<Around, { missing: string }> } };
export type Reviewer = (input: ReviewInput) => Promise<Verdict>;

const OUTPUT_LIMIT = 65536;
// The gateway's environment holds its tokens. The command sees these names and REVIEW_* only.
const PASSED_ON = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR'];

export const MAX_CHANGES = 60;

const withoutQuery = (address: string) => {
  try {
    const { origin, pathname } = new URL(address);
    return origin === 'null' ? '' : origin + pathname;
  } catch {
    return '';
  }
};

// Only what the check needs: a reviewer may send this to another machine. Fields that did not
// change, query strings and what earlier steps changed stay here. The form's own fields go along
// only when the changes could not be read, because then they are all there is to go by.
export function envelope({ task, openedAt, claim, facts, changes, steps, url }: ReviewInput) {
  const form = facts?.form;
  return {
    version: 1,
    flow: 'web',
    task: task ?? null,
    goal: claim ?? null,
    session: { open_minutes: Math.round((Date.now() - openedAt) / 60000), actions: steps.map(({ what, outcome }) => ({ what, outcome })) },
    request: {
      page: withoutQuery(url),
      does: facts ? `${facts.verb}${facts.label ? ` "${facts.label}"` : ''}` : null,
      ...(facts?.input ? { enters: facts.input } : {}),
      ...(form ? { sends_to: `${form.method.toUpperCase()} ${withoutQuery(form.action)}` } : {}),
      changes: changes ? changes.changes.slice(0, MAX_CHANGES) : null,
      ...(changes ? {
        ...(changes.changes.length > MAX_CHANGES ? { changes_left_out: changes.changes.length - MAX_CHANGES } : {}),
        fields_unchanged: changes.unchanged,
        some_fields_not_compared: changes.incomplete,
      } : {}),
      ...(!changes ? { form_fields: form?.fields.map(({ name, value }) => ({ name, value })) ?? [] } : {}),
    },
  };
}

// Whether the step says this value. Only a pointer for the reviewer, which is told that false can also
// mean "in other words". Numbers are compared without separators, and a date in the usual ways to write it.
function inStep(value: string, step: string): boolean {
  const flat = (text: string) => text.toLowerCase().replace(/(?<=\d),(?=\d{3})/g, '').replace(/\.00\b/g, '').replace(/[\s,]+/g, ' ').trim();
  const forms = [value];
  const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value) ?? [];
  if (day) {
    const name = new Date(`${value}T00:00Z`).toLocaleString('en', { month: 'long', timeZone: 'UTC' });
    for (const one of [name, name.slice(0, 3)])
      forms.push(`${Number(day)} ${one} ${year}`, `${one} ${Number(day)} ${year}`);
  }
  // Whole words only: 20 is not in 2026, and jo@example.com is not in banjo@example.com.
  const text = flat(step);
  return forms.map(flat).some(form => {
    for (let at = form ? text.indexOf(form) : -1; at >= 0; at = text.indexOf(form, at + 1)) {
      if (!/[\p{L}\p{N}@./:_-]$/u.test(text.slice(0, at)) && !/^([\p{L}\p{N}@/:_-]|\.[\p{L}\p{N}])/u.test(text.slice(at + form.length)))
        return true;
    }
    return false;
  });
}

// Only the gateway writes square brackets, and no name or value holds a double quote.
const fieldsIn = (text: string) => Array.from(text.matchAll(/\[(text|select|file|checkbox|radio) "([^"]*)": (?:"([^"]*)"|(checked))\]/g), ([, type, field, quoted, state]) => ({ type, field, value: state ?? quoted }));

// A field that holds a name from the step and more, such as "Spring sale (draft)" for “Spring
// sale”: most likely another item. Only names in quotes count, and not when a field holds exactly the name.
export function almostNamed(text: string, step: string): { field: string, value: string } | undefined {
  // What somebody searched for is no item.
  const fields = fieldsIn(text).filter(({ type, field }) => (type === 'text' || type === 'select') && !/search|filter|find/i.test(field));
  // The cells of the row that the button is in.
  const line = text.split('\n').find(one => one.includes('<<< THIS IS THE BUTTON')) ?? '';
  const row = line.includes(' | ') ? line.split(' | ').map(cell => cell.replace(/\[[^\]]*\]|<<< .*/g, '').trim()).filter(Boolean) : [];
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  for (const [, curly, straight] of step.matchAll(/“([^”]+)”|"([^"]+)"/g)) {
    const name = curly ?? straight;
    // A number, or one in a unit, is an amount and not a name.
    if (!/\p{L}{2}/u.test(name))
      continue;
    // The button's own row says which item it is, before any field does.
    const found = [row.map(value => ({ field: 'the row', value })), fields].find(all => all.some(({ value }) => inStep(name, value)));
    if (found && !found.some(({ value }) => same(value, name)))
      return found.find(({ value }) => inStep(name, value));
  }
  return undefined;
}

// The filled-in fields around the button that the step does not mention, those the agent changed first.
// A row of one long list, such as "URIs 12", stands for all of them that did not change.
function notInStep(text: string, step: string, changes: Change[]) {
  const found: { field: string, value: string, changed: boolean, more_like_it?: number }[] = [];
  const lists = new Map<string, typeof found[number]>();
  for (const { type, field, value } of fieldsIn(text)) {
    if (!value || inStep(type === 'checkbox' || type === 'radio' ? field : value, step))
      continue;
    const changed = changes.some(change => change.after === value && (change.field === field || change.field.startsWith(`${field} (`)));
    const list = field.replace(/\d+/g, '#');
    const first = lists.get(list);
    if (!changed && list !== field && first) {
      first.more_like_it = (first.more_like_it ?? 0) + 1;
      continue;
    }
    const one = { field, value, changed };
    found.push(one);
    if (!changed && list !== field)
      lists.set(list, one);
  }
  return found.sort((a, b) => Number(b.changed) - Number(a.changed));
}

// Another flow on purpose: a command that only knows the other one fails, and the person is asked.
export function stepEnvelope({ task, claim, facts, changes, steps, url }: ReviewInput, { does, around }: NonNullable<ReviewInput['step']>) {
  const form = facts?.form;
  const pressed = facts && describeStep('browser_click', facts, {});
  return {
    version: 1,
    flow: 'web-step',
    // The only text a person approved. Everything else is background, a claim or the page.
    approved_step: does,
    task: task ?? null,
    earlier: steps.map(({ what, outcome }) => ({ what, outcome })),
    page: { title: around.title, address: withoutQuery(url), headings: around.headings },
    action: {
      does: facts ? `${facts.verb}${facts.label ? ` "${facts.label}"` : ''}` : null,
      sends_to: form ? `${form.method.toUpperCase()} ${withoutQuery(form.action)}` : null,
      // Names only, at most 30, and none for a button that does not itself submit the form. What a hidden
      // field holds is not on the page, so nobody looking at it would know.
      hidden_fields: form?.hiddenNames ?? [],
      agent_says: claim ?? null,
      // The same label on this trail, so it may have been another button with that name.
      pressed_before: steps.filter(({ what, outcome }) => outcome === 'ran' && what === pressed).length,
    },
    around: { levels: around.levels, text: around.text, picture: around.picture ?? null },
    changes: changes ? changes.changes.slice(0, MAX_CHANGES).map(change => ({ ...change, in_step: inStep(/^(not )?checked$/.test(change.after ?? '') ? change.field : (change.after || change.before) ?? '', does) })) : null,
    // What a quick reader misses: a second change, or an amount or audience that was there already.
    not_in_step: notInStep(around.text, does, changes?.changes ?? []),
  };
}

export function makeReviewer({ command, timeout_seconds: timeoutSeconds }: Omit<ReviewerConfig, 'on_no'>): Reviewer {
  return async input => await runReviewer(command, timeoutSeconds, input.step ? stepEnvelope(input, input.step) : envelope(input));
}

// Also used by eval/steps/score.ts, so that a trial runs the command as the gateway does.
export async function runReviewer(command: string, timeoutSeconds: number, request: object): Promise<Verdict> {
  return await new Promise(resolve => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PASSED_ON.includes(name) || name.startsWith('REVIEW_')));
    // Its own process group, so a timeout also ends whatever the command started.
    const child = spawn('/bin/sh', ['-c', command], { env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    const finish = (verdict: Verdict) => {
      clearTimeout(timer);
      resolve(verdict);
    };
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Gone already.
      }
      finish({ unavailable: `no answer within ${timeoutSeconds}s` });
    }, timeoutSeconds * 1000);
    child.on('error', () => finish({ unavailable: 'the review command could not be started' }));
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (output.length < OUTPUT_LIMIT)
        output += chunk;
    });
    // A command that does not read its input closes the pipe. Its answer still counts.
    child.stdin.on('error', () => {});
    child.on('close', code => {
      if (code !== 0)
        return finish({ unavailable: `the review command exited with ${code}` });
      try {
        finish(parseVerdict(output));
      } catch {
        finish({ unavailable: 'the review command gave no usable answer' });
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

// Strict on the verdict, lenient on what a model prints around the object.
export function parseVerdict(output: string): Verdict {
  const parsed = JSON.parse(output.match(/\{[\s\S]*\}/)?.[0] ?? '');
  if (parsed.verdict !== 'yes' && parsed.verdict !== 'no')
    throw new Error('no verdict');
  const reason = [...String(parsed.reason || 'no reason given').replace(/[\s\p{C}]+/gu, ' ').trim()];
  return { verdict: parsed.verdict, reason: reason.length <= 300 ? reason.join('') : `${reason.slice(0, 299).join('')}…` };
}
