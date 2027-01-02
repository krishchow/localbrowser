// Is a playbook file on this machine the one that is on its repository's default branch?
//
// The gateway runs in a container and sees neither the file nor your GitHub sign-in, so the stdio
// adapter answers this. It asks GitHub, never the local clone: a commit, a branch or origin/main in
// a clone is whatever the last program to write there made it.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

type From = { repo: string, path: string };
export type Found = { name: string, text: string, repo?: string, path?: string, branch?: string, commit?: string, published: boolean, reason?: string };

const run = promisify(execFile);
const MAX_BYTES = 256 * 1024;
const QUERY = `query($owner:String!,$name:String!,$file:String!){repository(owner:$owner,name:$name){nameWithOwner
  defaultBranchRef{name target{oid}} object(expression:$file){... on Blob{oid}}}}`;

const inside = (folder: string, path: string): string | undefined => { const rest = relative(folder, path); return rest && rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest) ? rest.split(sep).join('/') : undefined; };
const json = async (path: string): Promise<any> => JSON.parse(await readFile(path, 'utf8'));
const exists = (path: string) => access(path).then(() => true, () => false);

// owner/name on github.com, from the addresses git uses.
export function repoOf(address: unknown): string | undefined {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(String(address).trim());
  return match?.[1];
}

// An installed plugin is a copy without .git. Claude Code records where each copy came from.
async function fromPlugin(path: string, home: string): Promise<From | undefined> {
  const plugins = join(home, '.claude', 'plugins');
  const installed = await json(join(plugins, 'installed_plugins.json')).catch(() => undefined);
  const markets = await json(join(plugins, 'known_marketplaces.json')).catch(() => undefined);
  for (const [id, copies] of Object.entries(installed?.plugins ?? {})) {
    for (const copy of Array.isArray(copies) ? copies : []) {
      const rest = typeof copy.installPath === 'string' && inside(await realpath(copy.installPath).catch(() => copy.installPath), path);
      const folder = copy.entryDeclarations?.relativeSource;
      const market = markets?.[id.slice(id.lastIndexOf('@') + 1)]?.source;
      if (!rest || typeof folder !== 'string' || !folder.startsWith('./') || folder.split('/').includes('..'))
        continue;
      const repo = market?.source === 'github' ? market.repo : repoOf(market?.url ?? '');
      if (repo)
        return { repo, path: [folder.slice(2).replace(/\/+$/, ''), rest].filter(Boolean).join('/') };
    }
  }
}

async function fromCheckout(path: string): Promise<From | undefined> {
  // Settings in a checkout can name programs to run. None of them matters for these two questions.
  const git = async (...args: string[]) => (await run('git', ['-C', dirname(path), '-c', 'core.fsmonitor=false', ...args], { timeout: 10_000 })).stdout.trim();
  try {
    const top = await realpath(await git('rev-parse', '--show-toplevel'));
    const repo = repoOf(await git('config', '--get', 'remote.origin.url'));
    const rest = inside(top, path);
    return repo && rest ? { repo, path: rest } : undefined;
  } catch {
    return undefined;
  }
}

async function askGitHub({ repo, path }: From): Promise<any> {
  const [owner, name] = repo.split('/');
  const { stdout } = await run('gh', ['api', 'graphql', '--hostname', 'github.com', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `file=HEAD:${path}`, '-f', `query=${QUERY}`], { timeout: 15_000 });
  return JSON.parse(stdout).data.repository;
}

export const blobId = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

// What is read here is what is compared and what the gateway gets: the file is never opened twice.
export async function readPlaybook(file: unknown, { home = homedir(), ask = askGitHub }: { home?: string, ask?: (from: From) => Promise<any> } = {}): Promise<Found> {
  if (typeof file !== 'string' || !isAbsolute(file))
    throw new Error('runbook_file must be the absolute path of a playbook.');
  const path = await realpath(file).catch(() => { throw new Error('There is no such playbook file.'); });
  // Not any YAML file the user can read: only skills/<skill>/runbooks/<name>.yaml.
  if (!/^[a-z0-9][a-z0-9_-]{0,80}\.yaml$/i.test(basename(path)) || basename(dirname(path)) !== 'runbooks' || !await exists(join(dirname(dirname(path)), 'SKILL.md')))
    throw new Error('A playbook is a .yaml file in the runbooks folder of a skill, beside its SKILL.md.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES)
      throw new Error('A playbook is a regular file of at most 256 KiB.');
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const book = { name: basename(path, '.yaml'), text: bytes.toString('utf8') };
  const from = await fromPlugin(path, home) ?? await fromCheckout(path);
  if (!from)
    return { ...book, published: false, reason: 'it is not in a GitHub repository or an installed plugin' };
  let found: any;
  try {
    found = await ask(from);
  } catch {
    return { ...book, repo: from.repo, path: from.path, published: false, reason: 'GitHub could not be asked about it' };
  }
  const branch = found?.defaultBranchRef;
  const where = { ...book, repo: found?.nameWithOwner ?? from.repo, path: from.path, branch: branch?.name, commit: branch?.target?.oid };
  if (!branch || !found.object?.oid)
    return { ...where, published: false, reason: `it is not on the default branch of ${where.repo}` };
  if (found.object.oid !== blobId(bytes))
    return { ...where, published: false, reason: `it differs from ${branch.name} in ${where.repo}` };
  return { ...where, published: true };
}
