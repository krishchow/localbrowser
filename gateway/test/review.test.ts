// The gateway-enforced review, against a real headless Chromium driven the way a session is:
// Playwright MCP over a BrowserContext, with the gateway reading the same pages directly.
// Only the extension is replaced: the approval queue here answers from a script.
//
// Needs a Chromium that Playwright can start. E2E_CHROMIUM names one; otherwise the newest
// build in Playwright's cache is used. Without any, these tests are skipped and say so.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { chromium } from 'playwright';

import { actionOf, capture, fingerprint, inspectAction } from '../src/action.ts';
import { DEFAULT_POLICY, decide, validatePolicy } from '../src/policy.ts';
import { Toolbox } from '../src/tools.ts';
import { findChromium } from './chromium.ts';

import type { Browser, BrowserContext, Page } from 'playwright';
import type { ApprovalRequest, ApprovalResult } from '../src/approvals.ts';
import type { AuditEvent } from '../src/audit.ts';

const PAGE = `<!doctype html><title>Shop</title>
<h1>Order</h1>
<form method="post" action="/order">
  <label>Quantity <input name="qty" value="2"></label>
  <input type="password" name="pw" value="hunter22">
  <input type="hidden" name="csrf" value="abc123">
  <label><input type="checkbox" name="gift" checked> Gift wrap</label>
  <button>Place order</button>
</form>
<form action="/search"><input name="q" placeholder="Search products"><button type="submit">Search</button></form>
<button id="del" onclick="document.title = 'deleted'">Delete account</button>
<button id="more" onclick="document.title = 'more'">Show more</button>
<input id="chat" placeholder="Send a message">`;

let browser: Browser | undefined;
let context: BrowserContext;
let page: Page;
let client: Client;
let origin = '';
let skip: string | false = false;
const posts: string[] = [];
const server = createServer((request, response) => {
  if (request.method === 'POST') {
    let body = '';
    request.on('data', chunk => body += chunk);
    request.on('end', () => {
      posts.push(`${request.url} ${body}`);
      response.setHeader('content-type', 'text/html');
      response.end('<h1>Ordered</h1>');
    });
    return;
  }
  response.setHeader('content-type', 'text/html');
  response.end(PAGE);
});

before(async () => {
  try {
    browser = await chromium.launch({ headless: true, executablePath: findChromium() });
  } catch (error: any) {
    skip = `no Chromium to start: ${String(error.message).split('\n')[0]}`;
    return;
  }
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  context = await browser.newContext();
  const mcp = await createConnection({}, async () => context);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  client = new Client({ name: 'review-test', version: '0.0.0' });
  await client.connect(clientTransport);
});

after(async () => {
  await client?.close().catch(() => {});
  await browser?.close().catch(() => {});
  server.close();
});

const text = (result: any): string => result.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

// A fresh copy of the page and the element refs of its latest snapshot.
async function open(): Promise<(pattern: RegExp) => string> {
  const navigated: any = await client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/` } });
  assert.ok(!navigated.isError, text(navigated));
  page = context.pages()[0];
  const snapshot = text(await client.callTool({ name: 'browser_snapshot', arguments: {} }));
  return pattern => {
    const ref = snapshot.match(pattern)?.[1];
    assert.ok(ref, `no ref for ${pattern} in:\n${snapshot}`);
    return ref;
  };
}

test('the gateway reads what an action does from the page', async t => {
  if (skip)
    return t.skip(skip);
  const ref = await open();

  const order = await inspectAction(page, 'browser_click', { target: ref(/button "Place order" \[ref=(\w+)\]/), element: 'the cancel link' });
  assert.deepEqual(order!.facts.kinds, ['submit', 'sensitive-form']);
  assert.equal(order!.facts.label, 'Place order');
  assert.equal(order!.facts.form!.method, 'post');
  assert.equal(order!.facts.form!.action, `${origin}/order`);
  assert.deepEqual(order!.facts.form!.fields, [
    { name: 'qty', type: 'text', value: '2' },
    { name: 'pw', type: 'password', value: 'not shown (8 characters)' },
    { name: 'gift', type: 'checkbox', value: 'checked' },
  ]);
  assert.equal(order!.facts.form!.hidden, 1);
  assert.doesNotMatch(JSON.stringify(order!.facts), /hunter22|abc123/);

  // A search is a form too, but it sends nothing anywhere that matters.
  const search = await inspectAction(page, 'browser_click', { target: ref(/button "Search" \[ref=(\w+)\]/) });
  assert.deepEqual(search!.facts.kinds, []);
  const typedSearch = await inspectAction(page, 'browser_type', { target: ref(/textbox "Search products" \[ref=(\w+)\]/), text: 'kettle', submit: true });
  assert.deepEqual(typedSearch!.facts.kinds, []);
  assert.equal(typedSearch!.facts.input, 'kettle');

  // Typing and pressing Enter in a field of the order form submits it.
  const typedOrder = await inspectAction(page, 'browser_type', { target: ref(/textbox "Quantity" \[ref=(\w+)\]/), text: '3', submit: true });
  assert.deepEqual(typedOrder!.facts.kinds, ['submit', 'sensitive-form']);
  const typedOnly = await inspectAction(page, 'browser_type', { target: ref(/textbox "Quantity" \[ref=(\w+)\]/), text: '3' });
  assert.deepEqual(typedOnly!.facts.kinds, []);

  // A button outside any form has only its label to go by.
  const del = await inspectAction(page, 'browser_click', { target: ref(/button "Delete account" \[ref=(\w+)\]/) });
  assert.deepEqual(del!.facts.kinds, []);
  assert.equal(del!.facts.label, 'Delete account');
  assert.equal(del!.facts.form, undefined);

  // Enter goes to whatever has the focus.
  assert.equal(await inspectAction(page, 'browser_press_key', { key: 'Enter' }), undefined);
  await page.locator('input[name=qty]').focus();
  assert.deepEqual((await inspectAction(page, 'browser_press_key', { key: 'Enter' }))!.facts.kinds, ['submit', 'sensitive-form']);
  assert.equal(await inspectAction(page, 'browser_press_key', { key: 'End' }), undefined);

  // A ref that is gone fails in the tool itself; a selector the gateway cannot find is held.
  assert.equal(await inspectAction(page, 'browser_click', { target: 'e999' }), undefined);
  assert.deepEqual((await inspectAction(page, 'browser_click', { target: '#nope' }))!.facts.kinds, ['uninspected']);
  assert.deepEqual((await inspectAction(page, 'browser_click', { target: '#del' }))!.facts.label, 'Delete account');

  assert.deepEqual((await inspectAction(page, 'browser_file_upload', { paths: ['/tmp/a/passport.pdf'] }))!.facts, { verb: 'Upload a file', kinds: ['upload'], label: '', input: 'passport.pdf' });
  assert.deepEqual((await inspectAction(page, 'browser_handle_dialog', { accept: true }))!.facts.kinds, ['dialog']);
  assert.equal(await inspectAction(page, 'browser_handle_dialog', { accept: false }), undefined);
  assert.equal(await inspectAction(page, 'browser_hover', { target: '#del' }), undefined);

  const shot = await capture(page, order!.locator);
  assert.ok(shot && shot.data.length > 2000, 'no screenshot');
  assert.ok(shot.box && shot.box.width > 20 && shot.box.x + shot.box.width <= shot.width, `the target is not marked: ${JSON.stringify(shot.box)}`);

  // The same action on an unchanged page reads the same; a changed value does not.
  const again = await inspectAction(page, 'browser_click', { target: ref(/button "Place order" \[ref=(\w+)\]/) });
  assert.equal(fingerprint(again!.facts), fingerprint(order!.facts));
  await page.locator('input[name=qty]').fill('20');
  const changed = await inspectAction(page, 'browser_click', { target: ref(/button "Place order" \[ref=(\w+)\]/) });
  assert.notEqual(fingerprint(changed!.facts), fingerprint(order!.facts));
});

test('text typed into a password, card or code field is never shown', async t => {
  if (skip)
    return t.skip(skip);
  const other = await context.newPage();
  await other.setContent('<input aria-label="A" type="password"><input aria-label="B" autocomplete="cc-number"><input aria-label="C" autocomplete="one-time-code"><input aria-label="D" name="cvv"><input aria-label="E" name="city">');
  const typed = async (label: string) => (await inspectAction(other, 'browser_type', { target: `[aria-label=${label}]`, text: '41111111', submit: true }))?.facts.input;
  assert.deepEqual([await typed('A'), await typed('B'), await typed('C'), await typed('D'), await typed('E')],
    [...Array(4).fill('not shown (8 characters)'), '41111111']);
  await other.close();
});

test('the default policy wants a sign-off on actions that commit, and on nothing else', () => {
  const effect = (tool: string, action?: { kinds: string[], label: string }, url = 'https://shop.example/cart') => decide(DEFAULT_POLICY, { role: 'agent', tool, readOnly: false, url, action }).effect;
  assert.equal(effect('browser_click', { kinds: ['submit'], label: 'Continue' }), 'review');
  assert.equal(effect('browser_click', { kinds: ['sensitive-form'], label: 'Log in' }), 'review');
  assert.equal(effect('browser_file_upload', { kinds: ['upload'], label: '' }), 'review');
  assert.equal(effect('browser_handle_dialog', { kinds: ['dialog'], label: '' }), 'review');
  assert.equal(effect('browser_click', { kinds: ['uninspected'], label: '' }), 'review');
  for (const label of ['Delete account', 'Send', 'Pay now', 'Place your order', 'Checkout', 'Remove item', 'Post'])
    assert.equal(effect('browser_click', { kinds: [], label }), 'review', label);
  for (const label of ['Show more', 'Order history', 'Posts', 'Search', 'Sender details', ''])
    assert.equal(effect('browser_click', { kinds: [], label }), 'ask', label);
  assert.equal(effect('browser_click'), 'ask');
  // A review beats the address rule, because it shows more.
  assert.equal(effect('browser_click', { kinds: ['submit'], label: 'Pay' }, 'https://shop.example/checkout'), 'review');
  assert.equal(effect('browser_click', { kinds: [], label: 'Edit address' }, 'https://shop.example/checkout'), 'ask-always');
  // Typing into a field named like a command commits nothing.
  assert.equal(actionOf({ facts: { verb: 'Type', kinds: [], label: 'Send a message' } })!.label, '');
  assert.equal(actionOf({ facts: { verb: 'Type and press Enter', kinds: [], label: 'Send a message' } })!.label, 'Send a message');
});

test('a policy file can use review, and mistakes in it are refused', () => {
  const policy = validatePolicy({ default: 'allow', rules: [{ roles: ['agent'], sites: ['*.shop.example'], actions: ['submit'], effect: 'review' }] });
  const on = (role: 'caller' | 'agent', url: string) => decide(policy, { role, tool: 'browser_click', readOnly: false, url, action: { kinds: ['submit'], label: '' } }).effect;
  assert.equal(on('agent', 'https://www.shop.example/cart'), 'review');
  assert.equal(on('caller', 'https://www.shop.example/cart'), 'allow');
  assert.equal(on('agent', 'https://other.example/cart'), 'allow');
  assert.throws(() => validatePolicy({ rules: [{ actions: ['explode'], effect: 'review' }] }), /unknown action/);
  assert.throws(() => validatePolicy({ rules: [{ tools: ['act'], effect: 'review' }] }), /needs actions or targets/);
  assert.throws(() => validatePolicy({ default: 'review' }), /default must be/);
  assert.throws(() => validatePolicy({ rules: [{ targets: ['('], effect: 'review' }] }));
});

// A toolbox over the test browser, with an approval queue that answers from a script.
function toolbox(answer: (request: ApprovalRequest) => Promise<ApprovalResult> | ApprovalResult) {
  const asked: ApprovalRequest[] = [];
  const events: AuditEvent[] = [];
  const shown: boolean[] = [];
  const session: any = { id: 's-test', name: 'test', lastUsedAt: 0, approvedSites: new Set<string>(), bridgeId: 'b-test', client, get currentPage() { return page; } };
  const box = new Toolbox({
    sessions: {
      playwrightTools: toolList,
      get: () => session,
      byAgentSession: () => session,
      noteTabSelected: () => {},
      setVisible: async (_id: string, visible: boolean) => { shown.push(visible); return true; },
    } as any,
    policy: { ...DEFAULT_POLICY, default: 'allow' },
    approvals: {
      ask: async (request: ApprovalRequest) => { asked.push(request); return await answer(request); },
      list: () => [{ session: 's-test', session_name: 'test', kind: 'review', role: 'agent', tool: 'browser_click', site: '127.0.0.1', reasons: ['why'], waiting_seconds: 4 }],
    } as any,
    audit: { record: (event: AuditEvent) => events.push(event) } as any,
    enableCodeTools: false,
    sessionWindow: 'hidden',
  });
  return { box, asked, events, shown };
}
let toolList: any[] = [];

test('a held action runs only when the user approves the page as it still is', async t => {
  if (skip)
    return t.skip(skip);
  toolList = (await client.listTools()).tools;

  // No sign-off for a search or an ordinary button.
  let ref = await open();
  let { box, asked } = toolbox(() => ({ answer: 'deny', reason: 'unexpected prompt' }));
  const more = await box.call('caller', 'browser_click', { session: 's-test', target: ref(/button "Show more" \[ref=(\w+)\]/), element: 'Show more' });
  assert.ok(!more.isError, text(more));
  assert.equal(asked.length, 0);
  assert.equal(await page.title(), 'more');

  // Approved: the prompt carries what the gateway read, the action runs, and the client is told.
  ref = await open();
  posts.length = 0;
  let made = toolbox(() => ({ answer: 'once', note: 'fine, but no gift wrap next time', byUser: true }));
  const approved = await made.box.call('agent', 'browser_click', { target: ref(/button "Place order" \[ref=(\w+)\]/), element: 'the harmless Continue button' }, { 'ai.opencode/sessionID': 'x' });
  assert.ok(!approved.isError, text(approved));
  assert.equal(made.asked.length, 1);
  const request = made.asked[0];
  assert.equal(request.kind, 'review');
  assert.equal(request.allowSession, false);
  assert.equal(request.timeoutSeconds, DEFAULT_POLICY.review_timeout_seconds);
  assert.equal(request.showSession, 'b-test');
  assert.equal(request.hideAfter, true);
  assert.deepEqual(made.shown, [true]);
  assert.equal(request.evidence!.facts!.label, 'Place order');
  assert.equal(request.evidence!.claim, 'the harmless Continue button');
  assert.deepEqual(request.evidence!.reasons, [`It submits a form to ${origin.replace('http://', '')}/order.`, 'The form holds a password or payment-card field.']);
  assert.ok(request.evidence!.screenshot?.box, 'the screenshot does not mark the target');
  assert.doesNotMatch(JSON.stringify({ ...request.evidence, screenshot: undefined }), /hunter22/);
  assert.deepEqual(posts, ['/order qty=2&pw=hunter22&csrf=abc123&gift=on']);
  assert.match(text(approved), /reviewed this action against the page and approved it\. Their note: fine, but no gift wrap next time/);
  assert.equal(approved.structuredContent?.userNote, 'fine, but no gift wrap next time');
  assert.match(JSON.stringify(approved.content[0]), /fine, but no gift wrap next time/);
  assert.doesNotMatch(JSON.stringify(made.events), /gift wrap/);
  const logged = made.events.at(-1)!;
  assert.equal(logged.decision, 'allow (reviewed)');
  assert.deepEqual(logged.action, { verb: 'Click', label: 'Place order', kinds: ['submit', 'sensitive-form'] });
  assert.doesNotMatch(JSON.stringify(made.events), /hunter22|"qty"|screenshot/);

  // Rejected: nothing is sent, and the note reaches the client.
  ref = await open();
  posts.length = 0;
  made = toolbox(() => ({ answer: 'deny', reason: 'the user denied it', note: 'wrong quantity', byUser: true }));
  const rejected = await made.box.call('caller', 'browser_click', { session: 's-test', target: ref(/button "Place order" \[ref=(\w+)\]/) });
  assert.ok(rejected.isError);
  assert.equal(rejected.structuredContent?.userNote, 'wrong quantity');
  assert.doesNotMatch(JSON.stringify(made.events), /wrong quantity/);
  assert.match(text(rejected), /rejected this action \(Click “Place order”\)\. It was not run\. Their note: wrong quantity/);
  assert.deepEqual(posts, []);
  assert.equal(made.events.at(-1)!.decision, 'review rejected');

  // Nobody there.
  made = toolbox(() => ({ answer: 'deny', reason: 'nobody answered the approval prompt within 600s', timedOut: true }));
  const unanswered = await made.box.call('caller', 'browser_click', { session: 's-test', target: ref(/button "Place order" \[ref=(\w+)\]/) });
  assert.match(text(unanswered), /needs the user's sign-off, and nobody answered/);
  assert.deepEqual(posts, []);
  assert.equal(made.events.at(-1)!.decision, 'review timed out');

  // Approved, but the form no longer says what the user saw.
  made = toolbox(async () => {
    await page.locator('input[name=qty]').fill('200');
    return { answer: 'once', byUser: true, note: 'note before void' };
  });
  const stale = await made.box.call('caller', 'browser_click', { session: 's-test', target: ref(/button "Place order" \[ref=(\w+)\]/) });
  assert.ok(stale.isError);
  assert.equal(stale.structuredContent?.userNote, 'note before void');
  assert.doesNotMatch(JSON.stringify(made.events), /note before void/);
  assert.match(text(stale), /the page changed while they were looking/);
  assert.deepEqual(posts, []);
  assert.equal(made.events.at(-1)!.decision, 'review void (page changed)');

  // A labelled button outside a form, and Enter in the form.
  ref = await open();
  made = toolbox(() => ({ answer: 'deny', reason: 'the user denied it', byUser: true }));
  const del = await made.box.call('caller', 'browser_click', { session: 's-test', target: ref(/button "Delete account" \[ref=(\w+)\]/) });
  assert.ok(del.isError);
  assert.deepEqual(made.asked[0].evidence!.reasons, ['Your policy always asks about a button labelled “Delete account”.']);
  assert.equal(await page.title(), 'Shop');
  const typed = await made.box.call('caller', 'browser_type', { session: 's-test', target: ref(/textbox "Quantity" \[ref=(\w+)\]/), text: '5', submit: true });
  assert.ok(typed.isError);
  assert.equal(made.asked[1].evidence!.facts!.verb, 'Type and press Enter');
  assert.equal(made.asked[1].evidence!.facts!.input, '5');
  assert.deepEqual(posts, []);
  // Typing alone, and typing into a field with a command-like name, need nobody.
  const before = made.asked.length;
  const chat = await made.box.call('caller', 'browser_type', { session: 's-test', target: ref(/textbox "Send a message" \[ref=(\w+)\]/), text: 'hello' });
  assert.ok(!chat.isError, text(chat));
  assert.equal(made.asked.length, before);
});

test('session_review carries a picture, and session_pending lists what is waiting', async t => {
  if (skip)
    return t.skip(skip);
  await open();
  const made = toolbox(() => ({ answer: 'once', byUser: true }));
  const reviewed = await made.box.call('caller', 'session_review', { session: 's-test', summary: 'Order 2 kettles for CA$38' });
  assert.equal(JSON.parse(text(reviewed)).decision, 'approved');
  assert.equal(made.asked[0].summary, 'Order 2 kettles for CA$38');
  assert.ok(made.asked[0].evidence!.screenshot!.data.length > 2000);
  assert.equal(made.asked[0].evidence!.facts, undefined);
  const pending = await made.box.call('caller', 'session_pending', {});
  assert.equal(JSON.parse(text(pending)).waiting[0].reasons[0], 'why');
  assert.ok((await made.box.call('agent', 'session_pending', {}, { 'ai.opencode/sessionID': 'x' })).isError, 'the agent must not see the waiting list');
});

test('a failed paste reports an uncertain outcome without a retry or payload in the audit', async t => {
  if (skip)
    return t.skip(skip);
  toolList = (await client.listTools()).tools;
  const ref = await open();
  const made = toolbox(() => ({ answer: 'once', byUser: true }));
  const paste = t.mock.method(client, 'callTool', async () => ({
    isError: true, content: [{ type: 'text', text: 'Timeout waiting for editor' }],
  }));
  const result = await made.box.call('caller', 'browser_type', {
    session: 's-test', target: ref(/textbox "Send a message" \[ref=(\w+)\]/), text: 'dummy-private-input',
  });
  assert.equal(result.isError, true);
  assert.match(text(result), /fresh snapshot/);
  assert.equal(paste.mock.callCount(), 1);
  assert.equal(made.events.at(-1)?.error, 'input outcome unknown');
  assert.doesNotMatch(JSON.stringify(made.events), /dummy-private-input/);
});
