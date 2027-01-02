import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalPrompter } from '../src/approvalPrompter.ts';
import { ControlChannel } from '../src/controlChannel.ts';

test('showing a session raises only its own pending prompt, without answering', async t => {
  const focused = [];
  let id = 0;
  globalThis.chrome = {
    windows: {
      onRemoved: { addListener() {} }, create: async () => ({ id: ++id }),
      update: async number => { focused.push(number); }, remove: async () => {},
    },
    runtime: { getURL: path => path },
  };
  t.after(() => { delete globalThis.chrome; });
  const manager = new ApprovalPrompter();
  const a = manager.request({ approvalId: 'a', showSession: 'session1' });
  const b = manager.request({ approvalId: 'b', showSession: 'session2' });
  await new Promise(resolve => setImmediate(resolve));
  await manager.focusFor('session1');
  await manager.focusFor('other');
  assert.deepEqual(focused, [1, 2, 1]);
  assert.ok(manager.details('a'));
  manager.denyAll();
  await manager.focusFor('session1');
  assert.equal(focused.length, 3);
  assert.equal((await a).decision, 'deny');
  assert.equal((await b).decision, 'deny');
});

test('cancellation during popup creation leaves no notification or focus change', async t => {
  let created;
  const removed = [];
  const unexpected = [];
  globalThis.chrome = {
    windows: {
      onRemoved: { addListener() {} }, create: () => new Promise(done => { created = done; }),
      update: async () => { unexpected.push('focus'); }, remove: async id => { removed.push(id); },
    },
    notifications: { onClicked: { addListener() {} }, clear() {}, create() { unexpected.push('notification'); } },
    runtime: { getURL: path => path },
  };
  t.after(() => { delete globalThis.chrome; });
  const manager = new ApprovalPrompter();
  const pending = manager.request({ approvalId: 'cancelled', showSession: 'abc' });
  manager.resolve('cancelled', 'deny');
  created({ id: 21 });
  assert.equal((await pending).decision, 'deny');
  assert.deepEqual(removed, [21]);
  assert.deepEqual(unexpected, []);
});

test('control dispatch keeps the entire runbook, upcoming steps and expandable notes', async () => {
  // Exercise the paired channel handler with a fake broker. No service worker or socket.
  const calls = [];
  const channel = Object.assign(Object.create(ControlChannel.prototype), {
    _sessionIds: new Map([['test', 4]]),
    _broker: { setSessionVisible: async (_id, show) => { calls.push(show ? 'show' : 'hide'); return false; } },
    _approvals: {
      request: async details => { calls.push('prompt'); return details; },
      focusFor: async id => { calls.push('focus ' + id); },
    },
  });
  const lines = Array.from({ length: 20 }, (_, n) => (n + 1) + '. ASK on shop.example: ' + 'x'.repeat(500));
  const plan = { number: 1, total: 20, goal: 'Edit title', upcoming: lines.slice(1) };
  const note = 'Check the selected device. ' + 'Details. '.repeat(80) + 'Last sentence.';
  const details = await channel._dispatch({}, 'approval.request', {
    approvalId: 'abc', tool: 'session_runbook', showSession: 'test', hideAfter: true, summary: lines.join('\n'),
    source: 'Written by the client', explain: 'ASK requires approval.',
    evidence: { plan, formWarning: true, reviewer: { stakes: 'serious' }, reasons: [note], analysis: { verdict: 'differs', notes: [note] } },
  });
  assert.equal(details.summary, lines.join('\n'));
  assert.equal(details.source, 'Written by the client');
  assert.equal(details.explain, 'ASK requires approval.');
  assert.deepEqual(details.evidence.plan, plan);
  assert.equal(details.evidence.stakes, 'serious');
  assert.equal(details.evidence.formWarning, true);
  assert.deepEqual(details.evidence.reasons, [note]);
  assert.deepEqual(details.evidence.analysis.notes, [note]);
  // The gateway already showed the page for capture. A later session_show must raise its prompt.
  assert.deepEqual(calls, ['prompt', 'hide']);
  await channel._dispatch({}, 'session.show', { sessionId: 'test' });
  assert.deepEqual(calls.slice(-2), ['show', 'focus test']);
  const ordinary = await channel._dispatch({}, 'approval.request', {
    approvalId: 'other', tool: 'browser_click', summary: lines.join('\n'), evidence: { stakesMissing: true },
  });
  assert.equal(ordinary.summary.length, 4000);
  assert.equal(ordinary.evidence.stakes, 'unclear');
});
