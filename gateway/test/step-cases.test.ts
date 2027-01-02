import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

function cases(...args: string[]) {
  const script = fileURLToPath(new URL('../eval/steps/webhooks.ts', import.meta.url));
  // Listing and input validation should work even on a machine without Chromium.
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, E2E_CHROMIUM: '/unavailable/chromium' },
  });
}

test('the example cases are listed without launching a browser', () => {
  const all = cases('--list');
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /4 addresses, 30 addresses, 110 addresses/);
  assert.match(all.stdout, /^added\tmatches\t/m);
  assert.match(all.stdout, /^wrong-list\tdiffers\t/m);

  const some = cases('--list', '--size', '4', '--case', 'other-path', '--case', 'wrong-list', '--case', 'other-path');
  assert.equal(some.status, 0, some.stderr);
  const [sizes, ...rows] = some.stdout.trim().split('\n');
  assert.equal(sizes, 'Variants: 4 addresses');
  assert.deepEqual(rows.map(row => row.split('\t')[0]), ['wrong-list', 'other-path']);
});

test('invalid selections fail before capture and never fall back to all cases', () => {
  const typo = cases('unused', '--case', 'added', '--case', 'typo');
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /Unknown case typo/);
  const mixed = cases('unused', '--list');
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /Use --list or name one new folder/);
});
