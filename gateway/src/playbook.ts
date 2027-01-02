// A playbook that lives in a skill, as the stdio adapter found it on the user's machine. The adapter
// compared it with GitHub (scripts/playbook.ts). The gateway believes that only from the adapter,
// which has a token of its own, and only for the repositories in the policy.

import { parseRunbook } from './runbookRepo.ts';

import type { Policy } from './policy.ts';
import type { RunbookFile } from './runbookRepo.ts';

export const PLAYBOOK_META = 'localbrowser/playbook';

export type Playbook = RunbookFile & {
  // owner/repo:name, when the file is the one on the default branch of a trusted repository. Gates and reviewer.can_approve use it,
  // and nobody is asked about the plan. Otherwise `why` says what is missing.
  id?: string;
  why?: string;
};

const REPO = /^[\w.-]+\/[\w.-]+$/;

export function validateTrusted(raw: unknown): string[] {
  if (raw === undefined || raw === null)
    return [];
  // An owner alone would take in every repository someone makes there later.
  if (!Array.isArray(raw) || !raw.every(repo => typeof repo === 'string' && REPO.test(repo)))
    throw new Error('policy: trusted_playbook_repos must be a list of owner/repo names');
  return raw.map(repo => repo.toLowerCase());
}

export const isTrusted = (policy: Policy, id: string) => !!policy.trusted_playbook_repos?.includes(id.slice(0, id.lastIndexOf(':')));

export function readPlaybookMeta(raw: any, policy: Policy): Playbook {
  const { name, text, repo, path, branch, commit, published, reason } = raw ?? {};
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(name) || typeof text !== 'string')
    throw new Error('The playbook did not arrive whole. Update the adapter and the gateway together.');
  const known = typeof repo === 'string' && REPO.test(repo) ? repo.toLowerCase() : undefined;
  const trusted = !!known && !!policy.trusted_playbook_repos?.includes(known);
  const source = known ? `${known}/${String(path)}${published === true ? ` at ${String(branch)} ${String(commit).slice(0, 8)}` : ''}` : 'a file on this machine';
  const book = parseRunbook(name, text, source);
  const clean = trusted && published === true;
  return {
    ...book,
    id: clean ? `${known}:${name}` : undefined,
    why: clean ? undefined : known && !trusted ? `${known} is not in trusted_playbook_repos` : typeof reason === 'string' ? reason : 'it could not be checked',
  };
}
