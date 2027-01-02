import assert from 'node:assert/strict';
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

test('a transient attach failure retries, persistent failures stop', async t => {
  const { owner, claimed, tick } = fixture(t);
  await owner.attach('1.3');
  owner.didDetachDebugger('target_closed');
  for (let i = 0; i < 6; i++) {
    await tick(1000);
    owner.attachFailed();
  }
  assert.deepEqual(claimed, [42, 42, 42]);
  await owner.attach('1.3');
  await tick(4000);
  owner.didDetachDebugger('target_closed');
  await tick(160);
  assert.equal(claimed.length, 4);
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
