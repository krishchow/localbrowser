// Tasks: a prompt handed to the agent on the inference host. The agent gets one browser session,
// bound to its OpenCode session id, and drives it through this gateway with the agent token.

import { randomBytes } from 'node:crypto';

import type { Approvals } from './approvals.ts';
import type { OpenCode, OpenCodeMessage } from './dispatch/opencode.ts';
import type { SessionRegistry } from './sessions.ts';

export type TaskStatus = 'running' | 'needs_approval' | 'done' | 'failed' | 'cancelled';

export type TaskView = {
  task: string;
  status: TaskStatus;
  session: string;
  seconds: number;
  steps: string[];
  answer?: string;
  detail?: string;
};

type Task = {
  id: string;
  agentSessionId: string;
  browserSessionId: string;
  startedAt: number;
  cancelled: boolean;
  final?: TaskView;
};

export type TasksOptions = {
  opencode: OpenCode;
  sessions: SessionRegistry;
  approvals: Pick<Approvals, 'pendingFor'>;
  sessionWindow: 'hidden' | 'current';
  timeoutMinutes: number;
  log: (message: string) => void;
};

const MAX_STEPS = 15;

export class Tasks {
  private _options: TasksOptions;
  private _tasks = new Map<string, Task>();

  constructor(options: TasksOptions) {
    this._options = options;
  }

  async start(args: { prompt: string, session?: string }): Promise<TaskView> {
    const { opencode, sessions, log } = this._options;
    const prompt = args.prompt.trim();
    if (!prompt)
      throw new Error('task_start needs a prompt.');
    const link = await opencode.gatewayLink();
    if (link !== 'connected')
      throw new Error(`The agent cannot reach this gateway's tools (${link}). Nothing was started.`);

    const given = args.session ? sessions.get(args.session) : undefined;
    if (given?.agentSessionId)
      throw new Error(`Session "${given.id}" already belongs to a running task.`);
    const id = `t-${randomBytes(4).toString('hex')}`;
    const session = given ?? await sessions.open({ name: `task ${id.slice(2)}`, window: this._options.sessionWindow });
    try {
      const agentSessionId = await opencode.createSession(`localbrowser ${id}`);
      // Bound before the prompt is sent, so the agent's first tool call already finds its session.
      session.agentSessionId = agentSessionId;
      await opencode.prompt(agentSessionId, prompt);
      const task: Task = { id, agentSessionId, browserSessionId: session.id, startedAt: Date.now(), cancelled: false };
      this._tasks.set(id, task);
      log(`tasks: ${id} started on session ${session.id}`);
      return { task: id, status: 'running', session: session.id, seconds: 0, steps: [] };
    } catch (error) {
      session.agentSessionId = undefined;
      if (!given)
        await sessions.close(session.id, { closeTabs: true }).catch(() => {});
      throw error;
    }
  }

  async status(taskId: string): Promise<TaskView> {
    const task = this._get(taskId);
    if (task.final)
      return task.final;
    const { opencode, approvals, timeoutMinutes } = this._options;
    const seconds = Math.round((Date.now() - task.startedAt) / 1000);
    const [running, messages] = await Promise.all([opencode.running(task.agentSessionId), opencode.messages(task.agentSessionId)]);
    const view = { task: task.id, session: task.browserSessionId, seconds, steps: steps(messages) };
    // The prompt is queued first: until an idle marker follows it, the run has not ended.
    const ended = messages.find(message => message.type === 'idle');
    if (running || !ended) {
      if (seconds > timeoutMinutes * 60) {
        await opencode.interrupt(task.agentSessionId).catch(() => {});
        return this._finish(task, { ...view, status: 'failed', detail: `Stopped after ${timeoutMinutes} minutes without finishing.` });
      }
      return { ...view, status: approvals.pendingFor(task.browserSessionId) ? 'needs_approval' : 'running' };
    }
    const text = answer(messages);
    if (task.cancelled || ended.outcome === 'interrupted')
      return this._finish(task, { ...view, status: 'cancelled', answer: text || undefined });
    if (ended.outcome !== 'succeeded')
      return this._finish(task, { ...view, status: 'failed', answer: text || undefined, detail: failure(messages) ?? `The agent run ended as "${ended.outcome}".` });
    // Local models can stop cleanly having done nothing. That is a failure, not an answer.
    if (!text)
      return this._finish(task, { ...view, status: 'failed', detail: view.steps.length ? 'The agent stopped without giving an answer.' : 'The agent stopped without using the browser or giving an answer.' });
    return this._finish(task, { ...view, status: 'done', answer: text });
  }

  async cancel(taskId: string): Promise<TaskView> {
    const task = this._get(taskId);
    if (task.final)
      return task.final;
    task.cancelled = true;
    const interrupted = await this._options.opencode.interrupt(task.agentSessionId);
    this._unbind(task);
    const messages = await this._options.opencode.messages(task.agentSessionId).catch(() => []);
    return this._finish(task, {
      task: task.id, session: task.browserSessionId, seconds: Math.round((Date.now() - task.startedAt) / 1000),
      steps: steps(messages), status: 'cancelled', detail: interrupted ? 'The agent was stopped.' : 'The agent was not running any more.',
    });
  }

  private _get(taskId: string): Task {
    const task = this._tasks.get(taskId);
    if (!task)
      throw new Error(`No task "${taskId}". Tasks are forgotten when the gateway restarts.`);
    return task;
  }

  private _finish(task: Task, view: TaskView): TaskView {
    this._unbind(task);
    task.final = view;
    this._options.log(`tasks: ${task.id} ${view.status} after ${view.seconds}s, ${view.steps.length} step(s)`);
    return view;
  }

  // After this the agent's token reaches no browser session, even if its run is somehow still going.
  private _unbind(task: Task): void {
    const session = this._options.sessions.byAgentSession(task.agentSessionId);
    if (session)
      session.agentSessionId = undefined;
  }
}

// Tool calls in the order they happened, most recent last.
export function steps(messages: OpenCodeMessage[]): string[] {
  const all: string[] = [];
  for (const message of [...messages].reverse()) {
    if (message.type !== 'assistant')
      continue;
    for (const part of message.content ?? []) {
      if (part.type === 'text' || part.type === 'reasoning')
        continue;
      all.push(describe(part));
    }
  }
  return all.length > MAX_STEPS ? [`(${all.length - MAX_STEPS} earlier steps)`, ...all.slice(-MAX_STEPS)] : all;
}

function describe(part: { type: string, [key: string]: unknown }): string {
  const name = String(part.name ?? part.tool ?? part.toolName ?? part.type);
  const input = (part.input ?? part.arguments ?? part.args ?? {}) as Record<string, unknown>;
  const detail = [input.url, input.element, input.key].find(value => typeof value === 'string' && value) as string | undefined;
  const state = part.state as { status?: string } | string | undefined;
  const status = typeof state === 'string' ? state : state?.status;
  const failed = status === 'error' || status === 'failed' || part.error !== undefined;
  return `${name}${detail ? ` ${detail.slice(0, 80)}` : ''}${failed ? ' (failed)' : ''}`;
}

// The text of the agent's last message.
export function answer(messages: OpenCodeMessage[]): string {
  const last = messages.find(message => message.type === 'assistant');
  return (last?.content ?? []).filter(part => part.type === 'text').map(part => String(part.text ?? '')).join('\n').trim();
}

function failure(messages: OpenCodeMessage[]): string | undefined {
  const failed = messages.find(message => message.error !== undefined);
  if (!failed)
    return undefined;
  const error = failed.error as { message?: string } | string;
  return `The agent run failed: ${String(typeof error === 'string' ? error : error?.message ?? JSON.stringify(error)).slice(0, 300)}`;
}
