// Forward MCP in both directions, including form requests and cancellations. An agent may start
// before the login shell exports any variables, so the token comes from .env.
//
// The gateway cannot see files on this machine. For a playbook in a skill (runbook_file) this reads
// the file, checks it against GitHub and sends the gateway both. See playbook.ts.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readPlaybook } from './playbook.ts';

const { CALLER_TOKEN: token, EXTENSION_SECRET: secret, MCP_PORT: port = '8787' } = parseEnv(readFileSync(new URL('../../.env', import.meta.url), 'utf8'));
if (!token || token.length < 32 || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
  throw new Error('Check CALLER_TOKEN and MCP_PORT in the localbrowser .env');

// Same as brokerToken in src/config.ts.
const broker = secret && createHmac('sha256', secret).update('localbrowser stdio adapter').digest('hex');

const stdio = new StdioServerTransport();
const http = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${token}`, ...(broker ? { 'X-Localbrowser-Broker': broker } : {}) }, redirect: 'error' },
});

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  const timeout = setTimeout(() => process.exit(1), 2000);
  await http.terminateSession().catch(() => {});
  await Promise.allSettled([http.close(), stdio.close()]);
  clearTimeout(timeout);
}
function failed() {
  if (closing) return;
  console.error('localbrowser transport failed. Check the local gateway.');
  process.exitCode = 1;
  void close();
}
const META = 'localbrowser/playbook';
const cancelled = new Set();
const checking = new Set();
async function forward(message) {
  const args = message.method === 'tools/call' && message.params?.name === 'session_runbook' ? message.params.arguments : undefined;
  // Only this program may say where a playbook came from.
  if (message.params?._meta)
    delete message.params._meta[META];
  if (args?.runbook_file !== undefined) {
    checking.add(message.id);
    try {
      message.params._meta = { ...message.params._meta, [META]: await readPlaybook(args.runbook_file) };
    } catch (error) {
      const text = 'code' in error ? 'The playbook could not be read.' : error.message;
      return await stdio.send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }], isError: true } });
    } finally {
      checking.delete(message.id);
    }
    // The client gave up while GitHub was being asked, before the gateway knew of the call.
    if (cancelled.delete(message.id))
      return;
  }
  await http.send(message);
}
let initializeId;
stdio.onmessage = message => {
  if (message.method === 'notifications/cancelled' && checking.has(message.params?.requestId)) {
    cancelled.add(message.params.requestId);
    return;
  }
  if (message.method === 'initialize' && process.argv.includes('--one-prompt')) {
    // A terminal that cannot withdraw a displayed form needs serial prompts.
    const caps = message.params.capabilities;
    caps.experimental = { ...caps.experimental, 'localbrowser/onePrompt': {} };
  }
  if (message.method === 'initialize')
    initializeId = message.id;
  void forward(message).catch(failed);
};
http.onmessage = message => {
  if (message.id === initializeId && message.result?.protocolVersion)
    http.setProtocolVersion(message.result.protocolVersion);
  void stdio.send(message).catch(failed);
};
stdio.onerror = failed;
http.onerror = failed;
process.stdin.on('end', close);
process.on('SIGTERM', close);
process.on('SIGINT', close);
await http.start();
await stdio.start();
