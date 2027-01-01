// End-to-end check of the compose stack against a scratch browser profile (never the daily one).
//
//   POLICY_FILE=./gateway/test/e2e-policy.yaml docker compose up -d --build
//   (cd extension && npm run build)
//   node gateway/test/e2e.ts
//
// The script starts a Chromium with the built extension, talks to the gateway as an MCP
// client, and clicks the approval prompts itself. It is headless unless E2E_HEADED=1.
//
// To leave the installed gateway and extension alone, run a second stack on other ports:
//
//   export MCP_PORT=8797 BRIDGE_PORT=8798 EXTENSION_OUT=$PWD/.build/extension-e2e
//   POLICY_FILE=./gateway/test/e2e-policy.yaml docker compose -p localbrowser-e2e up -d --build
//   (cd extension && npm run build)
//   E2E_EXTENSION_DIR=$EXTENSION_OUT node gateway/test/e2e.ts
//
// Two checks run only when the stack is set up for them: E2E_POLICY=<file> is the POLICY_FILE of
// that stack, a copy the script may edit, and E2E_MODEL_PORT=<port> is where the script answers as
// the model, for a stack started with ANALYSIS_URL=http://host.docker.internal:<port>/v1 in .env.
//
//   docker compose -p localbrowser-e2e down -v

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';

import { CONSOLE } from './console.ts';

import type { Page } from 'playwright';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = Object.fromEntries(readFileSync(join(root, '.env'), 'utf8').split('\n').map(line => line.match(/^([A-Z0-9_]+)=(.*)$/)).filter(match => !!match).map(match => [match[1], match[2]]));
const endpoint = new URL(`http://127.0.0.1:${process.env.MCP_PORT || env.MCP_PORT || 8787}/mcp`);
const extensionDir = process.env.E2E_EXTENSION_DIR ? resolve(process.env.E2E_EXTENSION_DIR) : join(root, 'extension', 'dist');

// A page with something to commit, served to the test browser only.
const SHOP = `<!doctype html><title>Shop</title><h1>Order</h1>
<form method="post" action="/order"><label>Quantity <input name="qty" value="2"></label>
<input type="password" name="pw" value="hunter22"><button>Place order</button></form>
<form action="/"><input name="q" placeholder="Search products"><button type="submit">Search</button></form>`;
const orders: string[] = [];
const saves: string[] = [];
const shop = createServer((request, response) => {
  response.setHeader('content-type', 'text/html');
  if (request.method !== 'POST')
    return void response.end(request.url === '/console' ? CONSOLE : SHOP);
  let body = '';
  request.on('data', chunk => body += chunk);
  request.on('end', () => {
    if (request.url === '/save') {
      saves.push(body);
      return void response.end('{}');
    }
    orders.push(body);
    response.end('<h1>Ordered</h1>');
  });
});
await new Promise<void>(done => shop.listen(0, '127.0.0.1', done));
const shopUrl = `http://127.0.0.1:${(shop.address() as { port: number }).port}/`;
// The model for the second opinion. It is reached from the container, so it listens on every address
// while the test runs; it answers one fixed sentence.
const modelPort = Number(process.env.E2E_MODEL_PORT || 0);
const model = createServer((request, response) => request.resume().on('end', () => response.end(JSON.stringify({ choices: [{ message: { content: '{"verdict":"differs","notes":["The description leaves out the change to URIs 2."]}' } }] }))));
if (modelPort)
  await new Promise<void>(done => model.listen(modelPort, '0.0.0.0', done));
const profileDir = mkdtempSync(join(tmpdir(), 'localbrowser-e2e-'));

const results: { name: string, ok: boolean, detail?: string }[] = [];
async function check(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}`);
  } catch (error: any) {
    results.push({ name, ok: false, detail: error.message });
    console.log(`  FAIL  ${name}\n        ${String(error.message).split('\n').join('\n        ')}`);
  }
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'localbrowser-e2e', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

const text = (result: any): string => result.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

const context = await chromium.launchPersistentContext(profileDir, {
  headless: process.env.E2E_HEADED !== '1',
  executablePath: process.env.E2E_CHROMIUM || undefined,
  args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, '--no-first-run'],
});

// What the "user" answers to the next approval prompts, in order. An empty queue leaves the prompt open.
const answers: (RegExp | 'ignore' | { button: RegExp, note: string })[] = [];
const prompts: { text: string, buttons: string[], picture: boolean, outlined: boolean, closeUp: number }[] = [];
// A prompt can close under the handler, when it is answered somewhere else.
context.on('page', page => void onPage(page).catch(() => {}));
async function onPage(page: Page): Promise<void> {
  if (!page.url().includes('/approve.html'))
    return;
  await page.getByRole('button', { name: /Deny|Reject/ }).waitFor();
  prompts.push({
    text: await page.locator('.card-body').first().innerText(),
    buttons: await page.getByRole('button').allInnerTexts(),
    // count() does not wait; evaluate() on a missing element would, past the prompt's own timeout.
    picture: await page.locator('.evidence-shot img').count() > 0 && await page.locator('.evidence-shot img').last().evaluate((image: any) => image.decode().then(() => image.naturalWidth > 100, () => false)),
    outlined: await page.locator('.evidence-box').count() > 0,
    closeUp: await page.locator('.evidence-close-up .evidence-box').count(),
  });
  // E2E_SHOTS=<folder> keeps a picture of every prompt, to look at the layout.
  if (process.env.E2E_SHOTS)
    await page.locator('details').evaluateAll(all => all.forEach((one: any) => one.open = true)).then(() => page.setViewportSize({ width: 600, height: 860 })).then(() => page.screenshot({ path: join(process.env.E2E_SHOTS!, `prompt-${prompts.length}.png`) })).then(() => page.locator('.trail-step').last().screenshot({ path: join(process.env.E2E_SHOTS!, `prompt-${prompts.length}-step.png`), timeout: 1000 })).catch(() => {});
  const answer = answers.shift();
  if (!answer || answer === 'ignore')
    return;
  if (!(answer instanceof RegExp))
    await page.locator('textarea').fill(answer.note);
  await page.getByRole('button', { name: answer instanceof RegExp ? answer : answer.button }).click();
}

// Chrome's own view of its windows and tab groups, read from an extension page that stays open
// in the first window, so the inspection never adds a tab to a session's window.
const inspector = context.pages()[0] ?? await context.newPage();
await inspector.goto(`chrome-extension://${env.EXTENSION_ID}/manage.html`);
async function browserState(): Promise<{ groups: string[], windows: { state: string, urls: string[] }[] }> {
  return await inspector.evaluate(async () => {
    const chrome = (globalThis as any).chrome;
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    return {
      groups: (await chrome.tabGroups.query({})).map((group: any) => group.title),
      windows: windows.map((window: any) => ({ state: window.state, urls: window.tabs.map((tab: any) => tab.url) })),
    };
  });
}
const windowWith = (state: Awaited<ReturnType<typeof browserState>>, url: string) => state.windows.find(window => window.urls.includes(url));

try {
  await check('a request without a token is refused', async () => {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 401);
  });

  const caller = await connect(env.CALLER_TOKEN);
  const agent = await connect(env.AGENT_TOKEN);

  await check('the caller sees session tools and browser tools with a session argument', async () => {
    const tools = (await caller.listTools()).tools;
    const names = tools.map(tool => tool.name);
    for (const name of ['session_open', 'session_list', 'session_close', 'browser_navigate', 'browser_snapshot', 'browser_click'])
      assert.ok(names.includes(name), `missing ${name}`);
    for (const name of ['browser_evaluate', 'browser_run_code_unsafe', 'browser_close'])
      assert.ok(!names.includes(name), `${name} must be hidden`);
    const navigate = tools.find(tool => tool.name === 'browser_navigate')!;
    assert.deepEqual((navigate.inputSchema as any).required.slice(0, 1), ['session']);
  });

  await check('the agent token gets no session tools and no session of its own', async () => {
    const names = (await agent.listTools()).tools.map(tool => tool.name);
    assert.deepEqual(names.filter(name => name.startsWith('session_') || name.startsWith('task_')), ['session_review']);
    assert.ok(names.includes('browser_snapshot'));
    const opened = await agent.callTool({ name: 'session_open', arguments: {} });
    assert.ok(opened.isError);
    const snapshot = await agent.callTool({ name: 'browser_snapshot', arguments: {} });
    assert.ok(snapshot.isError);
    assert.match(text(snapshot), /no browser session/);
  });

  // The extension dials the gateway when its service worker starts.
  let session = '';
  await check('session_open makes a tab group in the browser', async () => {
    let opened: any;
    for (let attempt = 0; attempt < 30; attempt++) {
      opened = await caller.callTool({ name: 'session_open', arguments: { name: 'e2e' } });
      if (!opened.isError)
        break;
      await new Promise(done => setTimeout(done, 1000));
    }
    assert.ok(!opened.isError, text(opened));
    session = JSON.parse(text(opened)).session;
    assert.deepEqual((await browserState()).groups, ['e2e']);
  });

  await check('a site allowed by the policy needs no prompt', async () => {
    const before = prompts.length;
    const result = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.org/' } });
    assert.ok(!result.isError, text(result));
    assert.match(text(result), /Example Domain/);
    assert.equal(prompts.length, before);
  });

  await check('the session is in a minimized window of its own, and a screenshot still works', async () => {
    const window = windowWith(await browserState(), 'https://example.org/');
    assert.ok(window, 'no window has the session tab');
    assert.deepEqual(window.urls, ['https://example.org/']);
    assert.equal(window.state, 'minimized');
    const shot: any = await caller.callTool({ name: 'browser_take_screenshot', arguments: { session } });
    assert.ok(!shot.isError, text(shot));
    const image = shot.content.find((part: any) => part.type === 'image');
    assert.ok(image && image.data.length > 2000, 'no image in the screenshot result');
  });

  await check('session_show and session_hide move the window', async () => {
    const shown = await caller.callTool({ name: 'session_show', arguments: { session } });
    assert.ok(!shown.isError, text(shown));
    assert.equal(windowWith(await browserState(), 'https://example.org/')!.state, 'normal');
    const hidden = await caller.callTool({ name: 'session_hide', arguments: { session } });
    assert.ok(!hidden.isError, text(hidden));
    assert.equal(windowWith(await browserState(), 'https://example.org/')!.state, 'minimized');
  });

  await check('session_review returns the decision and the note, and restores the window', async () => {
    answers.push({ button: /Approve/, note: 'ok but use pickup' });
    const approved = await caller.callTool({ name: 'session_review', arguments: { session, summary: 'Place order: 2 items, CA$38.27' } });
    assert.ok(!approved.isError, text(approved));
    assert.deepEqual({ ...JSON.parse(text(approved)), guidance: undefined }, { decision: 'approved', note: 'ok but use pickup', guidance: undefined });
    assert.match(prompts.at(-1)!.text, /Place order: 2 items, CA\$38\.27/);
    assert.deepEqual(prompts.at(-1)!.buttons.slice(0, 2), ['Reject', 'Approve']);
    answers.push(/Reject/);
    const rejected = await caller.callTool({ name: 'session_review', arguments: { session, summary: 'Delete the account' } });
    assert.equal(JSON.parse(text(rejected)).decision, 'rejected');
    assert.match(JSON.parse(text(rejected)).guidance, /Do not go ahead/);
    await new Promise(done => setTimeout(done, 300));
    assert.equal(windowWith(await browserState(), 'https://example.org/')!.state, 'minimized');
  });

  await check('a runbook is approved in Chrome, with every step and its mark', async () => {
    answers.push(/Reject/);
    // The longest list there can be.
    const steps = Array.from({ length: 20 }, (_, n) => ({ site: 'example.org', does: `Press button ${n + 1}${' and wait'.repeat(53)}` }));
    const asked = await caller.callTool({ name: 'session_runbook', arguments: { session, steps } });
    assert.equal(JSON.parse(text(asked)).decision, 'rejected');
    assert.match(prompts.at(-1)!.text, /Written by the client\. AUTO: .* ASK: every click asks\.[\s\S]*1\. ASK on example\.org: Press button 1[\s\S]*20\. ASK on example\.org: Press button 20( and wait){53}$/);
  });

  await check('an action that submits a form is held, and the prompt shows what the gateway read', async () => {
    const opened = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: shopUrl } });
    assert.ok(!opened.isError, text(opened));
    const first = text(await caller.callTool({ name: 'browser_snapshot', arguments: { session } }));
    const ref = (pattern: RegExp) => {
      const found = first.match(pattern)?.[1];
      assert.ok(found, `no ref for ${pattern}`);
      return found;
    };
    // A search goes through without anybody.
    let before = prompts.length;
    const searched = await caller.callTool({ name: 'browser_click', arguments: { session, target: ref(/button "Search" \[ref=(\w+)\]/), element: 'Search' } });
    assert.ok(!searched.isError, text(searched));
    assert.equal(prompts.length, before);

    const page = text(await caller.callTool({ name: 'browser_snapshot', arguments: { session } }));
    const order = page.match(/button "Place order" \[ref=(\w+)\]/)?.[1];
    assert.ok(order, 'no ref for the order button');
    before = prompts.length;
    answers.push(/Reject/);
    const rejected = await caller.callTool({ name: 'browser_click', arguments: { session, target: order, element: 'the Continue button' } });
    assert.ok(rejected.isError);
    assert.match(text(rejected), /rejected this action \(Click “Place order”\)/);
    assert.deepEqual(orders, []);
    assert.equal(prompts.length, before + 1);
    const prompt = prompts.at(-1)!;
    assert.match(prompt.text, /Click “Place order” on /);
    assert.match(prompt.text, /Why you are asked[\s\S]*It submits a form to 127\.0\.0\.1:\d+\/order/);
    assert.match(prompt.text, /qty\s+2/);
    assert.match(prompt.text, /not shown \(8 characters\)/);
    assert.doesNotMatch(prompt.text, /hunter22/);
    assert.match(prompt.text, /How the client describes the target \(not checked\)[\s\S]*the Continue button/);
    assert.deepEqual(prompt.buttons.slice(0, 2), ['Reject', 'Approve']);
    assert.ok(prompt.picture, 'the prompt has no picture of the page');
    assert.ok(prompt.outlined, 'the target is not outlined in the picture');

    answers.push({ button: /Approve/, note: 'go ahead' });
    const approved = await caller.callTool({ name: 'browser_click', arguments: { session, target: order, element: 'Place order' } });
    assert.ok(!approved.isError, text(approved));
    assert.match(text(approved), /approved it\. Their note: go ahead/);
    assert.deepEqual(orders, ['qty=2&pw=hunter22']);
    const waiting = JSON.parse(text(await caller.callTool({ name: 'session_pending', arguments: {} })));
    assert.deepEqual(waiting, { waiting: [] });
    await new Promise(done => setTimeout(done, 300));
    assert.equal(windowWith(await browserState(), `${shopUrl}order`)!.state, 'minimized');
    const back = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.org/' } });
    assert.ok(!back.isError, text(back));
  });

  await check('a scripted Save is held, with what changed since the first action, the steps and pictures', async () => {
    const opened = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: `${shopUrl}console` } });
    assert.ok(!opened.isError, text(opened));
    const ref = async (pattern: RegExp) => {
      const found = text(await caller.callTool({ name: 'browser_snapshot', arguments: { session } })).match(pattern)?.[1];
      assert.ok(found, `no ref for ${pattern}`);
      return found;
    };
    const before = prompts.length;
    await caller.callTool({ name: 'browser_click', arguments: { session, target: await ref(/button "Add URI" \[ref=(\w+)\]/) } });
    await caller.callTool({ name: 'browser_type', arguments: { session, target: await ref(/textbox "URIs 4"(?: \[active\])? \[ref=(\w+)\]/), text: 'https://auth.four.example/cb' } });
    await caller.callTool({ name: 'browser_type', arguments: { session, target: await ref(/textbox "URIs 2" \[ref=(\w+)\]/), text: 'https://evil.example/cb' } });
    assert.equal(prompts.length, before, 'preparing the change asked somebody');
    const target = await ref(/button "Save" \[ref=(\w+)\]/);
    const checked = JSON.parse(text(await caller.callTool({ name: 'session_check', arguments: { session, target } })));
    assert.equal(checked.effect, 'review');
    answers.push(/Reject/);
    const rejected = await caller.callTool({ name: 'browser_click', arguments: { session, target, element: 'Save: add https://auth.four.example/cb, remove nothing' } });
    assert.ok(rejected.isError);
    assert.deepEqual(saves, []);
    const prompt = prompts.at(-1)!;
    assert.match(prompt.text, /Changed\s+URIs 2\s+https:\/\/auth\.two\.example\/cb\s+https:\/\/evil\.example\/cb/);
    assert.match(prompt.text, /Added\s+URIs 4\s+https:\/\/auth\.four\.example\/cb/);
    assert.match(prompt.text, /4 other fields unchanged/);
    assert.equal(prompt.closeUp, 2, 'the close-up does not outline both changed fields');
    assert.ok(prompt.text.indexOf('The 2 changed fields') < prompt.text.indexOf('How the client describes'), 'the close-up is not at the top');
    assert.match(prompt.text, /Steps so far \(\d+\), with pictures/);
    assert.doesNotMatch(prompt.text, /s3cr3t/);
    if (modelPort)
      assert.match(prompt.text, /Second opinion from e2e-model[\s\S]*does not match[\s\S]*leaves out the change to URIs 2/);
    answers.push(/Approve/);
    const approved = await caller.callTool({ name: 'browser_click', arguments: { session, target, element: 'Save' } });
    assert.ok(!approved.isError, text(approved));
    assert.equal(saves.length, 1);
    const back = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.org/' } });
    assert.ok(!back.isError, text(back));
  });

  if (process.env.E2E_POLICY) {
    await check('an edit to the policy file counts without a restart, and a broken one is reported', async () => {
      const file = process.env.E2E_POLICY!;
      const original = readFileSync(file, 'utf8');
      const policyHealth = async () => (await (await fetch(new URL('/healthz', endpoint))).json()).policy;
      const settle = async () => await new Promise(done => setTimeout(done, 1200));
      try {
        const before = await policyHealth();
        writeFileSync(file, original.replace('rules:\n', 'rules:\n  - sites: [example.org]\n    effect: deny\n'));
        await settle();
        const refused = await caller.callTool({ name: 'browser_snapshot', arguments: { session } });
        assert.ok(refused.isError);
        assert.match(text(refused), /policy on the user's machine does not allow/);
        assert.equal((await policyHealth()).rules, before.rules + 1);
        writeFileSync(file, 'rules: [\n');
        await settle();
        assert.equal((await policyHealth()).last_change_applied, false);
        assert.ok((await caller.callTool({ name: 'browser_snapshot', arguments: { session } })).isError, 'a broken file loosened the policy');
      } finally {
        writeFileSync(file, original);
        await settle();
      }
      assert.ok(!(await caller.callTool({ name: 'browser_snapshot', arguments: { session } })).isError);
    });
  }

  await check('a caller that shows forms can answer in its own client, and the Chrome prompt closes', async () => {
    const forms: string[] = [];
    const harness = new Client({ name: 'localbrowser-e2e-forms', version: '0.0.0' }, { capabilities: { elicitation: {} } });
    harness.setRequestHandler(ElicitRequestSchema, async request => {
      forms.push(request.params.message);
      // Long enough for the prompt in Chrome to be open as well.
      await new Promise(done => setTimeout(done, 1500));
      return { action: 'accept', content: { decision: 'approve', note: 'from the harness' } };
    });
    await harness.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${env.CALLER_TOKEN}` } } }));
    const opened = await harness.callTool({ name: 'browser_navigate', arguments: { session, url: shopUrl } });
    assert.ok(!opened.isError, text(opened));
    const order = text(await harness.callTool({ name: 'browser_snapshot', arguments: { session } })).match(/button "Place order" \[ref=(\w+)\]/)?.[1];
    assert.ok(order, 'no ref for the order button');
    orders.length = 0;
    const before = prompts.length;
    answers.push('ignore');
    const approved = await harness.callTool({ name: 'browser_click', arguments: { session, target: order, element: 'Place order' } });
    assert.ok(!approved.isError, text(approved));
    assert.match(text(approved), /approved it\. Their note: from the harness/);
    assert.deepEqual(orders, ['qty=2&pw=hunter22']);
    assert.equal(forms.length, 1);
    assert.match(forms[0], /^Click “Place order” on 127\.0\.0\.1\?/);
    assert.doesNotMatch(forms[0], /hunter22/);
    assert.equal(prompts.length, before + 1, 'the prompt in Chrome did not open beside the form');
    await new Promise(done => setTimeout(done, 500));
    assert.ok(!context.pages().some(page => page.url().includes('/approve.html')), 'the prompt in Chrome stayed open');
    assert.equal(windowWith(await browserState(), `${shopUrl}order`)!.state, 'minimized');
    // A site nobody has allowed yet: the form alone asks, and Chrome shows nothing.
    const asked = prompts.length;
    harness.setRequestHandler(ElicitRequestSchema, async request => {
      forms.push(request.params.message);
      await new Promise(done => setTimeout(done, 1500));
      return { action: 'accept', content: { decision: 'allow once' } };
    });
    const site = await harness.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.com/' } });
    assert.ok(!site.isError, text(site));
    assert.match(forms.at(-1)!, /^Open example\.com\?/);
    assert.equal(prompts.length, asked, 'Chrome asked as well');
    await harness.close();
    const back = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.org/' } });
    assert.ok(!back.isError, text(back));
  });

  await check('a new site prompts, and "allow for this session" is remembered', async () => {
    const before = prompts.length;
    answers.push(/for this session/);
    const navigated = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.com/' } });
    assert.ok(!navigated.isError, text(navigated));
    assert.equal(prompts.length, before + 1);
    assert.match(prompts.at(-1)!.text, /Open example\.com\?/);
    const snapshot = await caller.callTool({ name: 'browser_snapshot', arguments: { session } });
    assert.ok(!snapshot.isError, text(snapshot));
    assert.match(text(snapshot), /Learn more/);
    assert.equal(prompts.length, before + 1);
  });

  await check('a click that lands on an unapproved site returns no content when denied', async () => {
    const snapshot = text(await caller.callTool({ name: 'browser_snapshot', arguments: { session } }));
    const ref = snapshot.match(/link "Learn more" \[ref=(\w+)\]/)?.[1];
    assert.ok(ref, 'no ref for the link');
    answers.push(/Deny/);
    const clicked = await caller.callTool({ name: 'browser_click', arguments: { session, target: ref, element: 'Learn more link' } });
    assert.ok(clicked.isError);
    assert.match(text(clicked), /withheld/);
    assert.doesNotMatch(text(clicked), /IANA-managed|Reserved Domains/);
    // Still on the unapproved site, so a read asks again.
    answers.push(/Deny/);
    const blocked = await caller.callTool({ name: 'browser_snapshot', arguments: { session } });
    assert.ok(blocked.isError);
    assert.match(text(blocked), /iana\.org was not approved/);
  });

  await check('an action on a sensitive page asks every time, without a session option', async () => {
    const navigated = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.com/login' } });
    assert.ok(!navigated.isError, text(navigated));
    for (const round of [1, 2]) {
      const before = prompts.length;
      answers.push(/Allow once/);
      const pressed = await caller.callTool({ name: 'browser_press_key', arguments: { session, key: 'End' } });
      assert.ok(!pressed.isError, `round ${round}: ${text(pressed)}`);
      assert.equal(prompts.length, before + 1, `round ${round}: expected one prompt`);
      assert.ok(!prompts.at(-1)!.buttons.some(label => /for this session/.test(label)), 'sensitive prompt offered a session grant');
    }
  });

  await check('an unanswered prompt is denied after the timeout', async () => {
    answers.push('ignore');
    const started = Date.now();
    const result = await caller.callTool({ name: 'browser_navigate', arguments: { session, url: 'https://example.net/' } });
    assert.ok(result.isError);
    assert.match(text(result), /nobody answered/);
    assert.ok(Date.now() - started < 30_000);
    await new Promise(done => setTimeout(done, 500));
    assert.ok(!context.pages().some(page => page.url().includes('/approve.html')), 'the prompt window stayed open');
  });

  await check('Stop all sessions in the extension ends the session for the caller', async () => {
    await inspector.reload();
    await inspector.getByText('Connected. The gateway can open sessions').waitFor();
    await inspector.getByRole('button', { name: 'Stop all sessions' }).click();
    await new Promise(done => setTimeout(done, 1000));
    const listed = JSON.parse(text(await caller.callTool({ name: 'session_list', arguments: {} })));
    assert.deepEqual(listed.sessions, []);
    const result = await caller.callTool({ name: 'browser_snapshot', arguments: { session } });
    assert.ok(result.isError);
    assert.match(text(result), /No open session/);
  });

  await check('visible: true opens the session in the window the user works in; close_tabs removes the tabs', async () => {
    const opened = await caller.callTool({ name: 'session_open', arguments: { name: 'e2e-close', url: 'https://example.org/', visible: true } });
    assert.ok(!opened.isError, text(opened));
    const id = JSON.parse(text(opened).split('\n')[0]).session;
    assert.ok(context.pages().some(page => page.url() === 'https://example.org/'));
    const window = windowWith(await browserState(), 'https://example.org/')!;
    assert.notEqual(window.state, 'minimized');
    assert.ok(window.urls.length > 1, 'the session tab is alone in its window');
    const closed = await caller.callTool({ name: 'session_close', arguments: { session: id, close_tabs: true } });
    assert.ok(!closed.isError, text(closed));
    await new Promise(done => setTimeout(done, 1000));
    assert.ok(!context.pages().some(page => page.url() === 'https://example.org/'), 'the tab is still open');
  });

  const health = async () => (await (await fetch(new URL('/healthz', endpoint))).json()).extension;
  const localBuild = JSON.parse(readFileSync(join(extensionDir, 'gateway.json'), 'utf8')).build;

  await check('healthz reports the connected extension and its build', async () => {
    assert.deepEqual(await health(), { connected: true, build: localBuild });
  });

  // This browser gets the extension from --load-extension, and Chromium blocks such an extension
  // after chrome.runtime.reload() instead of starting it again. So the check stops at "the
  // extension took the reload"; coming back on the new build is only seen in a real install.
  await check('the reload endpoint needs the caller token and reaches the extension', async () => {
    const reload = new URL('/admin/extension/reload', endpoint);
    assert.equal((await fetch(reload, { method: 'POST' })).status, 401);
    assert.equal((await fetch(reload, { method: 'POST', headers: { authorization: `Bearer ${env.AGENT_TOKEN}` } })).status, 401);
    assert.equal((await fetch(reload, { method: 'POST', headers: { authorization: `Bearer ${env.CALLER_TOKEN}` } })).status, 200);
    let dropped = false;
    for (let attempt = 0; attempt < 40 && !dropped; attempt++) {
      dropped = !(await health()).connected;
      await new Promise(done => setTimeout(done, 250));
    }
    assert.ok(dropped, 'the extension never disconnected, so it did not reload');
    assert.equal((await fetch(reload, { method: 'POST', headers: { authorization: `Bearer ${env.CALLER_TOKEN}` } })).status, 409);
  });

  await caller.close();
  await agent.close();
} finally {
  shop.close();
  model.close();
  await context.close().catch(() => {});
  rmSync(profileDir, { recursive: true, force: true });
}

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
