import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withoutValues } from '../src/action.ts';
import { summarizeArgs } from '../src/audit.ts';
import { loadConfig } from '../src/config.ts';
import { roleForToken } from '../src/server.ts';

const tokens = { caller: 'c'.repeat(64), agent: 'a'.repeat(64) };

test('bearer tokens map to roles', () => {
  assert.equal(roleForToken(tokens, `Bearer ${tokens.caller}`), 'caller');
  assert.equal(roleForToken(tokens, `bearer ${tokens.agent}`), 'agent');
  assert.equal(roleForToken(tokens, `Bearer ${'x'.repeat(64)}`), undefined);
  assert.equal(roleForToken(tokens, tokens.caller), undefined);
  assert.equal(roleForToken(tokens, undefined), undefined);
  assert.equal(roleForToken(tokens, 'Bearer '), undefined);
});

test('config refuses weak or shared secrets', () => {
  const good = { CALLER_TOKEN: tokens.caller, AGENT_TOKEN: tokens.agent, EXTENSION_SECRET: 's'.repeat(64), EXTENSION_ID: 'a'.repeat(32) };
  assert.equal(loadConfig(good).mcpPort, 8787);
  assert.throws(() => loadConfig({ ...good, CALLER_TOKEN: 'short' }), /CALLER_TOKEN/);
  assert.throws(() => loadConfig({ ...good, AGENT_TOKEN: tokens.caller }), /must differ/);
  assert.throws(() => loadConfig({ ...good, EXTENSION_ID: 'nope' }), /EXTENSION_ID/);
  assert.throws(() => loadConfig({ ...good, REVIEW_KEY: 'op-cli://Team/item/key' }), error => /still a reference/.test(String(error)) && !/Team/.test(String(error)));
  assert.equal(loadConfig({ ...good, REVIEW_KEY: 'a-key' }).mcpPort, 8787);
});

test('an address keeps the names in its query and loses the values', () => {
  assert.equal(withoutValues('https://a.example/x?role=admin&q=a%20b&q=c#top'), 'https://a.example/x?role=…&q=…#top');
  assert.equal(withoutValues('https://a.example/x#access_token=abc'), 'https://a.example/x#…');
  assert.equal(withoutValues('https://a.example/x'), 'https://a.example/x');
});

test('audit keeps typed text out of the log', () => {
  const summary = summarizeArgs({ target: 'e12', text: 'hunter2', element: 'Password field' });
  assert.equal(summary.target, 'e12');
  assert.equal(summary.element, 'Password field');
  assert.ok(!JSON.stringify(summary).includes('hunter2'));
});
