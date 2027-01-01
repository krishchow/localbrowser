// Decides, for one tool call on one page, whether it runs, needs the user's approval, or is refused.
//
// Rules are checked in order and the first match wins. A rule matches when the role, the tool
// and the page all match. `ask` can be answered "for this session", which the gateway remembers
// per site; `ask-always` is asked on every call. `review` holds the action until the user has
// signed it off against what the gateway read from the page (see action.ts).

import { readFileSync } from 'node:fs';

import { parse } from 'yaml';

import { ACTION_KINDS } from './action.ts';
import { validateRunbooks } from './runbookRepo.ts';

import type { ReviewerConfig } from './reviewer.ts';
import type { RunbooksConfig } from './runbookRepo.ts';

export type Role = 'caller' | 'agent';
export type Effect = 'allow' | 'ask' | 'ask-always' | 'review' | 'deny';
export type ToolClass = 'read' | 'navigate' | 'act' | 'code';

export type Rule = {
  roles?: Role[];
  // Host patterns: "example.com", "*.example.com" (also matches example.com), or "*".
  sites?: string[];
  // Regular expressions tested against the full URL, case-insensitive.
  urls?: string[];
  // Tool classes, tool names, or "all".
  tools?: string[];
  // What the action does, as the gateway read it from the page: see ACTION_KINDS in action.ts.
  actions?: string[];
  // Regular expressions tested against the label of the element the action targets, case-insensitive.
  targets?: string[];
  effect: Effect;
};

export type Policy = {
  default: Effect;
  approval_timeout_seconds: number;
  review_timeout_seconds: number;
  // Also put prompts to the caller's own MCP client as a form, when it can show one.
  prompt_in_client: boolean;
  // Take a picture after each action, for the steps in a sign-off prompt. Kept in memory only.
  step_pictures: boolean;
  // A command that answers yes or no before a sign-off is asked for. Absent: none.
  reviewer?: ReviewerConfig;
  // The repository with runbook files. Absent: the client writes the steps itself.
  runbooks?: RunbooksConfig;
  // Labels that are signed off every time, whatever the rules, a session grant or a runbook say.
  // Only a deny rule goes before it. Regular expressions, case-insensitive.
  always_ask: string[];
  rules: Rule[];
};

// Among the first four words, so "Bulk delete" too, and with an icon font's name before it ("delete_forever Delete").
export const ALWAYS_ASK_LABELS = '^(\\S+\\s+){0,3}[^a-z\\s]*(save|delete|remove)(?![a-z])';

export type Decision = { effect: Effect, rule: number | 'default' | 'always_ask' };

// A button whose label starts with one of these commits something even when it is not in a form.
export const COMMIT_LABELS = '^(send|delete|remove|pay|buy|purchase|place (my |your |the )?order|order now|confirm|publish|post|transfer|unsubscribe|book now|donate|submit|check ?out)\\b';

// Admin consoles, where Save and Apply change live systems and are rarely an ordinary form.
export const CONSOLE_SITES = ['console.cloud.google.com', 'admin.google.com', '*.console.aws.amazon.com', 'portal.azure.com', 'entra.microsoft.com', 'dash.cloudflare.com'];
export const CONSOLE_LABELS = '^(save|apply|update|delete|remove|disable|enable|reset|deploy)\\b|^(create|ok|done)$';

const CODE_TOOLS = new Set(['browser_evaluate', 'browser_run_code_unsafe']);
const NAVIGATE_TOOLS = new Set(['browser_navigate', 'browser_navigate_back', 'browser_tabs']);

export const DEFAULT_POLICY: Policy = {
  default: 'ask',
  approval_timeout_seconds: 120,
  review_timeout_seconds: 600,
  prompt_in_client: true,
  step_pictures: true,
  always_ask: [ALWAYS_ASK_LABELS],
  rules: [
    // Arbitrary script in a signed-in page can do anything the page can.
    { tools: ['code'], effect: 'deny' },
    // Actions that commit something: the user signs each one off against the page.
    { tools: ['act'], actions: ['submit', 'sensitive-form', 'upload', 'dialog', 'uninspected'], effect: 'review' },
    { tools: ['act'], targets: [COMMIT_LABELS], effect: 'review' },
    { tools: ['act'], sites: CONSOLE_SITES, targets: [CONSOLE_LABELS], effect: 'review' },
    { tools: ['act'], sites: CONSOLE_SITES, actions: ['script-form'], effect: 'review' },
    // Pages where a click can spend money or change an account: confirm each action.
    { tools: ['act'], urls: ['checkout|payment|billing|/pay\\b|place-?order|/account|/settings|login|sign-?in|password|oauth|bank|wallet'], effect: 'ask-always' },
  ],
};

export function toolClass(tool: string, readOnly: boolean): ToolClass {
  if (CODE_TOOLS.has(tool))
    return 'code';
  if (NAVIGATE_TOOLS.has(tool))
    return 'navigate';
  return readOnly ? 'read' : 'act';
}

// The unit that an approval "for this session" covers.
export function siteOf(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return parsed.protocol === 'about:' ? 'about:blank' : parsed.protocol;
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return 'invalid-url';
  }
}

export function loadPolicy(path: string | undefined): Policy {
  if (!path)
    return DEFAULT_POLICY;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error: any) {
    if (error.code === 'ENOENT')
      return DEFAULT_POLICY;
    // Not the defaults: a mistyped path would drop the user's own rules without a word.
    if (error.code === 'EISDIR')
      throw new Error(`policy: ${path} is a folder. Docker makes one when the policy file is missing. Remove it and copy policy.example.yaml there.`);
    throw error;
  }
  if (!text.trim())
    return DEFAULT_POLICY;
  return validatePolicy(parse(text));
}

export function validatePolicy(raw: any): Policy {
  const effects: Effect[] = ['allow', 'ask', 'ask-always', 'review', 'deny'];
  if (!raw || typeof raw !== 'object')
    throw new Error('policy: the file must be a mapping');
  const policy: Policy = {
    default: raw.default ?? DEFAULT_POLICY.default,
    approval_timeout_seconds: raw.approval_timeout_seconds ?? DEFAULT_POLICY.approval_timeout_seconds,
    review_timeout_seconds: raw.review_timeout_seconds ?? DEFAULT_POLICY.review_timeout_seconds,
    prompt_in_client: raw.prompt_in_client ?? DEFAULT_POLICY.prompt_in_client,
    step_pictures: raw.step_pictures ?? DEFAULT_POLICY.step_pictures,
    reviewer: validateReviewer(raw.reviewer),
    runbooks: validateRunbooks(raw.runbooks),
    always_ask: raw.always_ask ?? DEFAULT_POLICY.always_ask,
    // Leaving the rules out must not switch them off. An empty list does.
    rules: raw.rules ?? DEFAULT_POLICY.rules,
  };
  if (!effects.includes(policy.default) || policy.default === 'review')
    throw new Error(`policy: default must be one of ${effects.filter(effect => effect !== 'review').join(', ')}`);
  if (typeof policy.prompt_in_client !== 'boolean')
    throw new Error('policy: prompt_in_client must be true or false');
  if (typeof policy.step_pictures !== 'boolean')
    throw new Error('policy: step_pictures must be true or false');
  if (!Array.isArray(policy.always_ask) || !policy.always_ask.every(pattern => typeof pattern === 'string' && pattern))
    throw new Error('policy: always_ask must be a list of label patterns');
  policy.always_ask.forEach(pattern => new RegExp(pattern));
  if (!Array.isArray(policy.rules))
    throw new Error('policy: rules must be a list');
  policy.rules.forEach((rule, index) => {
    if (!effects.includes(rule.effect))
      throw new Error(`policy: rule ${index + 1} needs an effect (${effects.join(', ')})`);
    for (const pattern of [...rule.urls ?? [], ...rule.targets ?? []])
      new RegExp(pattern);
    for (const kind of rule.actions ?? []) {
      if (!(ACTION_KINDS as readonly string[]).includes(kind))
        throw new Error(`policy: rule ${index + 1} has an unknown action "${kind}" (${ACTION_KINDS.join(', ')})`);
    }
    // A review is about one action on one element, so the rule must say which.
    if (rule.effect === 'review' && !rule.actions?.length && !rule.targets?.length)
      throw new Error(`policy: rule ${index + 1} has the effect review, so it needs actions or targets`);
  });
  return policy;
}

function validateReviewer(raw: any): ReviewerConfig | undefined {
  if (raw === undefined || raw === null)
    return undefined;
  const { command = '', timeout_seconds = 60, on_no = 'stop', auto_steps = false, ...others } = typeof raw === 'object' ? raw : { invalid: raw };
  if (Object.keys(others).length)
    throw new Error(`policy: reviewer takes command, timeout_seconds, on_no and auto_steps, not ${Object.keys(others).join(', ')}`);
  if (typeof command !== 'string')
    throw new Error('policy: reviewer.command must be text');
  if (typeof timeout_seconds !== 'number' || !(timeout_seconds > 0 && timeout_seconds <= 300))
    throw new Error('policy: reviewer.timeout_seconds must be a number up to 300');
  if (on_no !== 'stop' && on_no !== 'ask')
    throw new Error('policy: reviewer.on_no must be stop or ask');
  if (typeof auto_steps !== 'boolean')
    throw new Error('policy: reviewer.auto_steps must be true or false');
  return command.trim() ? { command: command.trim(), timeout_seconds, on_no, ...(auto_steps ? { auto_steps } : {}) } : undefined;
}

type Call = { role: Role, tool: string, readOnly: boolean, url: string, action?: { kinds: string[], label: string, presses?: string } };

// Also without what comes before the first letter: "3 Delete", or an icon.
const labelMatches = (patterns: string[], action: Call['action']) => [action?.label, action?.presses].some(label => label
  && patterns.some(pattern => [label, label.replace(/^[^\p{L}]+/u, '')].some(text => text && new RegExp(pattern, 'i').test(text))));

// Whether the page is one where the policy asks each time, whatever rule came first.
export const asksAlways = (policy: Policy, call: Call) => decideByRules({ ...policy, default: 'allow', rules: policy.rules.filter(rule => rule.effect === 'ask-always') }, call).effect === 'ask-always';

export function decide(policy: Policy, call: Call): Decision {
  const decision = decideByRules(policy, call);
  if (decision.effect !== 'deny' && labelMatches(policy.always_ask, call.action))
    return { effect: 'review', rule: 'always_ask' };
  return decision;
}

function decideByRules(policy: Policy, call: Call): Decision {
  const cls = toolClass(call.tool, call.readOnly);
  const site = siteOf(call.url);
  for (const [index, rule] of policy.rules.entries()) {
    if (rule.roles && !rule.roles.includes(call.role))
      continue;
    if (rule.tools && !rule.tools.some(tool => tool === 'all' || tool === cls || tool === call.tool))
      continue;
    if (rule.sites && !rule.sites.some(pattern => siteMatches(pattern, site)))
      continue;
    if (rule.urls && !rule.urls.some(pattern => new RegExp(pattern, 'i').test(call.url)))
      continue;
    // Without a reading of the page there is nothing for these two to match.
    if (rule.actions && !rule.actions.some(kind => call.action?.kinds.includes(kind)))
      continue;
    if (rule.targets && !labelMatches(rule.targets, call.action))
      continue;
    return { effect: rule.effect, rule: index + 1 };
  }
  return { effect: policy.default, rule: 'default' };
}

function siteMatches(pattern: string, site: string): boolean {
  const wanted = pattern.toLowerCase().replace(/^www\./, '');
  if (wanted === '*')
    return true;
  if (wanted.startsWith('*.'))
    return site === wanted.slice(2) || site.endsWith(wanted.slice(1));
  return site === wanted;
}
