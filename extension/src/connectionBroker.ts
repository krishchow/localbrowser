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
// Modified for localbrowser (control channel, approvals, hidden windows). See extension/README.md.


import { Channel } from './channel';
import { ClientSession } from './clientSession';
import { ProtocolV2Channel } from './protocolV2';

import type { ChromeListeners } from './chromeListeners';
import type { TabGroupManager } from './tabGroupManager';
import type { TabPicker } from './tabPicker';
import type { TabRegistry } from './tabRegistry';
import type { Selection, SessionOptions, SessionStatus } from './types';

const KEEPALIVE_INTERVAL_MS = 20_000;

export class ConnectionBroker {
  private _registry: TabRegistry;
  private _groups: TabGroupManager;
  private _picker: TabPicker;
  private _listeners: ChromeListeners;
  private _relayUrls = new Map<number, string>();
  private _sessions = new Map<number, ClientSession>();
  private _lastSessionId = 0;
  private _keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  constructor(registry: TabRegistry, groups: TabGroupManager, picker: TabPicker, listeners: ChromeListeners) {
    this._registry = registry;
    this._groups = groups;
    this._picker = picker;
    this._listeners = listeners;
    listeners.add(chrome.tabs.onRemoved, tabId => {
      const relayUrl = this._relayUrls.get(tabId);
      this._relayUrls.delete(tabId);
      this._didChangeActivity();
      if (relayUrl)
        void this._reject(relayUrl, 'User closed the connect page');
    });
  }

  // The relay waits for the extension, and a connection that closes at once tells it to stop.
  private async _reject(relayUrl: string, reason: string): Promise<void> {
    const channel = await Channel.open(relayUrl).catch(() => undefined);
    channel?.close(reason);
  }

  async request(connectTabId: number, relayUrl: string): Promise<void> {
    this._relayUrls.set(connectTabId, relayUrl);
    this._didChangeActivity();
    // Chrome can open the connect page inside the group of a client.
    await this._registry.reserve(connectTabId);
    await this._groups.ungroup(connectTabId);
  }

  async connect(connectTabId: number, options: SessionOptions, selection: Selection): Promise<void> {
    await this._connect(connectTabId, options, selection);
  }

  private async _connect(connectTabId: number, options: SessionOptions, selection: Selection): Promise<number> {
    const relayUrl = this._relayUrls.get(connectTabId);
    if (!relayUrl)
      throw new Error('Pending client connection closed');
    this._relayUrls.delete(connectTabId);
    this._registry.unreserve(connectTabId);

    const channel = await Channel.open(relayUrl).catch(error => {
      this._didChangeActivity();
      throw error;
    });
    // A version 3 client speaks CDP. For a version 2 client, a layer changes its chrome.* protocol into CDP.
    const session = new ClientSession(options.protocolVersion === 2 ? new ProtocolV2Channel(channel) : channel, this._registry, options);
    const sessionId = ++this._lastSessionId;
    this._sessions.set(sessionId, session);
    this._didChangeActivity();
    session.onClose = () => {
      this._sessions.delete(sessionId);
      this._didChangeActivity();
      const tabIds = session.closesTabs ? this._registry.tabIdsOf(session) : [];
      void this._registry.releaseAll(session);
      void this._groups.orphan(session);
      for (const tabId of tabIds)
        void chrome.tabs.remove(tabId).catch(() => {});
    };

    try {
      this._groups.register(session);
      const tabs = await this._picker.apply(selection, session, connectTabId);
      // The client can disconnect before it gets its tabs. The close handler then found no tabs to release.
      if (channel.closed) {
        await this._registry.releaseAll(session);
        throw new Error('Client disconnected');
      }
      session.didInitialize();
      // A connection that fails leaves the tabs that the user picked.
      session.closesTabs = options.closeTabsOnDisconnect;
      await this._show(tabs, connectTabId, options.background);
    } catch (error: any) {
      session.close(error.message);
      throw error;
    }
    return sessionId;
  }

  // localbrowser: connects a client that asked over the control channel. There is no connect page,
  // so the first tab of the client is a new blank tab: in a minimized window of its own ('hidden'),
  // or in the window that the user works in ('current'). Gives the id of the new session.
  async connectDirect(relayUrl: string, options: SessionOptions, placement: 'hidden' | 'current'): Promise<number> {
    let tabId: number;
    let hiddenWindowId: number | undefined;
    if (placement === 'hidden') {
      const window = await chrome.windows.create({ url: 'about:blank', focused: false, state: 'minimized' });
      tabId = window!.tabs![0].id!;
      hiddenWindowId = window!.id;
    } else {
      tabId = (await chrome.tabs.create({ url: 'about:blank', active: !options.background })).id!;
    }
    this._relayUrls.set(tabId, relayUrl);
    this._didChangeActivity();
    try {
      const sessionId = await this._connect(tabId, options, { tabIds: [tabId] });
      // Chrome can leave a new window in the normal state, or restore it when the tab joins its group.
      if (hiddenWindowId !== undefined)
        await chrome.windows.update(hiddenWindowId, { state: 'minimized' }).catch(() => {});
      return sessionId;
    } catch (error) {
      this._relayUrls.delete(tabId);
      this._didChangeActivity();
      await chrome.tabs.remove(tabId).catch(() => {});
      throw error;
    }
  }

  // localbrowser: brings the window of a session to the front, or minimizes it again.
  // Gives true if the window was minimized before the call.
  async setSessionVisible(sessionId: number, visible: boolean): Promise<boolean> {
    const session = this._sessions.get(sessionId);
    if (!session)
      throw new Error('This session is not open in the browser');
    const [tabId] = this._registry.tabIdsOf(session);
    if (tabId === undefined)
      throw new Error('This session has no tabs');
    const tab = await chrome.tabs.get(tabId);
    const wasMinimized = (await chrome.windows.get(tab.windowId)).state === 'minimized';
    if (visible) {
      await chrome.windows.update(tab.windowId, { state: 'normal', focused: true });
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      return wasMinimized;
    }
    // Never minimize a window that also has tabs of the user.
    const owned = new Set(this._registry.tabIdsOf(session));
    const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
    if (windowTabs.some(windowTab => !owned.has(windowTab.id!)))
      throw new Error('This session shares its window with other tabs, so the window stays where it is');
    await chrome.windows.update(tab.windowId, { state: 'minimized' });
    return wasMinimized;
  }

  // localbrowser: the Stop action. The tabs stay, as with Disconnect on the manage page.
  disconnectAll(): void {
    for (const sessionId of [...this._sessions.keys()])
      this.disconnect(sessionId);
  }

  disconnect(sessionId: number): void {
    const session = this._sessions.get(sessionId);
    if (!session)
      return;
    // The user ends the session, so the tabs stay.
    session.closesTabs = false;
    session.close('User disconnected');
  }

  status(): SessionStatus[] {
    return [...this._sessions].map(([id, session]) => ({
      id,
      clientName: session.options.clientName,
      tabIds: this._registry.tabIdsOf(session),
    }));
  }

  // Whether a tab of the session is open but disconnected for now.
  reconnecting(id: number): boolean {
    const session = this._sessions.get(id);
    return !!session && this._registry.tabIdsOf(session).some(tabId => this._registry.ownedTab(tabId)?.reconnecting);
  }

  private _didChangeActivity(): void {
    this._listeners.setEnabled(this._sessions.size > 0 || this._relayUrls.size > 0);
    // Chrome stops an idle service worker, and the sessions with it. A call of an extension API resets the idle timer.
    if (this._sessions.size && !this._keepaliveTimer) {
      this._keepaliveTimer = setInterval(() => void chrome.runtime.getPlatformInfo(), KEEPALIVE_INTERVAL_MS);
    } else if (!this._sessions.size) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = undefined;
    }
  }

  private async _show(tabs: chrome.tabs.Tab[], connectTabId: number, background: boolean): Promise<void> {
    const [firstTab] = tabs;
    if (firstTab && !background) {
      await Promise.all([
        chrome.tabs.update(firstTab.id!, { active: true }),
        chrome.windows.update(firstTab.windowId, { focused: true }),
      ]).catch(() => {});
    }
    if (!tabs.some(tab => tab.id === connectTabId))
      await chrome.tabs.remove(connectTabId).catch(() => {});
  }
}
