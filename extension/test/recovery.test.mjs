import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { OwnedTab } from '../src/ownedTab.ts';

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const claimed = [];
  const tab = { id: 42, url: 'https://example.test/' };
  const noop = async () => {};
  globalThis.chrome = {
    tabs: { get: async () => tab },
    debugger: { attach: noop, detach: noop },
    action: { setTitle: noop, setBadgeText: noop, setBadgeBackgroundColor: noop },
  };
  t.after(() => { delete globalThis.chrome; });
  const owner = new OwnedTab(tab, { tabDetached() {}, tabClaimed(item) { claimed.push(item.id); } }, false);
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { owner, tab, claimed, tick };
}

test('two close events during login still recover the same tab', async t => {
  const { owner, claimed, tick } = fixture(t);
  await owner.attach('1.3');
  owner.didDetachDebugger('target_closed');
  await tick(160);
  assert.deepEqual(claimed, [42]);
  await owner.attach('1.3');
  owner.didDetachDebugger('target_closed');
  await tick(4000);
  assert.deepEqual(claimed, [42, 42]);
});

test('user cancellation cancels pending recovery', async t => {
  const { owner, claimed, tick } = fixture(t);
  owner.didDetachDebugger('target_closed');
  owner.didDetachDebugger('canceled_by_user');
  await tick(4000);
  assert.deepEqual(claimed, []);
});

test('a tab released from the group stays released', async t => {
  const { owner, claimed, tick } = fixture(t);
  owner.didDetachDebugger('target_closed');
  await owner.dispose();
  await tick(4000);
  assert.deepEqual(claimed, []);
});

test('a tab that another extension blocks comes back when the block ends', async t => {
  const { owner, claimed, tick } = fixture(t);
  await owner.attach('1.3');
  assert.equal(owner.reconnecting, false);
  owner.didDetachDebugger('target_closed');
  // Two minutes with a passkey prompt on the page.
  for (let i = 0; i < 60; i++) {
    await tick(2000);
    owner.attachFailed();
  }
  assert.ok(claimed.length > 50, `${claimed.length} tries`);
  assert.equal(owner.reconnecting, true);
  await tick(2000);
  await owner.attach('1.3');
  await tick(1100);
  assert.equal(owner.reconnecting, false);
  const tries = claimed.length;
  await tick(10_000);
  assert.equal(claimed.length, tries);
  // The next loss starts with quick tries again.
  owner.didDetachDebugger('target_closed');
  await tick(160);
  assert.equal(claimed.length, tries + 1);
});

test('recovery ends after ten minutes, or when Chrome keeps dropping the tab', async t => {
  const { owner, claimed, tick } = fixture(t);
  await owner.attach('1.3');
  owner.didDetachDebugger('target_closed');
  for (let i = 0; i < 310; i++) {
    await tick(2000);
    owner.attachFailed();
  }
  assert.equal(owner.reconnecting, false);
  const tries = claimed.length;
  await tick(10_000);
  assert.equal(claimed.length, tries);
  // Connected and dropped at once, over and over: each one flashes Chrome's debugging bar.
  await owner.attach('1.3');
  await tick(4000);
  const before = claimed.length;
  for (let i = 0; i < 30; i++) {
    owner.didDetachDebugger('target_closed');
    await tick(2000);
    if (claimed.length > before + i)
      await owner.attach('1.3');
  }
  assert.equal(claimed.length, before + 10);
  assert.equal(owner.reconnecting, false);
});

test('cancelling during a pending tab lookup also blocks later navigation', async t => {
  const { owner, claimed, tick, tab } = fixture(t);
  owner.didDetachDebugger('target_closed');
  t.mock.timers.tick(150);
  owner.didDetachDebugger('canceled_by_user');
  await tick(100);
  owner.didNavigate(tab);
  assert.deepEqual(claimed, []);
});

test('Cancel on the debugging bar also ends the recovery of a lost tab', async t => {
  const { tab, claimed, tick } = fixture(t);
  // The bundler resolves imports without an ending, and Node does not.
  const hooks = registerHooks({ resolve: (name, context, next) => next(/^\.\.?\/[^.]+$/.test(name) ? `${name}.ts` : name, context) });
  t.after(() => hooks.deregister());
  const { TabRegistry } = await import('../src/tabRegistry.ts');
  const handlers = new Map();
  const event = name => ({ name });
  Object.assign(globalThis.chrome.tabs, { onCreated: event('created'), onRemoved: event('removed'), onUpdated: event('updated') });
  Object.assign(globalThis.chrome.debugger, { onEvent: event('event'), onDetach: event('detach'), getTargets: async () => [] });
  const registry = new TabRegistry({ add: ({ name }, handler) => handlers.set(name, handler) });
  const session = { tabDetached() {}, tabClaimed(item) { claimed.push(item.id); } };
  registry.claim(tab, session);
  registry.claim({ ...tab, id: 43 }, session);
  registry.claim({ ...tab, id: 44 }, session);
  await registry.ownedTab(42).attach('1.3');
  await registry.ownedTab(43).attach('1.3');
  handlers.get('detach')({ tabId: 42 }, 'target_closed');
  assert.equal(registry.ownedTab(42).reconnecting, true);
  handlers.get('detach')({ tabId: 43 }, 'canceled_by_user');
  assert.equal(registry.ownedTab(42).reconnecting, false);
  claimed.length = 0;
  await tick(60_000);
  handlers.get('updated')(42, { url: tab.url }, tab);
  assert.deepEqual(claimed, []);
});

test("a lost tab on one of Chrome's own pages is not called reconnecting, and returns when it leaves", async t => {
  const { owner, tab, claimed, tick } = fixture(t);
  await owner.attach('1.3');
  const site = tab.url;
  tab.url = 'chrome://settings/';
  owner.didDetachDebugger('target_closed');
  await tick(4000);
  assert.equal(owner.reconnecting, false);
  tab.url = site;
  owner.didNavigate(tab);
  assert.deepEqual(claimed, [42]);
  assert.equal(owner.reconnecting, true);
  // Attached, and the client is still setting the page up.
  await owner.attach('1.3');
  assert.equal(owner.reconnecting, true);
  await tick(1100);
  assert.equal(owner.reconnecting, false);
});

test('Cancel wins over a debugger that is just being attached', async t => {
  const { owner } = fixture(t);
  owner.didDetachDebugger('target_closed');
  let attached;
  let detached = 0;
  globalThis.chrome.debugger.attach = () => new Promise(resolve => { attached = resolve; });
  globalThis.chrome.debugger.detach = async () => { detached++; };
  const attaching = owner.attach('1.3');
  owner.cancelRecovery();
  attached();
  await assert.rejects(attaching);
  assert.equal(detached, 1);
});
