// Append-only record of every tool call and approval decision, one JSON object per line.

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { withoutValues } from './action.ts';

import type { Stakes } from './reviewer.ts';

export type AuditEvent = {
  role: string;
  tool: string;
  session?: string;
  site?: string;
  url?: string;
  args?: Record<string, unknown>;
  decision?: string;
  rule?: number | string;
  // What the gateway read the action to be. Form values are never recorded.
  action?: { verb: string, label: string, kinds: string[] };
  // What the reviewer answered, without its reason, which can quote the page. `step` and `mark` only when a runbook step was
  // current; `stakes` when it said what is at stake; `covered` when that step let the action run unasked; `why` is a code for what kept an auto step from it.
  review?: { verdict: 'yes' | 'no' | 'none', stakes?: Stakes, step?: number, mark?: 'auto' | 'ask', covered: boolean, why?: string };
  ok?: boolean;
  error?: string;
  ms?: number;
};

// Arguments that can carry what the user would type: passwords, card numbers, messages.
const REDACTED_KEYS = new Set(['text', 'value', 'values', 'batches', 'fields', 'code', 'function', 'paths']);

export function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (REDACTED_KEYS.has(key))
      summary[key] = `<${JSON.stringify(value)?.length ?? 0} chars>`;
    else if (typeof value === 'string' && value.length > 300)
      summary[key] = `${value.slice(0, 300)}…`;
    else
      summary[key] = value;
  }
  return summary;
}

export class AuditLog {
  private _path: string;
  private _ready: Promise<unknown>;
  private _onError: (message: string) => void;

  constructor(path: string, onError: (message: string) => void) {
    this._path = path;
    this._onError = onError;
    this._ready = mkdir(dirname(path), { recursive: true }).catch(() => {});
  }

  record(event: AuditEvent): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event, ...event.url ? { url: withoutValues(event.url) } : {} }) + '\n';
    void this._ready.then(() => appendFile(this._path, line)).catch(error => this._onError(`audit: cannot write ${this._path}: ${error.message}`));
  }
}
