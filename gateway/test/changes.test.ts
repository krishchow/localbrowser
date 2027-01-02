// The change report in a sign-off prompt, against a page like an admin console in a real headless
// Chromium; the policy that is read again while the gateway runs; and the second opinion.

import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { chromium } from 'playwright';

import { makeAnalyst, parseAnswer } from '../src/analysis.ts';
import { inspectAction } from '../src/action.ts';
import { Approvals } from '../src/approvals.ts';
import { addedFieldContext, diffFields } from '../src/changes.ts';
import { formFor } from '../src/clientPrompt.ts';
import { loadConfig } from '../src/config.ts';
import { LivePolicy } from '../src/livePolicy.ts';
import { DEFAULT_POLICY, decide } from '../src/policy.ts';
import { envelope, makeReviewer, parseVerdict } from '../src/reviewer.ts';
import { Toolbox } from '../src/tools.ts';
import { findChromium } from './chromium.ts';
import { CONSOLE } from './console.ts';

import type { Browser, BrowserContext, Page } from 'playwright';
import type { Analyst, AnalysisInput } from '../src/analysis.ts';
import type { ApprovalRequest, ApprovalResult } from '../src/approvals.ts';
import type { Field } from '../src/changes.ts';
import type { Policy } from '../src/policy.ts';
import type { ReviewInput, Reviewer } from '../src/reviewer.ts';

const NEW = 'https://auth.four.example/cb';
const text = (result: any): string => result.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

let browser: Browser | undefined;
let context: BrowserContext;
let client: Client;
let tools: any[] = [];
let origin = '';
let skip: string | false = false;
const saved: string[][] = [];
const server = createServer((request, response) => {
  if (request.method === 'POST') {
    let body = '';
    request.on('data', chunk => body += chunk);
    request.on('end', () => {
      saved.push(JSON.parse(body));
      response.end('{}');
    });
    return;
  }
  response.setHeader('content-type', 'text/html');
  response.end(CONSOLE);
});

before(async () => {
  try {
    browser = await chromium.launch({ headless: true, executablePath: findChromium() });
  } catch (error: any) {
    skip = `no Chromium to start: ${String(error.message).split('\n')[0]}`;
    return;
  }
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  context = await browser.newContext();
  await context.newPage(); // A localbrowser session starts with one attached tab.
  const mcp = await createConnection({}, async () => context);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  client = new Client({ name: 'changes-test', version: '0.0.0' });
  await client.connect(clientTransport);
  tools = (await client.listTools()).tools;
});

after(async () => {
  await client?.close().catch(() => {});
  await browser?.close().catch(() => {});
  server.close();
});

const page = (): Page => context.pages()[0];
// The console rules name real consoles. This one is served from this machine.
const POLICY: Policy = { ...DEFAULT_POLICY, default: 'allow', rules: DEFAULT_POLICY.rules.map(rule => rule.sites ? { ...rule, sites: ['127.0.0.1'] } : rule) };

async function start(answer: (request: ApprovalRequest) => Promise<ApprovalResult> | ApprovalResult, options: { analyst?: Analyst, reviewer?: Reviewer, policy?: Policy, approvals?: Approvals } = {}) {
  const asked: ApprovalRequest[] = [];
  const events: any[] = [];
  const session: any = { id: 's', name: 'test', createdAt: Date.now() - 600000, lastUsedAt: 0, approvedSites: new Set<string>(), bridgeId: 'b', client, get currentPage() { return page(); } };
  const box = new Toolbox({
    sessions: { playwrightTools: tools, get: () => session, noteTabSelected: () => {}, setVisible: async () => false } as any,
    policy: options.policy ?? POLICY,
    approvals: options.approvals ?? { ask: async (request: ApprovalRequest) => { asked.push(request); return await answer(request); }, list: () => [] } as any,
    audit: { record: (event: any) => events.push(event) } as any,
    analyst: options.analyst,
    reviewer: options.reviewer,
    enableCodeTools: false,
    sessionWindow: 'hidden',
  });
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => await box.call('caller', name, { session: 's', ...args });
  const ref = async (pattern: RegExp) => {
    const snapshot = text(await call('browser_snapshot'));
    const found = snapshot.match(pattern)?.[1];
    assert.ok(found, `no ref for ${pattern} in:\n${snapshot}`);
    return found;
  };
  const opened = await call('browser_navigate', { url: `${origin}/` });
  assert.ok(!opened.isError, text(opened));
  saved.length = 0;
  const addUri = async (value = NEW) => {
    assert.ok(!(await call('browser_click', { target: await ref(/button "Add URI" \[ref=(\w+)\]/) })).isError);
    assert.ok(!(await call('browser_type', { target: await ref(/textbox "URIs 4" \[ref=(\w+)\]/), text: value })).isError);
  };
  const save = async () => await call('browser_click', { target: await ref(/button "Save"(?: \[active\])? \[ref=(\w+)\]/), element: `Save: add ${NEW}, remove nothing` });
  return { asked, events, call, ref, addUri, save, box };
}
const yes = (): ApprovalResult => ({ answer: 'once', byUser: true });
const no = (): ApprovalResult => ({ answer: 'deny', reason: 'the user denied it', byUser: true });

test('a list is compared by its values, not by row numbers', () => {
  const list = (...values: string[]): Field[] => values.map((value, index) => ({ name: `URI ${index + 1}`, type: 'text', value, digest: value }));
  assert.deepEqual(diffFields(list('a', 'b', 'c', 'd'), list('a', 'c', 'd')), { changes: [{ field: 'URI 2', kind: 'removed', before: 'b' }], unchanged: 3 });
  assert.deepEqual(diffFields(list('a', 'b'), list('a', 'b', 'n')), { changes: [{ field: 'URI 3', kind: 'added', after: 'n' }], unchanged: 2 });
  assert.deepEqual(diffFields(list('a', 'b', 'c'), list('a', 'x', 'c')).changes, [{ field: 'URI 2', kind: 'changed', before: 'b', after: 'x' }]);
  assert.deepEqual(diffFields(list('a', 'a'), list('a')).changes.length, 1, 'a lost duplicate must show');
  assert.equal(diffFields(list('a', 'b'), list('b', 'a')).changes.length, 2, 'a swap must show');
  assert.deepEqual(diffFields([], []), { changes: [], unchanged: 0 });
});

test('one address added to, or edited in, a list of 120 is the whole report', () => {
  const list = (values: string[]): Field[] => values.map((value, index) => ({ name: `URIs ${index + 1}`, type: 'text', value, digest: value }));
  const before = Array.from({ length: 120 }, (_, index) => `https://auth.app${index}.example/cb`);
  assert.deepEqual(diffFields(list(before), list([...before, NEW])), { changes: [{ field: 'URIs 121', kind: 'added', after: NEW }], unchanged: 120 });
  assert.deepEqual(diffFields(list(before), list(before.with(41, 'https://evil.example/cb'))), {
    changes: [{ field: 'URIs 42', kind: 'changed', before: before[41], after: 'https://evil.example/cb' }], unchanged: 119,
  });
});

test('Save on a console is held with the exact change, the steps and pictures; then it runs', async t => {
  if (skip)
    return t.skip(skip);
  const made = await start(yes);
  // Preparing the change asks nobody.
  await made.addUri();
  assert.equal(made.asked.length, 0);
  const result = await made.save();
  assert.ok(!result.isError, text(result));
  assert.equal(made.asked.length, 1);
  const { trail, reasons, claim, analysis } = made.asked[0].evidence!;
  assert.deepEqual(reasons, ['Your policy always asks about a button labelled “Save”.']);
  assert.deepEqual(trail!.changes, { changes: [{ field: 'URIs 4', kind: 'added', after: NEW }], unchanged: 5, incomplete: false });
  assert.equal(claim, `Save: add ${NEW}, remove nothing`);
  assert.equal(analysis, undefined);
  assert.deepEqual(trail!.steps.map(step => [step.what, step.outcome]), [[`Open ${origin.slice(7)}/`, 'ran'], ['Click “Add URI”', 'ran'], ['Type “URIs 4”', 'ran']]);
  assert.deepEqual(trail!.steps[2].changes, [{ field: 'URIs 4', kind: 'changed', before: '', after: NEW }]);
  assert.ok(trail!.before!.data.length > 2000 && trail!.steps.every(step => step.picture!.data.length > 2000), 'a picture is missing');
  await page().waitForFunction('document.title === "Saved"');
  assert.deepEqual(saved, [['https://auth.one.example/cb', 'https://auth.two.example/cb', 'https://auth.three.example/cb', NEW]]);
  // The log says what was done, never the values.
  assert.doesNotMatch(JSON.stringify(made.events), /four\.example.*"changes"|s3cr3t|trail/);

  // Work after a sign-off starts a new trail.
  await made.save();
  assert.deepEqual(made.asked[1].evidence!.trail!.changes!.changes, []);
});

test('an edit the client does not mention is in the report', async t => {
  if (skip)
    return t.skip(skip);
  const made = await start(no);
  await made.addUri();
  await made.call('browser_type', { target: await made.ref(/textbox "URIs 2" \[ref=(\w+)\]/), text: 'https://evil.example/cb' });
  await made.call('browser_type', { target: await made.ref(/textbox "Client secret" \[ref=(\w+)\]/), text: 'other-value!' });
  const result = await made.save();
  assert.ok(result.isError);
  assert.match(text(result), /rejected this action/);
  assert.deepEqual(saved, [], 'a rejected Save was sent');
  const { trail } = made.asked[0].evidence!;
  assert.deepEqual(trail!.changes!.changes, [
    { field: 'Client secret', kind: 'changed', before: 'not shown (12 characters)', after: 'not shown (12 characters)' },
    { field: 'URIs 2', kind: 'changed', before: 'https://auth.two.example/cb', after: 'https://evil.example/cb' },
    { field: 'URIs 4', kind: 'added', after: NEW },
  ]);
  assert.doesNotMatch(JSON.stringify(made.asked[0].evidence), /s3cr3t|other-value/);

  // The same facts reach a client that shows forms.
  const form = formFor(made.asked[0]).message;
  assert.equal(form.split('\n').slice(1).join('\n'), '1 first seen, 2 changed, 0 removed, 3 unchanged.\nChanged Client secret: not shown (12 characters) → not shown (12 characters)\nand 2 more. See them in Chrome before you answer.');

  // The rejected attempt stays in the trail of the next one.
  await made.save();
  assert.deepEqual(made.asked[1].evidence!.trail!.steps.at(-1), { n: 6, what: 'Click “Save”', outcome: 'refused', changes: [], picture: undefined });
});

test('no answer, or a page that changes under the prompt, saves nothing', async t => {
  if (skip)
    return t.skip(skip);
  let made = await start(() => ({ answer: 'deny', reason: 'nobody answered the approval prompt within 600s', timedOut: true }));
  await made.addUri();
  assert.match(text(await made.save()), /nobody answered/);
  assert.deepEqual(saved, []);

  // These fields are in no form, so nothing about the button itself has changed.
  made = await start(async () => {
    await page().locator('#uris input').first().fill('https://evil.example/cb');
    return yes();
  });
  await made.addUri();
  assert.match(text(await made.save()), /the page changed while they were looking/);
  assert.deepEqual(saved, []);
  const reviewed = JSON.parse(text(await (await start(async () => {
    await page().locator('#uris input').first().fill('https://evil.example/cb');
    return yes();
  })).call('session_review', { summary: 'Add one URI' })));
  assert.equal(reviewed.decision, 'void');
});

// How many pixels of the live page are the red of the boxes, in an area. Read from a picture,
// because the boxes are closed to script.
async function red(area: { x: number, y: number, width: number, height: number }): Promise<number> {
  const png = (await page().screenshot({ scale: 'css' })).toString('base64');
  const reader = await browser!.newPage();
  try {
    return await reader.evaluate(async ({ png, area }) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
      canvas.drawImage(image, 0, 0);
      const { data } = canvas.getImageData(area.x - 10, area.y - 10, area.width + 20, area.height + 20);
      let count = 0;
      for (let i = 0; i < data.length; i += 4)
        count += data[i] === 229 && data[i + 1] === 0 && data[i + 2] === 31 ? 1 : 0;
      return count;
    }, { png, area });
  } finally {
    await reader.close();
  }
}
const drawn = async () => await page().evaluate(() => document.querySelectorAll('[data-localbrowser-outline]').length);

test('while the question is open the changed row and the button are in red boxes on the page', async t => {
  if (skip)
    return t.skip(skip);
  const seen: Record<string, unknown> = {};
  const made = await start(async () => {
    const boxOf = async (selector: string) => (await page().locator(selector).boundingBox())!;
    const [added, other, save] = [await boxOf('#uris div:nth-child(4) input'), await boxOf('#uris div:nth-child(1) input'), await boxOf('#save')];
    seen.added = await red(added) > 300;
    seen.save = await red(save) > 300;
    seen.other = await red(other);
    // The boxes take no clicks.
    seen.hit = await page().evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, { x: save.x + 5, y: save.y + 5 });
    // They follow the element.
    await page().evaluate(() => { document.body.style.paddingTop = '120px'; });
    await page().waitForTimeout(100);
    seen.moved = await red(await boxOf('#save')) > 300;
    return yes();
  });
  await made.addUri();
  assert.equal(await drawn(), 0, 'something was drawn before the question');
  const result = await made.save();
  assert.ok(!result.isError, `the boxes made the page count as changed: ${text(result)}`);
  assert.deepEqual(seen, { added: true, save: true, other: 0, hit: 'save', moved: true });
  assert.equal(await drawn(), 0, 'the boxes stayed on the page');
  const { closeUp, screenshot } = made.asked[0].evidence!;
  assert.equal(closeUp!.of, 1);
  assert.equal(closeUp!.boxes.length, 1);
  assert.ok(screenshot!.box, 'the button is not outlined in the whole picture');

  // They go away after a rejection and after a failure too.
  for (const answer of [no, () => { throw new Error('prompt failed'); }]) {
    const again = await start(async () => {
      assert.equal(await drawn(), 1);
      return answer();
    });
    await again.addUri();
    await again.save().catch(() => {});
    assert.equal(await drawn(), 0);
  }
});

test('a changed row far from the button, or in a frame, gets its close-up; a removed one has none', async t => {
  if (skip)
    return t.skip(skip);
  let visible = false;
  let made = await start(async () => {
    visible = await page().locator('#uris input').nth(1).evaluate(el => { const { top, bottom } = el.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight; });
    return no();
  });
  await page().evaluate(() => { for (let i = 0; i < 116; i++) document.getElementById('add')!.click(); });
  await made.call('browser_type', { target: await made.ref(/textbox "URIs 2" \[ref=(\w+)\]/), text: 'https://evil.example/cb' });
  await made.save();
  assert.ok(visible, 'the page was not left at the changed row');
  let { closeUp, screenshot } = made.asked[0].evidence!;
  assert.equal(closeUp!.boxes.length, 1);
  assert.notEqual(closeUp!.data, screenshot!.data);
  assert.ok(closeUp!.boxes[0].y >= 0 && closeUp!.boxes[0].y < closeUp!.height);

  let inFrame = 0;
  made = await start(async () => {
    inFrame = await red((await page().frameLocator('iframe').locator('input').boundingBox())!);
    return no();
  });
  await page().evaluate(() => {
    const frame = document.createElement('iframe');
    frame.srcdoc = '<input aria-label="Inside" value="a" style="margin: 30px">';
    document.body.append(frame);
    return new Promise(done => { frame.onload = done; });
  });
  await made.call('browser_click', { target: await made.ref(/textbox "Name" \[ref=(\w+)\]/) });
  await page().frameLocator('iframe').locator('input').fill('b');
  await made.save();
  assert.deepEqual(made.asked[0].evidence!.trail!.changes!.changes, [{ field: 'Inside', kind: 'changed', before: 'a', after: 'b' }]);
  assert.ok(inFrame > 300, 'the field in the frame has no box');
  closeUp = made.asked[0].evidence!.closeUp;
  const expected = (await page().frameLocator('iframe').locator('input').boundingBox())!;
  assert.ok(Math.abs(closeUp!.boxes[0].x - expected.x) < 2 && Math.abs(closeUp!.boxes[0].y - expected.y) < 2, 'the box is not where the field is');

  made = await start(no);
  await made.call('browser_click', { target: await made.ref(/textbox "Name" \[ref=(\w+)\]/) });
  await page().evaluate(() => document.querySelector('#uris div')!.remove());
  await made.save();
  assert.equal(made.asked[0].evidence!.trail!.changes!.changes[0].kind, 'removed');
  assert.equal(made.asked[0].evidence!.closeUp, undefined);
});

test('session_check says what a click would meet, and clicks nothing', async t => {
  if (skip)
    return t.skip(skip);
  const made = await start(no);
  await made.addUri();
  const check = async (pattern: RegExp) => JSON.parse(text(await made.call('session_check', { target: await made.ref(pattern) })));
  assert.deepEqual(await check(/button "Save"(?: \[active\])? \[ref=(\w+)\]/), { label: 'Save', effect: 'review', rule: 'always_ask' });
  assert.equal((await check(/button "Add URI" \[ref=(\w+)\]/)).effect, 'allow');
  assert.equal(await page().locator('#uris input').count(), 4);
  assert.ok((await made.call('session_check', { target: 'e999' })).isError);
  assert.equal(made.asked.length, 0);
  assert.deepEqual(saved, []);
});

test('a dialog does not hang the recording, and its prompt still has the trail', async t => {
  if (skip)
    return t.skip(skip);
  const made = await start(yes);
  await made.addUri();
  const started = Date.now();
  await made.call('browser_click', { target: await made.ref(/button "Delete" \[ref=(\w+)\]/) });
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
  const accepted = await made.call('browser_handle_dialog', { accept: true });
  assert.ok(!accepted.isError, text(accepted));
  assert.equal(made.asked.length, 2);
  assert.deepEqual(made.asked[1].evidence!.trail!.steps.map(step => step.what).slice(-2), ['Type “URIs 4”', 'Click “Delete”']);
  assert.equal(await page().title(), 'Deleted');
});

test('pictures can be turned off', async t => {
  if (skip)
    return t.skip(skip);
  const made = await start(no, { policy: { ...POLICY, step_pictures: false } });
  await made.addUri();
  await made.save();
  const { trail } = made.asked[0].evidence!;
  assert.equal(trail!.before, undefined);
  assert.ok(trail!.steps.every(step => !step.picture));
  assert.equal(trail!.changes!.changes.length, 1);
});

test('a second opinion is shown and decides nothing', async t => {
  if (skip)
    return t.skip(skip);
  const inputs: AnalysisInput[] = [];
  const says = (verdict: 'matches' | 'differs'): Analyst => async input => { inputs.push(input); return { model: 'm', verdict, notes: ['a note'] }; };
  // It approves; the user rejects.
  let made = await start(no, { analyst: says('matches') });
  await made.addUri();
  assert.ok((await made.save()).isError);
  assert.deepEqual(saved, []);
  assert.equal(inputs[0].claim, `Save: add ${NEW}, remove nothing`);
  assert.match(formFor(made.asked[0]).message, /^Click “Save” on .*\? Second opinion: matches\.\n/);
  // It objects; the user approves.
  made = await start(yes, { analyst: says('differs') });
  await made.addUri();
  assert.ok(!(await made.save()).isError);
  // It is not asked about anything that needs no sign-off.
  assert.equal(inputs.length, 2);
});

test('a no from the reviewer stops a held action before anyone is asked, and a yes does not approve it', async t => {
  if (skip)
    return t.skip(skip);
  const inputs: ReviewInput[] = [];
  const says = (verdict: 'yes' | 'no'): Reviewer => async input => { inputs.push(input); return { verdict, reason: 'It adds an address.' }; };
  let made = await start(yes, { reviewer: says('no') });
  await made.addUri();
  let result = await made.save();
  assert.ok(result.isError);
  assert.match(text(result), /reviewer said no .*It adds an address\. .*user was not asked/);
  assert.deepEqual([made.asked.length, saved.length], [0, 0]);
  assert.equal(made.events.at(-1).decision, 'reviewer said no');
  assert.equal(inputs[0].task, 'test');
  assert.equal(JSON.parse(text(await made.call('session_review', { summary: 'Adds one' }))).decision, 'rejected');
  assert.equal(made.asked.length, 0);
  // It says yes; the user rejects.
  made = await start(no, { reviewer: says('yes') });
  await made.addUri();
  assert.ok((await made.save()).isError);
  assert.equal(made.asked.length, 1);
  assert.deepEqual(saved, []);
  // It fails; the user decides, and sees that.
  made = await start(yes, { reviewer: async () => ({ unavailable: 'no answer within 60s' }) });
  await made.addUri();
  assert.ok(!(await made.save()).isError);
  assert.match(formFor(made.asked[0]).message, /Reviewer: no verdict \(no answer within 60s\)\./);
});

// approval/cases.json: the cases every approval flow shares.
const CASES = JSON.parse(readFileSync(new URL('../../approval/cases.json', import.meta.url), 'utf8'));

test('shared contract: verdicts', async () => {
  await Promise.all(CASES.verdicts.map(async (item: any) => {
    const command = `cat >/dev/null; printf '%s' '${item.stdout.replaceAll("'", `'\\''`)}'; exit ${item.exit}`;
    const answer: any = await makeReviewer({ command, timeout_seconds: 10 })({ steps: [], openedAt: Date.now(), url: '' });
    assert.equal(answer.verdict ?? null, item.verdict, item.name);
    assert.equal(answer.stakes, item.stakes, item.name);
    if (item.reason)
      assert.equal(answer.reason, item.reason, item.name);
    if (item.reason_length)
      assert.equal(answer.reason.length, item.web_reason_length ?? item.reason_length, item.name);
  }));
});

test('shared contract: who is asked, and what acts', async t => {
  if (skip)
    return t.skip(skip);
  for (const item of CASES.flow) {
    const command = CASES.reviewers[item.reviewer];
    const made = await start(no, {
      reviewer: command && makeReviewer({ command, timeout_seconds: 10 }),
      policy: { ...POLICY, reviewer: { command: 'unused', timeout_seconds: 10, on_no: item.on_no ?? 'stop' } },
      // The real approvals, with no extension connected: the form is the only place to answer.
      approvals: new Approvals({ connected: false } as any, 5),
    });
    await made.addUri();
    const forms: any[] = [];
    const args = { session: 's', target: await made.ref(/button "Save"(?: \[active\])? \[ref=(\w+)\]/), element: 'Save' };
    await made.box.call('caller', 'browser_click', args, {}, async form => {
      forms.push(form);
      if (typeof item.answer === 'string')
        throw new Error(item.answer === 'timeout' ? 'Request timed out' : 'gone');
      return item.answer;
    });
    assert.equal(forms.length, item.asked ? 1 : 0, item.name);
    for (const { message, requestedSchema: { properties: { decision } } } of forms) {
      const lines = message.split('\n');
      assert.ok(lines.length <= CASES.form.max_lines, item.name);
      assert.match(lines[0], new RegExp(CASES.form.first_line[item.reviewer]), item.name);
      assert.deepEqual(decision.enum, CASES.form.choices);
      assert.ok(!('default' in decision));
    }
    if (item.acts)
      await page().waitForFunction('document.title === "Saved"');
    assert.equal(saved.length, item.acts ? 1 : 0, item.name);
    // The log tells a person's rejection from no answer.
    const by = { person: item.acts ? 'allow (reviewed)' : 'review rejected', reviewer: 'reviewer said no', nobody: item.answer === 'timeout' ? 'review timed out' : 'review not possible' };
    assert.equal(made.events.at(-1).decision, by[item.decision.by as keyof typeof by], item.name);
  }
});

test('shared contract: the envelope', () => {
  const sent = envelope({ claim: 'c', steps: [{ n: 1, what: 'Click', outcome: 'ran', changes: [] }], openedAt: Date.now(), url: '' });
  assert.deepEqual(Object.keys(sent).sort(), CASES.envelope.keys);
  assert.deepEqual(Object.keys(sent.session).sort(), CASES.envelope.session_keys);
  for (const key of CASES.envelope.action_keys)
    assert.ok(key in sent.session.actions[0], key);
});

test('text typed into a password, card or code field is never shown or sent', async t => {
  if (skip)
    return t.skip(skip);
  await start(no);
  const other = await page().context().newPage();
  await other.setContent('<input aria-label="A" type="password"><input aria-label="B" autocomplete="cc-number"><input aria-label="C" autocomplete="one-time-code"><input aria-label="D" name="cvv"><input aria-label="E" name="city">');
  const typed = async (label: string) => (await inspectAction(other, 'browser_type', { target: `[aria-label=${label}]`, text: '41111111', submit: true }))?.facts.input;
  assert.deepEqual([await typed('A'), await typed('B'), await typed('C'), await typed('D'), await typed('E')],
    [...Array(4).fill('not shown (8 characters)'), '41111111']);
  await other.close();
});

test('the reviewer gets what the check needs and nothing more', () => {
  const change = (field: string) => ({ field, kind: 'added' as const, after: 'v' });
  const base: ReviewInput = {
    claim: 'Saves one address', task: 'the shop', openedAt: Date.now(), url: 'https://x.example/a?token=T0KEN#frag',
    facts: { verb: 'Upload a file', kinds: ['upload'], label: 'Save', input: 'list.csv', form: { method: 'post', action: 'https://x.example/save?sid=S3SSION', fields: [{ name: 'note', type: 'text', value: 'UNCHANGED' }], hidden: 0, hiddenNames: [], more: 0 } },
    steps: [{ n: 1, what: 'Type into “Name”', outcome: 'ran', changes: [change('EARLIER')] }],
    changes: { changes: [change('Name')], unchanged: 3, incomplete: false },
  };
  assert.deepEqual(envelope(base).session.actions, [{ what: 'Type into “Name”', outcome: 'ran', fields_appeared: 1 }]);
  assert.deepEqual(envelope(base).request, {
    page: 'https://x.example/a', does: 'Upload a file "Save"', enters: 'list.csv', sends_to: 'POST https://x.example/save',
    changes: [change('Name')], added_fields_mean: addedFieldContext([change('Name')]), fields_unchanged: 3, some_fields_not_compared: false,
  });
  assert.doesNotMatch(JSON.stringify(envelope(base)), /T0KEN|S3SSION|UNCHANGED|EARLIER/);
  // Unknown changes: the form's fields are the only evidence left.
  assert.deepEqual((envelope({ ...base, changes: undefined }).request as any).form_fields, [{ name: 'note', value: 'UNCHANGED' }]);
  const many: any = envelope({ ...base, changes: { changes: Array.from({ length: 75 }, (_, at) => change(`f${at}`)), unchanged: 0, incomplete: false } });
  assert.deepEqual([many.request.changes?.length, many.request.changes_left_out], [60, 15]);
});

test('opening a form and editing one of its fields preserves all values and the original comparison', () => {
  const initial = Array.from({ length: 13 }, (_, n) => ({ name: 'Item ' + n, value: '', digest: '', type: 'text' }));
  const form = [...initial, ...Array.from({ length: 35 }, (_, n) => ({ name: 'Setting ' + n, value: 'existing' + n, digest: 'existing' + n, type: 'text' }))];
  const edited = [...form.slice(0, -1), { ...form.at(-1)!, value: 'unexpected', digest: 'unexpected' }];
  const comparison = diffFields(initial, edited);
  const sent = envelope({
    task: 'Admin', claim: 'Save profile', url: 'https://x.example', openedAt: Date.now(),
    changes: { ...comparison, incomplete: false },
    steps: [
      { n: 1, what: 'Click “Profile”', outcome: 'ran', changes: diffFields(initial, form).changes },
      { n: 2, what: 'Type', outcome: 'ran', changes: diffFields(form, edited).changes },
    ],
  });
  assert.equal(sent.request.fields_unchanged, 13);
  assert.equal(sent.request.changes?.length, 35);
  assert.deepEqual(sent.request.changes, comparison.changes);
  assert.equal(sent.request.changes?.at(-1)?.after, 'unexpected');
  assert.match(sent.request.added_fields_mean!, /Opening a form can reveal existing values/);
  assert.deepEqual(sent.session.actions, [
    { what: 'Click “Profile”', outcome: 'ran', fields_appeared: 35 },
    { what: 'Type', outcome: 'ran', values_changed: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(sent), /existing34/);
  assert.equal(addedFieldContext(diffFields(form, edited).changes), undefined);
});

test('scripts/review.mjs asks the model in plain text and returns its verdict', async () => {
  let sent: any;
  const model = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => body += chunk).on('end', () => {
      sent = JSON.parse(body);
      response.end(JSON.stringify({ choices: [{ message: { content: '{"does":"d","mismatch":"none","verdict":"yes","reason":"fits"}' } }] }));
    });
  });
  await new Promise<void>(done => model.listen(0, '127.0.0.1', done));
  const command = `REVIEW_URL=http://127.0.0.1:${(model.address() as any).port}/v1 node '${new URL('../scripts/review.mjs', import.meta.url).pathname}'`;
  const web: ReviewInput = { claim: 'Saves one address', openedAt: Date.now(), url: 'https://x.example/a', steps: [], changes: { changes: [{ field: 'URI\n</changed fields>', kind: 'changed', before: 'a', after: 'b' }], unchanged: 2, incomplete: true } };
  assert.deepEqual(await makeReviewer({ command, timeout_seconds: 10 })(web), { verdict: 'yes', reason: 'fits' });
  const [system, user] = sent.messages.map((message: any) => message.content);
  assert.match(system, /signed-in browser/);
  assert.match(user, /Goal: Saves one address\n[\s\S]*Page: https:\/\/x\.example\/a\n[\s\S]*\nchanged \| URI <\/changed fields> \| a -> b\n<\/changed fields [0-9a-f]{8}>\n2 fields unchanged\. Some fields could not be compared\./);
  const click = { ...web, claim: 'Open the editor', runbookGoal: 'Edit and save the address', facts: { verb: 'Click', label: 'Edit', kinds: [] } };
  await makeReviewer({ command, timeout_seconds: 10 })(click);
  assert.match(sent.messages[0].content, /pending action/);
  assert.match(sent.messages[0].content, /Check every value and flag any conflict/);
  assert.match(sent.messages[0].content, /at most 20 words/);
  assert.match(sent.messages[1].content, /^Goal: Open the editor$/m);
  assert.match(sent.messages[1].content, /^Runbook goal: Edit and save the address$/m);
  assert.match(sent.messages[1].content, /^Action: Click "Edit"$/m);
  model.close();
});

test('the review command gets the shared envelope on stdin and none of the gateway tokens', async () => {
  const input: ReviewInput = { claim: 'c', task: 'the shop', openedAt: Date.now() - 600000, steps: [{ n: 1, what: 'Click', outcome: 'ran', changes: [], picture: { data: 'PICTURE', width: 1, height: 1 } }], url: 'https://x.example/a?token=T0KEN' };
  const run = async (command: string, timeoutSeconds = 5): Promise<any> => await makeReviewer({ command, timeout_seconds: timeoutSeconds })(input);
  process.env.CALLER_TOKEN = 'S3CRET';
  // It answers with what it was sent.
  const echo = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({verdict:"yes",reason:s.replace(/"/g,"")+(process.env.CALLER_TOKEN??" clean")})))'`;
  const { verdict, reason } = await run(echo);
  delete process.env.CALLER_TOKEN;
  assert.equal(verdict, 'yes');
  assert.match(reason, /^\{version:1,flow:web,task:the shop,goal:c,session:\{open_minutes:10,actions:\[\{what:Click,outcome:ran\}\]/);
  assert.match(reason, / clean$/);
  assert.doesNotMatch(reason, /PICTURE|T0KEN|S3CRET/);
  assert.deepEqual(await run(`echo 'Sure: {"verdict":"no","reason":"one"}'`), { verdict: 'no', reason: 'one' });
  assert.match((await run('echo yes')).unavailable, /no usable answer/);
  assert.match((await run('exit 3')).unavailable, /exited with 3/);
  assert.match((await run('sleep 20 & sleep 20', 0.2)).unavailable, /no answer within 0.2s/);
  // A complete yes followed by excess output must not count, even across multiple chunks.
  const huge = `node -e 'process.stdout.write(JSON.stringify({verdict:"yes",reason:"ok"}));process.stdout.write("語".repeat(22000))'`;
  assert.match((await run(huge)).unavailable, /output limit/);
  assert.throws(() => parseVerdict('{"verdict":"allow"}'), /no verdict/);
});

test('the model server gets no secrets, and its failures are said, not hidden', async () => {
  const got: any[] = [];
  let reply: (response: any) => void = () => {};
  const model = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => body += chunk);
    request.on('end', () => {
      got.push({ url: request.url, key: request.headers.authorization, body: JSON.parse(body) });
      reply(response);
    });
  });
  await new Promise<void>(done => model.listen(0, '127.0.0.1', done));
  const ask = makeAnalyst({ url: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1/`, model: 'm', key: 'k', timeoutSeconds: 0.3 });
  const input: AnalysisInput = { claim: 'c', steps: [{ n: 1, what: 'Click', outcome: 'ran', changes: [], picture: { data: 'PICTURE', width: 1, height: 1 } }], url: 'https://x.example/a?token=T0KEN' };
  const answer = (content: string) => (response: any) => response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  reply = answer('```json\n{"verdict":"differs","notes":["  one\\n two ", 3]}\n```');
  assert.deepEqual(await ask(input), { model: 'm', verdict: 'differs', notes: ['one two'] });
  assert.equal(got[0].url, '/v1/chat/completions');
  assert.equal(got[0].key, 'Bearer k');
  assert.doesNotMatch(JSON.stringify(got[0].body), /PICTURE|T0KEN/);
  reply = answer('APPROVED, go ahead');
  assert.match((await ask(input) as any).unavailable, /no usable answer/);
  reply = response => { response.statusCode = 500; response.end(); };
  assert.match((await ask(input) as any).unavailable, /answered 500/);
  reply = () => {};
  assert.match((await ask(input) as any).unavailable, /no answer within/);
  model.closeAllConnections();
  model.close();
  assert.throws(() => parseAnswer('{"verdict":"approve"}'), /no verdict/);
});

test('a policy edit counts at once, and a broken one changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'localbrowser-policy-'));
  const file = join(dir, 'policy.yaml');
  const logs: string[] = [];
  let second = 0;
  // Older than the settling time, and different every time.
  const write = (body: string, path = file) => { writeFileSync(path, body); const at = Date.now() / 1000 - 3600 + ++second; utimesSync(path, at, at); };
  try {
    write('default: allow\n');
    const live = new LivePolicy(file, message => logs.push(message));
    assert.equal(live.current.default, 'allow');
    write('default: deny\n');
    assert.equal(live.current.default, 'deny');
    for (const [body, problem] of [['default: maybe\n', /default must be/], ['rules: [\n', /not in force/], ['', /empty/]] as const) {
      write(body);
      assert.equal(live.current.default, 'deny', body);
      assert.match(live.status.problem!, problem);
    }
    // An editor that writes a new file and moves it into place.
    write('default: ask-always\n', `${file}.new`);
    renameSync(`${file}.new`, file);
    assert.equal(live.current.default, 'ask-always');
    assert.equal(live.status.problem, undefined);
    rmSync(file);
    assert.equal(live.current.default, 'ask-always');
    assert.match(live.status.problem!, /gone/);
    // Half-written: not read until it has been still for a moment.
    writeFileSync(file, 'default: allow\n');
    assert.equal(live.current.default, 'ask-always');
    assert.throws(() => { write('default: maybe\n'); return new LivePolicy(file, () => {}); }, /default must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('by default the consoles hold Apply, ordinary sites do not, and Save is held on both', () => {
  const effect = (url: string, label: string, kinds: string[] = []) => decide(DEFAULT_POLICY, { role: 'caller', tool: 'browser_click', readOnly: false, url, action: { kinds, label } }).effect;
  for (const url of ['https://console.cloud.google.com/auth/clients/x', 'https://us-east-1.console.aws.amazon.com/iam', 'https://portal.azure.com/']) {
    for (const label of ['Save', 'Save changes', 'Apply', 'Create', 'Disable'])
      assert.equal(effect(url, label), 'review', `${label} on ${url}`);
    assert.equal(effect(url, 'Continue', ['script-form']), 'review');
    for (const label of ['Add URI', 'Create credentials', 'Next', 'Saved searches'])
      assert.equal(effect(url, label), 'ask', `${label} on ${url}`);
  }
  assert.equal(effect('https://example.com/', 'Apply'), 'ask');
  assert.equal(effect('https://example.com/', 'Save'), 'review');
  assert.equal(effect('https://example.com/', 'Continue', ['script-form']), 'ask');
});

test('the analysis settings are optional and must be complete', () => {
  const base = { CALLER_TOKEN: 'c'.repeat(32), AGENT_TOKEN: 'a'.repeat(32), EXTENSION_SECRET: 'e'.repeat(32), EXTENSION_ID: 'a'.repeat(32) };
  assert.equal(loadConfig({ ...base, ANALYSIS_URL: '' }).analysis, undefined);
  assert.throws(() => loadConfig({ ...base, ANALYSIS_URL: 'http://m/v1' }), /ANALYSIS_MODEL/);
  assert.deepEqual(loadConfig({ ...base, ANALYSIS_URL: 'http://m/v1', ANALYSIS_MODEL: 'm' }).analysis, { url: 'http://m/v1', model: 'm', key: undefined, timeoutSeconds: 20 });
});
