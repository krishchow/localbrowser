import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { loadConfig } from '../src/config.ts';
import { OpenCode } from '../src/dispatch/opencode.ts';
import { Tasks, answer, steps } from '../src/tasks.ts';

import type { AddressInfo } from 'node:net';
import type { OpenCodeMessage } from '../src/dispatch/opencode.ts';

const PASSWORD = 'p'.repeat(40);

// A stand-in for `opencode serve` with the response shapes seen from v2.6.7.
async function fakeOpenCode() {
  const state = {
    link: { status: 'connected' } as { status: string, error?: string },
    running: false,
    messages: [] as OpenCodeMessage[],
    calls: [] as string[],
    bodies: [] as any[],
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request)
      chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const send = (status: number, value: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (request.headers.authorization !== `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`)
      return send(401, { _tag: 'UnauthorizedError' });
    const path = request.url!.split('?')[0];
    state.calls.push(`${request.method} ${path}`);
    state.bodies.push(body);
    if (path === '/api/mcp')
      return send(200, { data: [{ name: 'gw', status: state.link }] });
    if (path === '/api/session' && request.method === 'POST')
      return send(200, { data: { id: 'ses_one' } });
    if (path === '/api/session/ses_one/prompt') {
      state.running = true;
      state.messages.unshift({ id: 'msg_user', type: 'user', text: body.text });
      return send(200, { data: { id: 'msg_user' } });
    }
    if (path === '/api/session/active')
      return send(200, { data: state.running ? { ses_one: { type: 'running' } } : {} });
    if (path === '/api/session/ses_one/message')
      return send(200, { data: state.messages, cursor: {} });
    if (path === '/api/session/ses_one/interrupt') {
      const interrupted = state.running;
      state.running = false;
      state.messages.unshift({ id: 'msg_idle', type: 'idle', outcome: 'interrupted' });
      return send(200, { interrupted });
    }
    send(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, url, close: () => new Promise(resolve => server.close(resolve)) };
}

function fakeSessions() {
  const all = new Map<string, any>();
  const closed: string[] = [];
  return {
    all, closed,
    registry: {
      open: async (options: { name?: string }) => {
        const session = { id: `s-${all.size + 1}`, name: options.name, agentSessionId: undefined };
        all.set(session.id, session);
        return session;
      },
      get: (id: string) => {
        if (!all.has(id))
          throw new Error(`No open session "${id}".`);
        return all.get(id);
      },
      byAgentSession: (id: string) => [...all.values()].find(session => session.agentSessionId === id),
      close: async (id: string) => { closed.push(id); all.delete(id); },
    } as any,
  };
}

async function setup(overrides: { timeoutMinutes?: number, password?: string } = {}) {
  const fake = await fakeOpenCode();
  const sessions = fakeSessions();
  const pending = new Set<string>();
  const opencode = new OpenCode({ url: fake.url + '/', password: overrides.password ?? PASSWORD, agent: 'browser', model: { providerID: 'local', id: 'qwen3.5-4b' }, mcpServer: 'gw' });
  const tasks = new Tasks({ opencode, sessions: sessions.registry, approvals: { pendingFor: id => pending.has(id) }, sessionWindow: 'hidden', timeoutMinutes: overrides.timeoutMinutes ?? 15, log: () => {} });
  return { fake, sessions, pending, tasks };
}

const toolCall = (name: string, input: object, status = 'completed') => ({ type: 'tool', name, input, state: { status } });
const assistant = (...content: any[]): OpenCodeMessage => ({ id: `msg_${Math.random()}`, type: 'assistant', content });
const idle = (outcome: string): OpenCodeMessage => ({ id: 'msg_idle', type: 'idle', outcome });

test('a task binds one browser session to the agent run, then reports its answer', async () => {
  const { fake, sessions, pending, tasks } = await setup();
  const started = await tasks.start({ prompt: '  find the hours on example.com  ' });
  assert.equal(started.status, 'running');
  const session = sessions.all.get(started.session);
  assert.equal(session.agentSessionId, 'ses_one');
  // Bound before the prompt went out.
  assert.deepEqual(fake.state.calls, ['GET /api/mcp', 'POST /api/session', 'POST /api/session/ses_one/prompt']);
  assert.deepEqual(fake.state.bodies[1].model, { providerID: 'local', id: 'qwen3.5-4b' });
  assert.equal(fake.state.bodies[1].agent, 'browser');
  assert.equal(fake.state.bodies[2].text, 'find the hours on example.com');

  fake.state.messages.unshift(assistant(toolCall('gw_browser_navigate', { url: 'https://example.com/hours' }), toolCall('gw_browser_click', { element: 'Show weekend hours', ref: 'e12' }, 'error')));
  assert.equal((await tasks.status(started.task)).status, 'running');
  pending.add(started.session);
  const waiting = await tasks.status(started.task);
  assert.equal(waiting.status, 'needs_approval');
  assert.deepEqual(waiting.steps, ['gw_browser_navigate https://example.com/hours', 'gw_browser_click Show weekend hours (failed)']);
  pending.clear();

  fake.state.messages.unshift(assistant({ type: 'text', text: ' Open 9 to 5 on weekends. ' }));
  fake.state.messages.unshift(idle('succeeded'));
  fake.state.running = false;
  const done = await tasks.status(started.task);
  assert.equal(done.status, 'done');
  assert.equal(done.answer, 'Open 9 to 5 on weekends.');
  // The agent's session id opens nothing once the task is over, and the result is remembered.
  assert.equal(session.agentSessionId, undefined);
  const calls = fake.state.calls.length;
  assert.deepEqual(await tasks.status(started.task), done);
  assert.equal(fake.state.calls.length, calls);
  await fake.close();
});

test('a queued prompt that has not started yet is still running', async () => {
  const { fake, tasks } = await setup();
  const started = await tasks.start({ prompt: 'x' });
  fake.state.running = false;
  assert.equal((await tasks.status(started.task)).status, 'running');
  await fake.close();
});

test('a clean stop with no answer is a failure, not a result', async () => {
  for (const [content, detail] of [[[], /without using the browser/], [[toolCall('gw_browser_snapshot', {})], /without giving an answer/]] as const) {
    const { fake, tasks } = await setup();
    const started = await tasks.start({ prompt: 'x' });
    fake.state.messages.unshift(assistant(...content), idle('succeeded'));
    fake.state.messages.reverse();
    fake.state.messages.sort((a, b) => Number(b.type === 'idle') - Number(a.type === 'idle'));
    fake.state.running = false;
    const view = await tasks.status(started.task);
    assert.equal(view.status, 'failed');
    assert.match(view.detail!, detail);
    await fake.close();
  }
});

test('a failed run reports the error', async () => {
  const { fake, tasks } = await setup();
  const started = await tasks.start({ prompt: 'x' });
  fake.state.messages.unshift({ id: 'm', type: 'assistant', content: [], error: { message: 'context window exceeded' } }, idle('failed'));
  fake.state.messages.sort((a, b) => Number(b.type === 'idle') - Number(a.type === 'idle'));
  fake.state.running = false;
  const view = await tasks.status(started.task);
  assert.equal(view.status, 'failed');
  assert.match(view.detail!, /context window exceeded/);
  await fake.close();
});

test('cancel interrupts the agent and takes its browser session away', async () => {
  const { fake, sessions, tasks } = await setup();
  const started = await tasks.start({ prompt: 'x' });
  const cancelled = await tasks.cancel(started.task);
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.detail!, /was stopped/);
  assert.ok(fake.state.calls.includes('POST /api/session/ses_one/interrupt'));
  assert.equal(sessions.all.get(started.session).agentSessionId, undefined);
  assert.equal((await tasks.status(started.task)).status, 'cancelled');
  await fake.close();
});

test('a task that runs too long is interrupted and fails', async () => {
  const { fake, tasks } = await setup({ timeoutMinutes: -1 });
  const started = await tasks.start({ prompt: 'x' });
  const view = await tasks.status(started.task);
  assert.equal(view.status, 'failed');
  assert.match(view.detail!, /without finishing/);
  assert.ok(fake.state.calls.includes('POST /api/session/ses_one/interrupt'));
  await fake.close();
});

test('nothing starts when the agent cannot reach the gateway, or the session is taken', async () => {
  const { fake, sessions, tasks } = await setup();
  fake.state.link = { status: 'failed', error: 'ECONNREFUSED' };
  await assert.rejects(tasks.start({ prompt: 'x' }), /cannot reach this gateway's tools \(failed: ECONNREFUSED\)/);
  assert.equal(sessions.all.size, 0);
  assert.deepEqual(fake.state.calls, ['GET /api/mcp']);

  fake.state.link = { status: 'connected' };
  await assert.rejects(tasks.start({ prompt: '   ' }), /needs a prompt/);
  const mine = await sessions.registry.open({ name: 'mine' });
  const first = await tasks.start({ prompt: 'x', session: mine.id });
  assert.equal(first.session, mine.id);
  await assert.rejects(tasks.start({ prompt: 'y', session: mine.id }), /already belongs to a running task/);
  await assert.rejects(tasks.status('t-nope'), /No task/);
  await fake.close();
});

test('a session the task opened is closed again if the agent host fails', async () => {
  const { fake, sessions, tasks } = await setup();
  await fake.close();
  await assert.rejects(tasks.start({ prompt: 'x' }), /agent host did not answer/);
  const wrong = await setup({ password: 'w'.repeat(40) });
  await assert.rejects(wrong.tasks.start({ prompt: 'x' }), /rejected the gateway's password/);
  assert.equal(sessions.all.size, 0);
  await wrong.fake.close();
});

test('steps and the answer come from assistant messages only', () => {
  const messages: OpenCodeMessage[] = [
    idle('succeeded'),
    assistant({ type: 'reasoning', text: 'hm' }, { type: 'text', text: 'final' }),
    assistant(...Array.from({ length: 20 }, (_, index) => toolCall(`gw_browser_step${index}`, {}))),
    { id: 'u', type: 'user', text: 'ignore me' },
  ];
  assert.equal(answer(messages), 'final');
  const listed = steps(messages);
  assert.equal(listed.length, 16);
  assert.equal(listed[0], '(5 earlier steps)');
  assert.equal(listed.at(-1), 'gw_browser_step19');
});

test('the agent host is optional and must be fully configured', () => {
  const base = { CALLER_TOKEN: 'c'.repeat(64), AGENT_TOKEN: 'a'.repeat(64), EXTENSION_SECRET: 's'.repeat(64), EXTENSION_ID: 'a'.repeat(32) };
  assert.equal(loadConfig(base).opencode, undefined);
  assert.equal(loadConfig({ ...base, OPENCODE_URL: ' ' }).opencode, undefined);
  const set = loadConfig({ ...base, OPENCODE_URL: 'http://host:4096', OPENCODE_PASSWORD: PASSWORD }).opencode!;
  assert.deepEqual(set.model, { providerID: 'local', id: 'qwen3.5-4b' });
  assert.equal(set.agent, 'browser');
  assert.throws(() => loadConfig({ ...base, OPENCODE_URL: 'http://host:4096' }), /OPENCODE_PASSWORD/);
  assert.throws(() => loadConfig({ ...base, OPENCODE_URL: 'host:4096', OPENCODE_PASSWORD: PASSWORD }), /OPENCODE_URL/);
  assert.throws(() => loadConfig({ ...base, OPENCODE_URL: 'http://host:4096', OPENCODE_PASSWORD: PASSWORD, OPENCODE_MODEL: 'nomodel' }), /provider\/model/);
});
