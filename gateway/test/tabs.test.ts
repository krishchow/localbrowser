import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { chromium } from 'playwright';
import { DEFAULT_POLICY } from '../src/policy.ts';
import { trackPages } from '../src/sessions.ts';
import { Toolbox } from '../src/tools.ts';
import { findChromium } from './chromium.ts';

test('listing and reading a disconnected session never open a blank tab', async t => {
  const executablePath = findChromium();
  if (!executablePath)
    return t.skip('no Chromium');
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const first = await context.newPage();
  const server = await createConnection({}, async () => context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'tabs-test', version: '1' });
  await client.connect(a);
  t.after(() => client.close());
  let reconnecting = false;
  let slow: (() => Promise<void>) | undefined;
  const session = { id: 's-test', name: 'test', context, client, approvedSites: new Set(),
    currentPage: context.pages()[0] };
  trackPages(session);
  const box = new Toolbox({
    sessions: { playwrightTools: (await client.listTools()).tools, get: () => session, noteTabSelected: (_: unknown, index: number) => { session.currentPage = context.pages()[index]; }, reconnecting: async () => { const first = slow; slow = undefined; await first?.(); return reconnecting; } } as any,
    policy: { ...DEFAULT_POLICY, default: 'allow' },
    approvals: {} as any, audit: { record() {} } as any,
    enableCodeTools: false, sessionWindow: 'hidden',
  });
  const call = (tool: string, args = {}) => box.call('caller', tool, { session: session.id, ...args });
  assert.ok(!(await call('browser_snapshot')).isError);
  const background = await context.newPage();
  assert.equal(session.currentPage, first);
  await background.close();
  await first.close();
  for (const [name, args] of [['browser_tabs', { action: 'list' }], ['browser_snapshot', {}]] as const) {
    const result = await call(name, args);
    assert.equal(context.pages().length, 0);
    assert.ok(result.isError);
    assert.match(JSON.stringify(result.content), /no attached tab/i);
  }
  const navigate = await call('browser_navigate', { url: 'about:blank' });
  assert.ok(navigate.isError);
  assert.equal(context.pages().length, 0);
  const pending = call('browser_snapshot');
  const restored = await context.newPage();
  const result = await pending;
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.deepEqual(context.pages(), [restored]);
  assert.equal(session.currentPage, restored);
  await restored.close();
  const opened = await call('browser_tabs', { action: 'new' });
  assert.ok(!opened.isError, JSON.stringify(opened.content));
  assert.equal(context.pages().length, 1);
  assert.equal(session.currentPage, context.pages()[0]);

  // Chrome drops the tab during a wait, as at a passkey prompt. The wait goes on in the same tab when it is back.
  reconnecting = true;
  const html = (text: string) => `data:text/html,<title>x</title><p>${text}</p>`;
  const wait = call('browser_wait_for', { text: 'signed in', time: 10 });
  await new Promise(resolve => setTimeout(resolve, 300));
  await context.pages()[0].close();
  await new Promise(resolve => setTimeout(resolve, 300));
  const refused = await call('browser_navigate', { url: 'about:blank' });
  assert.ok(refused.isError);
  assert.match(JSON.stringify(refused.content), /still open.*browser_wait_for.*Do not open another tab/);
  assert.equal(context.pages().length, 0);
  const back = await context.newPage();
  await back.goto(html('signed in'));
  const waited = await wait;
  assert.ok(!waited.isError, JSON.stringify(waited.content));
  assert.deepEqual(context.pages(), [back]);

  // A wait that starts without the tab, and one for a tab that is really gone.
  await back.close();
  const late = call('browser_wait_for', { text: 'signed in', time: 10 });
  await new Promise(resolve => setTimeout(resolve, 300));
  const again = await context.newPage();
  await again.goto(html('signed in'));
  assert.ok(!(await late).isError);
  await again.close();
  reconnecting = false;
  const started = Date.now();
  const gone = await call('browser_wait_for', { text: 'signed in', time: 10 });
  assert.match(JSON.stringify(gone.content), /No attached tab/);
  assert.ok(Date.now() - started < 3000);

  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // Time alone: Playwright notices the loss only at the end. The answer still says what is going on.
  await context.newPage();
  reconnecting = true;
  const plain = call('browser_wait_for', { time: 1 });
  await pause(200);
  await context.pages()[0].close();
  assert.match(JSON.stringify((await plain).content), /still open/);

  // A sign-in window next to another tab: the wait does not carry on in the other tab, and says what to do.
  const main = await context.newPage();
  await context.newPage();
  await call('browser_tabs', { action: 'select', index: 1 });
  const inWindow = call('browser_wait_for', { text: 'signed in', time: 10 });
  await pause(300);
  await context.pages()[1].close();
  assert.match(JSON.stringify((await inWindow).content), /reconnecting.*do not open another tab.*browser_tabs select/);
  assert.equal(session.currentPage, main);

  // The tab returns while the gateway is still asking about it.
  await main.close();
  const quick = Date.now();
  slow = async () => { await context.newPage().then(page => page.goto(html('signed in'))); };
  assert.ok(!(await call('browser_wait_for', { text: 'signed in', time: 10 })).isError);
  assert.ok(Date.now() - quick < 5000);
  reconnecting = false;

  // 0 is how some clients send "not given". It is not a long wait.
  const zero = Date.now();
  assert.ok((await call('browser_wait_for', { text: 'never', time: 0 })).isError);
  assert.ok(Date.now() - zero < 9000);
});

test('a wait does not pay for the time of a prompt, and its page is checked once more at the end', async t => {
  const executablePath = findChromium();
  if (!executablePath)
    return t.skip('no Chromium');
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<title>t</title><p>${new URL(route.request().url()).host}</p>` }));
  const page = await context.newPage();
  await page.goto('https://a.example/');
  const server = await createConnection({}, async () => context);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'tabs-test', version: '1' });
  await client.connect(a);
  t.after(() => client.close());
  const session = { id: 's', name: 't', context, client, approvedSites: new Set<string>(), currentPage: page };
  const asked: string[] = [];
  const box = new Toolbox({
    sessions: { playwrightTools: (await client.listTools()).tools, get: () => session, reconnecting: async () => false } as any,
    policy: { ...DEFAULT_POLICY, rules: [{ sites: ['b.example'], effect: 'deny' }], default: 'ask' },
    approvals: { ask: async (request: any) => { asked.push(request.site); await new Promise(resolve => setTimeout(resolve, 1500)); return { answer: 'session', byUser: true }; } } as any,
    audit: { record() {} } as any, enableCodeTools: false, sessionWindow: 'hidden',
  });
  // Playwright MCP opens its list of tabs at the first read.
  await client.callTool({ name: 'browser_snapshot', arguments: {} });
  const wait = box.call('caller', 'browser_wait_for', { session: 's', text: 'late', time: 2 });
  setTimeout(() => void page.evaluate(() => { document.body.append('late'); }), 2900);
  const waited = await wait;
  assert.ok(!waited.isError, JSON.stringify(waited.content));
  assert.deepEqual(asked, ['a.example']);
  // The page moves to a site that the policy refuses while the agent waits.
  const moved = box.call('caller', 'browser_wait_for', { session: 's', text: 'b.example', time: 5 });
  setTimeout(() => void page.goto('https://b.example/private?x=1'), 300);
  const result = await moved;
  assert.ok(result.isError);
  assert.doesNotMatch(JSON.stringify(result.content), /private/);

  // The tab closes during a wait and another tab, on the refused site, becomes the current one.
  await page.goto('https://a.example/');
  const refusedSite = await context.newPage();
  await refusedSite.goto('https://b.example/private?x=1');
  session.currentPage = page;
  for (const args of [{ time: 1 }, { text: 'never', time: 2 }]) {
    const waiting = box.call('caller', 'browser_wait_for', { session: 's', ...args });
    setTimeout(() => void session.currentPage.close(), 300);
    const answer = await waiting;
    assert.ok(answer.isError);
    assert.doesNotMatch(JSON.stringify(answer.content), /private/);
    session.currentPage = await context.newPage();
    await session.currentPage.goto('https://a.example/');
    await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: context.pages().indexOf(session.currentPage) } });
  }
  // The agent switches to the refused site's tab while it waits.
  const switched = box.call('caller', 'browser_wait_for', { session: 's', time: 1 });
  setTimeout(() => void client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: context.pages().indexOf(refusedSite) } }).then(() => { session.currentPage = refusedSite; }), 300);
  const elsewhere = await switched;
  assert.ok(elsewhere.isError);
  assert.doesNotMatch(JSON.stringify(elsewhere.content), /private/);
});
