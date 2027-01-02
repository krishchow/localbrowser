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
import type { Change } from '../src/changes.ts';
import type { ClientAnswer, ClientPrompt } from '../src/clientPrompt.ts';

const REVIEW: ApprovalRequest = {
  sessionId: 's-1', sessionName: 'shop', role: 'caller', tool: 'browser_click', site: 'shop.example', url: 'https://shop.example/cart',
  allowSession: false, kind: 'review', showSession: 'b-1',
  evidence: {
    facts: { verb: 'Click', kinds: ['submit'], label: 'Place order', form: { method: 'post', action: 'https://shop.example/order', fields: [{ name: 'qty', type: 'text', value: '2' }, { name: 'pw', type: 'password', value: 'not shown (8 characters)' }], hidden: 1, hiddenNames: [], more: 0 } },
    reasons: ['It submits a form to shop.example/order.'],
    claim: 'the Continue button',
  },
};
const APPROVAL: ApprovalRequest = { sessionId: 's-1', sessionName: 'shop', role: 'caller', tool: 'browser_navigate', site: 'news.example', url: 'https://news.example/', allowSession: true };

test('the form is the question and an answer', () => {
  const form = formFor(REVIEW);
  assert.equal(form.message, 'Click “Place order” on shop.example?\nWhat changed on the page is not known. Look at Chrome before you answer.\nClient: the Continue button');
  assert.deepEqual((form.requestedSchema.properties.decision as any).enum, ['approve', 'reject']);
  assert.ok(form.requestedSchema.properties.note);
  // Only site access starts on an answer.
  const site = formFor(APPROVAL);
  assert.deepEqual(site.requestedSchema.properties.decision, { type: 'string', title: 'Decision', enum: ['allow for this session', 'allow once', 'deny'], default: 'allow for this session' });
  assert.equal(site.message, 'Open news.example?\nAsked by this client, session “shop”.\nhttps://news.example/');
  for (const held of [REVIEW, { ...APPROVAL, allowSession: false }, { ...REVIEW, allowSession: true }])
    assert.ok(!('default' in formFor(held).requestedSchema.properties.decision));
  assert.deepEqual((formFor({ ...APPROVAL, allowSession: false }).requestedSchema.properties.decision as any).enum, ['allow once', 'deny']);
});

test('the form is four lines at most, with what changed in them', () => {
  const uri = (host: string) => `https://auth.${host}.somerville-housing-loans.example.com/oauth2/idpresponse`;
  const review = (changes: Change[], more: object = {}, rest: Partial<ApprovalRequest> = {}): string[] => formFor({
    ...REVIEW, ...rest, evidence: { facts: { verb: 'Click', kinds: [], label: 'Save' }, reasons: [], trail: { changes: { changes, unchanged: 114, incomplete: false }, steps: [], earlierSteps: 0 }, ...more },
  }).message.split('\n');
  const added = (n: number, after: string): Change => ({ field: `URIs ${n}`, kind: 'added', after });
  // Two long addresses: a line each, whole.
  assert.deepEqual(review([added(1, uri('staging')), added(2, uri('www'))]), [
    'Click “Save” on shop.example?', '2 first seen, 0 changed, 0 removed, 114 unchanged.', `Added URIs 1: ${uri('staging')}`, `Added URIs 2: ${uri('www')}`,
  ]);
  // More than fit: the count says so, and where the rest is.
  assert.deepEqual(review([added(1, 'a'), added(2, 'b'), { field: 'URIs 3', kind: 'removed', before: 'c' }]).slice(1), [
    '2 first seen, 0 changed, 1 removed, 114 unchanged.', 'Added URIs 1: a', 'and 2 more. See them in Chrome before you answer.',
  ]);
  // Line breaks in a value or a label cannot push a change out of sight.
  assert.equal(review([added(1, 'a\n\n\n\nb\u2028c')])[2], 'Added URIs 1: a b c');
  assert.equal(review([added(1, 'a')], { facts: { verb: 'Click', kinds: [], label: 'Save\n\n\n\nx' } }).length, 3);
  assert.match(review([added(1, 'a')], { analysis: { model: 'm', verdict: 'differs', notes: [] } })[0], /DOES NOT MATCH/);
  assert.equal(review([], {}, { summary: 'Adds\ntwo' })[2], 'The client says: Adds two');
  const queued = review([], { plan: { number: 1, total: 2, goal: 'Update a title', upcoming: ['2. Save the title'] }, claim: 'Focus title' });
  assert.deepEqual(queued.slice(2), ['Client: Focus title', 'Next: 2. Save the title']);
  const warning = review([], { reviewer: { verdict: 'no', reason: 'Unexpected recipient. ' + 'Long detail. '.repeat(40) } });
  assert.match(warning[0], /NO. Unexpected recipient. More in Chrome./);
  assert.doesNotMatch(warning[0], /Long detail/);
  const serious = review([], { reviewer: { verdict: 'no', stakes: 'serious', reason: 'x'.repeat(500) } });
  assert.match(serious[0], /NO, and SERIOUS. More in Chrome/);
  // An ordinary click or typing names its target.
  const step = (facts: object) => formFor({ ...APPROVAL, tool: 'browser_click', evidence: { facts: { kinds: [], ...facts } as any, reasons: [] } }).message.split('\n');
  assert.deepEqual(step({ verb: 'Click', label: 'Add URI' }), ['Click “Add URI” on news.example?', 'Asked by this client, session “shop”.', '“Allow for this session” covers later steps on this site, except those your policy holds.']);
  assert.deepEqual(step({ verb: 'Type', label: 'URIs 4', input: uri('staging') }).slice(0, 3), ['Type “URIs 4” on news.example?', 'Asked by this client, session “shop”.', `Enters: ${uri('staging')}`]);
  // A long address is broken, not cut, and a longer one keeps its start.
  const long = `https://news.example/${'x'.repeat(100)}`;
  assert.equal(formFor({ ...APPROVAL, url: long }).message.split('\n').slice(2).join(''), long);
  assert.equal(formFor({ ...APPROVAL, url: `https://news.example/${'x'.repeat(5000)}` }).message.split('\n').length, 3);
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

  // Access to a site is asked in the client alone. An answer there never opens Chrome.
  for (const [reply, answer] of [
    [{ action: 'accept', content: { decision: 'allow for this session' } }, 'session'],
    [{ action: 'accept', content: { decision: 'allow once' } }, 'once'],
    [{ action: 'decline' }, 'deny'],
  ] as [ClientAnswer, string][]) {
    made = fakeBridge();
    assert.equal((await new Approvals(made.bridge, 5).ask({ ...APPROVAL, client: async () => reply })).answer, answer);
    assert.equal(made.open.size, 0, 'Chrome asked as well');
  }
  // Silence in the client is a denial, not a second prompt. A client that fails hands over to Chrome.
  made = fakeBridge();
  result = await new Approvals(made.bridge, 5).ask({ ...APPROVAL, client: async () => { throw new Error('Request timed out'); } });
  assert.equal(result.timedOut, true);
  assert.equal(made.open.size, 0);
  made = fakeBridge();
  pending = new Approvals(made.bridge, 5).ask({ ...APPROVAL, client: async () => { throw new Error('closed'); } });
  await settle();
  [...made.open.values()][0].resolve({ decision: 'once' });
  assert.equal((await pending).answer, 'once');
  // A sensitive page asks about each action, in both places.
  made = fakeBridge();
  pending = new Approvals(made.bridge, 5).ask({ ...APPROVAL, allowSession: false, client: async () => ({ action: 'cancel' }) });
  await settle();
  assert.equal(made.open.size, 1);
  [...made.open.values()][0].resolve({ decision: 'once' });
  assert.equal((await pending).answer, 'once');
  assert.doesNotMatch(formFor(APPROVAL).message, /Chrome/);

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
    assert.match(forms[0], /^Click “Place order” on shop\.example\?/);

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

test('serial client decisions never leave a competing approval open', async () => {
  const made = fakeBridge();
  const approvals = new Approvals(made.bridge, 5);
  for (const decision of ['approve', 'reject', 'review in Chrome']) {
    const client: ClientPrompt = async form => {
      assert.ok(JSON.stringify(form.requestedSchema).includes('review in Chrome'));
      assert.equal(made.open.size, 0);
      return { action: 'accept', content: { decision } };
    };
    client.onePrompt = true;
    const pending = approvals.ask({ ...REVIEW, client });
    await settle();
    if (decision === 'review in Chrome') {
      assert.equal(made.open.size, 1);
      [...made.open.values()][0].resolve({ decision: 'deny' });
    }
    assert.equal((await pending).answer, decision === 'approve' ? 'once' : 'deny');
    assert.equal(approvals.pending, 0);
  }
});

test('serial prompts cannot extend the deadline or reopen a declined form', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const made = fakeBridge();
  const approvals = new Approvals(made.bridge, 5);
  let hidden = 0;
  made.bridge.setVisible = async (id: string, visible: boolean) => {
    assert.equal(id, REVIEW.showSession);
    assert.equal(visible, false);
    ++hidden;
  };
  const client: ClientPrompt = async () => ({ action: 'decline' });
  client.onePrompt = true;
  const denied = await approvals.ask({ ...REVIEW, client, hideAfter: true });
  assert.equal(denied.answer, 'deny');
  assert.equal(denied.byUser, true);
  assert.equal(hidden, 1);
  const late: ClientPrompt = async () => {
    t.mock.timers.tick(5001);
    return { action: 'accept', content: { decision: 'approve' } };
  };
  late.onePrompt = true;
  const expired = await approvals.ask({ ...REVIEW, client: late });
  assert.equal(expired.answer, 'deny');
  assert.equal(expired.timedOut, true);
  assert.equal(made.open.size, 0);
  const handoff: ClientPrompt = async () => {
    t.mock.timers.tick(3550);
    return { action: 'accept', content: { decision: 'review in Chrome', note: 'Before handoff.' } };
  };
  handoff.onePrompt = true;
  let timeout = 0;
  made.bridge.request = async (name: string, _args: object, timeoutMs: number) => {
    if (name === 'approval.request')
      timeout = timeoutMs;
    return { decision: 'deny' };
  };
  const rejected = await approvals.ask({ ...REVIEW, client: handoff });
  assert.equal(timeout, 1450);
  assert.equal(rejected.answer, 'deny');
  assert.equal(rejected.note, 'Before handoff.');
  assert.equal(approvals.pending, 0);
});
