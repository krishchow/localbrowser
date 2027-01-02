// Asks the person. The prompt is shown by the extension, on the machine that owns the browser,
// and for a caller that can show forms in that caller's own client (see clientPrompt.ts): there alone
// for access to a site, and first for clients that cannot withdraw a displayed form.
// The agent is never a place to answer.

import { randomUUID } from 'node:crypto';

import { BridgeTimeoutError } from './bridge/extension.ts';

import { answerFrom, formFor } from './clientPrompt.ts';

import type { Evidence } from './action.ts';
import type { ClientPrompt } from './clientPrompt.ts';
import type { ExtensionBridge } from './bridge/extension.ts';

export type Answer = 'once' | 'session' | 'deny';

export type ApprovalRequest = {
  sessionId: string;
  sessionName: string;
  role: string;
  tool: string;
  site: string;
  url: string;
  // False for rules that ask on every call.
  allowSession: boolean;
  // 'review': the client describes a change, and the user approves or rejects it while looking at the page.
  kind?: 'approval' | 'review';
  summary?: string;
  // For a runbook: its name and the commit it came from, or that the client wrote it.
  source?: string;
  // What the marks of a runbook mean.
  explain?: string;
  // Bridge id of a session whose window comes to the front while the prompt is open.
  showSession?: string;
  // The gateway brought a minimized session window forward to take the picture; minimize it again afterwards.
  hideAfter?: boolean;
  // What the gateway read from the page, for the prompt. Never written to the audit log.
  evidence?: Evidence;
  // The MCP client that made the call, when it can put the question to its user as a form.
  client?: ClientPrompt;
  timeoutSeconds?: number;
};

// A prompt that is waiting in the client or the browser.
export type Waiting = { session: string, session_name: string, kind: 'approval' | 'review', role: string, tool: string, site: string, reasons: string[], waiting_seconds: number };

// byUser: a person answered. Without it a denial means nobody could be asked or nobody answered.
export type ApprovalResult = { answer: Answer, reason?: string, note?: string, timedOut?: boolean, byUser?: boolean };

export class Approvals {
  private _bridge: ExtensionBridge;
  private _timeoutSeconds: () => number;
  // Calls that wait on the same question share one prompt.
  private _shared = new Map<string, Promise<ApprovalResult>>();
  private _waiting = new Map<string, { request: ApprovalRequest, since: number }>();

  constructor(bridge: ExtensionBridge, timeoutSeconds: number | (() => number)) {
    this._bridge = bridge;
    this._timeoutSeconds = typeof timeoutSeconds === 'function' ? timeoutSeconds : () => timeoutSeconds;
  }

  get pending(): number {
    return this._shared.size;
  }

  // For callers: they can tell the user a prompt is waiting, never answer it.
  list(): Waiting[] {
    return [...this._waiting.values()].map(({ request, since }) => ({
      session: request.sessionId,
      session_name: request.sessionName,
      kind: request.kind ?? 'approval',
      role: request.role,
      tool: request.tool,
      site: request.site,
      reasons: request.evidence?.reasons ?? [],
      waiting_seconds: Math.round((Date.now() - since) / 1000),
    }));
  }

  pendingFor(sessionId: string): boolean {
    return [...this._shared.keys()].some(key => key.startsWith(`${sessionId}|`));
  }

  async ask(request: ApprovalRequest): Promise<ApprovalResult> {
    const key = `${request.sessionId}|${request.site}|${request.allowSession && request.kind !== 'review' ? '' : randomUUID()}`;
    const existing = this._shared.get(key);
    if (existing)
      return await existing;
    const promise = this._ask(request).finally(() => this._shared.delete(key));
    this._shared.set(key, promise);
    return await promise;
  }

  private async _ask(request: ApprovalRequest): Promise<ApprovalResult> {
    const { client, ...wire } = request;
    if (!this._bridge.connected && !client)
      return { answer: 'deny', reason: 'the browser extension is not connected, so nobody can be asked' };
    const approvalId = randomUUID();
    const timeoutSeconds = request.timeoutSeconds ?? this._timeoutSeconds();
    this._waiting.set(approvalId, { request, since: Date.now() });
    const abort = new AbortController();
    try {
      // Letting a client use a site: there is nothing to look at in the browser yet, so one prompt is
      // enough, in the client. Chrome asks only if the client could not get an answer.
      // Codex keeps a form open after Chrome answers. Give it one active
      // decision at a time, with a handoff to Chrome on the same deadline.
      if (client && (siteAccess(request) || client.onePrompt)) {
        const deadline = Date.now() + timeoutSeconds * 1000;
        const result = await this._viaClient(request, client, abort.signal, timeoutSeconds);
        const remainingMs = deadline - Date.now();
        if (result.byUser || result.timedOut || remainingMs <= 0 || !this._bridge.connected) {
          // The extension normally restores the previous window state on dismissal.
          if (wire.hideAfter && wire.showSession && this._bridge.connected)
            await this._bridge.setVisible(wire.showSession, false).catch(() => {});
          return remainingMs <= 0 && !result.timedOut
            ? { answer: 'deny', reason: 'the approval prompt expired', timedOut: true } : result;
        }
        const browser = await this._viaExtension(approvalId, wire, remainingMs);
        if (result.note && browser.byUser)
          browser.note = [result.note, browser.note].filter(Boolean).join('\n');
        return browser;
      }
      // The same question on every surface the user may be at. The first answer from a person
      // counts; a surface that gives none (dismissed, timed out, failed) leaves the others open.
      const surfaces: Promise<ApprovalResult>[] = [];
      if (this._bridge.connected)
        surfaces.push(this._viaExtension(approvalId, wire, timeoutSeconds * 1000));
      if (client)
        surfaces.push(this._viaClient(request, client, abort.signal, timeoutSeconds));
      return await firstAnswer(surfaces);
    } finally {
      abort.abort();
      // Closes the Chrome prompt if it is still open; it is gone already when it gave the answer.
      if (this._bridge.connected)
        void this._bridge.request('approval.cancel', { approvalId }).catch(() => {});
      this._waiting.delete(approvalId);
    }
  }

  private async _viaExtension(approvalId: string, request: Omit<ApprovalRequest, 'client'>, timeoutMs: number): Promise<ApprovalResult> {
    const timeoutSeconds = Math.ceil(timeoutMs / 1000);
    try {
      const result = await this._bridge.request('approval.request', { approvalId, ...request, timeoutSeconds }, timeoutMs);
      const note = typeof result?.note === 'string' && result.note ? result.note : undefined;
      if (result?.decision === 'once' || (result?.decision === 'session' && request.allowSession))
        return { answer: result.decision, note, byUser: true };
      return { answer: 'deny', reason: 'the user denied it', note, byUser: true };
    } catch (error: any) {
      if (error instanceof BridgeTimeoutError)
        return { answer: 'deny', reason: `nobody answered the approval prompt within ${timeoutSeconds}s`, timedOut: true };
      return { answer: 'deny', reason: error.message };
    }
  }

  private async _viaClient(request: ApprovalRequest, client: ClientPrompt, signal: AbortSignal, timeoutSeconds: number): Promise<ApprovalResult> {
    try {
      const reply = await client(formFor(request), { signal, timeoutMs: timeoutSeconds * 1000 });
      // A handoff is not a decision. Keep its optional note for the final answer.
      if (client.onePrompt && request.kind === 'review' && reply.action === 'accept' && reply.content?.decision === 'review in Chrome') {
        const note = typeof reply.content.note === 'string' ? reply.content.note.trim().slice(0, 2000) : undefined;
        return { answer: 'deny', reason: 'requested review in Chrome', note };
      }
      const answer = answerFrom(request, reply);
      return answer ?? { answer: 'deny', reason: 'the form in the client was closed without an answer' };
    } catch (error: any) {
      if (/timed out|timeout/i.test(String(error?.message)))
        return { answer: 'deny', reason: `nobody answered the approval prompt within ${timeoutSeconds}s`, timedOut: true };
      return { answer: 'deny', reason: 'the client could not show the form' };
    }
  }
}

// Resolves with the first result a person gave. When no surface got one, a timeout is reported
// in preference to a surface that merely failed.
// The question is whether the client may use this site at all, not one action on a page.
function siteAccess(request: ApprovalRequest): boolean {
  return request.kind !== 'review' && request.allowSession;
}

async function firstAnswer(surfaces: Promise<ApprovalResult>[]): Promise<ApprovalResult> {
  return await new Promise(resolve => {
    const unanswered: ApprovalResult[] = [];
    for (const surface of surfaces) {
      void surface.then(result => {
        if (result.byUser)
          return resolve(result);
        unanswered.push(result);
        if (unanswered.length === surfaces.length)
          resolve(unanswered.find(other => other.timedOut) ?? unanswered[0]);
      });
    }
  });
}
