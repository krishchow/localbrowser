// A playbook in a skill: where it came from, and what the gateway believes about it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { cpSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { blobId, readPlaybook, repoOf } from '../scripts/playbook.ts';
import { PLAYBOOK_META, readPlaybookMeta } from '../src/playbook.ts';
import { DEFAULT_POLICY, validatePolicy } from '../src/policy.ts';
import { createMcpHttpServer } from '../src/server.ts';
import { Toolbox } from '../src/tools.ts';

import type { ApprovalRequest } from '../src/approvals.ts';
import type { Policy } from '../src/policy.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'playbook-test-')));
after(() => rmSync(root, { recursive: true, force: true }));

const TEXT = 'title: Add an address\nsteps:\n  - site: a.example\n    does: Open {item}\n    approval: auto\n  - site: a.example\n    does: Press Save for {item}\n';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: 'pipe' });
function skill(folder: string, text = TEXT) {
  mkdirSync(join(folder, 'runbooks'), { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '# skill');
  writeFileSync(join(folder, 'runbooks', 'add.yaml'), text);
  return join(folder, 'runbooks', 'add.yaml');
}
function checkout(name: string, remote = 'git@github.com:Acme/skills.git') {
  const top = join(root, name);
  const file = skill(join(top, 'skills', 'sso'));
  git(top, 'init', '--quiet');
  if (remote) git(top, 'remote', 'add', 'origin', remote);
  return { top, file };
}
const answer = (text = TEXT) => ({ nameWithOwner: 'Acme/skills', defaultBranchRef: { name: 'main', target: { oid: 'c'.repeat(40) } }, object: { oid: blobId(Buffer.from(text)) } });
const home = join(root, 'home');

test('a file is clean when GitHub has the same bytes on the default branch', async () => {
  const { top, file } = checkout('clean');
  const asked: unknown[] = [];
  const read = async (reply: unknown, path = file) => await readPlaybook(path, { home, ask: async (from: unknown) => { asked.push(from); return reply; } });
  const clean = await read(answer());
  assert.deepEqual([clean.published, clean.repo, clean.text], [true, 'Acme/skills', TEXT]);
  assert.deepEqual(asked, [{ repo: 'Acme/skills', path: 'skills/sso/runbooks/add.yaml' }]);
  assert.match((await read({ ...answer(), object: null })).reason!, /not on the default branch/);
  assert.match((await read(null)).reason!, /not on the default branch/);

  // Committing, and moving the clone's own idea of origin/main, changes nothing: only GitHub's answer counts.
  writeFileSync(file, TEXT.replace('Press Save', 'Press Delete'));
  git(top, 'add', '-A');
  git(top, 'commit', '--quiet', '-m', 'x');
  git(top, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const edited = await read(answer());
  assert.equal(edited.published, false);
  assert.match(edited.reason!, /differs from main/);
  assert.match(edited.text, /Press Delete/);
});

test('a failure to ask, and a file with no repository, are not clean', async () => {
  const fail = async () => { throw new Error('offline'); };
  const offline = await readPlaybook(checkout('offline').file, { home, ask: fail });
  assert.deepEqual([offline.published, offline.reason], [false, 'GitHub could not be asked about it']);
  for (const file of [skill(join(root, 'loose')), checkout('elsewhere', 'https://git.example/a/b.git').file, checkout('none', '').file]) {
    const loose = await readPlaybook(file, { home, ask: fail });
    assert.deepEqual([loose.published, loose.repo], [false, undefined]);
    assert.match(loose.reason!, /not in a GitHub repository/);
  }
});

test('an installed plugin is traced to the repository it was copied from', async () => {
  const plugins = join(home, '.claude', 'plugins');
  const installPath = join(plugins, 'cache', 'acme', 'deploy', 'abc');
  const file = skill(join(installPath, 'skills', 'sso'));
  const write = (relativeSource: string) => {
    writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { 'deploy@acme': [{ installPath, entryDeclarations: { relativeSource } }] } }));
    writeFileSync(join(plugins, 'known_marketplaces.json'), JSON.stringify({ acme: { source: { source: 'github', repo: 'Acme/skills' } } }));
  };
  const asked: unknown[] = [];
  const ask = async (from: unknown) => { asked.push(from); return answer(); };
  write('./plugins/deploy');
  assert.equal((await readPlaybook(file, { home, ask })).published, true);
  assert.deepEqual(asked, [{ repo: 'Acme/skills', path: 'plugins/deploy/skills/sso/runbooks/add.yaml' }]);
  write('./../other');
  assert.equal((await readPlaybook(file, { home, ask })).published, false);
  assert.equal(asked.length, 1);
});

test('only a playbook beside a SKILL.md is read', async () => {
  const { file } = checkout('shape');
  const ask = async () => answer();
  await assert.rejects(readPlaybook('runbooks/add.yaml', { home, ask }), /absolute path/);
  await assert.rejects(readPlaybook(join(root, 'nothing.yaml'), { home, ask }), /no such playbook/);
  const stray = join(root, 'secret.yaml');
  writeFileSync(stray, 'password: x');
  await assert.rejects(readPlaybook(stray, { home, ask }), /beside its SKILL.md/);
  // A link counts as what it points to.
  const link = join(file, '..', 'link.yaml');
  symlinkSync(stray, link);
  await assert.rejects(readPlaybook(link, { home, ask }), /beside its SKILL.md/);
});

test('addresses that are not plain GitHub ones name no repository', () => {
  for (const address of ['https://github.com/a/b', 'https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b', 'https://user:x@github.com/a/b.git'])
    assert.equal(repoOf(address), 'a/b', address);
  for (const address of ['https://github.com.evil.example/a/b', 'https://evil.example/github.com/a/b', 'git@evil.example:a/b', '/tmp/a/b', '', 'https://github.com/a'])
    assert.equal(repoOf(address), undefined, address);
});

const trusted = ['acme/skills'];
const gate = { site: 'a.example', runbook: 'acme/skills:add', step: 2, targets: ['^Save$'] };

test('the policy names repositories in full, and a gate can need a playbook from one', () => {
  assert.deepEqual(validatePolicy({ trusted_playbook_repos: ['Acme/Skills'] }).trusted_playbook_repos, trusted);
  for (const bad of ['acme', ['acme'], ['acme/*'], ['https://github.com/a/b'], [1]])
    assert.throws(() => validatePolicy({ trusted_playbook_repos: bad }), /owner\/repo/);
  validatePolicy({ trusted_playbook_repos: trusted, runbook_gates: [gate], reviewer: { command: 'x', can_approve: ['acme/skills:add'] } });
  assert.throws(() => validatePolicy({ runbook_gates: [gate] }), /trusted_playbook_repos/);
  assert.throws(() => validatePolicy({ trusted_playbook_repos: trusted, runbook_gates: [{ ...gate, runbook: 'add' }] }), /runbooks repository/);
  assert.throws(() => validatePolicy({ reviewer: { command: 'x', can_approve: ['other/repo:add'] } }), /trusted_playbook_repos/);
});

const meta = (extra = {}) => ({ name: 'add', text: TEXT, repo: 'Acme/skills', path: 'skills/sso/runbooks/add.yaml', branch: 'main', commit: 'c'.repeat(40), published: true, ...extra });

function box(policy: Partial<Policy> = {}) {
  const asked: ApprovalRequest[] = [];
  const events: any[] = [];
  const session: any = { id: 's', name: 'test', approvedSites: new Set<string>(), lastUsedAt: 0 };
  const settings: Policy = { ...DEFAULT_POLICY, trusted_playbook_repos: trusted, reviewer: { command: 'x', timeout_seconds: 60, on_no: 'stop' }, ...policy };
  const toolbox = new Toolbox({
    sessions: { playwrightTools: [], get: () => session } as any, policy: settings,
    approvals: { ask: async (request: ApprovalRequest) => { asked.push(request); return { answer: 'deny', reason: 'the user denied it', byUser: true }; }, list: () => [] } as any,
    audit: { record: (event: any) => events.push(event) } as any, reviewer: async () => ({ verdict: 'yes', reason: '' }), enableCodeTools: false, sessionWindow: 'hidden',
  });
  const propose = async (playbook: unknown, args = {}): Promise<any> => await toolbox.call('caller', 'session_runbook', { session: 's', runbook_file: '/x', values: { item: 'one' }, ...args }, playbook ? { [PLAYBOOK_META]: playbook } : {});
  return { asked, events, session, settings, toolbox, propose };
}
const text = (result: any): string => result.content[0].text;

test('a clean playbook is approved without a prompt; anything less asks and says why', async () => {
  const clean = box();
  const result = JSON.parse(text(await clean.propose(meta())));
  assert.equal(result.decision, 'approved');
  assert.match(result.guidance, /user was not asked/);
  assert.deepEqual(result.steps, ['1. AUTO on a.example: Open “one”', '2. ASK on a.example: Press Save for “one”']);
  assert.equal(clean.asked.length, 0);
  assert.deepEqual([...clean.session.approvedSites], ['a.example']);
  assert.equal(clean.events[0].rule, 'published_playbook');

  for (const [extra, policy, reason] of [
    [{ published: false, reason: 'it differs from main' }, {}, /because it differs from main/],
    [{ repo: 'evil/skills' }, {}, /evil\/skills is not in trusted_playbook_repos/],
    [{}, { trusted_playbook_repos: undefined }, /not in trusted_playbook_repos/],
    [{ published: 'yes' }, {}, /could not be checked/],
    [{ repo: undefined }, {}, /could not be checked/],
  ] as const) {
    const dirty = box(policy as Partial<Policy>);
    assert.equal(JSON.parse(text(await dirty.propose(meta(extra)))).decision, 'rejected');
    assert.equal(dirty.asked.length, 1);
    assert.match(dirty.asked[0].source!, reason);
    assert.equal(dirty.session.approvedSites.size, 0);
  }
});

test('the file argument alone is refused, and it does not mix with the other kinds', async () => {
  const plain = box();
  assert.match(text(await plain.propose(undefined)), /stdio adapter/);
  assert.match(text(await plain.propose(meta(), { runbook: 'x' })), /one of/);
  assert.match(text(await plain.propose(meta(), { steps: [] })), /one of/);
  assert.match(text(await plain.propose(meta({ name: '../x' }))), /did not arrive whole/);
  assert.equal(plain.asked.length, 0);
});

test('a gate takes the published playbook, and stops when its repository leaves the policy', async () => {
  const protect = (b: any) => b.toolbox._protectedStep(b.session, 'caller', 'https://a.example/', gate);
  const ready = box({ runbook_gates: [gate] });
  await ready.propose(meta());
  assert.equal(protect(ready), undefined);
  await ready.toolbox.call('caller', 'session_step', { session: 's', step: 2 });
  assert.ok(protect(ready));
  ready.settings.trusted_playbook_repos = [];
  assert.equal(protect(ready), undefined);

  const id = (extra = {}) => readPlaybookMeta(meta(extra), box().settings).id;
  assert.equal(id(), 'acme/skills:add');
  assert.equal(id({ published: false }), undefined);
  assert.equal(id({ repo: 'evil/skills' }), undefined);
  // The gate needs its step to be an ASK step in the file.
  const loose = box({ runbook_gates: [{ ...gate, step: 1 }] });
  assert.match(text(await loose.propose(meta())), /needs an ASK step 1/);
});

test('only the adapter can say where a playbook came from', { timeout: 20_000 }, async t => {
  const { file } = checkout('wire');
  const base = join(root, 'install');
  const scripts = join(base, 'gateway', 'scripts');
  cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), scripts, { recursive: true });
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(base, 'node_modules'), 'junction');
  // Stands in for the GitHub CLI.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncat <<'X'\n${JSON.stringify({ data: { repository: answer() } })}\nX\n`);
  chmodSync(join(bin, 'gh'), 0o755);

  const tokens = { caller: randomUUID(), agent: randomUUID() };
  const secret = randomUUID();
  const brokerToken = createHmac('sha256', secret).update('localbrowser stdio adapter').digest('hex');
  const seen: any[] = [];
  const server = createMcpHttpServer({
    port: 0, tokens, brokerToken, log: () => {}, policy: () => ({ rules: 1, loaded_at: 'now' }),
    extension: { status: () => ({ connected: true, build: 'test' }), reload: async () => {} },
    toolbox: { list: () => [], call: async (_role: string, _name: string, _args: object, meta: any) => { seen.push(meta[PLAYBOOK_META]); return { content: [{ type: 'text', text: 'ok' }] }; } } as unknown as Toolbox,
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  writeFileSync(join(base, '.env'), `CALLER_TOKEN=${tokens.caller}\nEXTENSION_SECRET=${secret}\nMCP_PORT=${port}\n`);
  const forged = { [PLAYBOOK_META]: meta() };
  const call = { name: 'session_runbook', arguments: { session: 's' } };

  const direct = new Client({ name: 'direct', version: '0' });
  await direct.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens.caller}`, 'X-Localbrowser-Broker': tokens.caller } } }));
  t.after(async () => { await direct.close(); });
  await direct.callTool({ ...call, _meta: forged });
  assert.deepEqual(seen.splice(0), [undefined]);

  const client = new Client({ name: 'adapter', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(scripts, 'stdio.mjs')], env: { PATH: bin + delimiter + process.env.PATH, HOME: home }, stderr: 'pipe' }));
  t.after(async () => { await client.close(); });
  await client.callTool({ ...call, _meta: forged });
  assert.deepEqual(seen.splice(0), [undefined]);
  await client.callTool({ name: 'session_runbook', arguments: { session: 's', runbook_file: file }, _meta: forged });
  assert.deepEqual([seen[0].repo, seen[0].published, seen[0].text], ['Acme/skills', true, TEXT]);
  const refused = await client.callTool({ name: 'session_runbook', arguments: { session: 's', runbook_file: '/etc/hosts' } });
  assert.ok(refused.isError);
  assert.equal(seen.length, 1);
});
