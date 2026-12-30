// Smoke test against whatever browser has the extension: opens a session, reads its blank tab,
// closes it again. Touches no site, so it raises no approval prompt.
//   node gateway/scripts/smoke.ts
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const root = resolve(import.meta.dirname, '..', '..');
const env = Object.fromEntries(readFileSync(join(root, '.env'), 'utf8').split('\n').map(line => line.match(/^([A-Z0-9_]+)=(.*)$/)).filter(match => !!match).map(match => [match![1], match![2]]));
const client = new Client({ name: 'localbrowser-smoke', version: '0.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.MCP_PORT || 8787}/mcp`), { requestInit: { headers: { authorization: `Bearer ${env.CALLER_TOKEN}` } } }));
const text = (result: any): string => result.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

const opened: any = await client.callTool({ name: 'session_open', arguments: { name: 'smoke test' } });
if (opened.isError)
  throw new Error(`session_open failed: ${text(opened)}`);
const session = JSON.parse(text(opened)).session;
const snapshot: any = await client.callTool({ name: 'browser_snapshot', arguments: { session } });
const listed = JSON.parse(text(await client.callTool({ name: 'session_list', arguments: {} })));
const closed: any = await client.callTool({ name: 'session_close', arguments: { session, close_tabs: true } });
await client.close();
const ok = !snapshot.isError && /about:blank/.test(text(snapshot)) && listed.sessions.length >= 1 && !closed.isError;
console.log(JSON.stringify({ ok, session, snapshot_error: !!snapshot.isError, page: text(snapshot).match(/Page URL: (.*)/)?.[1], sessions_while_open: listed.sessions.length, closed: !closed.isError }));
process.exit(ok ? 0 : 1);
