/**
 * localbrowser addition. Not part of upstream.
 *
 * Shows the approval prompt of the gateway in a small window and gives the answer back.
 * Closing the window without an answer is a denial. Each prompt also raises a system
 * notification, because the user may be in another app or on another desktop.
 */

// What the gateway read from the page for this prompt. See gateway/src/action.ts.
export type Evidence = {
  formWarning?: boolean;
  stakes?: 'serious' | 'unclear';
  plan?: { number: number, total: number, goal: string, upcoming: string[] };
  facts?: {
    verb: string;
    kinds: string[];
    label: string;
    form?: { method: string, action: string, fields: { name: string, type: string, value: string }[], hidden: number, more: number };
    input?: string;
  };
  reasons: string[];
  // The client's own description of the element: unverified.
  claim?: string;
  screenshot?: Picture & { box?: Box };
  // The changed and added fields that fit in one picture, out of how many.
  closeUp?: Picture & { boxes: Box[], of: number };
  // Recorded by the gateway: the page against the page before the first action. See gateway/src/changes.ts.
  trail?: {
    changes?: { changes: Change[], unchanged: number, incomplete: boolean };
    before?: Picture;
    steps: { n: number, what: string, outcome: 'ran' | 'failed' | 'refused', changes: Change[], picture?: Picture }[];
    earlierSteps: number;
  };
  // Another model's reading of it: advice.
  analysis?: { model: string, verdict?: 'matches' | 'differs' | 'unclear', notes?: string[], unavailable?: string };
};

export type Box = { x: number, y: number, width: number, height: number };
export type Picture = { data: string, width: number, height: number };
export type Change = { field: string, kind: 'changed' | 'added' | 'removed', before?: string, after?: string };

export type ApprovalDetails = {
  approvalId: string;
  showSession?: string;
  sessionName: string;
  role: string;
  tool: string;
  site: string;
  url: string;
  allowSession: boolean;
  timeoutSeconds: number;
  // 'review': the client describes a change and waits for the user to approve or reject it.
  kind: 'approval' | 'review';
  summary: string;
  // For a runbook: where its steps come from.
  source?: string;
  explain?: string;
  evidence?: Evidence;
};

export type ApprovalDecision = 'once' | 'session' | 'deny';

type PendingApproval = {
  details: ApprovalDetails;
  windowId: number | undefined;
  resolve: (answer: ApprovalAnswer) => void;
};

export type ApprovalAnswer = { decision: ApprovalDecision, note: string };

export class ApprovalPrompter {
  private _pending = new Map<string, PendingApproval>();

  constructor() {
    chrome.windows.onRemoved.addListener(windowId => {
      for (const [approvalId, pending] of this._pending) {
        if (pending.windowId === windowId)
          this.resolve(approvalId, 'deny');
      }
    });
    // Clicking the notification brings the prompt forward; it never answers it.
    chrome.notifications?.onClicked.addListener(approvalId => {
      const windowId = this._pending.get(approvalId)?.windowId;
      if (windowId !== undefined)
        void chrome.windows.update(windowId, { focused: true }).catch(() => {});
    });
  }

  // Keep the pending decision above its own session when the agent shows the page.
  // Never steal focus from a different session or refocus on a user's normal click.
  async focusFor(session: string): Promise<void> {
    const pending = [...this._pending.values()].reverse().find(item => item.details.showSession === session);
    if (pending?.windowId !== undefined)
      await chrome.windows.update(pending.windowId, { focused: true }).catch(() => {});
  }

  async request(details: ApprovalDetails): Promise<ApprovalAnswer> {
    const decision = new Promise<ApprovalAnswer>(resolve => {
      this._pending.set(details.approvalId, { details, windowId: undefined, resolve });
    });
    const url = chrome.runtime.getURL(`approve.html?id=${encodeURIComponent(details.approvalId)}`);
    // With a picture of the page the prompt needs room; without one it stays small.
    const size = details.evidence?.screenshot || details.evidence?.trail ? { width: 600, height: 860 } : details.evidence?.facts ? { width: 520, height: 640 } : { width: 460, height: details.kind === 'review' ? 520 : 420 };
    const window = await chrome.windows.create({ url, type: 'popup', ...size, focused: true }).catch(() => undefined);
    const pending = this._pending.get(details.approvalId);
    if (!window) {
      // Without a window nobody can answer.
      this.resolve(details.approvalId, 'deny');
    } else if (pending) {
      pending.windowId = window.id;
      this._notify(details);
      if (details.showSession)
        await this.focusFor(details.showSession);
    } else if (window.id !== undefined) {
      // The request was cancelled while the window opened.
      void chrome.windows.remove(window.id).catch(() => {});
    }
    return await decision;
  }

  details(approvalId: string): ApprovalDetails | undefined {
    return this._pending.get(approvalId)?.details;
  }

  resolve(approvalId: string, decision: ApprovalDecision, note = ''): void {
    const pending = this._pending.get(approvalId);
    if (!pending)
      return;
    this._pending.delete(approvalId);
    // A rule that asks every time cannot be answered for the session.
    pending.resolve({ decision: decision === 'session' && !pending.details.allowSession ? 'once' : decision, note: note.slice(0, 2000) });
    try {
      chrome.notifications?.clear(approvalId);
    } catch {
      // No notification was shown.
    }
    if (pending.windowId !== undefined)
      void chrome.windows.remove(pending.windowId).catch(() => {});
  }

  private _notify(details: ApprovalDetails): void {
    const facts = details.evidence?.facts;
    const what = facts ? `${facts.verb}${facts.label ? ` “${facts.label}”` : ''}` : details.tool === 'session_runbook' ? 'A runbook' : details.kind === 'review' ? 'a change' : details.tool;
    try {
      chrome.notifications?.create(details.approvalId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: details.tool === 'session_runbook' ? 'A runbook is waiting for your approval' : details.kind === 'review' ? 'A page is waiting for your sign-off' : 'A browser action needs your approval',
        message: `${what} on ${details.site}, in the session “${details.sessionName}”.`,
        requireInteraction: true,
        priority: 2,
      });
    } catch {
      // Notifications are a convenience: the prompt window is already open.
    }
  }

  denyAll(): void {
    for (const approvalId of [...this._pending.keys()])
      this.resolve(approvalId, 'deny');
  }
}
