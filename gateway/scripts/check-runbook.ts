// Shows a runbook as the user will be asked to approve it, and what the policy does with its buttons.
// Opens no browser and asks no reviewer. A runbook with an auto step needs a reviewer in the policy: without
// one it shows the same, says that the gateway would refuse it, and exits with 1.
//
//   node scripts/check-runbook.ts ../examples/runbooks/add-order-webhook.yaml \
//     --value address=https://stock.elm.example.com/orders --value branch=Elm \
//     --press '3 | Save | https://admin.fernhill.example.com/notifications'
//
// --press is a step's number, the button's label and the page's address, and can be given again. Add
// what the button sends if you know it, as read-run.ts shows it: submit or script-form.
// --policy names another policy file than ../policy.yaml.

import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { parse } from 'yaml';

import { formFor } from '../src/clientPrompt.ts';
import { asksAlways, decide, loadPolicy, siteOf } from '../src/policy.ts';
import { marksMean, parseSteps, stepLine } from '../src/runbook.ts';

import type { Policy } from '../src/policy.ts';
import type { RunbookStep } from '../src/runbook.ts';

// What happens at a click in this step, once the runbook is approved, in the order the gateway goes by.
// That approval also lets the session use the site, so an "ask" rule no longer asks there.
export function outcome(policy: Policy, step: RunbookStep, label: string, url: string, kinds: string[] = []): string {
  const call = { role: 'caller' as const, tool: 'browser_click', readOnly: false, url, action: { kinds, label } };
  const { effect, rule } = decide(policy, call);
  if (effect === 'deny')
    return `refused (rule ${rule})`;
  if (siteOf(url) !== step.site)
    return `not covered: the step is for ${step.site}`;
  if (rule === 'always_ask')
    return 'asks you: always_ask covers this label';
  if (step.approval === 'ask')
    return 'asks you: the step is marked ask';
  // Only for what is held: an allow or ask rule before the ask-always one lets the click run.
  if (effect === 'ask-always' || effect === 'review' && asksAlways(policy, call))
    return 'asks you: the policy asks at every action on this page, typing included';
  if (effect !== 'review')
    return `runs WITHOUT any check: ${effect === 'allow' ? `rule ${rule} allows it` : 'no rule holds it'}`;
  if (!policy.reviewer)
    return 'a reviewer is needed: this policy has none, so the gateway refuses the runbook';
  return policy.reviewer.auto_steps ? 'the reviewer is asked: a yes runs it' : 'the reviewer is asked, then you: auto_steps is off';
}

function main() {
  const { values, positionals: [file] } = parseArgs({ allowPositionals: true, options: {
    value: { type: 'string', multiple: true, default: [] }, press: { type: 'string', multiple: true, default: [] },
    policy: { type: 'string', default: new URL('../../policy.yaml', import.meta.url).pathname },
  } });
  if (!file)
    throw new Error('Name a runbook file.');
  const { title, steps: raw, ...others } = parse(readFileSync(file, 'utf8')) ?? {};
  if (typeof title !== 'string' || !title.trim() || Object.keys(others).length)
    throw new Error('A runbook has a title and steps, and nothing else.');
  const given = Object.fromEntries(values.value.map(text => [text.split('=')[0], text.slice(text.indexOf('=') + 1)]));
  const steps = parseSteps(raw, given);
  const policy = loadPolicy(values.policy);
  const sites = [...new Set(steps.map(step => step.site))];

  console.log(`Policy: ${existsSync(values.policy) ? values.policy : 'the defaults, as there is no policy file'}\n\nThe form in the terminal (Chrome shows every step):`);
  console.log(formFor({
    sessionId: '', sessionName: title, role: 'caller', tool: 'session_runbook', site: sites.join(', '), url: '', allowSession: false, kind: 'review',
    summary: steps.map(stepLine).join('\n'), source: `“${title}”`, explain: marksMean(policy.reviewer?.auto_steps === true), timeoutSeconds: 0,
  }).message.replace(/^/gm, '  | '));
  console.log('\nSteps:');
  for (const step of steps) {
    console.log(`  ${stepLine(step)}`);
    const always = (step.does.match(/\b(save|delete|remove)\b/gi) ?? []).filter(word => decide(policy, { role: 'caller', tool: 'browser_click', readOnly: false, url: `https://${step.site}/`, action: { kinds: [], label: word } }).rule === 'always_ask');
    if (step.approval === 'auto' && always.length)
      console.log(`     If this step presses ${always[0]}, that always asks: mark it ask.`);
  }
  if (values.press.length)
    console.log('\nButtons:');
  for (const press of values.press) {
    const [n, label, url, kind] = press.split('|').map(part => part.trim());
    const step = steps.find(step => step.n === Number(n));
    if (!step || !label || !url || siteOf(url) === 'invalid-url' || kind && kind !== 'submit' && kind !== 'script-form')
      throw new Error(`--press takes 'step | label | https address', and submit or script-form after that, not '${press}'.`);
    if (kind) {
      console.log(`  Step ${n}, “${label}” (${kind}): ${outcome(policy, step, label, url, [kind])}`);
      continue;
    }
    const plain = outcome(policy, step, label, url);
    console.log(`  Step ${n}, “${label}”: ${plain}`);
    for (const [kind, means] of [['submit', 'If it sends a form'], ['script-form', 'If script handles its form']] as const) {
      const then = outcome(policy, step, label, url, [kind]);
      if (then !== plain)
        console.log(`     ${means} (${kind}): ${then}`);
    }
  }
  if (!policy.reviewer && steps.some(step => step.approval === 'auto')) {
    console.log('\nThe gateway would refuse this runbook: steps marked auto need a reviewer, and this policy has none. Add the reviewer lines from policy.example.yaml to your policy, or mark every step ask.');
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error: any) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
