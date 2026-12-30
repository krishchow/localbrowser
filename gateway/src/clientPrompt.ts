// The same question the Chrome prompt asks, as an MCP elicitation form for the client that made
// the call. A person sitting in that client can answer there instead of switching to the browser.
//
// A form holds text and simple fields, so there is no picture here: the Chrome prompt stays open
// beside it with the page and the target outlined, and whichever is answered first counts.
// The answer comes from the client program. A client that answers forms by itself (a hook, a
// script holding the caller token) therefore approves its own actions; `prompt_in_client: false`
// in the policy keeps every decision in the browser.

import { describeChange } from './changes.ts';

import type { ApprovalRequest, ApprovalResult } from './approvals.ts';

export type ClientForm = { message: string, requestedSchema: { type: 'object', properties: Record<string, object>, required: string[] } };
export type ClientAnswer = { action: string, content?: Record<string, unknown> | null };
// Puts a form to the user of the MCP client that made this call. Rejects when aborted.
export type ClientPrompt = (form: ClientForm, options: { signal: AbortSignal, timeoutMs: number }) => Promise<ClientAnswer>;

const WHO: Record<string, string> = { caller: 'This client', agent: 'The agent on your inference machine' };

export const VERDICTS = {
  matches: 'What happened matches the description.',
  differs: 'What happened does not match the description.',
  unclear: 'Not enough to compare.',
};

// A form is no place for a hundred lines. The Chrome prompt has them all.
function some(lines: string[], most: number, latest = false): string[] {
  const shown = latest ? lines.slice(-most) : lines.slice(0, most);
  const left = lines.length - shown.length;
  const marked = shown.map(line => latest ? line : `- ${line}`);
  return !left ? marked : latest ? [`(${left} earlier, listed in Chrome)`, ...marked] : [...marked, `- and ${left} more, listed in Chrome`];
}

export function formFor(request: ApprovalRequest): ClientForm {
  const who = WHO[request.role] ?? 'A client';
  const facts = request.evidence?.facts;
  const lines: string[] = [];
  if (request.kind === 'review') {
    const what = facts ? `${facts.verb}${facts.label ? ` “${facts.label}”` : ''}` : '';
    lines.push(facts
      ? `localbrowser: ${who} is about to ${what} in the session “${request.sessionName}” on ${request.site}. It is held until you answer.`
      : `localbrowser: ${who} asks you to review a change in the session “${request.sessionName}” on ${request.site} before it goes ahead.`);
    if (request.summary)
      lines.push('', request.summary);
  } else {
    lines.push(`localbrowser: ${who} wants to use ${request.tool} on ${request.site} in the session “${request.sessionName}”.`, request.url);
  }
  if (request.evidence?.reasons.length)
    lines.push('', 'Why you are asked:', ...request.evidence.reasons.map(reason => `- ${reason}`));
  if (facts && (facts.form || facts.input !== undefined)) {
    lines.push('', 'What the gateway read from the page:');
    if (facts.input !== undefined)
      lines.push(`- It enters: ${facts.input || 'nothing'}`);
    if (facts.form) {
      lines.push(`- Sends to: ${facts.form.action} (${facts.form.method.toUpperCase()})`);
      for (const field of facts.form.fields)
        lines.push(`- ${field.name}: ${field.value || 'empty'}`);
      const unlisted = facts.form.more + facts.form.hidden;
      if (unlisted)
        lines.push(`- and ${unlisted} field${unlisted === 1 ? '' : 's'} not listed`);
    }
  }
  const { trail, analysis } = request.evidence ?? {};
  if (trail) {
    lines.push('', 'What changed on the page, compared by the gateway:');
    if (!trail.changes)
      lines.push('- Not known: no action has been taken on this page yet, or it could not be read.');
    else {
      lines.push(...some(trail.changes.changes.map(describeChange), 20), `- ${trail.changes.unchanged} other field${trail.changes.unchanged === 1 ? '' : 's'} unchanged`);
      if (trail.changes.incomplete)
        lines.push('- Some fields could not be compared.');
    }
    if (trail.steps.length)
      lines.push('', 'Steps so far:', ...some(trail.steps.map(step => `${step.n}. ${step.what}${step.outcome === 'ran' ? '' : ` (${step.outcome})`}`), 12, true));
  }
  if (analysis) {
    lines.push('', `Second opinion from ${analysis.model} (advice, can be wrong):`);
    if ('unavailable' in analysis)
      lines.push(`- Not available: ${analysis.unavailable}.`);
    else
      lines.push(`- ${VERDICTS[analysis.verdict]}`, ...analysis.notes.map(note => `- ${note}`));
  }
  if (request.evidence?.claim)
    lines.push('', `How the client describes the target (not checked): ${request.evidence.claim}`);
  lines.push('', request.showSession
    ? 'The page itself, with the target outlined, is in the prompt window in Chrome. Answering here closes that prompt.'
    : 'The same question is open in Chrome. Answering here closes that prompt.');

  const choices = request.kind === 'review' ? ['approve', 'reject']
    : request.allowSession ? ['allow once', 'allow for this session', 'deny'] : ['allow once', 'deny'];
  const properties: Record<string, object> = {
    decision: { type: 'string', title: 'Decision', enum: choices },
  };
  if (request.kind === 'review')
    properties.note = { type: 'string', title: 'Note back to the client (optional)', maxLength: 2000 };
  return { message: lines.join('\n'), requestedSchema: { type: 'object', properties, required: ['decision'] } };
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
