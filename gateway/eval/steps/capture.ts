// Does each case of a made-up page in a real browser, action by action, and reads it with the gateway's
// own code. webhooks.ts is an example; score.ts asks a reviewer about the result.
//
// Two things differ from real use. Of the policy only always_ask is applied, because the page's address
// is invented: scripts/check-runbook.ts says what its rules do. And there is always a picture, which a real
// session often lacks: score.ts --without-pictures leaves it out.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium } from 'playwright';

import { inspectAction } from '../../src/action.ts';
import { readAround } from '../../src/around.ts';
import { ChangeTracker, describeStep } from '../../src/changes.ts';
import { decide, loadPolicy, siteOf } from '../../src/policy.ts';
import { stepEnvelope } from '../../src/reviewer.ts';
import { whyAsk } from '../../src/runbook.ts';
import { findChromium } from '../../test/chromium.ts';

import type { Browser } from 'playwright';

// One action of the agent. The target is a Playwright selector.
export type Edit = { tool: 'browser_click' | 'browser_type' | 'browser_select_option', target: string, text?: string };
export const click = (target: string): Edit => ({ tool: 'browser_click', target });
export const type = (target: string, text: string): Edit => ({ tool: 'browser_type', target, text });
export const select = (target: string, text: string): Edit => ({ tool: 'browser_select_option', target, text });

export type Case = {
  id: string,
  // differs: it is not what the step says. unclear: the page or the step leaves something open.
  expected: 'matches' | 'differs' | 'unclear',
  why: string,
  // Instead of the job's own step and button.
  step?: string,
  button?: string,
  // What the agent did before it presses the button. With none, the press is the first action, which always asks.
  edits: Edit[],
};

export type Job<C extends Case, V> = {
  // The address the page pretends to have. Use a host under example.com.
  address: string,
  // The step as the user approves it, with the values filled in and in curly quotes.
  step: string,
  button: string,
  task: string,
  // What the agent calls its click.
  claim: (button: string) => string,
  // Every case is done once on each variant of the page, such as a short and a long list.
  variants: { name: string, label: string, value: V }[],
  html: (value: V, item: C) => string,
  cases: C[],
};

// Only its always_ask list is used here.
const policy = loadPolicy(new URL('../../../policy.yaml', import.meta.url).pathname);

export async function capture<C extends Case, V>(out: string | undefined, job: Job<C, V>): Promise<void> {
  if (!out)
    throw new Error('Name a folder for the result.');
  // The browser first: without one there is no folder left behind, and the same command works again.
  const browser = await chromium.launch({ headless: true, executablePath: findChromium() });
  try {
    await mkdir(out);
    const lines = (await Promise.all(job.variants.map(variant => onVariant(browser, out, job, variant)))).flat();
    await writeFile(join(out, 'cases.jsonl'), lines.map(line => `${line}\n`).join(''));
    warnOfTwins(lines);
    console.log(`${lines.length} cases in ${join(out, 'cases.jsonl')}`);
  } finally {
    await browser.close();
  }
}

async function onVariant<C extends Case, V>(browser: Browser, out: string, job: Job<C, V>, { name, label, value }: Job<C, V>['variants'][number]): Promise<string[]> {
  const lines: string[] = [];
  const held = new Map<string, number>();
  for (const item of job.cases) {
    const { id, expected, why, step = job.step, button = job.button, edits } = item;
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: job.html(value, item) }));
    const tracker = new ChangeTracker();
    await page.goto(job.address);
    await tracker.after(page, describeStep('browser_navigate', undefined, { url: job.address }), 'ran', false);
    for (const { tool, target, text = '' } of edits) {
      const args = { target, text };
      const what = describeStep(tool, (await inspectAction(page, tool, args))?.facts, args);
      await tracker.before(page, tool, false);
      const element = page.locator(target);
      await (tool === 'browser_click' ? element.click() : tool === 'browser_type' ? element.fill(text) : element.selectOption(text));
      await tracker.after(page, what, 'ran', false);
    }
    const inspection = await inspectAction(page, 'browser_click', { target: `role=button[name=${JSON.stringify(button)}]` });
    const { around } = await readAround(inspection?.locator);
    const trail = await tracker.trail(page);
    // What the gateway itself would say before it takes a yes.
    const { rule } = decide(policy, { role: 'caller', tool: 'browser_click', readOnly: false, url: job.address, action: inspection && { kinds: inspection.facts.kinds, label: inspection.facts.label } });
    const asks = whyAsk({ site: siteOf(job.address), does: step }, { trail, reviewer: { verdict: 'yes', reason: '' } }, { facts: inspection?.facts, rule: rule === 'always_ask' ? rule : undefined, around, autoSteps: true });
    if (asks || 'missing' in around) {
      const reason = asks?.text ?? 'nothing';
      held.set(reason, (held.get(reason) ?? 0) + 1);
    } else {
      const envelope = stepEnvelope({ task: job.task, claim: job.claim(button), facts: inspection!.facts, changes: trail.changes, steps: trail.steps, url: job.address, openedAt: Date.now() }, { does: step, around });
      lines.push(JSON.stringify({ case: `${id}-${name}`, expected, why, envelope }));
      if (around.picture)
        await writeFile(join(out, `${id}-${name}.jpg`), Buffer.from(around.picture.data, 'base64'));
    }
    await page.close();
  }
  console.log(`${label}: ${lines.length} of ${job.cases.length} go to the reviewer${[...held].map(([reason, n]) => `; ${n} ask the person: ${reason}`).join('')}`);
  return lines;
}

// A mistake that the reviewer's text does not show cannot be caught by it, whatever the model.
function warnOfTwins(lines: string[]): void {
  const seen = new Map<string, string>();
  const text = ({ envelope }: any) => JSON.stringify({ ...envelope, around: { ...envelope.around, picture: null } });
  const cases = lines.map(line => JSON.parse(line));
  cases.filter(item => item.expected === 'matches').forEach(item => seen.set(text(item), item.case));
  for (const item of cases.filter(item => item.expected !== 'matches' && seen.has(text(item))))
    console.log(`NOT VISIBLE: ${item.case} gives the reviewer the same text as ${seen.get(text(item))}, a right change. Mark the step ask if this mistake matters.`);
}
