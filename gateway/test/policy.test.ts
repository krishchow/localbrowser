import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_POLICY, decide, siteOf, toolClass, validatePolicy } from '../src/policy.ts';

const call = (tool: string, url: string, readOnly = false, role: 'caller' | 'agent' = 'caller') => decide(DEFAULT_POLICY, { role, tool, readOnly, url }).effect;

test('default policy asks for ordinary pages', () => {
  assert.equal(call('browser_snapshot', 'https://example.com/', true), 'ask');
  assert.equal(call('browser_navigate', 'https://example.com/'), 'ask');
  assert.equal(call('browser_click', 'https://example.com/products'), 'ask');
});

test('default policy denies code tools everywhere', () => {
  assert.equal(call('browser_evaluate', 'https://example.com/'), 'deny');
  assert.equal(call('browser_run_code_unsafe', 'https://example.com/checkout'), 'deny');
});

test('actions on sensitive pages ask every time, reads do not', () => {
  assert.equal(call('browser_click', 'https://shop.example/checkout/step-2'), 'ask-always');
  assert.equal(call('browser_type', 'https://example.com/Login'), 'ask-always');
  assert.equal(call('browser_snapshot', 'https://shop.example/checkout', true), 'ask');
  assert.equal(call('browser_navigate', 'https://shop.example/checkout'), 'ask');
});

test('first matching rule wins, with site patterns and roles', () => {
  const policy = validatePolicy({
    default: 'ask',
    rules: [
      { roles: ['agent'], sites: ['*.bank.example'], effect: 'deny' },
      { sites: ['*.wikipedia.org', 'docs.example'], tools: ['read', 'navigate'], effect: 'allow' },
    ],
  });
  const effect = (role: 'caller' | 'agent', tool: string, url: string, readOnly = false) => decide(policy, { role, tool, readOnly, url }).effect;
  assert.equal(effect('agent', 'browser_snapshot', 'https://my.bank.example/', true), 'deny');
  assert.equal(effect('agent', 'browser_snapshot', 'https://bank.example/', true), 'deny');
  assert.equal(effect('caller', 'browser_snapshot', 'https://my.bank.example/', true), 'ask');
  assert.equal(effect('caller', 'browser_snapshot', 'https://en.wikipedia.org/wiki/X', true), 'allow');
  assert.equal(effect('caller', 'browser_navigate', 'https://www.docs.example/a'), 'allow');
  assert.equal(effect('caller', 'browser_click', 'https://en.wikipedia.org/wiki/X'), 'ask');
  assert.equal(effect('caller', 'browser_snapshot', 'https://notwikipedia.org/', true), 'ask');
});

test('siteOf and toolClass', () => {
  assert.equal(siteOf('https://www.Example.com:8443/a?b'), 'example.com');
  assert.equal(siteOf('about:blank'), 'about:blank');
  assert.equal(siteOf('file:///etc/passwd'), 'file:');
  assert.equal(siteOf('not a url'), 'invalid-url');
  assert.equal(toolClass('browser_tabs', false), 'navigate');
  assert.equal(toolClass('browser_take_screenshot', true), 'read');
  assert.equal(toolClass('browser_fill_form', false), 'act');
  assert.equal(toolClass('browser_evaluate', false), 'code');
});

test('validatePolicy rejects bad files', () => {
  assert.throws(() => validatePolicy({ default: 'maybe' }), /default must be/);
  assert.throws(() => validatePolicy({ rules: [{ sites: ['*'] }] }), /needs an effect/);
  assert.throws(() => validatePolicy({ rules: [{ urls: ['('], effect: 'deny' }] }));
  assert.throws(() => validatePolicy('nope'), /mapping/);
});

test('the reviewer in the policy file is optional and checked', () => {
  assert.equal(validatePolicy({}).reviewer, undefined);
  assert.equal(validatePolicy({ reviewer: { command: ' ' } }).reviewer, undefined);
  assert.deepEqual(validatePolicy({ reviewer: { command: ' node r.mjs ' } }).reviewer, { command: 'node r.mjs', timeout_seconds: 60, on_no: 'stop' });
  assert.deepEqual(validatePolicy({ reviewer: { command: 'x', timeout_seconds: 5, on_no: 'ask' } }).reviewer, { command: 'x', timeout_seconds: 5, on_no: 'ask' });
  for (const reviewer of ['x', { comand: 'x' }, { command: 1 }, { command: 'x', timeout_seconds: 0 }, { command: 'x', timeout_seconds: '5' }, { command: 'x', on_no: 'allow' }])
    assert.throws(() => validatePolicy({ reviewer }), /policy: reviewer/, JSON.stringify(reviewer));
});

test('a policy file that leaves out the rules keeps the built-in ones', () => {
  assert.deepEqual(validatePolicy({ approval_timeout_seconds: 60 }).rules, DEFAULT_POLICY.rules);
  assert.deepEqual(validatePolicy({ approval_timeout_seconds: 60, rules: null }).rules, DEFAULT_POLICY.rules);
  assert.deepEqual(validatePolicy({ rules: [] }).rules, []);
});
