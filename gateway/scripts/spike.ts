// Bridge spike: proves the path container → extension → host Chrome end to end.
// Pass: a tab group opens in the browser, a page loads, and browser_snapshot returns its tree.
//
//   node scripts/spike.ts [url]

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { chromium } from 'playwright';

import { ExtensionBridge } from '../src/bridge/extension.ts';

const url = process.argv[2] ?? 'https://example.com/';
const secret = process.env.EXTENSION_SECRET;
const extensionId = process.env.EXTENSION_ID;
if (!secret || !extensionId)
  throw new Error('EXTENSION_SECRET and EXTENSION_ID must be set (see .env).');

const bridge = new ExtensionBridge({ port: Number(process.env.BRIDGE_PORT ?? 8788), secret, extensionId, log: console.error });
await bridge.start();
await bridge.waitForExtension(120_000);

const session = await bridge.openSession({ title: 'spike', color: 'cyan' });
console.error(`spike: session ${session.id} open`);

const browser = await chromium.connectOverCDP(session.endpoint, { noDefaults: true } as any);
const context = browser.contexts()[0];
console.error(`spike: playwright attached, ${context.pages().length} page(s)`);

const server = await createConnection({ capabilities: [] } as any, async () => context);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: 'localbrowser-spike', version: '0.0.0' });
await client.connect(clientTransport);

const tools = (await client.listTools()).tools.map(tool => tool.name);
console.error(`spike: ${tools.length} tools: ${tools.join(', ')}`);

const text = (result: any) => result.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

const navigated = await client.callTool({ name: 'browser_navigate', arguments: { url } });
console.error(`spike: navigate isError=${!!navigated.isError}`);
const snapshot = await client.callTool({ name: 'browser_snapshot', arguments: {} });
console.log(text(snapshot).slice(0, 2000));

const listed = await bridge.request('sessions.list');
console.error(`spike: extension reports ${JSON.stringify(listed)}`);

const ok = !navigated.isError && !snapshot.isError && text(snapshot).length > 0;
await client.close();
await browser.close();
bridge.closeSession(session.id);
await bridge.stop();
console.error(ok ? 'spike: PASS' : 'spike: FAIL');
process.exit(ok ? 0 : 1);
