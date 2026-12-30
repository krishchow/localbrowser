// The policy file, read again whenever it changes, so an edit counts from the next call on.
//
// A file that is missing, empty or wrong while the gateway runs leaves the last good policy in
// force: a slip in an editor must not swap your rules for the defaults.

import { readFileSync, statSync } from 'node:fs';

import { DEFAULT_POLICY, loadPolicy, validatePolicy } from './policy.ts';
import { parse } from 'yaml';

import type { Policy } from './policy.ts';

export type PolicyStatus = { rules: number, loaded_at: string, problem?: string };

// An editor may empty a file and then write it. Until a change is this old it is not read.
const SETTLE_MS = 500;

export class LivePolicy {
  private _path: string;
  private _log: (message: string) => void;
  private _policy: Policy;
  private _stamp: string;
  private _loadedAt = new Date();
  private _problem: string | undefined;

  // Throws when the file is wrong: the gateway does not start on a policy it cannot read.
  constructor(path: string, log: (message: string) => void) {
    this._path = path;
    this._log = log;
    this._stamp = this._look().stamp;
    this._policy = loadPolicy(path);
    log(`policy: ${this._policy.rules.length} rule(s), default ${this._policy.default}`);
  }

  get current(): Policy {
    const { stamp, age, detached } = this._look();
    if (detached)
      this._fail('the file was replaced and this container still sees the old one; restart the gateway');
    // abs: the clock that stamped the file may be ahead of this one.
    if (stamp === this._stamp || Math.abs(age) < SETTLE_MS)
      return this._policy;
    this._stamp = stamp;
    try {
      const text = readFileSync(this._path, 'utf8');
      if (!text.trim() && this._policy !== DEFAULT_POLICY)
        throw new Error('the file is empty; restart the gateway to go back to the default rules');
      this._policy = text.trim() ? validatePolicy(parse(text)) : DEFAULT_POLICY;
      this._loadedAt = new Date();
      this._problem = undefined;
      this._log(`policy: read again, ${this._policy.rules.length} rule(s), default ${this._policy.default}`);
    } catch (error: any) {
      this._fail(error.code === 'ENOENT' ? 'the file is gone' : String(error.message));
    }
    return this._policy;
  }

  get status(): PolicyStatus {
    const policy = this.current;
    return { rules: policy.rules.length, loaded_at: this._loadedAt.toISOString(), problem: this._problem && `The last change to the policy file is not in force: ${this._problem}` };
  }

  private _fail(problem: string): void {
    if (problem !== this._problem)
      this._log(`policy: keeping the last good policy: ${problem}`);
    this._problem = problem;
  }

  private _look(): { stamp: string, age: number, detached: boolean } {
    try {
      const { mtimeMs, size, ino, nlink } = statSync(this._path);
      return { stamp: `${mtimeMs} ${size} ${ino}`, age: Date.now() - mtimeMs, detached: nlink === 0 };
    } catch {
      return { stamp: 'none', age: Infinity, detached: false };
    }
  }
}
