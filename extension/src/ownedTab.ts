/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */


import type { ClientSession } from './clientSession';

const NON_DEBUGGABLE_SCHEMES = ['chrome:', 'edge:', 'devtools:'];
// Retry at once across redirects, and then slowly for as long as a sign-in can take. Chrome drops the debugger when
// another extension shows a frame on the page, such as a password manager, and refuses it until that frame is gone.
const RECOVERY_DELAYS_MS = [150, 350, 750];
const SLOW_RETRY_MS = 2000;
const RECOVERY_LIMIT_MS = 10 * 60_000;
// Each of these shows the user that the debugger came and went.
const MAX_DROPS = 10;
const STABLE_MS = 3000;
const SETUP_MS = 1000;

export function isDebuggableUrl(url: string | undefined): boolean {
  return !NON_DEBUGGABLE_SCHEMES.some(scheme => url?.startsWith(scheme));
}

export class OwnedTab {
  readonly tabId: number;
  readonly session: ClientSession;
  private _announced: boolean;
  private _attached = false;
  private _disposed = false;
  private _attempt = 0;
  private _drops = 0;
  private _lostAt = 0;
  private _attachedAt = 0;
  private _retry?: ReturnType<typeof setTimeout>;
  private _generation = 0;
  private _cancelled = false;
  // Chrome's own pages refuse the debugger. The tab is announced again when it leaves one.
  private _onChromePage = false;

  constructor(tab: chrome.tabs.Tab, session: ClientSession, announce: boolean) {
    this.tabId = tab.id!;
    this.session = session;
    this._announced = !announce;
  }

  async attach(requiredVersion: string): Promise<void> {
    await chrome.debugger.attach({ tabId: this.tabId }, requiredVersion);
    if (this._disposed || this._cancelled) {
      await this._detachDebugger();
      throw new Error(`Tab ${this.tabId} is not owned by this client`);
    }
    this._attachedAt = Date.now();
    this._setAttached(true);
  }

  async sendCommand(cdpSessionId: string | undefined, method: string, params?: { [key: string]: unknown }): Promise<unknown> {
    const target = cdpSessionId ? { tabId: this.tabId, sessionId: cdpSessionId } : { tabId: this.tabId };
    return await chrome.debugger.sendCommand(target, method, params);
  }

  async dispose(): Promise<void> {
    this._disposed = true;
    this._cancelRetry();
    if (!this._attached)
      return;
    this._setAttached(false);
    await this._detachDebugger();
  }

  didNavigate(tab: chrome.tabs.Tab): void {
    // Chrome resets the badge of a tab on navigation.
    if (this._attached)
      showBadge(this.tabId, true);
    this.announce(tab);
  }

  didReceiveDebuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    if (this._attached)
      this.session.cdpEvent(source, method, params);
  }

  didDetachDebugger(reason: string): void {
    if (this._attached && Date.now() - this._attachedAt >= STABLE_MS)
      this._attempt = this._drops = 0;
    if (!this._drops++)
      this._lostAt = Date.now();
    this._setAttached(false);
    this._cancelRetry();
    this.session.tabDetached(this.tabId);
    // A frame can disappear while its tab stays open. Never reconnect a
    // debugger the user cancelled. Moving the tab out and back grants it anew.
    if (reason !== 'target_closed') {
      this._cancelled = true;
      return;
    }
    this._retryLater();
  }

  // The tab is open and still the client's, and Chrome will be asked again to connect it.
  get reconnecting(): boolean {
    // The client gets the page a moment after the debugger attaches.
    if (this._attached)
      return this._drops > 0 && Date.now() - this._attachedAt < SETUP_MS;
    return !this._disposed && !this._cancelled && !this._onChromePage
      && this._drops > 0 && this._drops <= MAX_DROPS && Date.now() - this._lostAt <= RECOVERY_LIMIT_MS;
  }

  // Chrome's Cancel ends debugging for the whole extension but names only the attached tabs, so a lost one is told here.
  cancelRecovery(): void {
    if (this._attached || !this._drops)
      return;
    this._cancelled = true;
    this._cancelRetry();
  }

  private _cancelRetry(): void {
    ++this._generation;
    clearTimeout(this._retry);
    this._retry = undefined;
  }

  private _retryLater(): void {
    if (this._retry !== undefined || !this.reconnecting)
      return;
    const generation = this._generation;
    this._retry = setTimeout(async () => {
      this._retry = undefined;
      const tab = await chrome.tabs.get(this.tabId).catch(() => undefined);
      if (tab && generation === this._generation)
        this.announce(tab);
    }, RECOVERY_DELAYS_MS[this._attempt++] ?? SLOW_RETRY_MS);
  }

  attachFailed(): void {
    if (this._disposed || this._cancelled || this._attached)
      return;
    this._announced = false;
    // Retry only during recovery of a previously attached tab.
    if (this._attempt)
      this._retryLater();
  }

  // The debugger is attached to each tab that is announced to the client.
  announce(tab: chrome.tabs.Tab): void {
    this._onChromePage = !isDebuggableUrl(tab.url);
    if (this._disposed || this._cancelled || this._announced || this._onChromePage)
      return;
    this._cancelRetry();
    this._announced = true;
    this.session.tabClaimed(tab);
  }

  private _setAttached(attached: boolean): void {
    this._attached = attached;
    // A detached tab is announced again when the client can attach to it.
    if (!attached)
      this._announced = false;
    showBadge(this.tabId, attached);
  }

  private async _detachDebugger(): Promise<void> {
    await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
  }
}

// A new service worker has no clients, so the debuggers that the previous one left attached have no owner.
export async function detachDebuggersOfPreviousServiceWorker(): Promise<void> {
  const targets = await chrome.debugger.getTargets();
  await Promise.all(targets.map(async ({ tabId, attached }) => {
    if (tabId === undefined || !attached)
      return;
    // The detach fails for the debugger of another tool, which stays attached.
    await chrome.debugger.detach({ tabId }).then(() => showBadge(tabId, false), () => {});
  }));
}

function showBadge(tabId: number, attached: boolean): void {
  const updates = attached ? [
    chrome.action.setBadgeText({ tabId, text: '✓' }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#4CAF50' }),
    chrome.action.setTitle({ tabId, title: 'Connected to Playwright client' }),
  ] : [
    chrome.action.setBadgeText({ tabId, text: '' }),
    chrome.action.setTitle({ tabId, title: '' }),
  ];
  // The tab can be closed already.
  void Promise.all(updates).catch(() => {});
}
