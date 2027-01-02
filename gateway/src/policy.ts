// Decides, for one tool call on one page, whether it runs, needs the user's approval, or is refused.
//
// Rules are checked in order and the first match wins. A rule matches when the role, the tool
// and the page all match. `ask` can be answered "for this session", which the gateway remembers
// per site; `ask-always` is asked on every call. `review` holds the action until the user has
// signed it off against what the gateway read from the page (see action.ts).

import { readFileSync } from 'node:fs';

import { parse } from 'yaml';

import { ACTION_KINDS } from './action.ts';
import { isTrusted, validateTrusted } from './playbook.ts';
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

// Independent of ordered rules. Each protected action needs one named ASK
// step. A session site grant or an inline plan cannot satisfy this requirement.
export type RunbookGate = { site: string, runbook: string, step: number, targets?: string[], actions?: string[] };

export type Policy = {
  runbook_gates?: RunbookGate[];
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
  // Repositories whose playbooks count when a skill brings one: see playbook.ts. Absent: none.
  trusted_playbook_repos?: string[];
  // Labels that are signed off every time, whatever the rules, a session grant or a runbook say.
  // Only a deny rule goes before it. Regular expressions, case-insensitive. In an auto step of a runbook the
  // built-in entry is only a backup: see ownWord.
  always_ask: string[];
  rules: Rule[];
};

// The built-in words. Among the first four words, so "Bulk delete" too, and with an icon font's name before it ("delete_forever Delete").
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
    trusted_playbook_repos: validateTrusted(raw.trusted_playbook_repos),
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
  if (raw.runbook_gates !== undefined) {
    if (!Array.isArray(raw.runbook_gates))
      throw new Error('policy: runbook_gates must be a list');
    policy.runbook_gates = raw.runbook_gates.map(validateGate);
  }
  const eligible = policy.reviewer?.can_approve;
  // A name alone is a file of `runbooks`; owner/repo:name is a playbook in a skill.
  const named = [...(policy.runbook_gates ?? []).map(gate => gate.runbook), ...(Array.isArray(eligible) ? eligible : [])];
  if (!policy.runbooks && named.some(name => !name.includes(':')))
    throw new Error('policy: runbook gates and names in reviewer.can_approve need a runbooks repository');
  const stranger = named.find(name => name.includes(':') && !isTrusted(policy, name));
  if (stranger)
    throw new Error(`policy: ${stranger} needs its repository in trusted_playbook_repos, in lower case`);
  return policy;
}

const validName = (name: unknown) => typeof name === 'string' && /^([a-z0-9_.-]+\/[a-z0-9_.-]+:)?[a-z0-9][a-z0-9._-]{0,80}$/i.test(name);

function validateGate(raw: any): RunbookGate {
  const { site, runbook, step, targets, actions, ...rest } = raw ?? {};
  if (Object.keys(rest).length || typeof site !== 'string' || !/^[a-z0-9.-]+$/.test(site)
    || siteOf('https://' + site) !== site || !validName(runbook) || !Number.isInteger(step) || step < 1 || step > 20)
    throw new Error('policy: each runbook gate needs an exact site, runbook name and step (1 to 20)');
  if (!targets && !actions)
    throw new Error('policy: a runbook gate needs targets or actions');
  if (targets !== undefined) {
    if (!Array.isArray(targets) || !targets.length || !targets.every(x => typeof x === 'string' && x.trim()))
      throw new Error('policy: gate targets must be a nonempty list of label patterns');
    targets.forEach(pattern => new RegExp(pattern, 'i'));
  }
  if (actions !== undefined && (!Array.isArray(actions) || !actions.length || !actions.every(x => ACTION_KINDS.includes(x))))
    throw new Error('policy: gate actions must be a nonempty list of known action kinds');
  return raw;
}

// Whether a yes of the reviewer stands for the user's at a held click in an `auto` step of this runbook.
export function reviewerCanApprove(policy: Policy, name?: string): boolean {
  const enabled = policy.reviewer?.can_approve;
  // Only a saved runbook has a name. Steps that the client wrote itself always ask at a held click.
  return !!name && (enabled === true || (Array.isArray(enabled) && enabled.includes(name)));
}

function validateReviewer(raw: any): ReviewerConfig | undefined {
  if (raw === undefined || raw === null)
    return undefined;
  const { command = '', timeout_seconds = 60, on_no = 'stop', auto_steps, can_approve = auto_steps ?? false, ...others } = typeof raw === 'object' ? raw : { invalid: raw };
  if (Object.keys(others).length)
    throw new Error(`policy: reviewer takes command, timeout_seconds, on_no and can_approve, not ${Object.keys(others).join(', ')}`);
  // auto_steps is the name it had before.
  if (auto_steps !== undefined && raw.can_approve !== undefined)
    throw new Error('policy: reviewer.auto_steps is the old name of can_approve, so give only can_approve');
  if (typeof command !== 'string')
    throw new Error('policy: reviewer.command must be text');
  if (typeof timeout_seconds !== 'number' || !(timeout_seconds > 0 && timeout_seconds <= 300))
    throw new Error('policy: reviewer.timeout_seconds must be a number up to 300');
  if (on_no !== 'stop' && on_no !== 'ask')
    throw new Error('policy: reviewer.on_no must be stop or ask');
  if (typeof can_approve !== 'boolean' && !(Array.isArray(can_approve) && can_approve.every(validName)))
    throw new Error('policy: reviewer.can_approve must be true or false or a list of runbook names');
  return command.trim() ? { command: command.trim(), timeout_seconds, on_no, ...(can_approve ? { can_approve } : {}) } : undefined;
}

type Call = { role: Role, tool: string, readOnly: boolean, url: string, action?: { kinds: string[], label: string, presses?: string } };

// Also without what comes before the first letter: "3 Delete", or an icon.
const labelMatches = (patterns: string[], action: Call['action']) => [action?.label, action?.presses].some(label => label
  && patterns.some(pattern => [label, label.replace(/^[^\p{L}]+/u, '')].some(text => text && new RegExp(pattern, 'i').test(text))));

// Whether the page is one where the policy asks each time, whatever rule came first. Also when that is the default
// and no rule matches: always_ask must not make a button laxer than one it does not name.
export const asksAlways = (policy: Policy, call: Call) => decideByRules(policy, call).effect === 'ask-always'
  || decideByRules({ ...policy, default: 'allow', rules: policy.rules.filter(rule => rule.effect === 'ask-always') }, call).effect === 'ask-always';

// Whether the user's own always_ask covers this button, and not only the built-in words. In an auto step a reviewer
// that says what is at stake replaces the built-in words, also in a policy file that copied them from the example.
export const ownWord = (policy: Policy, call: Call) => labelMatches(policy.always_ask.filter(pattern => pattern !== ALWAYS_ASK_LABELS), call.action);

export function decide(policy: Policy, call: Call): Decision {
  const decision = decideByRules(policy, call);
  if (decision.effect !== 'deny' && labelMatches(policy.always_ask, call.action))
    return { effect: 'review', rule: 'always_ask' };
  return decision;
}

// Match the inspected target (including the submitter for Enter), never the
// client's description. Both selectors, when supplied, have to match.
export function requiredRunbook(policy: Policy, url: string, action: Call['action']): RunbookGate | undefined {
  const site = siteOf(url);
  return policy.runbook_gates?.find(gate => gate.site === site
    && (!gate.targets || labelMatches(gate.targets, action))
    && (!gate.actions || gate.actions.some(kind => action?.kinds.includes(kind))));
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
