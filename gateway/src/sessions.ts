// Browser sessions. One session is one tab group in the host browser, one Playwright
// BrowserContext over the extension bridge, and one Playwright MCP backend bound to it.

import { randomBytes } from 'node:crypto';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { chromium } from 'playwright';

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { ExtensionBridge } from './bridge/extension.ts';

export type Session = {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number;
  // Sites the user allowed for the rest of this session.
  approvedSites: Set<string>;
  // The OpenCode session that may use this browser session, when a task owns it.
  agentSessionId?: string;
  bridgeId: string;
  browser: Browser;
  context: BrowserContext;
  client: Client;
  currentPage: Page | undefined;
};

export type SessionInfo = {
  session: string;
  name: string;
  tabs: { url: string, title: string, current: boolean }[];
  // A tab is open, but Chrome has disconnected it for now.
  reconnecting?: true;
  idle_seconds: number;
  owned_by_task: boolean;
};

// Match Playwright MCP: a background page does not steal selection. On
// close, pick the next tab, or the previous one if the last tab closed.
export function trackPages(session: Pick<Session, 'context' | 'currentPage'>): void {
  const pages: Page[] = [];
  const added = (page: Page) => {
    pages.push(page);
    session.currentPage ??= page;
    page.once('close', () => {
      const index = pages.indexOf(page);
      pages.splice(index, 1);
      if (session.currentPage === page)
        session.currentPage = pages[Math.min(index, pages.length - 1)];
    });
  };
  session.context.pages().forEach(added);
  session.context.on('page', added);
}

const GROUP_COLORS = ['green', 'blue', 'purple', 'orange', 'pink', 'cyan', 'yellow', 'red'];

export class SessionRegistry {
  private _bridge: ExtensionBridge;
  private _log: (message: string) => void;
  private _sessions = new Map<string, Session>();
  private _idleTimer: NodeJS.Timeout | undefined;
  private _playwrightTools: Tool[] = [];

  constructor(bridge: ExtensionBridge, log: (message: string) => void) {
    this._bridge = bridge;
    this._log = log;
    bridge.on('sessionClosed', bridgeId => {
      const session = [...this._sessions.values()].find(session => session.bridgeId === bridgeId);
      if (session)
        void this._discard(session, 'the browser side closed it');
    });
  }

  // Reads the tool list of Playwright MCP once. This needs no browser.
  async init(): Promise<void> {
    const server = await createConnection({}, async () => {
      throw new Error('No browser context');
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'localbrowser-schema', version: '0.1.0' });
    await client.connect(clientTransport);
    this._playwrightTools = (await client.listTools()).tools;
    await client.close();
  }

  get playwrightTools(): Tool[] {
    return this._playwrightTools;
  }

  startIdleSweep(idleMinutes: number): void {
    if (idleMinutes <= 0)
      return;
    this._idleTimer = setInterval(() => {
      const cutoff = Date.now() - idleMinutes * 60_000;
      for (const session of this._sessions.values()) {
        if (session.lastUsedAt < cutoff) {
          this._log(`sessions: ${session.id} idle for ${idleMinutes} min, detaching (tabs stay open)`);
          void this.close(session.id, { closeTabs: false });
        }
      }
    }, 60_000);
    this._idleTimer.unref();
  }

  async open(options: { name?: string, window?: 'hidden' | 'current' } = {}): Promise<Session> {
    const id = `s-${randomBytes(4).toString('hex')}`;
    const name = options.name?.trim().slice(0, 60) || id;
    const used = new Set([...this._sessions.values()].map(session => session.name));
    if (used.has(name))
      throw new Error(`A session named "${name}" is already open.`);
    const color = GROUP_COLORS[this._sessions.size % GROUP_COLORS.length];
    const bridgeSession = await this._bridge.openSession({ title: name, color, background: true, window: options.window });
    try {
      // noDefaults: do not apply Playwright's context defaults (viewport, downloads) to the user's browser.
      const browser = await chromium.connectOverCDP(bridgeSession.endpoint, { noDefaults: true } as any);
      const context = browser.contexts()[0];
      const session: Session = {
        id,
        name,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        approvedSites: new Set(),
        bridgeId: bridgeSession.id,
        browser,
        context,
        client: new Client({ name: 'localbrowser-gateway', version: '0.1.0' }),
        currentPage: context.pages()[0],
      };
      trackPages(session);
      const server = await createConnection({}, async () => context);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await session.client.connect(clientTransport);
      this._sessions.set(id, session);
      this._log(`sessions: opened ${id} "${name}"`);
      return session;
    } catch (error) {
      this._bridge.closeSession(bridgeSession.id);
      throw error;
    }
  }

  get(id: string): Session {
    const session = this._sessions.get(id);
    if (!session)
      throw new Error(`No open session "${id}". Call session_list to see the open sessions, or session_open to make one.`);
    return session;
  }

  byAgentSession(agentSessionId: string): Session | undefined {
    return [...this._sessions.values()].find(session => session.agentSessionId === agentSessionId);
  }

  async list(): Promise<SessionInfo[]> {
    return await Promise.all([...this._sessions.values()].map(async session => ({
      session: session.id,
      name: session.name,
      tabs: await Promise.all(session.context.pages().map(async page => ({
        url: page.url(),
        title: await page.title().catch(() => ''),
        current: page === session.currentPage,
      }))),
      ...await this.reconnecting(session) ? { reconnecting: true as const } : {},
      idle_seconds: Math.round((Date.now() - session.lastUsedAt) / 1000),
      owned_by_task: !!session.agentSessionId,
    })));
  }

  async reconnecting(session: Session): Promise<boolean> {
    return await this._bridge.reconnecting(session.bridgeId);
  }

  async close(id: string, options: { closeTabs: boolean }): Promise<void> {
    const session = this.get(id);
    if (options.closeTabs) {
      for (const page of session.context.pages())
        await page.close().catch(() => {});
    }
    await this._discard(session, 'closed by request');
  }

  async setVisible(id: string, visible: boolean): Promise<boolean> {
    return await this._bridge.setVisible(this.get(id).bridgeId, visible);
  }

  async closeAll(): Promise<void> {
    for (const session of [...this._sessions.values()])
      await this._discard(session, 'gateway is stopping');
  }

  // Follows a `browser_tabs` select so the policy looks at the same tab as Playwright MCP.
  noteTabSelected(session: Session, index: number): void {
    const page = session.context.pages()[index];
    if (page)
      session.currentPage = page;
  }

  private async _discard(session: Session, reason: string): Promise<void> {
    if (this._sessions.get(session.id) !== session)
      return;
    this._sessions.delete(session.id);
    this._log(`sessions: ${session.id} ended (${reason})`);
    await session.client.close().catch(() => {});
    await session.browser.close().catch(() => {});
    this._bridge.closeSession(session.bridgeId);
  }
}
