// The tool surface of the gateway: session_* tools, and the Playwright MCP browser_* tools
// with a `session` argument added. Every browser call passes the policy before and after it runs.

import { actionOf, capture, closeUp, fingerprint, inTime, inspectAction, reasonsFor, withoutValues } from './action.ts';
import { ChangeTracker, describeStep } from './changes.ts';
import { summarizeArgs } from './audit.ts';
import { outline, visiblePart } from './outline.ts';
import { asksAlways, decide, ownWord, requiredRunbook, reviewerCanApprove, siteOf } from './policy.ts';
import { readAround } from './around.ts';
import { readDoubts } from './hidden.ts';
import { PLAYBOOK_META, isTrusted, readPlaybookMeta } from './playbook.ts';
import { Runbook, hiddenWhy, marksMean, namedSteps, parseSteps, stakesWhy, stepLine, whyAsk } from './runbook.ts';

import type { Around } from './around.ts';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ActionFacts, Evidence, Inspection } from './action.ts';
import type { Analyst } from './analysis.ts';
import type { ApprovalRequest, ApprovalResult, Approvals } from './approvals.ts';
import type { AuditEvent, AuditLog } from './audit.ts';
import type { ClientPrompt } from './clientPrompt.ts';
import type { Doubt } from './hidden.ts';
import type { PolicyStatus } from './livePolicy.ts';
import type { Mark } from './outline.ts';
import type { Effect, Policy, Role, RunbookGate } from './policy.ts';
import type { Reviewer, Verdict } from './reviewer.ts';
import type { RunbookIdentity, RunbookStep, Why } from './runbook.ts';
import type { RunbookRepo } from './runbookRepo.ts';
import type { Session, SessionRegistry } from './sessions.ts';
import type { Tasks } from './tasks.ts';

// OpenCode puts its session id here on every MCP tool call.
export const AGENT_SESSION_META = 'ai.opencode/sessionID';

// browser_close would close the whole context; session_close is the way to end a session.
const HIDDEN_TOOLS = new Set(['browser_close']);
const PAGE_CHANGED: Why = { code: 'page_changed', text: 'the page changed during the check' };
const CODE_TOOLS = new Set(['browser_evaluate', 'browser_run_code_unsafe']);

const SESSION_TOOLS: Tool[] = [
  {
    name: 'session_open',
    description: 'Open a browser session: a new tab group in the user\'s real, signed-in Chrome, by default in a minimized window so it does not interrupt them. Returns the session id that every browser_* tool needs. The user may be asked to approve each new site.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short label shown as the tab group title, e.g. the task it is for.' },
        url: { type: 'string', description: 'Optional page to open first.' },
        visible: { type: 'boolean', description: 'Open the session as a tab group in the window the user is working in, instead of a minimized window. Default false.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_list',
    description: 'List the open browser sessions with their tabs. "reconnecting" means that the tab is open and comes back by itself, usually after the user finishes a sign-in prompt.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'session_close',
    description: 'End a browser session. The tabs stay open for the user unless close_tabs is true.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id from session_open.' },
        close_tabs: { type: 'boolean', description: 'Also close the session\'s tabs. Default false.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_show',
    description: 'Bring the session\'s window to the front on the user\'s screen, e.g. so they can log in or solve a challenge themselves. Tell the user why in your own reply.',
    inputSchema: { type: 'object', properties: { session: { type: 'string', description: 'Session id from session_open.' } }, required: ['session'], additionalProperties: false },
  },
  {
    name: 'session_hide',
    description: 'Minimize the session\'s window again.',
    inputSchema: { type: 'object', properties: { session: { type: 'string', description: 'Session id from session_open.' } }, required: ['session'], additionalProperties: false },
  },
  {
    name: 'session_pending',
    description: 'List the prompts awaiting the user in their client or Chrome: approvals and reviews, with the session, the site, why each was raised and how long it has waited. Only the user can answer them. Use this to tell them something is waiting.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'session_check',
    description: 'What would happen if you clicked an element now, without clicking it: allow (it runs), ask or ask-always (the user is asked), review (it is held until the user signs it off against the page), or deny. Use it before the step that commits a change. On deny stop. A requiredRunbook names the prerequisite for the task. Otherwise use session_review unless the click is already held for review.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id from session_open.' },
        target: { type: 'string', description: 'The element, as you would pass it to browser_click.' },
      },
      required: ['session', 'target'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
];

// Callers only: the agent's own work is always signed off one action at a time.
const RUNBOOK_TOOLS: Tool[] = [
  {
    name: 'runbook_list',
    description: 'List the user\'s runbooks: files with the steps of a recurring job. Look here before writing steps. A protected action requires the named runbook and ASK step listed in gates.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'session_runbook',
    description: 'Ask the user to approve a list of steps once, before you start. Give the playbook that a skill brings (runbook_file), name one of their runbooks (runbook_list), or write the steps. Do this before you open the site: approval covers it. A playbook that is unchanged from its repository can be approved without a prompt. A step marked auto can then run without asking them again; one marked ask always asks. In your own steps, say in plain words what each commits, with the exact names and values in quotes, because the action is later checked against that text, and mark anything hard to undo as ask. Mark a click that deletes, spends, reaches other people or gives access as ask, whatever the button is called: the reviewer sees only the clicks that the user\'s policy holds, and others in an auto step run unchecked. Write one step for every button press that commits something, a confirmation included. Approval also lets this session use the sites the steps name. The call waits up to ten minutes. Then call session_step before each step. An approved runbook replaces the session\'s earlier one.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id from session_open.' },
        runbook: { type: 'string', description: 'The name of a runbook from runbook_list. Leave out steps then.' },
        runbook_file: { type: 'string', description: 'Absolute path of a playbook in a skill: <skill folder>/runbooks/<name>.yaml. Leave out runbook and steps then.' },
        values: { type: 'object', additionalProperties: { type: 'string' }, description: 'What to fill in where a step says {name}.' },
        batches: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', additionalProperties: { type: 'string' } },
          description: 'For a named runbook, repeat the same template with these sets of values, instead of values. Up to 20 steps in total.' },
        ask_steps: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 20 },
          description: 'Require human approval on these template steps in every batch. Named runbooks only.' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              site: { type: 'string', description: 'The host name the step happens on, e.g. "admin.example.com".' },
              does: { type: 'string', maxLength: 500, description: 'What the step does, with names and values in quotes, e.g. Add "jo@example.com" to the "Billing" group as "Viewer" and press Invite.' },
              approval: { type: 'string', enum: ['auto', 'ask'], description: 'auto: runs without a prompt when the reviewer finds that it matches and is not serious. ask, the default: the user is asked.' },
            },
            required: ['site', 'does'],
            additionalProperties: false,
          },
        },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_step',
    description: 'Say which step of the approved runbook you are starting. The next action on its site that is held for a sign-off is checked against the step. session_review always asks the user, and uses an auto step too. If the step is marked auto, matches and is not serious, it runs without a prompt; otherwise the user is asked as usual. Either way an auto step is then used. In a step marked ask the user is asked at every click until you start the next step, so click only what it needs. They are also asked at every click on its site while it is still to come and no step is started, so call this before each step; session_review is not needed. Steps go in order: starting one gives up any before it.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id from session_open.' },
        step: { type: 'integer', minimum: 1, description: 'The step\'s number in the runbook.' },
      },
      required: ['session', 'step'],
      additionalProperties: false,
    },
  },
];

// Offered to callers when an agent host is configured. The agent itself never sees these.
const TASK_TOOLS: Tool[] = [
  {
    name: 'task_start',
    description: 'Hand a browsing task to the local agent, which runs on the user\'s own inference machine and drives a browser session here. Returns a task id at once; the work takes minutes. Poll task_status. Use this for a self-contained goal ("find the opening hours on example.com"); use the browser_* tools yourself when you want to decide each step.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The whole task in plain words, with any URL to start from and what to report back.' },
        session: { type: 'string', description: 'Optional session id from session_open to work in. Without it a new session is opened.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_status',
    description: 'Where a task stands: running, needs_approval (the user has a prompt waiting in their browser), done (with the answer), failed or cancelled, plus the browser steps taken so far.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id from task_start.' } }, required: ['task'], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'task_cancel',
    description: 'Stop a running task. The agent is interrupted and loses its browser session; the tabs stay open.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id from task_start.' } }, required: ['task'], additionalProperties: false },
  },
];

// Offered to callers (with `session`) and to the agent (without).
const REVIEW_TOOL: Tool = {
  name: 'session_review',
  description: 'Ask the user to review a change before you commit it: placing an order, sending a message, submitting a form, deleting something. The gateway already holds a single action that submits a form or presses a button such as Delete or Pay until the user has signed it off, so this is for a change it cannot see by itself, such as several steps that only make sense together. Get the page into the state you want reviewed first. The session window comes to the front with your summary, a picture, and the changes and steps the gateway recorded, and the call waits (up to ten minutes) for the user to approve or reject. Returns their decision and an optional note. If it is rejected or times out, do not go ahead.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'What you are about to do and what it will cost or change, in plain words the user can check against the page.' },
    },
    required: ['summary'],
    additionalProperties: false,
  },
};

class Refused extends Error {}

export type ToolboxOptions = {
  sessions: SessionRegistry;
  policy: Policy;
  approvals: Approvals;
  audit: AuditLog;
  enableCodeTools: boolean;
  sessionWindow: 'hidden' | 'current';
  policyStatus?: () => PolicyStatus;
  // Absent when no analysis model is configured.
  analyst?: Analyst;
  // Absent when no review command is configured.
  reviewer?: Reviewer;
  // Reads the repository that policy.runbooks names.
  runbooks?: RunbookRepo;
  // Absent when no agent host is configured: the task_* tools are then not offered.
  tasks?: Tasks;
};

// The most that browser_wait_for takes.
const MAX_WAIT_S = 30;
const STILL_OPEN = 'The tab is still open, but Chrome has disconnected it. This happens while a sign-in, passkey or password manager prompt is on the page. Ask the user to finish there, then call browser_wait_for, which waits until the tab is back. Do not open another tab.';

export class Toolbox {
  private _options: ToolboxOptions;
  private _browserTools = new Map<string, Tool>();
  private _trackers = new WeakMap<Session, ChangeTracker>();
  private _runbooks = new WeakMap<Session, Runbook>();
  private _pendingSteps = new WeakSet<RunbookStep>();

  constructor(options: ToolboxOptions) {
    this._options = options;
    for (const tool of options.sessions.playwrightTools) {
      if (HIDDEN_TOOLS.has(tool.name) || (CODE_TOOLS.has(tool.name) && !options.enableCodeTools))
        continue;
      this._browserTools.set(tool.name, tool);
    }
  }

  list(role: Role): Tool[] {
    const browserTools = [...this._browserTools.values()];
    // The agent's browser session comes from its own session id, so it sees the plain Playwright tools.
    if (role === 'agent')
      return [REVIEW_TOOL, ...browserTools];
    return [...SESSION_TOOLS, ...RUNBOOK_TOOLS, ...(this._options.tasks ? TASK_TOOLS : []), withSessionArgument(REVIEW_TOOL), ...browserTools.map(withSessionArgument)];
  }

  // `client` puts a form to the user of the MCP client that made this call, when it can show one.
  // Only a caller's own prompts go there: the agent's client has nobody sitting at it.
  async call(role: Role, name: string, args: Record<string, unknown>, meta: Record<string, unknown> = {}, client?: ClientPrompt): Promise<CallToolResult> {
    const started = Date.now();
    const { audit } = this._options;
    const prompt = role === 'caller' && this._options.policy.prompt_in_client ? client : undefined;
    try {
      if (this._browserTools.has(name))
        return await this._callBrowserTool(role, name, args, meta, started, prompt);
      if (name === REVIEW_TOOL.name)
        return await this._review(role, args, meta, started, prompt);
      if (role === 'caller' && this._options.tasks && TASK_TOOLS.some(tool => tool.name === name)) {
        const result = textResult(JSON.stringify(await this._callTaskTool(this._options.tasks, name, args), null, 2));
        audit.record({ role, tool: name, args: summarizeArgs(args), ok: true, ms: Date.now() - started });
        return result;
      }
      if (role === 'caller' && name === 'session_runbook')
        return await this._proposeRunbook(args, meta, started, prompt);
      if (role !== 'caller' || ![...SESSION_TOOLS, ...RUNBOOK_TOOLS].some(tool => tool.name === name))
        throw new Refused(`Unknown tool "${name}" for this token.`);
      const result = await this._callSessionTool(name, args, prompt);
      audit.record({ role, tool: name, args: summarizeArgs(args), ok: true, ms: Date.now() - started });
      return result;
    } catch (error: any) {
      audit.record({ role, tool: name, args: summarizeArgs(args), ok: false, error: error.message, ms: Date.now() - started });
      return errorResult(error.message);
    }
  }

  private async _callTaskTool(tasks: Tasks, name: string, args: Record<string, unknown>) {
    if (name === 'task_start')
      return await tasks.start({ prompt: String(args.prompt ?? ''), session: typeof args.session === 'string' && args.session ? args.session : undefined });
    return name === 'task_status' ? await tasks.status(String(args.task ?? '')) : await tasks.cancel(String(args.task ?? ''));
  }

  private async _callSessionTool(name: string, args: Record<string, unknown>, client?: ClientPrompt): Promise<CallToolResult> {
    const { sessions } = this._options;
    switch (name) {
      case 'session_open': {
        const session = await sessions.open({
          name: typeof args.name === 'string' ? args.name : undefined,
          window: args.visible === true ? 'current' : this._options.sessionWindow,
        });
        const opened = textResult(JSON.stringify({ session: session.id, name: session.name }));
        if (typeof args.url !== 'string' || !args.url)
          return opened;
        const navigated = await this.call('caller', 'browser_navigate', { session: session.id, url: args.url }, {}, client);
        return { ...navigated, content: [...opened.content, ...navigated.content] };
      }
      case 'session_list':
        return textResult(JSON.stringify({ sessions: await sessions.list() }, null, 2));
      case 'session_pending':
        return textResult(JSON.stringify({ waiting: this._options.approvals.list() }, null, 2));
      case 'session_check':
        return textResult(JSON.stringify(await this._check(sessions.get(String(args.session ?? '')), String(args.target ?? '')), null, 2));
      case 'runbook_list': {
        const policy = this._options.policy;
        const listed = policy.runbooks && this._options.runbooks ? await this._options.runbooks.list(policy.runbooks)
          : { runbooks: [], note: 'The policy file names no runbook repository. You can write the steps yourself in session_runbook.' };
        return textResult(JSON.stringify({ ...listed, gates: policy.runbook_gates ?? [],
          runbooks: listed.runbooks.map(book => ({ ...book, reviewer_can_approve: reviewerCanApprove(policy, book.name) })) }, null, 2));
      }
      case 'session_step': {
        const runbook = this._runbooks.get(sessions.get(String(args.session ?? '')));
        if (!runbook)
          throw new Refused('This session has no approved runbook. Call session_runbook first.');
        return textResult(`Started: ${stepLine(runbook.start(Number(args.step)))}`);
      }
      case 'session_show':
      case 'session_hide':
        await sessions.setVisible(String(args.session ?? ''), name === 'session_show');
        return textResult(name === 'session_show' ? 'The session window is in front of the user now.' : 'The session window is minimized.');
      case 'session_close': {
        await sessions.close(String(args.session ?? ''), { closeTabs: args.close_tabs === true });
        return textResult('Session closed.');
      }
    }
    throw new Refused(`Unknown tool "${name}".`);
  }

  // Whether the policy still takes runbooks from where this one came.
  private _current(id: RunbookIdentity): boolean {
    const { policy } = this._options;
    return id.repository === PLAYBOOK_META ? isTrusted(policy, id.name) : id.repository === JSON.stringify(policy.runbooks);
  }

  // An approved site or a lookalike inline plan never substitutes for a
  // named template. Use the same test for session_check and actual dispatch.
  private _protectedStep(session: Session, role: Role, url: string, gate: RunbookGate) {
    const book = this._runbooks.get(session);
    const id = book?.identity;
    const step = book?.currentFor(url);
    if (role === 'caller' && book && id && step?.approval === 'ask' && id.name === gate.runbook
      && this._current(id) && (step.n - 1) % id.width + 1 === gate.step)
      return { book, step };
    return undefined;
  }

  private async _check(session: Session, target: string) {
    const url = session.currentPage?.url() ?? 'about:blank';
    const inspection = target ? await inspectAction(session.currentPage, 'browser_click', { target }) : undefined;
    if (!inspection)
      throw new Refused('There is no such element on the page. Take a new snapshot.');
    const policy = this._options.policy;
    const action = actionOf(inspection);
    const { effect, rule } = decide(policy, { role: 'caller', tool: 'browser_click', readOnly: false, url, action });
    const gate = effect !== 'deny' && requiredRunbook(policy, url, action);
    if (gate) {
      const active = this._protectedStep(session, 'caller', url, gate);
      const ready = active && !this._pendingSteps.has(active.step);
      return { label: inspection.facts.label, effect: ready ? 'review' : 'deny', rule: 'runbook_gate',
        ...requirement(gate), ready: !!ready, policy: this._options.policyStatus?.() };
    }
    if (effect !== 'deny' && this._asksHere(session, 'caller', url, 'browser_click', {}, inspection.facts))
      return { label: inspection.facts.label, effect: 'review', rule: 'ask_step', policy: this._options.policyStatus?.() };
    const granted = effect === 'ask' && session.approvedSites.has(siteOf(url));
    return { label: inspection.facts.label, effect: granted ? 'allow' : effect, rule, policy: this._options.policyStatus?.() };
  }

  private _tracker(session: Session): ChangeTracker {
    let tracker = this._trackers.get(session);
    if (!tracker)
      this._trackers.set(session, tracker = new ChangeTracker());
    return tracker;
  }

  private async _callBrowserTool(role: Role, name: string, args: Record<string, unknown>, meta: Record<string, unknown>, started: number, client?: ClientPrompt, waitLeft = MAX_WAIT_S): Promise<CallToolResult> {
    const { sessions, audit } = this._options;
    const tool = this._browserTools.get(name)!;
    const readOnly = tool.annotations?.readOnlyHint === true;
    const { session: sessionArg, ...forwarded } = args;
    const session = role === 'agent' ? this._agentSession(meta) : sessions.get(String(sessionArg ?? ''));
    session.lastUsedAt = Date.now();

    // Playwright's ensureTab() creates a blank tab even on list/snapshot.
    // Give the extension time to restore a lost target before checking site
    // policy. Never queue a click or a navigation for a replacement page.
    const creating = name === 'browser_tabs' && forwarded.action === 'new';
    const reading = name === 'browser_snapshot' || (name === 'browser_tabs' && forwarded.action === 'list');
    if (!session.currentPage && reading)
      await session.context.waitForEvent('page', { timeout: 1600 }).catch(() => {});
    // A wait changes nothing, so it can also wait for the tab: a sign-in prompt can keep Chrome from connecting it.
    const waiting = name === 'browser_wait_for';
    const asked = Number(forwarded.time) || undefined;
    // Only waiting counts, not the time the user takes to answer a prompt.
    let left = Math.min(asked ?? MAX_WAIT_S, waitLeft);
    const counted = async <T>(work: Promise<T>) => {
      const from = Date.now();
      try {
        return await work;
      } finally {
        left -= (Date.now() - from) / 1000;
      }
    };
    // Waits for the lost tab. Listens before it asks, because the tab can return in between.
    const comesBack = async () => {
      const next = session.context.waitForEvent('page', { timeout: Math.max(1, left * 1000) }).catch(() => undefined);
      if (await sessions.reconnecting(session) && !session.currentPage)
        await counted(next);
    };
    if (!session.currentPage && waiting)
      await comesBack();
    const page = session.currentPage;
    if (!page && !creating && await sessions.reconnecting(session))
      throw new Refused(STILL_OPEN);
    if (!page && !creating)
      throw new Refused('No attached tab in this session. Check session_list. Move the intended tab into the group or explicitly use browser_tabs new.');

    // A navigation is judged by where it goes; everything else by the page it acts on.
    const url = (name === 'browser_navigate' || name === 'browser_tabs') && typeof forwarded.url === 'string' && forwarded.url
      ? absoluteUrl(forwarded.url)
      : session.currentPage?.url() ?? 'about:blank';
    // What the action does on the page as it is now: a rule can ask for the user's sign-off on it.
    const inspection = readOnly ? undefined : await inspectAction(session.currentPage, name, forwarded);
    const action = inspection && { verb: inspection.facts.verb, label: inspection.facts.label, kinds: inspection.facts.kinds };
    const base = { role, tool: name, session: session.id, site: siteOf(url), url, args: summarizeArgs(forwarded), action };

    const tracker = readOnly ? undefined : this._tracker(session);
    const pictures = this._options.policy.step_pictures;
    await tracker?.starting(session.currentPage, name);
    const what = describeStep(name, inspection?.facts, forwarded);
    const before = await this._gate(session, role, name, readOnly, url, { inspection, args: forwarded }, client);
    if (before.refusal) {
      await tracker?.after(undefined, what, 'refused', false);
      audit.record({ ...base, decision: before.decision, rule: before.rule, review: before.review, ok: false, error: before.userNote ? before.decision : before.refusal, ms: Date.now() - started });
      const error = errorResult(before.refusal);
      if (before.required)
        error.structuredContent = requirement(before.required);
      return withUserNote(error, before.userNote);
    }

    // Only now: a page is not pictured before the policy has let the action through.
    await tracker?.before(session.currentPage, name, pictures);
    if (session.currentPage !== page || page?.isClosed())
      throw new Refused('The attached tab changed. Take a fresh snapshot before continuing.');
    if (waiting && asked && left < asked)
      forwarded.time = Math.max(1, left);
    const ran = await counted(session.client.callTool({ name, arguments: forwarded })) as CallToolResult;
    // The tab went away during the wait. Playwright then reports on whichever tab is current, and that page has not
    // passed the policy, so this result is never returned.
    if (waiting && page?.isClosed()) {
      if (!session.currentPage) {
        await comesBack();
        if (session.currentPage && left > -MAX_WAIT_S)
          return await this._callBrowserTool(role, name, asked ? { ...args, time: Math.max(1, left) } : args, meta, started, client, left);
        if (await sessions.reconnecting(session))
          throw new Refused(STILL_OPEN);
      }
      throw new Refused('The tab went away during the wait. If session_list says reconnecting, it is still open, usually behind a sign-in, passkey or password manager prompt: ask the user to finish there, and do not open another tab. Once session_list shows the tab, choose it with browser_tabs select.');
    }
    if (waiting && session.currentPage !== page)
      throw new Refused('Another tab was chosen during the wait. Take a fresh snapshot before continuing.');
    // A slow editor can finish its input handler after Playwright times out.
    // Keep the error, avoid echoing the input in the audit log, and never retry.
    const uncertain = name === 'browser_type' && ran.isError;
    if (uncertain)
      ran.content = [{ type: 'text', text: 'Input failed or was only partly confirmed. It may already be in the editor. Check a fresh snapshot before making another edit.' }, ...ran.content];
    // Keep the user's note ahead of potentially very large page snapshots.
    const receipt = before.reviewed && { type: 'text' as const, text: before.reviewed };
    const result = receipt ? { ...ran, content: before.userNote ? [receipt, ...ran.content] : [...ran.content, receipt] } : ran;
    if (creating && !ran.isError)
      session.currentPage = session.context.pages().at(-1);
    if (!ran.isError && name === 'browser_tabs' && forwarded.action === 'select' && typeof forwarded.index === 'number')
      sessions.noteTabSelected(session, forwarded.index);

    const sameSite = siteOf(session.currentPage?.url() ?? 'about:blank') === siteOf(url);
    await tracker?.after(sameSite || this._mayRecord(session, role) ? session.currentPage : undefined, what, ran.isError ? 'failed' : 'ran', pictures);
    if (before.reviewed && !ran.isError)
      tracker?.signedOff();

    // An action can land on another site. Its content is not returned until that site passes too.
    // A wait is judged by the page it read, which can be gone again.
    const after = (waiting ? page : session.currentPage)?.url() ?? 'about:blank';
    if ((!readOnly || waiting) && siteOf(after) !== siteOf(url)) {
      const landing = await this._gate(session, role, 'browser_snapshot', true, after, undefined, client);
      if (landing.refusal) {
        const message = `The action ran, and the page is now on ${siteOf(after)}. ${landing.refusal} The page content is withheld. Use browser_navigate_back or navigate elsewhere.`;
        audit.record({ ...base, decision: landing.decision, rule: landing.rule, ok: false, error: message, ms: Date.now() - started });
        return withUserNote(errorResult(before.userNote ? message + ' Their note: ' + before.userNote : message), before.userNote);
      }
    }
    audit.record({ ...base, decision: before.decision, rule: before.rule, review: before.review, ok: !result.isError, ...(uncertain ? { error: 'input outcome unknown' } : {}), ms: Date.now() - started });
    if (role === 'caller' && !result.isError && (name === 'browser_snapshot' || name === 'browser_navigate')) {
      const gates = this._options.policy.runbook_gates?.filter(gate => gate.site === siteOf(after));
      if (gates?.length) {
        const names = [...new Set(gates.map(gate => gate.runbook))];
        const hint = 'Gateway policy: protected actions here require a named runbook. Check runbook_list before editing: ' + names.join(', ');
        return withUserNote({ ...result, structuredContent: { ...result.structuredContent, runbookGates: gates },
          content: [{ type: 'text', text: hint }, ...result.content] }, before.userNote);
      }
    }
    return withUserNote(result, before.userNote);
  }

  private async _proposeRunbook(args: Record<string, unknown>, meta: Record<string, unknown>, started: number, client?: ClientPrompt): Promise<CallToolResult> {
    const session = this._options.sessions.get(String(args.session ?? ''));
    session.lastUsedAt = Date.now();
    const { runbooks } = this._options.policy;
    const named = typeof args.runbook === 'string' && args.runbook ? args.runbook : undefined;
    const brought = args.runbook_file !== undefined;
    if ([named, brought || undefined, args.steps].filter(given => given !== undefined).length !== 1)
      throw new Refused('Give one of runbook_file, runbook or steps.');
    if (brought && !meta[PLAYBOOK_META])
      throw new Refused('A playbook in a skill needs the stdio adapter: see Playbooks in skills in the README. Tell the user.');
    const playbook = brought ? readPlaybookMeta(meta[PLAYBOOK_META], this._options.policy) : undefined;
    if (named && !(runbooks && this._options.runbooks))
      throw new Refused('The policy file names no runbook repository.');
    const file = playbook ?? (named ? await this._options.runbooks!.load(runbooks!, named) : undefined);
    if (!file && (args.batches !== undefined || args.ask_steps !== undefined))
      throw new Refused('batches and ask_steps require a named runbook.');
    const { steps, width } = file ? namedSteps(file.steps, args) : { steps: parseSteps(args.steps, args.values), width: 0 };
    // A playbook that is not the published one counts as the client's own text: it satisfies no gate.
    const identity = playbook ? playbook.id ? { name: playbook.id, repository: PLAYBOOK_META, width } : undefined
      : file && { name: file.name, repository: JSON.stringify(runbooks), width };
    for (const gate of this._options.policy.runbook_gates ?? []) {
      if (gate.runbook === identity?.name && (gate.step > width || steps[gate.step - 1].site !== gate.site || steps[gate.step - 1].approval !== 'ask'))
        throw new Refused('This runbook needs an ASK step ' + gate.step + ' on ' + gate.site + ' for the configured gate.');
    }
    if (!this._options.reviewer && steps.some(step => step.approval === 'auto'))
      throw new Refused('Steps marked auto need a reviewer, and none is set in the policy file. Go on without a runbook: the user is asked at each step.');
    const canApprove = reviewerCanApprove(this._options.policy, identity?.name);
    const lines = steps.map(stepLine);
    const source = file ? `“${file.title}”, ${file.name} from ${file.source}${playbook?.why ? `. You are asked because ${playbook.why}` : ''}` : 'Written by the client';
    const sites = [...new Set(steps.map(step => step.site))];
    const result: ApprovalResult = playbook?.id ? { answer: 'once' } : await this._ask(session, [], {
      sessionId: session.id,
      sessionName: session.name,
      role: 'caller',
      tool: 'session_runbook',
      site: sites.join(', '),
      url: '',
      allowSession: false,
      kind: 'review',
      summary: lines.join('\n'),
      source,
      explain: marksMean(canApprove),
      client,
      timeoutSeconds: this._options.policy.review_timeout_seconds,
    });
    const decision = result.answer !== 'deny' ? 'approved' : result.byUser ? 'rejected' : result.timedOut ? 'timed_out' : 'not_possible';
    if (decision === 'approved') {
      this._runbooks.set(session, new Runbook(steps, canApprove, identity));
      sites.forEach(site => session.approvedSites.add(site));
    }
    this._options.audit.record({ role: 'caller', tool: 'session_runbook', session: session.id, args: { source, steps: lines }, decision, ...(playbook?.id ? { rule: 'published_playbook' } : {}), ok: true, ms: Date.now() - started });
    const guidance = playbook?.id ? 'This playbook matches the default branch of its repository, so the user was not asked about the plan. They are still asked at each ASK step. Call session_step before each one and do exactly what it says.'
      : decision === 'approved' ? 'The user approved these steps. Call session_step before each one and do exactly what it says.'
      : decision === 'rejected' ? 'The user rejected this runbook. Do not carry out its steps.'
        : `The runbook is not approved: ${result.reason}. Do not carry out its steps.`;
    return textResult(JSON.stringify({ decision, steps: lines, note: result.note ?? '', guidance }));
  }

  // The step the client has started, if it is for this page.
  private _step(session: Session, role: Role, url: string): RunbookStep | undefined {
    return role === 'caller' ? this._runbooks.get(session)?.currentFor(url) : undefined;
  }

  // In an ask step every click asks, also one that the policy would let through, because some pages save on a switch or a
  // list. Typing, and a click that only puts the cursor in a text field, do not.
  private _asksHere(session: Session, role: Role, url: string, tool: string, args: Record<string, unknown>, facts: ActionFacts | undefined): boolean {
    if (role !== 'caller' || !this._runbooks.get(session)?.asksAt(url))
      return false;
    if (tool === 'browser_fill_form')
      return !Array.isArray(args.fields) || args.fields.some(field => field?.type !== 'textbox');
    if (!facts)
      return ['browser_select_option', 'browser_drag', 'browser_drop'].includes(tool);
    const { tag = '', type = '' } = facts.target ?? {};
    const textField = tag === 'textarea' || tag === 'input' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color'].includes(type);
    return facts.verb !== 'Type' && !(textField && /click$/i.test(facts.verb) && !facts.kinds.length);
  }

  // Uses an auto step up. Undefined when it covers the action; otherwise why the user must be asked.
  private async _spend(session: Session, step: RunbookStep, recorded: Pick<Evidence, 'trail' | 'reviewer'>, act: { facts?: ActionFacts, rule?: number | string, around?: Around, doubts?: Doubt[] }, unchanged: () => Promise<Why | undefined>): Promise<Why | undefined> {
    const about = `Step ${step.n}`;
    if (step.approval === 'ask')
      return { code: 'ask_step', text: `Step ${step.n} is marked to ask you on every click.` };
    const runbook = this._runbooks.get(session);
    const fresh = runbook?.use(step);
    const policy = this._options.policy;
    const id = runbook?.identity;
    const eligible = (!id || this._current(id)) && reviewerCanApprove(policy, id?.name);
    const why = !fresh ? { code: 'step_used', text: 'another action used it' } : whyAsk(step, recorded, { ...act, canApprove: eligible && runbook!.canApprove }) ?? await unchanged();
    return why && { code: why.code, text: `${about} did not cover it: ${why.text}.` };
  }

  private async _review(role: Role, args: Record<string, unknown>, meta: Record<string, unknown>, started: number, client?: ClientPrompt): Promise<CallToolResult> {
    const session = role === 'agent' ? this._agentSession(meta) : this._options.sessions.get(String(args.session ?? ''));
    session.lastUsedAt = Date.now();
    const summary = String(args.summary ?? '').trim();
    if (!summary)
      throw new Refused('session_review needs a summary of the change.');
    const url = session.currentPage?.url() ?? 'about:blank';
    const step = this._step(session, role, url);
    const { state, refused, ...recorded } = await this._recorded(session, url, summary, undefined, step);
    if (refused) {
      this._options.audit.record({ role, tool: REVIEW_TOOL.name, session: session.id, site: siteOf(url), url, args: { summary }, decision: 'reviewer said no', review: { verdict: 'no', covered: false }, ok: true, ms: Date.now() - started });
      return textResult(JSON.stringify({ decision: 'rejected', note: refused, guidance: 'The automatic reviewer said no, so the user was not asked. Do not go ahead. Fix what it names, or tell the user.' }));
    }
    const ask = step && await this._spend(session, step, recorded, {}, async () => await this._unchanged(session, url, state) ? undefined : PAGE_CHANGED);
    const shown = await this._evidence(session, undefined, ask ? [ask.text] : [], undefined);
    const result = await this._ask(session, shown.marks, {
      sessionId: session.id,
      sessionName: session.name,
      role,
      tool: REVIEW_TOOL.name,
      site: siteOf(url),
      url,
      allowSession: false,
      kind: 'review',
      summary,
      evidence: { ...shown.evidence, ...recorded },
      showSession: session.bridgeId,
      hideAfter: shown.wasHidden,
      client,
      timeoutSeconds: this._options.policy.review_timeout_seconds,
    });
    const stale = result.answer !== 'deny' && !await this._unchanged(session, url, state);
    const decision = stale ? 'void' : result.answer !== 'deny' ? 'approved' : result.timedOut ? 'timed_out' : 'rejected';
    this._options.audit.record({ role, tool: REVIEW_TOOL.name, session: session.id, site: siteOf(url), url, args: { summary }, decision, review: reviewOf(recorded.reviewer, step, ask), ok: true, ms: Date.now() - started });
    const guidance = decision === 'approved'
      ? 'The user approved this change. Go ahead with exactly what you described.'
      : decision === 'void'
        ? 'The user approved, but the page changed while they were looking. Do not go ahead; read the page again and ask for a new review.'
      : decision === 'rejected'
        ? 'The user rejected this change. Do not go ahead with it.'
        : `Nobody answered. Do not go ahead; ${result.reason}.`;
    return textResult(JSON.stringify({ decision, note: result.note ?? '', guidance }));
  }

  private async _unchanged(session: Session, url: string, state: string | undefined): Promise<boolean> {
    return (session.currentPage?.url() ?? 'about:blank') === url && (await this._tracker(session).trail(session.currentPage)).state === state;
  }

  private _agentSession(meta: Record<string, unknown>): Session {
    const agentSessionId = meta[AGENT_SESSION_META];
    const session = typeof agentSessionId === 'string' ? this._options.sessions.byAgentSession(agentSessionId) : undefined;
    if (!session)
      throw new Refused('This agent run has no browser session. Browser sessions are given to an agent by task_start.');
    return session;
  }

  private async _gate(session: Session, role: Role, tool: string, readOnly: boolean, url: string, act?: { inspection?: Inspection, args: Record<string, unknown> }, client?: ClientPrompt): Promise<Gate> {
    const site = siteOf(url);
    // A blank tab has nothing to read or change.
    if (site === 'about:blank')
      return { decision: 'allow' };
    const policy = this._options.policy;
    let { effect, rule }: { effect: Effect, rule: number | string } = decide(policy, { role, tool, readOnly, url, action: actionOf(act?.inspection) });
    const gate = effect !== 'deny' && !readOnly && requiredRunbook(policy, url, actionOf(act?.inspection));
    if (gate && act?.inspection) {
      const active = this._protectedStep(session, role, url, gate);
      const blocked: Gate = { decision: 'runbook required', rule: 'runbook_gate', required: gate,
        refusal: 'Action blocked. Use runbook_list and session_runbook with the name "' + gate.runbook
          + '", then session_step for ASK step ' + gate.step + ' of the template. Inline steps cannot authorize this action.' };
      if (!active)
        return blocked;
      if (this._pendingSteps.has(active.step))
        return { decision: 'review pending', rule: 'runbook_gate', refusal: 'This step is already awaiting review. Check session_pending. Do not retry.' };
      this._pendingSteps.add(active.step);
      let reviewed: Gate;
      try {
        reviewed = await this._holdForReview(policy, session, role, tool, url, 'runbook_gate', act.inspection, act.args, client);
      } catch (error) {
        active.book.use(active.step);
        throw error;
      } finally {
        this._pendingSteps.delete(active.step);
      }
      // One decision per protected step. Reject concurrent requests, a changed
      // plan and a changed policy, even if the old prompt was approved.
      const stillActive = this._protectedStep(session, role, url, gate);
      const fresh = active.book.use(active.step);
      if (reviewed.refusal)
        return reviewed;
      if (!fresh || stillActive?.step !== active.step || this._options.policy !== policy)
        return blocked;
      return reviewed;
    }
    if (effect !== 'deny' && act && !readOnly && this._asksHere(session, role, url, tool, act.args, act.inspection?.facts)) {
      if (act.inspection)
        return await this._holdForReview(policy, session, role, tool, url, rule === 'always_ask' ? rule : 'ask_step', act.inspection, act.args, client);
      [effect, rule] = ['ask-always', 'ask_step'];
    }
    if (effect === 'allow')
      return { decision: 'allow', rule };
    if (effect === 'deny')
      return { decision: 'deny', rule, refusal: `The policy on the user's machine does not allow ${tool} on ${site}.` };
    if (effect === 'ask' && session.approvedSites.has(site))
      return { decision: 'allow (approved for session)', rule };
    if (effect === 'review' && act?.inspection)
      return await this._holdForReview(policy, session, role, tool, url, rule, act.inspection, act.args, client);
    // An action that is confirmed every time is confirmed against the page itself.
    const confirm = effect !== 'ask';
    const shown = confirm && act?.inspection ? await this._evidence(session, act.inspection, [], claimOf(act.args)) : undefined;
    const { answer, reason } = await this._ask(session, shown?.marks ?? await this._target(act?.inspection), {
      sessionId: session.id,
      sessionName: session.name,
      role,
      tool,
      site,
      url,
      allowSession: effect === 'ask',
      showSession: confirm ? session.bridgeId : undefined,
      hideAfter: shown?.wasHidden,
      // Without a picture or reasons, but the prompt still names what is clicked or typed.
      evidence: shown?.evidence ?? (act?.inspection ? { facts: act.inspection.facts, reasons: [] } : undefined),
      client,
    });
    if (answer === 'deny')
      return { decision: 'deny (approval)', rule, refusal: `${tool} on ${site} was not approved: ${reason}.` };
    if (answer === 'session')
      session.approvedSites.add(site);
    return { decision: `allow (approved ${answer})`, rule };
  }

  // The policy wants the user's sign-off on this one action. The call waits; the user sees what
  // the gateway read from the page next to the page itself; and the approval only counts if the
  // page is still as they saw it.
  private async _holdForReview(policy: Policy, session: Session, role: Role, tool: string, url: string, held: number | string, inspection: Inspection, args: Record<string, unknown>, client?: ClientPrompt): Promise<Gate> {
    const { facts } = inspection;
    const step = this._step(session, role, url);
    const call = { role, tool, readOnly: false, url, action: actionOf(inspection) };
    // An auto step never covers the user's own words, nor a page where the policy asks each time. The built-in words
    // it can cover, when the reviewer says that the click is ordinary.
    const rule = step?.approval !== 'auto' || held === 'ask_step' || held === 'always_ask' && ownWord(policy, call) ? held
      : asksAlways(policy, call) ? 'ask_always_page' : held === 'always_ask' ? 'word_list' : held;
    const matched = typeof rule === 'number' ? policy.rules[rule - 1] : undefined;
    // Page text goes to the reviewer only where its yes could count.
    const near = step?.approval === 'auto' && rule !== 'always_ask' && rule !== 'ask_always_page' ? await readAround(inspection.locator) : undefined;
    const hidden = near && await readDoubts(inspection.locator);
    const { state, refused, ...recorded } = await this._recorded(session, url, claimOf(args), facts, step, near?.around);
    if (refused)
      return { decision: 'reviewer said no', rule, review: { verdict: 'no', covered: false }, refusal: `The automatic reviewer said no to this action (${facts.verb}${facts.label ? ` “${facts.label}”` : ''}): ${refused} It was not run and the user was not asked. Fix what it names, or tell the user; do not reach the same result another way.` };
    const asSeen = async () => fingerprint((await inspectAction(session.currentPage, tool, args))?.facts) === fingerprint(facts) && await this._unchanged(session, url, state);
    const ask = step && await this._spend(session, step, recorded, { facts, rule, around: near?.around, doubts: hidden?.doubts }, async () => {
      if (!await asSeen() || !await near!.same())
        return PAGE_CHANGED;
      // No other reading of the page includes what its hidden fields hold.
      const now = await hidden!.again();
      return now.length ? hiddenWhy(now) : undefined;
    });
    // Another reason can come first, and the person still has to know of these.
    const { reviewer } = recorded;
    const judged = near && reviewer && 'verdict' in reviewer ? reviewer : undefined;
    // After a no the reason is about the no, and is there already.
    const stakes = judged?.verdict === 'yes' ? stakesWhy(judged) : judged?.stakes === 'serious' ? { code: 'serious', text: 'the reviewer calls this click serious' } : undefined;
    for (const more of [hidden?.doubts.length ? hiddenWhy(hidden.doubts) : undefined, stakes]) {
      if (ask && more && more.code !== ask.code)
        ask.text += ` Also: ${more.text}.`;
    }
    const formWarning = !!hidden?.doubts.length || /^(hidden_|choice_mismatch|button_value)/.test(ask?.code ?? '');
    const review = reviewOf(recorded.reviewer, step, ask);
    // Approved beforehand: nobody is asked.
    if (step && !ask)
      return { decision: `allow (runbook step ${step.n})`, rule, review, reviewed: `Step ${step.n} of the approved runbook covered this action, so the user was not asked. The step is now used.` };
    const shown = await this._evidence(session, inspection, [...ask ? [ask.text] : held === 'ask_step' ? ['Your runbook has a step here that is marked to ask you, and the client has not said which step this is.'] : [], ...reasonsFor(facts, matched), ...rule === 'always_ask' ? [`Your policy always asks about a button labelled “${facts.presses ?? facts.label}”.`] : []], claimOf(args));
    const result = await this._ask(session, shown.marks, {
      sessionId: session.id,
      sessionName: session.name,
      role,
      tool,
      site: siteOf(url),
      url,
      allowSession: false,
      kind: 'review',
      evidence: { ...shown.evidence, ...recorded, ...formWarning && { formWarning }, ...ask?.code === 'word_list' && { stakesMissing: true } },
      showSession: session.bridgeId,
      hideAfter: shown.wasHidden,
      client,
      timeoutSeconds: policy.review_timeout_seconds,
    });
    const what = `${facts.verb}${facts.label ? ` “${facts.label}”` : ''}`;
    const note = result.note ? ` Their note: ${result.note}` : '';
    if (result.answer === 'deny' && result.byUser)
      return { decision: 'review rejected', userNote: result.note, rule, review, refusal: `The user looked at the page and rejected this action (${what}). It was not run.${note} Do not retry it or reach the same result another way.` };
    if (result.answer === 'deny')
      return { decision: result.timedOut ? 'review timed out' : 'review not possible', rule, review, refusal: `This action (${what}) needs the user's sign-off, and ${result.reason}. It was not run. Leave it until the user is there to answer.` };
    if (!await asSeen())
      return { decision: 'review void (page changed)', userNote: result.note, rule, review, refusal: `The user approved this action (${what}), but the page changed while they were looking: its address, the target or a value in a field. It was not run.${note} Take a new snapshot and try again; they will be asked about the page as it is now.` };
    return { decision: 'allow (reviewed)', userNote: result.note, rule, review, reviewed: `The user reviewed this action against the page and approved it.${note}` };
  }

  // An action can land on a site nobody has approved yet. Nothing is recorded from one.
  private _mayRecord(session: Session, role: Role): boolean {
    const url = session.currentPage?.url() ?? 'about:blank';
    const { effect } = decide(this._options.policy, { role, tool: 'browser_snapshot', readOnly: true, url });
    return effect === 'allow' || (effect !== 'deny' && session.approvedSites.has(siteOf(url)));
  }

  // What the gateway saw happen, and a second opinion on it when a model is configured. This
  // comes before the window is brought forward, because the model can take a while.
  private async _recorded(session: Session, url: string, claim: string | undefined, facts?: ActionFacts, step?: RunbookStep, around?: Around): Promise<Pick<Evidence, 'trail' | 'analysis' | 'reviewer' | 'plan'> & { state?: string, refused?: string }> {
    const { state, ...trail } = await this._tracker(session).trail(session.currentPage);
    const input = { claim, facts, changes: trail.changes, steps: trail.steps, url };
    // For a runbook step the reviewer gets the words the user approved. With the page around the
    // button it is the check that can stand in for the user; without, an opinion for the prompt.
    // Capture the plan before an AUTO step is consumed, even when Save must ask.
    const steps = this._runbooks.get(session)?.steps;
    const plan = step && steps ? { number: step.n, total: steps.length, goal: step.does, upcoming: steps.slice(step.n).map(stepLine) } : undefined;
    const forStep = !step ? {}
      : around && !('missing' in around) ? { step: { does: step.does, around } }
      : facts ? {
        // A runbook step may contain many preparatory clicks. The step is a goal,
        // not a claim that every subsequent action has already happened.
        claim, runbookGoal: step.does,
      } : { claim: step.does };
    const verdict = await this._options.reviewer?.({ ...input, ...forStep, task: session.name, openedAt: session.createdAt });
    // A no to a runbook step goes to the user, whatever on_no says: they approved the step.
    if (!step && verdict && 'verdict' in verdict && verdict.verdict === 'no' && this._options.policy.reviewer?.on_no !== 'ask')
      return { state, trail, refused: verdict.reason };
    // What it said is shown where the second opinion goes, and the person decides.
    const analysis: Evidence['analysis'] = !verdict ? await this._options.analyst?.(input)
      : 'unavailable' in verdict ? { model: 'your review command', unavailable: verdict.unavailable }
        : { model: 'your review command', verdict: verdict.verdict === 'yes' ? 'matches' : 'differs', notes: [verdict.reason] };
    return { state, trail, analysis, reviewer: verdict, plan };
  }

  // A minimized window is not drawn, so it comes forward before the picture is taken. The prompt
  // puts it back when the user has answered.
  private async _evidence(session: Session, inspection: Inspection | undefined, reasons: string[], claim: string | undefined): Promise<{ evidence: Evidence, wasHidden: boolean, marks: Mark[] }> {
    const wasHidden = await this._options.sessions.setVisible(session.id, true).catch(() => false);
    if (wasHidden)
      await new Promise(done => setTimeout(done, 300));
    const screenshot = await capture(session.currentPage, inspection?.locator);
    const changed = await this._tracker(session).marks(session.currentPage).catch(() => []);
    const close = await closeUp(session.currentPage, changed.map(mark => mark.element));
    const facts = inspection?.facts;
    return { evidence: { facts: facts?.form ? { ...facts, form: { ...facts.form, action: withoutValues(facts.form.action) } } : facts, reasons, claim, screenshot, closeUp: close }, wasHidden, marks: [...changed, ...await this._target(inspection)] };
  }

  private async _target(inspection: Inspection | undefined): Promise<Mark[]> {
    if (!inspection?.locator)
      return [];
    const { facts, locator } = inspection;
    try {
      const element = await locator.elementHandle({ timeout: 1000 });
      const part = element && (await inTime(element.evaluateHandle(visiblePart), 1000)).asElement();
      return part ? [{ element: part as Mark['element'], tag: `${facts.verb}: waiting for your answer`, isTarget: true }] : [];
    } catch {
      return [];
    }
  }

  // The boxes are on the page for exactly as long as the question is open.
  private async _ask(session: Session, marks: Mark[], request: ApprovalRequest): Promise<ApprovalResult> {
    const { review_timeout_seconds: review, approval_timeout_seconds: approval } = this._options.policy;
    const clear = await outline(marks, Math.max(review, approval) + 60);
    try {
      return await this._options.approvals.ask(request);
    } finally {
      await clear();
      for (const { element } of marks)
        void element.dispose().catch(() => {});
    }
  }
}

// Metadata lets callers read the user's response without parsing page-controlled text.
function withUserNote(result: CallToolResult, userNote?: string): CallToolResult {
  return userNote ? { ...result, structuredContent: { ...result.structuredContent, userNote } } : result;
}

function requirement(gate: RunbookGate) {
  return { requiredRunbook: gate.runbook, templateStep: gate.step, site: gate.site };
}

type Gate = { required?: RunbookGate, decision: string, userNote?: string, rule?: number | string, refusal?: string, reviewed?: string, review?: AuditEvent['review'] };

// For the audit log. Undefined when no reviewer is set.
function reviewOf(reviewer: Verdict | undefined, step: RunbookStep | undefined, ask: Why | undefined): AuditEvent['review'] {
  return reviewer && { verdict: 'verdict' in reviewer ? reviewer.verdict : 'none', ...'verdict' in reviewer && reviewer.stakes && { stakes: reviewer.stakes }, ...step && { step: step.n, mark: step.approval }, covered: !!step && !ask, ...step?.approval === 'auto' && ask && { why: ask.code } };
}

// How the client itself describes the element. Shown to the user as a claim, never as a fact.
function claimOf(args: Record<string, unknown>): string | undefined {
  return typeof args.element === 'string' && args.element.trim() ? args.element.trim().slice(0, 1000) : undefined;
}

function withSessionArgument(tool: Tool): Tool {
  const schema = tool.inputSchema as { properties?: Record<string, object>, required?: string[] };
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: { session: { type: 'string', description: 'Session id from session_open.' }, ...schema.properties },
      required: ['session', ...(schema.required ?? [])],
    },
  };
}

// Playwright MCP accepts "example.com"; the policy needs a full URL to find the site.
function absoluteUrl(url: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}
