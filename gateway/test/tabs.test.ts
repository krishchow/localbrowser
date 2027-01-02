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
  const session = { id: 's-test', name: 'test', context, client, approvedSites: new Set(),
    currentPage: context.pages()[0] };
  trackPages(session);
  const box = new Toolbox({
    sessions: { playwrightTools: (await client.listTools()).tools, get: () => session } as any,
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
});
