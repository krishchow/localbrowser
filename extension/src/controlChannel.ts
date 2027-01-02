/**
 * localbrowser addition to the Playwright extension. Not part of upstream.
 *
 * Upstream expects each client to start the browser with the connect page URL. A client in a
 * container cannot do that, so this channel keeps one WebSocket to the localbrowser gateway on
 * a loopback port, and the gateway asks for new sessions over it. Each session then gets its
 * own CDP WebSocket, as in upstream.
 *
 * The gateway address and the pairing secret come from gateway.json, which the build writes
 * next to the manifest. The two sides prove that they have the secret before any request.
 */

import type { ApprovalPrompter, Box, Change, Evidence, Picture } from './approvalPrompter';
import type { ConnectionBroker } from './connectionBroker';
import type { SessionOptions } from './types';

type GatewayConfig = { url: string, secret: string, build: string };

type Request = { id: number, method: string, params?: any };

const ALARM_NAME = 'localbrowser-control';
const PING_INTERVAL_MS = 20_000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const TICKET_PATTERN = /^[A-Za-z0-9]{16,128}$/;

export class ControlChannel {
  private _broker: ConnectionBroker;
  private _approvals: ApprovalPrompter;
  private _config: Promise<GatewayConfig | undefined>;
  private _ws: WebSocket | undefined;
  private _pingTimer: ReturnType<typeof setInterval> | undefined;
  // Session id of the gateway to session id of the broker.
  private _sessionIds = new Map<string, number>();

  constructor(broker: ConnectionBroker, approvals: ApprovalPrompter) {
    this._broker = broker;
    this._approvals = approvals;
    this._config = loadConfig();
    // Chrome starts the service worker for these events, and the worker then dials the gateway.
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM_NAME)
        void this._ensureConnected();
    });
    chrome.runtime.onStartup.addListener(() => void this._ensureConnected());
    chrome.runtime.onInstalled.addListener(() => void this._ensureConnected());
    void chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
    void this._ensureConnected();
  }

  get connected(): boolean {
    return !!this._pingTimer;
  }

  // The Stop action: every session detaches and every open question is answered "deny".
  stopAll(): void {
    this._approvals.denyAll();
    this._broker.disconnectAll();
  }

  private async _ensureConnected(): Promise<void> {
    const config = await this._config;
    if (!config || this._ws)
      return;
    const ws = new WebSocket(`${config.url}/ext/control`);
    this._ws = ws;
    const nonce = randomHex(32);
    let authenticated = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', nonce, extensionVersion: chrome.runtime.getManifest().version, build: config.build }));
    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (this._ws !== ws)
        return;
      this._ws = undefined;
      clearInterval(this._pingTimer);
      this._pingTimer = undefined;
      // A gateway that restarts is back in seconds. Try twice soon; after that the alarm takes over.
      for (const delay of [1500, 5000])
        setTimeout(() => void this._ensureConnected(), delay);
    };
    ws.onmessage = event => {
      let message: any;
      try {
        message = JSON.parse(event.data);
      } catch {
        ws.close(1003, 'Bad message');
        return;
      }
      if (!authenticated) {
        void this._authenticate(ws, config, nonce, message).then(ok => {
          authenticated = ok;
          if (!ok) {
            ws.close(1008, 'Gateway failed the pairing check');
            return;
          }
          // WebSocket traffic keeps the service worker alive, so the gateway can reach it at any time.
          this._pingTimer = setInterval(() => ws.send(JSON.stringify({ type: 'ping' })), PING_INTERVAL_MS);
        });
        return;
      }
      if (typeof message.id === 'number' && typeof message.method === 'string')
        void this._handleRequest(ws, config, message);
    };
  }

  private async _authenticate(ws: WebSocket, config: GatewayConfig, nonce: string, message: any): Promise<boolean> {
    if (message.type !== 'challenge' || typeof message.proof !== 'string' || typeof message.nonce !== 'string')
      return false;
    if (message.proof !== await hmacHex(config.secret, `gateway:${nonce}`))
      return false;
    ws.send(JSON.stringify({ type: 'auth', proof: await hmacHex(config.secret, `extension:${message.nonce}`) }));
    return true;
  }

  private async _handleRequest(ws: WebSocket, config: GatewayConfig, request: Request): Promise<void> {
    try {
      const result = await this._dispatch(config, request.method, request.params ?? {});
      ws.send(JSON.stringify({ id: request.id, result: result ?? {} }));
    } catch (error: any) {
      ws.send(JSON.stringify({ id: request.id, error: { message: String(error?.message ?? error) } }));
    }
  }

  private async _dispatch(config: GatewayConfig, method: string, params: any): Promise<object | void> {
    switch (method) {
      case 'session.open': {
        if (!SESSION_ID_PATTERN.test(params.sessionId) || !TICKET_PATTERN.test(params.ticket))
          throw new Error('Invalid session id or ticket');
        const options: SessionOptions = {
          protocolVersion: 3,
          clientName: 'localbrowser',
          tabGroup: { title: typeof params.title === 'string' ? params.title : undefined, color: typeof params.color === 'string' ? params.color : undefined },
          background: params.background === true,
          closeTabsOnDisconnect: params.closeTabsOnDisconnect === true,
        };
        // The address is always the configured gateway. The gateway gives only the path of the session.
        const placement = params.window === 'current' ? 'current' : 'hidden';
        const brokerId = await this._broker.connectDirect(`${config.url}/ext/session/${params.sessionId}?ticket=${params.ticket}`, options, placement);
        this._sessionIds.set(params.sessionId, brokerId);
        return;
      }
      case 'session.show':
      case 'session.hide': {
        const brokerId = this._sessionIds.get(params.sessionId);
        if (brokerId === undefined)
          throw new Error('This session is not open in the browser');
        const wasMinimized = await this._broker.setSessionVisible(brokerId, method === 'session.show');
        if (method === 'session.show')
          await this._approvals.focusFor(params.sessionId);
        return { wasMinimized };
      }
      case 'session.reconnecting': {
        const brokerId = this._sessionIds.get(params.sessionId);
        return { reconnecting: brokerId !== undefined && this._broker.reconnecting(brokerId) };
      }
      case 'sessions.list':
        return { sessions: this._broker.status() };
      case 'sessions.stop':
        this.stopAll();
        return;
      case 'approval.request': {
        if (typeof params.approvalId !== 'string')
          throw new Error('Invalid approval request');
        // For a review, and for an action on a sensitive page, the user must see the page itself.
        const brokerId = typeof params.showSession === 'string' ? this._sessionIds.get(params.showSession) : undefined;
        // A boolean hideAfter means the gateway already raised the page for capture.
        const wasMinimized = brokerId !== undefined && typeof params.hideAfter !== 'boolean' && await this._broker.setSessionVisible(brokerId, true).catch(() => false);
        try {
          return await this._approvals.request({
            approvalId: params.approvalId,
            showSession: params.showSession,
            sessionName: String(params.sessionName ?? ''),
            role: String(params.role ?? ''),
            tool: String(params.tool ?? ''),
            site: String(params.site ?? ''),
            url: String(params.url ?? ''),
            allowSession: params.allowSession === true,
            timeoutSeconds: Number(params.timeoutSeconds) || 120,
            kind: params.kind === 'review' ? 'review' : 'approval',
            // A runbook has up to 20 steps, and the user must see each one they approve.
            summary: String(params.summary ?? '').slice(0, params.tool === 'session_runbook' ? 20_000 : 4000),
            source: String(params.source ?? '').slice(0, 500),
            explain: String(params.explain ?? '').slice(0, 300),
            evidence: evidenceOf(params.evidence),
          });
        } finally {
          // hideAfter: the gateway already brought the window forward, to take its picture.
          if (brokerId !== undefined && (wasMinimized || params.hideAfter === true))
            await this._broker.setSessionVisible(brokerId, false).catch(() => {});
        }
      }
      case 'extension.reload':
        // Loads the code that is on disk now. The answer goes out first; the sessions end with the worker.
        setTimeout(() => chrome.runtime.reload(), 200);
        return;
      case 'approval.cancel':
        this._approvals.resolve(String(params.approvalId), 'deny');
        return;
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }
}

async function loadConfig(): Promise<GatewayConfig | undefined> {
  try {
    const response = await fetch(chrome.runtime.getURL('gateway.json'));
    const config = await response.json();
    const url = new URL(config.url);
    // Same rule as the connect page of upstream: loopback only.
    if (url.protocol !== 'ws:' || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]'))
      throw new Error(`Gateway URL must be a loopback ws:// address, got ${config.url}`);
    if (typeof config.secret !== 'string' || config.secret.length < 32)
      throw new Error('Gateway secret is missing or too short');
    return { url: config.url.replace(/\/+$/, ''), secret: config.secret, build: typeof config.build === 'string' ? config.build : '' };
  } catch (error) {
    console.warn('localbrowser: control channel is off:', error);
    return undefined;
  }
}

function randomHex(bytes: number): string {
  const array = new Uint8Array(bytes);
  crypto.getRandomValues(array);
  return [...array].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret: string, text: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(text));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

const text = (value: unknown, length: number) => String(value ?? '').slice(0, length);
const list = (value: unknown): any[] => Array.isArray(value) ? value : [];

function pictureOf(raw: any): Picture | undefined {
  return raw && typeof raw.data === 'string' && raw.data.length < 8_000_000 && /^[A-Za-z0-9+/=]+$/.test(raw.data) && raw.width > 0 && raw.height > 0
    ? { data: raw.data, width: Number(raw.width), height: Number(raw.height) } : undefined;
}

const MAX_CHANGES = 1000;

function changesOf(raw: unknown): Change[] {
  return list(raw).slice(0, MAX_CHANGES).map(change => ({
    field: text(change?.field, 100),
    kind: change?.kind === 'added' || change?.kind === 'removed' ? change.kind : 'changed',
    before: change?.before === undefined ? undefined : text(change.before, 400),
    after: change?.after === undefined ? undefined : text(change.after, 400),
  }));
}

function trailOf(raw: any): Evidence['trail'] {
  if (!raw || typeof raw !== 'object')
    return undefined;
  return {
    changes: raw.changes && typeof raw.changes === 'object' ? {
      changes: changesOf(raw.changes.changes),
      unchanged: Number(raw.changes.unchanged) || 0,
      incomplete: raw.changes.incomplete === true || list(raw.changes.changes).length > MAX_CHANGES,
    } : undefined,
    before: pictureOf(raw.before),
    steps: list(raw.steps).slice(-40).map(step => ({
      n: Number(step?.n) || 0,
      what: text(step?.what, 300),
      outcome: step?.outcome === 'failed' || step?.outcome === 'refused' ? step.outcome : 'ran',
      changes: changesOf(step?.changes),
      picture: pictureOf(step?.picture),
    })),
    earlierSteps: Number(raw.earlierSteps) || 0,
  };
}

function analysisOf(raw: any): Evidence['analysis'] {
  if (!raw || typeof raw !== 'object')
    return undefined;
  const model = text(raw.model, 100);
  return ['matches', 'differs', 'unclear'].includes(raw.verdict)
    ? { model, verdict: raw.verdict, notes: list(raw.notes).slice(0, 5).map(note => text(note, 65536)) }
    : { model, unavailable: text(raw.unavailable, 300) || 'no usable answer' };
}

function boxOf(raw: any): Box | undefined {
  return raw && [raw.x, raw.y, raw.width, raw.height].every(value => Number.isFinite(value)) ? { x: raw.x, y: raw.y, width: raw.width, height: raw.height } : undefined;
}

// The gateway is the only sender and it is paired by secret; this only keeps a malformed or
// oversized message from breaking the prompt.
function evidenceOf(raw: any): Evidence | undefined {
  if (!raw || typeof raw !== 'object')
    return undefined;
  const facts = raw.facts && typeof raw.facts === 'object' ? {
    verb: text(raw.facts.verb, 80),
    kinds: Array.isArray(raw.facts.kinds) ? raw.facts.kinds.map((kind: unknown) => text(kind, 40)).slice(0, 10) : [],
    label: text(raw.facts.label, 200),
    form: raw.facts.form && typeof raw.facts.form === 'object' ? {
      method: text(raw.facts.form.method, 10),
      action: text(raw.facts.form.action, 500),
      fields: (Array.isArray(raw.facts.form.fields) ? raw.facts.form.fields : []).slice(0, 40).map((field: any) => ({ name: text(field?.name, 80), type: text(field?.type, 30), value: text(field?.value, 200) })),
      hidden: Number(raw.facts.form.hidden) || 0,
      more: Number(raw.facts.form.more) || 0,
    } : undefined,
    input: raw.facts.input === undefined ? undefined : text(raw.facts.input, 400),
  } : undefined;
  const picture = pictureOf(raw.screenshot);
  const screenshot = picture && { ...picture, box: boxOf(raw.screenshot.box) };
  const near = pictureOf(raw.closeUp);
  const boxes = near ? list(raw.closeUp.boxes).slice(0, 20).map(boxOf).filter(box => box !== undefined) : [];
  return {
    facts,
    formWarning: raw.formWarning === true,
    stakes: raw.reviewer?.stakes === 'serious' ? 'serious' : raw.reviewer?.stakes === 'unclear' || raw.stakesMissing === true ? 'unclear' : undefined,
    plan: raw.plan && Number.isInteger(raw.plan.number) && Number.isInteger(raw.plan.total) ? {
      number: raw.plan.number, total: raw.plan.total, goal: text(raw.plan.goal, 500),
      upcoming: list(raw.plan.upcoming).slice(0, 19).filter(line => typeof line === 'string'),
    } : undefined,
    reasons: (Array.isArray(raw.reasons) ? raw.reasons : []).slice(0, 10).map((reason: unknown) => text(reason, 65536 + 4096)),
    claim: raw.claim === undefined ? undefined : text(raw.claim, 1100),
    screenshot,
    closeUp: near && boxes.length ? { ...near, boxes, of: Number(raw.closeUp.of) || boxes.length } : undefined,
    trail: trailOf(raw.trail),
    analysis: analysisOf(raw.analysis),
  };
}
