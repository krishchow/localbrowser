// The reviewer: a shell command you supply that answers yes or no before a person is asked to
// sign off a change. It gets one JSON object on stdin and prints one on stdout:
// {"verdict": "yes" or "no", "reason": "one line"}. The contract is in approval/README.md.
//
// A "no" stops the action before anyone is asked, or with on_no: ask is shown to the person. A "yes"
// goes on to the person, who decides. A failure or an unusable answer also goes to the person, and
// the prompt says so.
//
// The command comes from reviewer.command in the policy file. Nothing a page or a client sends is
// ever part of it.
// Page text is in the JSON, so a hostile page could mislead a model behind it.

import { spawn } from 'node:child_process';

import type { AnalysisInput } from './analysis.ts';

export type ReviewerConfig = { command: string, timeout_seconds: number, on_no: 'stop' | 'ask' };
export type Verdict = { verdict: 'yes' | 'no', reason: string } | { unavailable: string };
export type ReviewInput = AnalysisInput & { task?: string, openedAt: number };
export type Reviewer = (input: ReviewInput) => Promise<Verdict>;

const OUTPUT_LIMIT = 65536;
// The gateway's environment holds its tokens. The command sees these names and REVIEW_* only.
const PASSED_ON = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR'];

const MAX_CHANGES = 60;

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
      } : { form_fields: form?.fields.map(({ name, value }) => ({ name, value })) ?? [] }),
    },
  };
}

export function makeReviewer({ command, timeout_seconds: timeoutSeconds }: Omit<ReviewerConfig, 'on_no'>): Reviewer {
  return async input => await new Promise(resolve => {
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
    child.stdin.end(JSON.stringify(envelope(input)));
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
