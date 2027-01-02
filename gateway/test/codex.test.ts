// Start the actual stdio adapter with a disposable .env, gateway and browser stand-in.
// Neither a login shell's token nor a running localbrowser installation is needed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { Approvals } from '../src/approvals.ts';
import { createMcpHttpServer } from '../src/server.ts';

import type { ExtensionBridge } from '../src/bridge/extension.ts';
import type { ClientPrompt } from '../src/clientPrompt.ts';
import type { Toolbox } from '../src/tools.ts';

test('Codex stdio authenticates from the checkout and passes decisions, handoffs and notes both ways', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'localbrowser-stdio-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, 'gateway', 'scripts');
  mkdirSync(scripts, { recursive: true });
  const adapter = join(scripts, 'codex-stdio.mjs');
  for (const file of ['codex-stdio.mjs', 'stdio.mjs', 'playbook.ts'])
    copyFileSync(new URL(`../scripts/${file}`, import.meta.url), join(scripts, file));
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'), 'junction');

  const events: string[] = [];
  const approvals = new Approvals({
    connected: true,
    request: async (method: string) => {
      if (method === 'approval.request') {
        events.push('Chrome');
        return { decision: 'once', note: 'Browser note.' };
      }
    },
  } as ExtensionBridge, 5);
  const tokens = { caller: randomUUID(), agent: randomUUID() };
  const server = createMcpHttpServer({
    port: 0, tokens,
    toolbox: {
      list: () => [{ name: 'ask', inputSchema: { type: 'object', properties: {} } }],
      call: async (role: string, tool: string, _args: object, _meta: object, client?: ClientPrompt) => {
        assert.equal(role, 'caller');
        assert.equal(client?.onePrompt, true);
        const result = await approvals.ask({
          role, tool, sessionId: 's', sessionName: 'test', site: 'shop.example', url: 'https://shop.example/',
          allowSession: false, kind: 'review', client,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      },
    } as unknown as Toolbox,
    extension: { status: () => ({ connected: true, build: 'test' }), reload: async () => {} },
    policy: () => ({ rules: 1, loaded_at: 'now' }), log: () => {},
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  writeFileSync(join(root, '.env'), `CALLER_TOKEN="${tokens.caller}"\nMCP_PORT=${port}\n`, { mode: 0o600 });
  const client = new Client({ name: 'codex-test', version: '0' }, { capabilities: { elicitation: { form: {} } } });
  const transport = new StdioClientTransport({ command: process.execPath, args: [adapter], env: {}, stderr: 'pipe' });
  const errors: string[] = [];
  transport.stderr?.on('data', chunk => errors.push(chunk.toString()));
  t.after(async () => { await client.close(); });
  let decision = 'approve';
  const note = 'Please check the version.\nThen report back ✓';
  client.setRequestHandler(ElicitRequestSchema, async request => {
    events.push('Codex');
    assert.match(JSON.stringify(request.params), /review in Chrome/);
    return { action: 'accept', content: { decision, note } };
  });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools[0].name, 'ask');
  for (decision of ['approve', 'reject', 'review in Chrome']) {
    events.length = 0;
    const result = await client.callTool({ name: 'ask', arguments: {} });
    assert.ok(!result.isError);
    const reply = JSON.parse((result.content as { text: string }[])[0].text);
    const browser = decision === 'review in Chrome';
    assert.deepEqual(events, browser ? ['Codex', 'Chrome'] : ['Codex']);
    assert.equal(reply.answer, decision === 'reject' ? 'deny' : 'once');
    assert.equal(reply.byUser, true);
    assert.equal(reply.note, browser ? note + '\nBrowser note.' : note);
    assert.deepEqual(approvals.list(), []);
  }
  // A restarted gateway has forgotten the HTTP session. The proxy must
  // fail closed instead of reconnecting and replaying the attempted write.
  let writes = 0;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (req.method === 'POST')
      ++writes;
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"unknown session"}');
  });
  await assert.rejects(client.callTool({ name: 'ask', arguments: {} }), /closed|disconnected/i);
  assert.equal(writes, 1);
  assert.ok(!errors.join('').includes(tokens.caller));
  assert.ok(!errors.join('').includes(note));
});
