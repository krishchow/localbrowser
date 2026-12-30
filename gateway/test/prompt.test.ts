// Prompts in the caller's own client (MCP elicitation), next to the prompt in Chrome.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { Approvals } from '../src/approvals.ts';
import { BridgeTimeoutError } from '../src/bridge/extension.ts';
import { answerFrom, formFor } from '../src/clientPrompt.ts';
import { createMcpHttpServer } from '../src/server.ts';

import type { ApprovalRequest } from '../src/approvals.ts';
import type { ClientAnswer, ClientPrompt } from '../src/clientPrompt.ts';

const REVIEW: ApprovalRequest = {
  sessionId: 's-1', sessionName: 'shop', role: 'caller', tool: 'browser_click', site: 'shop.example', url: 'https://shop.example/cart',
  allowSession: false, kind: 'review', showSession: 'b-1',
  evidence: {
    facts: { verb: 'Click', kinds: ['submit'], label: 'Place order', form: { method: 'post', action: 'https://shop.example/order', fields: [{ name: 'qty', type: 'text', value: '2' }, { name: 'pw', type: 'password', value: 'not shown (8 characters)' }], hidden: 1, more: 0 } },
    reasons: ['It submits a form to shop.example/order.'],
    claim: 'the Continue button',
  },
};
const APPROVAL: ApprovalRequest = { sessionId: 's-1', sessionName: 'shop', role: 'caller', tool: 'browser_navigate', site: 'news.example', url: 'https://news.example/', allowSession: true };

test('the form says what the Chrome prompt says, without the picture', () => {
  const form = formFor(REVIEW);
  assert.match(form.message, /This client is about to Click “Place order” in the session “shop” on shop\.example/);
  assert.match(form.message, /Why you are asked:\n- It submits a form to shop\.example\/order\./);
  assert.match(form.message, /- Sends to: https:\/\/shop\.example\/order \(POST\)\n- qty: 2\n- pw: not shown \(8 characters\)\n- and 1 field not listed/);
  assert.match(form.message, /How the client describes the target \(not checked\): the Continue button/);
  assert.match(form.message, /outlined, is in the prompt window in Chrome/);
  assert.deepEqual((form.requestedSchema.properties.decision as any).enum, ['approve', 'reject']);
  assert.ok(form.requestedSchema.properties.note);
  assert.deepEqual((formFor(APPROVAL).requestedSchema.properties.decision as any).enum, ['allow once', 'allow for this session', 'deny']);
  assert.deepEqual((formFor({ ...APPROVAL, allowSession: false }).requestedSchema.properties.decision as any).enum, ['allow once', 'deny']);
});

test('only a clear answer from the form counts', () => {
  assert.deepEqual(answerFrom(REVIEW, { action: 'accept', content: { decision: 'approve', note: ' ok ' } }), { answer: 'once', note: 'ok', byUser: true });
  assert.equal(answerFrom(REVIEW, { action: 'accept', content: { decision: 'reject' } })!.answer, 'deny');
  assert.equal(answerFrom(REVIEW, { action: 'decline' })!.byUser, true);
  assert.equal(answerFrom(APPROVAL, { action: 'accept', content: { decision: 'allow for this session' } })!.answer, 'session');
  // A session grant where none is offered, a dismissed form, a wrong or missing value: no answer.
  for (const reply of [
    { action: 'accept', content: { decision: 'allow for this session' } },
    { action: 'accept', content: { decision: 'approve' } },
    { action: 'accept', content: { decision: true } },
    { action: 'accept' },
    { action: 'cancel' },
  ] as ClientAnswer[])
    assert.equal(answerFrom({ ...APPROVAL, allowSession: false }, reply), undefined, JSON.stringify(reply));
});

// A stand-in for the extension: each prompt waits until the test answers it.
function fakeBridge(connected = true) {
  const open = new Map<string, { resolve: (value: any) => void, reject: (error: Error) => void, params: any }>();
  const cancelled: string[] = [];
  return {
    open,
    cancelled,
    bridge: {
      connected,
      request: async (method: string, params: any) => {
        if (method === 'approval.cancel') {
          cancelled.push(params.approvalId);
          return;
        }
        return await new Promise((resolve, reject) => open.set(params.approvalId, { resolve, reject, params }));
      },
    } as any,
  };
}
const settle = () => new Promise(done => setTimeout(done, 10));

test('the first surface a person answers on wins, and the other prompt is withdrawn', async () => {
  // Answered in the client: the Chrome prompt is cancelled.
  let made = fakeBridge();
  let aborted = false;
  let client: ClientPrompt = async (_form, { signal }) => {
    signal.addEventListener('abort', () => aborted = true);
    return { action: 'accept', content: { decision: 'approve', note: 'go' } };
  };
  let result = await new Approvals(made.bridge, 5).ask({ ...REVIEW, client });
  assert.deepEqual(result, { answer: 'once', note: 'go', byUser: true });
  assert.equal(made.cancelled.length, 1);
  // The form function never reaches the extension.
  assert.equal([...made.open.values()][0].params.client, undefined);
  assert.equal([...made.open.values()][0].params.evidence.facts.label, 'Place order');

  // Answered in Chrome: the form is withdrawn.
  made = fakeBridge();
  aborted = false;
  client = async (_form, { signal }) => await new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
    aborted = true;
    reject(new Error('aborted'));
  }));
  let pending = new Approvals(made.bridge, 5).ask({ ...REVIEW, client });
  await settle();
  [...made.open.values()][0].resolve({ decision: 'deny', note: 'no' });
  result = await pending;
  assert.equal(result.answer, 'deny');
  assert.equal(result.note, 'no');
  assert.ok(aborted, 'the form in the client was left open');

  // The form is dismissed: Chrome can still answer.
  made = fakeBridge();
  const approvals = new Approvals(made.bridge, 5);
  pending = approvals.ask({ ...APPROVAL, client: async () => ({ action: 'cancel' }) });
  await settle();
  assert.equal(approvals.list().length, 1);
  [...made.open.values()][0].resolve({ decision: 'session' });
  assert.equal((await pending).answer, 'session');
  assert.equal(approvals.list().length, 0);

  // Nobody anywhere.
  made = fakeBridge();
  pending = new Approvals(made.bridge, 5).ask({ ...APPROVAL, client: async () => ({ action: 'cancel' }) });
  await settle();
  [...made.open.values()][0].reject(new BridgeTimeoutError('approval.request timed out'));
  result = await pending;
  assert.equal(result.answer, 'deny');
  assert.equal(result.timedOut, true);
  assert.equal(result.byUser, undefined);

  // No extension: a client alone can answer, and without either nobody can be asked.
  made = fakeBridge(false);
  assert.equal((await new Approvals(made.bridge, 5).ask({ ...REVIEW, client: async () => ({ action: 'decline' }) })).answer, 'deny');
  assert.match((await new Approvals(made.bridge, 5).ask(REVIEW)).reason!, /nobody can be asked/);
});

test('over HTTP a waiting tool call puts the form to a client that shows forms, and to no other', async () => {
  const tokens = { caller: 'c'.repeat(40), agent: 'a'.repeat(40) };
  const seen: { role: string, hasClient: boolean }[] = [];
  const toolbox: any = {
    list: () => [{ name: 'ask', inputSchema: { type: 'object', properties: {} } }],
    call: async (role: string, _name: string, _args: object, _meta: object, client?: ClientPrompt) => {
      seen.push({ role, hasClient: !!client });
      if (!client)
        return { content: [{ type: 'text', text: 'no form' }] };
      const reply = await client(formFor(REVIEW), { signal: new AbortController().signal, timeoutMs: 5000 });
      return { content: [{ type: 'text', text: JSON.stringify(answerFrom(REVIEW, reply)) }] };
    },
  };
  const http = createMcpHttpServer({ port: 0, tokens, toolbox, log: () => {}, extension: { status: () => ({ connected: true, build: 'x' }), reload: async () => {} }, policy: () => ({ rules: 1, loaded_at: 'now', problem: 'secret detail' }) });
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
  const url = new URL(`http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`);
  const connect = async (token: string, capabilities: object) => {
    const client = new Client({ name: 'prompt-test', version: '0.0.0' }, { capabilities });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  };
  const text = (result: any) => result.content[0].text;
  try {
    const forms: string[] = [];
    const withForms = await connect(tokens.caller, { elicitation: {} });
    withForms.setRequestHandler(ElicitRequestSchema, async request => {
      forms.push(request.params.message);
      return { action: 'accept', content: { decision: 'approve', note: 'from the client' } };
    });
    assert.deepEqual(JSON.parse(text(await withForms.callTool({ name: 'ask', arguments: {} }))), { answer: 'once', note: 'from the client', byUser: true });
    assert.match(forms[0], /is about to Click “Place order”/);

    const plain = await connect(tokens.caller, {});
    assert.equal(text(await plain.callTool({ name: 'ask', arguments: {} })), 'no form');
    assert.deepEqual(seen, [{ role: 'caller', hasClient: true }, { role: 'caller', hasClient: false }]);

    // A session belongs to the token that opened it, and an unknown one is refused.
    const session = (withForms.transport as StreamableHTTPClientTransport).sessionId!;
    const post = async (headers: Record<string, string>) => (await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    })).status;
    assert.equal(await post({ authorization: `Bearer ${tokens.caller}`, 'mcp-session-id': session }), 200);
    assert.equal(await post({ authorization: `Bearer ${tokens.agent}`, 'mcp-session-id': session }), 404);
    assert.equal(await post({ authorization: `Bearer ${tokens.caller}`, 'mcp-session-id': 'nope' }), 404);
    assert.equal(await post({ 'mcp-session-id': session }), 401);
    // Without a session the endpoint still answers a single request, as it always did.
    assert.equal(await post({ authorization: `Bearer ${tokens.caller}` }), 200);
    await withForms.close();
    await plain.close();
  } finally {
    http.closeAllConnections();
    http.close();
  }
});
