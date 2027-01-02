// Runbook files from a trusted local directory or a git repository named in the policy file. The gateway keeps its own copy and
// fetches again when it is older than refresh_minutes, at the moment a runbook is asked for.
//
// Files are read out of the fetched commit, never checked out. Whoever can push to the repository
// can change the text, so a runbook is shown to the user each time before it counts.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { parse } from 'yaml';

const run = promisify(execFile);

export type RunbooksConfig = GitSource | { directory: string };
type GitSource = { repo: string, branch: string, folder: string, refresh_minutes: number };
export type RunbookFile = { name: string, title: string, steps: unknown, source: string };
type Copy = { commit: string, at: number, problem?: string };

const NAME = /^[a-z0-9][a-z0-9._-]{0,80}$/i;
const RETRY_MS = 30_000;

function describe({ name, title, steps }: RunbookFile) {
  const values = new Set<string>();
  for (const step of Array.isArray(steps) ? steps : []) {
    if (typeof step?.does === 'string')
      for (const match of step.does.matchAll(/\{([a-z][a-z0-9_]*)\}/gi)) values.add(match[1]);
  }
  return { name, title, parameters: [...values] };
}

export function validateRunbooks(raw: any): RunbooksConfig | undefined {
  if (raw === undefined || raw === null)
    return undefined;
  if (typeof raw === 'object' && Object.hasOwn(raw, 'directory')) {
    if (Object.keys(raw).length !== 1 || typeof raw.directory !== 'string' || !raw.directory.startsWith('/') || raw.directory === '/')
      throw new Error('policy: runbooks.directory must be an absolute directory and the only setting');
    return { directory: raw.directory };
  }
  const { repo, branch = 'main', folder = '', refresh_minutes = 5, ...others } = typeof raw === 'object' ? raw : { invalid: raw };
  if (Object.keys(others).length)
    throw new Error(`policy: runbooks takes repo, branch, folder and refresh_minutes, not ${Object.keys(others).join(', ')}`);
  // Git also knows addresses that run a command. Only these two kinds are let through.
  const address = typeof repo === 'string' && /^(https|file):\/\//.test(repo) && URL.canParse(repo) ? new URL(repo) : undefined;
  if (!address)
    throw new Error('policy: runbooks.repo must be an https:// address');
  if (address.username || address.password)
    throw new Error('policy: runbooks.repo must not hold a credential; put it in .env as RUNBOOKS_TOKEN');
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch))
    throw new Error('policy: runbooks.branch must be a branch name');
  const path = typeof folder === 'string' ? folder.replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '') : undefined;
  if (path === undefined || (path && !path.split('/').every(part => NAME.test(part))))
    throw new Error('policy: runbooks.folder must be a folder in the repository');
  if (typeof refresh_minutes !== 'number' || !(refresh_minutes >= 0))
    throw new Error('policy: runbooks.refresh_minutes must be a number, 0 or more');
  return { repo, branch, folder: path, refresh_minutes };
}

export function parseRunbook(name: string, text: string, source: string): RunbookFile {
  const raw = parse(text);
  const { title, steps, ...others } = raw && typeof raw === 'object' ? raw : {} as any;
  if (Object.keys(others).length)
    throw new Error(`The runbook "${name}" has an unknown setting: ${Object.keys(others).join(', ')}.`);
  return { name, title: typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 120) : name, steps, source };
}

export class RunbookRepo {
  private _dir: string;
  private _token: string | undefined;
  private _log: (message: string) => void;
  private _copies = new Map<string, Copy>();
  private _fetching = new Map<string, Promise<Copy>>();

  constructor(dir: string, token: string | undefined, log: (message: string) => void) {
    this._dir = dir;
    this._token = token;
    this._log = log;
  }

  async list(config: RunbooksConfig): Promise<{ source: string, problem?: string, runbooks: { name: string, title?: string, parameters?: string[], problem?: string }[] }> {
    if ('directory' in config) {
      const entries = await readdir(config.directory, { withFileTypes: true });
      const names = entries.filter(entry => entry.isFile() && entry.name.endsWith('.yaml'))
        .map(entry => entry.name.slice(0, -5)).filter(name => NAME.test(name)).sort();
      const runbooks = await Promise.all(names.map(async name => {
        try {
          return describe(await this.load(config, name));
        } catch {
          return { name, problem: 'Cannot read this local runbook.' };
        }
      }));
      return { source: 'Local runbooks', runbooks };
    }
    const copy = await this._copy(config);
    const listed = await this._git(config, ['ls-tree', '-z', '--name-only', copy.commit, ...(config.folder ? [`${config.folder}/`] : [])]);
    const names = listed.split('\0').map(path => path.split('/').pop()!).filter(name => /\.ya?ml$/.test(name)).map(name => name.replace(/\.ya?ml$/, '')).filter(name => NAME.test(name));
    const runbooks = await Promise.all(names.map(async name => {
      try {
        return describe(await this._read(config, copy, name));
      } catch (error: any) {
        return { name, problem: String(error.message) };
      }
    }));
    return { source: this._source(config, copy), problem: copy.problem, runbooks };
  }

  async load(config: RunbooksConfig, name: string): Promise<RunbookFile> {
    if ('directory' in config) {
      if (!NAME.test(name))
        throw new Error('Invalid runbook name. Call runbook_list.');
      // Refuse symlinks and avoid blocking on a pipe before checking the file type.
      const path = join(config.directory, name + '.yaml');
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch(() => { throw new Error('Cannot open this local runbook. Call runbook_list.'); });
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 1024 * 1024)
          throw new Error('Expected a regular runbook file up to 1 MiB.');
        const text = await file.readFile('utf8');
        const digest = createHash('sha256').update(text).digest('hex').slice(0, 12);
        return parseRunbook(name, text, 'local ' + name + '.yaml at ' + digest);
      } finally {
        await file.close();
      }
    }
    return await this._read(config, await this._copy(config), name);
  }

  private async _read(config: GitSource, copy: Copy, name: string): Promise<RunbookFile> {
    if (!NAME.test(name))
      throw new Error('That is not the name of a runbook. Call runbook_list.');
    let text: string | undefined;
    for (const ending of ['yaml', 'yml'])
      text ??= await this._git(config, ['show', `${copy.commit}:${config.folder ? `${config.folder}/` : ''}${name}.${ending}`]).catch(() => undefined);
    if (text === undefined)
      throw new Error(`There is no runbook "${name}". Call runbook_list.`);
    const source = this._source(config, copy) + (copy.problem ? ' (' + copy.problem + ')' : '');
    return parseRunbook(name, text, source);
  }

  private _source(config: GitSource, { commit }: Copy): string {
    return `${config.repo.replace(/^https:\/\/|\.git$/g, '')} at ${commit.slice(0, 8)}`;
  }

  private _path({ repo, branch }: GitSource): string {
    return join(this._dir, createHash('sha256').update(`${repo} ${branch}`).digest('hex').slice(0, 16));
  }

  private async _copy(config: GitSource): Promise<Copy> {
    const key = this._path(config);
    const known = this._copies.get(key);
    if (known && Date.now() - known.at < config.refresh_minutes * 60_000)
      return known;
    let fetching = this._fetching.get(key);
    if (!fetching) {
      fetching = this._fetch(config, known).finally(() => this._fetching.delete(key));
      this._fetching.set(key, fetching);
    }
    const copy = await fetching;
    this._copies.set(key, copy);
    return copy;
  }

  private async _fetch(config: GitSource, known: Copy | undefined): Promise<Copy> {
    try {
      await mkdir(this._path(config), { recursive: true });
      await this._git(config, ['init', '--quiet', '--bare']);
      await this._git(config, ['fetch', '--quiet', '--no-tags', '--depth=1', config.repo, `+refs/heads/${config.branch}:refs/heads/runbooks`], true);
      const commit = (await this._git(config, ['rev-parse', '--verify', 'refs/heads/runbooks'])).trim();
      if (commit !== known?.commit)
        this._log(`runbooks: ${config.repo} ${config.branch} is at ${commit.slice(0, 8)}`);
      return { commit, at: Date.now() };
    } catch (error: any) {
      // Git's own words can hold the address and more. They go to the log only.
      this._log(`runbooks: cannot fetch ${config.repo}: ${String(error.stderr || error.message).trim()}`);
      if (!known)
        throw new Error('The runbook repository could not be read. The gateway\'s log says why.');
      // The last copy still serves, and says so; the next try is soon.
      return { commit: known.commit, at: Date.now() - config.refresh_minutes * 60_000 + RETRY_MS, problem: 'could not be updated, so this may be an older version' };
    }
  }

  private async _git(config: GitSource, args: string[], remote = false): Promise<string> {
    const settings: [string, string][] = [['http.followRedirects', 'false'], ['credential.helper', ''], ['core.hooksPath', '/dev/null']];
    // Only for the fetch, only to this host, and in the environment: a command line is visible to others.
    if (remote && this._token && config.repo.startsWith('https://'))
      settings.push([`http.${new URL(config.repo).origin}/.extraHeader`, `Authorization: Basic ${Buffer.from(`x-access-token:${this._token}`).toString('base64')}`]);
    const env = {
      PATH: process.env.PATH,
      HOME: this._dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'https:file',
      GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
    };
    return (await run('git', ['--git-dir', this._path(config), ...args], { env, timeout: 30_000, maxBuffer: 1024 * 1024 })).stdout;
  }
}
