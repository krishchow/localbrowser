// The gateway side of the extension bridge.
//
// The forked extension (../../extension) keeps one control WebSocket to this process. For each
// browser session the gateway sends `session.open` over it, and the extension answers with a
// second WebSocket that speaks plain CDP for the tabs of that session (Playwright extension
// protocol version 3). Playwright cannot take an accepted socket as a transport, so the bridge
// also listens on a loopback port inside the container and pipes that socket to Playwright's.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';

export type BridgeOptions = {
  port: number;
  secret: string;
  extensionId: string;
  log?: (message: string) => void;
};

export type OpenSessionOptions = {
  title?: string;
  color?: string;
  background?: boolean;
  closeTabsOnDisconnect?: boolean;
  // 'hidden': a minimized window of its own. 'current': a tab group in the window the user works in.
  window?: 'hidden' | 'current';
};

export type BridgeSession = {
  id: string;
  // CDP endpoint for `chromium.connectOverCDP`, reachable only inside this process's host.
  endpoint: string;
};

type PendingRequest = {
  resolve: (result: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type Pipe = {
  ticket: string | undefined;
  key: string;
  extension?: WebSocket;
  playwright?: WebSocket;
  // Messages that came before the other side was there.
  toPlaywright: string[];
  toExtension: string[];
};

const HANDSHAKE_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 20_000;

export class ExtensionBridge extends EventEmitter<{
  connected: [];
  disconnected: [];
  sessionClosed: [id: string];
}> {
  private _options: BridgeOptions;
  private _log: (message: string) => void;
  private _publicServer: Server;
  private _internalServer: Server;
  private _wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
  private _control: WebSocket | undefined;
  private _extensionBuild = '';
  private _pending = new Map<number, PendingRequest>();
  private _lastRequestId = 0;
  private _pipes = new Map<string, Pipe>();
  private _internalPort = 0;

  constructor(options: BridgeOptions) {
    super();
    this._options = options;
    this._log = options.log ?? (() => {});
    this._publicServer = createServer((_, response) => response.writeHead(404).end());
    this._publicServer.on('upgrade', (request, socket, head) => this._onPublicUpgrade(request, socket, head));
    this._internalServer = createServer((_, response) => response.writeHead(404).end());
    this._internalServer.on('upgrade', (request, socket, head) => this._onInternalUpgrade(request, socket, head));
  }

  async start(): Promise<void> {
    await listen(this._publicServer, this._options.port, '0.0.0.0');
    await listen(this._internalServer, 0, '127.0.0.1');
    this._internalPort = (this._internalServer.address() as AddressInfo).port;
    this._log(`bridge: waiting for the extension on port ${this._options.port}`);
  }

  async stop(): Promise<void> {
    this._control?.close();
    for (const id of [...this._pipes.keys()])
      this.closeSession(id);
    await Promise.all([this._publicServer, this._internalServer].map(server => new Promise(resolve => server.close(resolve))));
  }

  get connected(): boolean {
    return !!this._control;
  }

  // Fingerprint of the extension build that is connected, from its dist/gateway.json.
  get extensionBuild(): string {
    return this._control ? this._extensionBuild : '';
  }

  async reloadExtension(): Promise<void> {
    await this.request('extension.reload');
  }

  // Resolves when the extension is connected and paired.
  async waitForExtension(timeoutMs: number): Promise<void> {
    if (this._control)
      return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('connected', onConnected);
        reject(new Error(`The browser extension did not connect within ${timeoutMs / 1000}s. Is Chrome running with the localbrowser bridge extension loaded?`));
      }, timeoutMs);
      const onConnected = () => {
        clearTimeout(timer);
        resolve();
      };
      this.once('connected', onConnected);
    });
  }

  async openSession(options: OpenSessionOptions = {}): Promise<BridgeSession> {
    if (!this._control)
      throw new Error('The browser extension is not connected.');
    const id = randomUUID();
    const pipe: Pipe = { ticket: randomBytes(24).toString('hex'), key: randomBytes(24).toString('hex'), toPlaywright: [], toExtension: [] };
    this._pipes.set(id, pipe);
    try {
      // The extension opens the session socket, claims the first tab, and only then answers.
      await this.request('session.open', { sessionId: id, ticket: pipe.ticket, ...options });
      if (!pipe.extension)
        throw new Error('The extension answered but did not open the session socket.');
    } catch (error) {
      this.closeSession(id);
      throw error;
    }
    return { id, endpoint: `ws://127.0.0.1:${this._internalPort}/pw/${id}?key=${pipe.key}` };
  }

  closeSession(id: string): void {
    const pipe = this._pipes.get(id);
    if (!pipe)
      return;
    this._pipes.delete(id);
    pipe.extension?.close(1000, 'Session closed');
    pipe.playwright?.close(1000, 'Session closed');
    this.emit('sessionClosed', id);
  }

  // True when the window was minimized before the call. An extension older than 0.8 does not say.
  async setVisible(id: string, visible: boolean): Promise<boolean> {
    const result = await this.request(visible ? 'session.show' : 'session.hide', { sessionId: id });
    return result?.wasMinimized === true;
  }

  // True while the extension still tries to get a tab of this session back.
  async reconnecting(id: string): Promise<boolean> {
    const result = await this.request('session.reconnecting', { sessionId: id }, 2000).catch(() => undefined);
    return result?.reconnecting === true;
  }

  // The Stop action from the gateway side: the extension detaches every session, the tabs stay.
  async stopAll(): Promise<void> {
    await this.request('sessions.stop');
  }

  async request(method: string, params: object = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
    const control = this._control;
    if (!control)
      throw new Error('The browser extension is not connected.');
    const id = ++this._lastRequestId;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new BridgeTimeoutError(`The browser extension did not answer "${method}" within ${timeoutMs / 1000}s.`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      control.send(JSON.stringify({ id, method, params }));
    });
  }

  private _onPublicUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // A web page can open a WebSocket to a loopback port, so only the extension's origin is accepted.
    if (request.headers.origin !== `chrome-extension://${this._options.extensionId}`) {
      this._log(`bridge: refused a connection from origin ${request.headers.origin ?? '(none)'}`);
      socket.destroy();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/ext/control') {
      this._wss.handleUpgrade(request, socket, head, ws => this._acceptControl(ws));
      return;
    }
    const match = url.pathname.match(/^\/ext\/session\/([A-Za-z0-9-]+)$/);
    const pipe = match && this._pipes.get(match[1]);
    const ticket = url.searchParams.get('ticket') ?? '';
    if (!match || !pipe || !pipe.ticket || pipe.extension || !safeEqual(ticket, pipe.ticket)) {
      socket.destroy();
      return;
    }
    // A ticket opens one socket.
    pipe.ticket = undefined;
    this._wss.handleUpgrade(request, socket, head, ws => this._attach(match[1], pipe, 'extension', ws));
  }

  private _onInternalUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const match = url.pathname.match(/^\/pw\/([A-Za-z0-9-]+)$/);
    const pipe = match && this._pipes.get(match[1]);
    if (!match || !pipe || pipe.playwright || !safeEqual(url.searchParams.get('key') ?? '', pipe.key)) {
      socket.destroy();
      return;
    }
    this._wss.handleUpgrade(request, socket, head, ws => this._attach(match[1], pipe, 'playwright', ws));
  }

  private _attach(id: string, pipe: Pipe, side: 'extension' | 'playwright', ws: WebSocket): void {
    pipe[side] = ws;
    const queue = side === 'extension' ? pipe.toExtension : pipe.toPlaywright;
    for (const message of queue.splice(0))
      ws.send(message);
    ws.on('message', data => {
      const message = data.toString();
      const other = side === 'extension' ? pipe.playwright : pipe.extension;
      if (other)
        other.send(message);
      else
        (side === 'extension' ? pipe.toPlaywright : pipe.toExtension).push(message);
    });
    ws.on('error', error => this._log(`bridge: ${side} socket error in session ${id}: ${error.message}`));
    ws.on('close', (code, reason) => {
      if (this._pipes.get(id) !== pipe)
        return;
      this._log(`bridge: session ${id} ended by ${side} (${code} ${reason.toString()})`);
      this.closeSession(id);
    });
  }

  private _acceptControl(ws: WebSocket): void {
    const nonce = randomBytes(32).toString('hex');
    let state: 'hello' | 'auth' | 'ready' = 'hello';
    let build = '';
    const timer = setTimeout(() => ws.close(1008, 'Pairing timeout'), HANDSHAKE_TIMEOUT_MS);
    ws.on('error', error => this._log(`bridge: control socket error: ${error.message}`));
    ws.on('message', data => {
      let message: any;
      try {
        message = JSON.parse(data.toString());
      } catch {
        ws.close(1003, 'Bad message');
        return;
      }
      if (state === 'hello') {
        if (message.type !== 'hello' || typeof message.nonce !== 'string') {
          ws.close(1008, 'Expected hello');
          return;
        }
        state = 'auth';
        build = typeof message.build === 'string' ? message.build.slice(0, 64) : '';
        ws.send(JSON.stringify({ type: 'challenge', proof: this._hmac(`gateway:${message.nonce}`), nonce }));
        return;
      }
      if (state === 'auth') {
        if (message.type !== 'auth' || typeof message.proof !== 'string' || !safeEqual(message.proof, this._hmac(`extension:${nonce}`))) {
          this._log('bridge: the extension failed the pairing check. Rebuild the extension after changing EXTENSION_SECRET.');
          ws.close(1008, 'Pairing failed');
          return;
        }
        clearTimeout(timer);
        state = 'ready';
        // A restarted service worker dials again; the newest paired socket wins.
        this._control?.close(1000, 'Replaced by a newer connection');
        this._control = ws;
        this._extensionBuild = build;
        this._log(`bridge: extension connected and paired (build ${build || 'unknown'})`);
        this.emit('connected');
        return;
      }
      if (message.type === 'ping')
        return;
      const pending = typeof message.id === 'number' ? this._pending.get(message.id) : undefined;
      if (!pending)
        return;
      this._pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error)
        pending.reject(new Error(String(message.error.message ?? 'Extension error')));
      else
        pending.resolve(message.result);
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (this._control !== ws)
        return;
      this._control = undefined;
      for (const [id, pending] of this._pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('The browser extension disconnected.'));
        this._pending.delete(id);
      }
      this._log('bridge: extension disconnected');
      this.emit('disconnected');
    });
  }

  private _hmac(text: string): string {
    return createHmac('sha256', this._options.secret).update(text).digest('hex');
  }
}

export class BridgeTimeoutError extends Error {}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
