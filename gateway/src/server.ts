// The MCP endpoint: Streamable HTTP at /mcp, one bearer token per role.
// A client that initializes gets a session, so a waiting tool call can put a form to it (MCP
// elicitation). A request without a session is answered statelessly by a short-lived server.

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ElicitResultSchema, ListToolsRequestSchema, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { PLAYBOOK_META } from './playbook.ts';

import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { ClientPrompt } from './clientPrompt.ts';
import type { Role } from './policy.ts';
import type { Toolbox } from './tools.ts';

export type McpServerOptions = {
  port: number;
  tokens: Record<Role, string>;
  // The stdio adapter's own. Without it nothing a client says about a playbook counts.
  brokerToken?: string;
  toolbox: Toolbox;
  extension: { status: () => { connected: boolean, build: string }, reload: () => Promise<void> };
  policy: () => { rules: number, loaded_at: string, problem?: string };
  log: (message: string) => void;
};

const INSTRUCTIONS = [
  'Browser sessions in the user\'s real, signed-in Chrome on their own machine.',
  'Call session_open first, then pass its session id to the browser_* tools. Take a browser_snapshot to get element refs before clicking or typing.',
  'The user approves sites and sensitive actions on their machine, so a call can wait up to two minutes and can come back refused. A refusal is the user\'s decision: report it, do not retry or route around it.',
  'A site that blocks automated access stays blocked; say so instead of trying another way in.',
].join(' ');

export function roleForToken(tokens: Record<Role, string>, header: string | undefined): Role | undefined {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  if (!match)
    return undefined;
  const given = Buffer.from(match[1].trim());
  for (const role of ['caller', 'agent'] as const) {
    const expected = Buffer.from(tokens[role]);
    if (given.length === expected.length && timingSafeEqual(given, expected))
      return role;
  }
  return undefined;
}

function fromBroker(expected: string | undefined, header: string | string[] | undefined): boolean {
  const given = Buffer.from([header].flat()[0] ?? '');
  const wanted = Buffer.from(expected ?? '');
  return wanted.length > 0 && given.length === wanted.length && timingSafeEqual(given, wanted);
}

export function createMcpHttpServer(options: McpServerOptions): HttpServer {
  return createServer((request, response) => {
    handle(options, request, response).catch(error => {
      options.log(`mcp: request failed: ${error.stack ?? error}`);
      if (!response.headersSent)
        response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
    });
  });
}

// No token is needed to read this, so it does not repeat what is wrong in the file.
const health = ({ rules, loaded_at, problem }: { rules: number, loaded_at: string, problem?: string }) => ({ rules, loaded_at, last_change_applied: !problem });

async function handle(options: McpServerOptions, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (path === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, extension: options.extension.status(), policy: health(options.policy()) }));
    return;
  }
  // For scripts/extension.sh: makes the browser load the extension build that is on disk.
  if (path === '/admin/extension/reload') {
    if (request.method !== 'POST' || roleForToken(options.tokens, request.headers.authorization) !== 'caller') {
      response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"POST with the caller token"}');
      return;
    }
    try {
      await options.extension.reload();
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    } catch (error: any) {
      response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (path !== '/mcp') {
    response.writeHead(404).end();
    return;
  }
  const role = roleForToken(options.tokens, request.headers.authorization);
  if (!role) {
    response.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
    response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing or wrong bearer token' }, id: null }));
    return;
  }
  // A client that initializes gets a session: only then can a tool call put a form to it while
  // the call is still waiting. Anything else is answered statelessly, as before.
  const sessionId = [request.headers['mcp-session-id']].flat()[0];
  if (sessionId) {
    const connection = connections.get(sessionId);
    if (!connection || connection.role !== role) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Unknown session: initialize again' }, id: null }));
      return;
    }
    connection.lastUsed = Date.now();
    await connection.transport.handleRequest(request, response);
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Initialize with POST first' }, id: null }));
    return;
  }
  const body = await readJson(request);
  if (body === undefined) {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'The body is not JSON, or is too large' }, id: null }));
    return;
  }

  if (isInitializeRequest(body)) {
    sweep();
    const server = newServer(options, role, true);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => void connections.set(id, { server, transport, role, lastUsed: Date.now() }),
      onsessionclosed: id => void connections.delete(id),
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
    return;
  }

  const server = newServer(options, role, false);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

type Connection = { server: Server, transport: StreamableHTTPServerTransport, role: Role, lastUsed: number };
const connections = new Map<string, Connection>();
const IDLE_MS = 6 * 60 * 60_000;
const MAX_CONNECTIONS = 200;

// Drops sessions nobody has used for hours, and the oldest ones beyond the cap.
function sweep(): void {
  const byAge = [...connections.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  const cutoff = Date.now() - IDLE_MS;
  byAge.forEach(([id, connection], index) => {
    if (connection.lastUsed < cutoff || byAge.length - index > MAX_CONNECTIONS) {
      connections.delete(id);
      void connection.transport.close().catch(() => {});
      void connection.server.close().catch(() => {});
    }
  });
}

function newServer(options: McpServerOptions, role: Role, stateful: boolean): Server {
  const server = new Server({ name: 'localbrowser', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: options.toolbox.list(role) }));
  server.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
    // Checked on each request, not once per connection: a session id alone must not carry it.
    const meta = { ...call.params._meta };
    if (!fromBroker(options.brokerToken, extra.requestInfo?.headers['x-localbrowser-broker']))
      delete meta[PLAYBOOK_META];
    // A form can only travel back on a session's stream, and only to a client that shows forms.
    const elicitation = stateful ? server.getClientCapabilities()?.elicitation : undefined;
    const forms = !!elicitation && (Object.keys(elicitation).length === 0 || 'form' in elicitation);
    const client: ClientPrompt | undefined = forms
      ? async (form, { signal, timeoutMs }) => await extra.sendRequest({ method: 'elicitation/create', params: form }, ElicitResultSchema, { signal, timeout: timeoutMs })
      : undefined;
    if (client && server.getClientCapabilities()?.experimental?.['localbrowser/onePrompt'])
      client.onePrompt = true;
    return await options.toolbox.call(role, call.params.name, call.params.arguments ?? {}, meta, client);
  });
  return server;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024)
      return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}
