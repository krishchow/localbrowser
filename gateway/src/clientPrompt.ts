// The same question the Chrome prompt asks, as an MCP elicitation form for the client that made
// the call. A person sitting in that client can answer there instead of switching to the browser.
//
// A form holds text and simple fields, so there is no picture here. For an action on a page the
// Chrome prompt can show the page and target. Clients unable to dismiss stale forms
// hand off to Chrome explicitly. For other clients the first decision counts.
// The answer comes from the client program. A client that answers forms by itself (a hook, a
// script holding the caller token) therefore approves its own actions; `prompt_in_client: false`
// in the policy keeps every decision in the browser.

import { describeChange } from './changes.ts';

import type { ApprovalRequest, ApprovalResult } from './approvals.ts';
import type { Verdict } from './reviewer.ts';

export type ClientForm = { message: string, requestedSchema: { type: 'object', properties: Record<string, object>, required: string[] } };
export type ClientAnswer = { action: string, content?: Record<string, unknown> | null };
// Puts a form to the user of the MCP client that made this call. Rejects when aborted.
export type ClientPrompt = ((form: ClientForm, options: { signal: AbortSignal, timeoutMs: number }) => Promise<ClientAnswer>) & { onePrompt?: boolean };

// The question in plain words. The prompt in Chrome uses the same ones (extension/src/ui/approve.tsx).
const ACTIONS: Record<string, string> = {
  browser_navigate: 'Open',
  browser_navigate_back: 'Go back to',
  browser_snapshot: 'Read',
  browser_take_screenshot: 'Take a picture of',
  browser_click: 'Click on',
  browser_type: 'Type on',
  browser_fill_form: 'Fill in a form on',
  browser_select_option: 'Choose an option on',
  browser_press_key: 'Press a key on',
  browser_file_upload: 'Upload a file to',
};

const WHO: Record<string, string> = { caller: 'This client', agent: 'The agent on your inference machine' };

// Claude Code shows a form's first four lines (three, and a count, when there are more) and cuts
// each at the edge of the window, with no way to see the rest. So the message is four lines at
// most, the decision first. The Chrome prompt has everything else.
const LINES = 4;
const WIDTH = 76;

// One line, whatever a page or a client put in it: a line break in a value must not push the
// rest of the message out of sight.
const flat = (text: string) => text.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

// Breaks a long line. An address has no spaces to break at, so it is split.
function wrap(line: string): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > WIDTH) {
    const space = rest.lastIndexOf(' ', WIDTH);
    const at = space > 0 ? space : WIDTH;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  return [...out, rest];
}

// All of it, broken into lines, when that fits. Otherwise one line each; otherwise the first ones and a count.
function fit(items: string[], room: number): string[] {
  const broken = items.flatMap(wrap);
  if (broken.length <= room)
    return broken;
  if (items.length <= room)
    return items;
  return [...items.slice(0, room - 1), `and ${items.length - room + 1} more. See them in Chrome before you answer.`];
}

// A summary line is one step: runbook.ts keeps line breaks out of them.
function runbookLines(request: ApprovalRequest): string[] {
  const steps = (request.summary ?? '').split('\n');
  const auto = steps.filter(step => /^\d+\. AUTO /.test(step)).length;
  return [`Approve ${steps.length} step${steps.length === 1 ? '' : 's'} (${auto} AUTO) and the use of ${request.site}? ${flat(request.source ?? '')}`.slice(0, 200), request.explain ?? '', ...fit(steps, LINES - 2)];
}

function opinionOf(reviewer: Verdict, stakesMissing?: boolean): string {
  if ('unavailable' in reviewer)
    return ` Reviewer: no verdict (${reviewer.unavailable}).`;
  const { verdict, stakes, reason } = reviewer;
  if (verdict === 'no')
    return ` Reviewer: NO${stakes === 'serious' ? ', and SERIOUS' : ''}. ${reason}`;
  if (stakes === 'serious')
    return ` Reviewer: SERIOUS. ${reason}`;
  if (stakes === 'unclear')
    return ` Reviewer: cannot tell how serious. ${reason}`;
  return stakesMissing ? ' Reviewer: yes, but not how serious the click is.' : ' Reviewer: yes.';
}

function reviewLines(request: ApprovalRequest): string[] {
  const { facts, trail, analysis, reviewer, stakesMissing } = request.evidence ?? {};
  const what = facts ? `${facts.verb}${facts.label ? ` “${flat(facts.label).slice(0, 40)}”` : ''}` : 'Go ahead with this change';
  const opinion = reviewer ? opinionOf(reviewer, stakesMissing)
    : !analysis ? '' : 'unavailable' in analysis ? ' Second opinion: not available.' : ` Second opinion: ${{ matches: 'matches', differs: 'DOES NOT MATCH the description', unclear: 'unclear' }[analysis.verdict]}.`;
  const plan = request.evidence?.plan;
  // Keep the verdict and stakes visible even if the first sentence is too long.
  let brief = opinion;
  if (opinion.length > 165 && reviewer && 'verdict' in reviewer) {
    const label = opinion.slice(0, -reviewer.reason.length).trimEnd();
    const first = reviewer.reason.match(/^.{1,125}?[.!?](?= |$)/u)?.[0];
    brief = label + (first ? ' ' + first : '') + ' More in Chrome.';
  }
  const warning = request.evidence?.formWarning ? ' Check hidden fields or choices in Chrome.' : '';
  const question = `${what} on ${request.site}?${warning}${brief}${plan ? ' Step ' + plan.number + '/' + plan.total + '. Only this action.' : ''}`;
  const claim = request.evidence?.claim;
  const next = plan?.upcoming[0];
  const context = claim ? 'Client: ' + flat(claim) : plan ? 'Goal: ' + flat(plan.goal) : '';
  const queue = next ? 'Next: ' + flat(next) : '';
  const hint = request.client?.onePrompt ? 'Choose review in Chrome for details.' : 'The page is in the prompt in Chrome.';
  const set = trail?.changes;
  if (!set)
    return [question, 'What changed on the page is not known. Look at Chrome before you answer.', ...[context, queue].filter(Boolean)];
  const count = (kind: string) => set.changes.filter(change => change.kind === kind).length;
  const totals = `${count('added')} ${count('added') ? 'first seen' : 'added'}, ${count('changed')} changed, ${count('removed')} removed, ${set.unchanged} unchanged.${set.incomplete ? ' Some fields could not be compared: look at Chrome.' : ''}`;
  if (set.changes.length)
    return [question, totals, ...fit(set.changes.map(change => flat(describeChange(change))), LINES - 2)];
  // Nothing typed or picked: say what the action sends, or what the client says it is for.
  const about = facts?.form ? `Sends a form to ${flat(facts.form.action)}` : request.summary ? `The client says: ${flat(request.summary)}` : '';
  return [question, totals, ...[about || context, queue || hint].filter(Boolean)];
}

export function formFor(request: ApprovalRequest): ClientForm {
  const who = WHO[request.role] ?? 'A client';
  const siteAccess = request.kind !== 'review' && request.allowSession;
  const facts = request.evidence?.facts;
  const act = facts ? `${facts.verb}${facts.label ? ` “${flat(facts.label).slice(0, 40)}”` : ''} on` : ACTIONS[request.tool] ?? `Use ${request.tool} on`;
  const location = request.client?.onePrompt ? ' Choose review in Chrome for details.' : ' Also open in Chrome.';
  const lines = request.tool === 'session_runbook' ? runbookLines(request) : request.kind === 'review' ? reviewLines(request) : [
    `${act} ${request.site}?`,
    `Asked by ${who.charAt(0).toLowerCase()}${who.slice(1)}, session “${flat(request.sessionName).slice(0, 40)}”.${siteAccess ? '' : location}`,
    ...(facts?.input ? fit([`Enters: ${flat(facts.input)}`], 1) : facts ? [] : fit([flat(request.url)], LINES - 2)),
    ...(siteAccess && facts ? ['“Allow for this session” covers later steps on this site, except those your policy holds.'] : []),
  ];

  const choices = request.kind === 'review' ? ['approve', 'reject']
    : request.allowSession ? ['allow for this session', 'allow once', 'deny'] : ['allow once', 'deny'];
  // Site access starts on the usual answer, so it takes two presses of Enter. A held action or a
  // sensitive page starts on none: a stray Enter must not approve it.
  if (request.client?.onePrompt && !siteAccess)
    choices.push('review in Chrome');
  const preset = siteAccess ? { default: choices[0] } : {};
  const properties: Record<string, object> = {
    decision: { type: 'string', title: 'Decision', enum: choices, ...preset },
  };
  if (request.kind === 'review')
    properties.note = { type: 'string', title: 'Note back to the client (optional)', maxLength: 2000 };
  const message = lines.slice(0, LINES).join('\n');
  return { message, requestedSchema: { type: 'object', properties, required: ['decision'] } };
}

// Undefined: the form gave no answer (dismissed, malformed, or the client failed). The Chrome
// prompt may still be answered.
export function answerFrom(request: ApprovalRequest, reply: ClientAnswer): ApprovalResult | undefined {
  if (reply.action === 'decline')
    return { answer: 'deny', reason: 'the user denied it', byUser: true };
  if (reply.action !== 'accept' || !reply.content || typeof reply.content !== 'object')
    return undefined;
  const decision = reply.content.decision;
  const note = typeof reply.content.note === 'string' && reply.content.note.trim() ? reply.content.note.trim().slice(0, 2000) : undefined;
  if (request.kind === 'review') {
    if (decision === 'approve')
      return { answer: 'once', note, byUser: true };
    return decision === 'reject' ? { answer: 'deny', reason: 'the user denied it', note, byUser: true } : undefined;
  }
  if (decision === 'allow once')
    return { answer: 'once', byUser: true };
  if (decision === 'allow for this session' && request.allowSession)
    return { answer: 'session', byUser: true };
  return decision === 'deny' ? { answer: 'deny', reason: 'the user denied it', byUser: true } : undefined;
}
