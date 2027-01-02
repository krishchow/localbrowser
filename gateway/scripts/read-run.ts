// What an agent did in the browser, from its Claude Code transcript and the gateway's audit log: the
// raw material for a runbook. Reads only.
//
//   node scripts/read-run.ts "Add a teammate"     a part of the session's title
//   node scripts/read-run.ts path/to/transcript.jsonl
//
// It prints addresses and typed values from the user's own pages, so the output is private. Values of
// fields that look secret are left out. Reading (snapshots, finds) is left out too, unless it failed.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Entry = { ts: string, session?: string, tool: string, url?: string, args?: Record<string, unknown>, decision?: string, rule?: number | string, action?: { label: string, kinds: string[] } };
export type Row = { type?: string, timestamp?: string, message?: { content?: unknown } } & Record<string, unknown>;

const TOOL = /^mcp__.*localbrowser.*__(browser_\w+|session_\w+|runbook_list)$/;
const ACTS = /^(browser_(navigate|navigate_back|click|type|fill_form|select_option|press_key|file_upload|handle_dialog|drag|drop|tabs)|session_(open|check|review|runbook|step|close))$/;
const SECRET = /pass(word|code|phrase)|secret|token|otp|one.time|api.?key|cvc|cvv|card.?number|\bpin\b/i;

const textOf = (content: unknown) => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text ?? '').join(' ') : '';
const oneLine = (text: string, most = 300) => text.replace(/\s+/g, ' ').trim().slice(0, most);

// One line for each thing the agent did, in order.
export function describeRun(rows: Row[], audit: Entry[]): string[] {
  const calls = new Map<string, { tool: string, input: Record<string, any>, result?: string, error?: boolean }>();
  for (const { message } of rows) {
    for (const part of Array.isArray(message?.content) ? message.content : []) {
      // A transcript can hold the same call twice.
      const tool = part.type === 'tool_use' ? TOOL.exec(part.name)?.[1] : undefined;
      if (tool && !calls.has(part.id))
        calls.set(part.id, { tool, input: part.input ?? {} });
      const call = part.type === 'tool_result' ? calls.get(part.tool_use_id) : undefined;
      if (call && call.result === undefined)
        Object.assign(call, { result: textOf(part.content), error: part.is_error === true });
    }
  }
  const log = [...audit];
  const lines: string[] = [];
  for (const { tool, input, result: raw, error } of calls.values()) {
    if (tool === 'browser_tabs' && !input.url && !error)
      continue;
    const safe = (name: string, value: unknown) => SECRET.test(name) ? '(left out)' : value;
    const fields: { name?: string, value?: unknown }[] = Array.isArray(input.fields) ? input.fields : [];
    const entries = (values: unknown) => values && typeof values === 'object' && !Array.isArray(values) ? Object.entries(values as Record<string, unknown>) : [];
    const batches: unknown[] = Array.isArray(input.batches) ? input.batches : [];
    const given = [input.values, ...batches].flatMap(entries);
    const shown = (values: unknown) => Object.fromEntries(entries(values).map(([name, value]) => [name, safe(name, value)]));
    // Playwright's own code names the element exactly as the page does.
    const codeOf = (text: string) => [...text.matchAll(/```js\n([\s\S]*?)```/g)].flatMap(([, block]) => block.trim().split('\n')).map(line => line.replace(/^await page\./, '').replace(/;$/, '')).join('; ');
    const secret = SECRET.test(`${codeOf(raw ?? '').replace(/\.(fill|pressSequentially)\(.*$/, '')} ${input.element ?? ''}`);
    // An error or an answer can repeat a secret, so it goes before anything is shortened.
    const secrets = [secret ? input.text : '', ...fields.filter(field => SECRET.test(field.name ?? '')).map(field => field.value), ...given.filter(([name]) => SECRET.test(name)).map(([, value]) => value)].filter((value): value is string => typeof value === 'string' && value !== '');
    const result = raw && secrets.reduce((text, value) => text.replaceAll(value, '(left out)'), raw);
    // A long answer that the client saved to a file is no failure.
    const failed = result === undefined ? 'no answer in the transcript' : (error || /^(### Error|Error:|Refused|MCP error)/.test(result)) && !/exceeds maximum allowed tokens/.test(result) ? oneLine(result.replace(/^### Error/, '')) : undefined;
    if (!ACTS.test(tool) && !failed)
      continue;
    const session = input.session ?? /"session":"([^"]+)"/.exec(result ?? '')?.[1];
    const at = log.findIndex(entry => entry.tool === (tool === 'session_open' && input.url ? 'browser_navigate' : tool) && entry.session === session && ['target', 'element', 'url'].every(name => input[name] === undefined || entry.args?.[name] === undefined || entry.args[name] === input[name]));
    const [entry] = at < 0 ? [] : log.splice(at, 1);
    const code = codeOf(result ?? '');
    const { session: _, target, ...others } = input;
    // A check has no element in words, so its ref is all there is to tell which one it was.
    const rest = tool === 'session_check' ? { target, ...others } : others;
    const said = tool === 'browser_fill_form' ? { fields: fields.map(field => ({ name: field.name, value: safe(field.name ?? '', field.value) })) }
      : secret ? { element: input.element, text: '(left out)' }
        : given.length ? { ...rest, ...(input.values ? { values: shown(input.values) } : {}), ...(batches.length ? { batches: batches.map(shown) } : {}) } : rest;
    lines.push(`${lines.length + 1}. ${tool.replace(/^browser_/, '')} ${oneLine(JSON.stringify(said), 600)}`);
    const note = (name: string, value: string | undefined) => value && lines.push(`     ${name}: ${value}`);
    if (!['browser_navigate', 'browser_fill_form', 'session_open'].includes(tool))
      note('element', secret ? oneLine(code.replace(/\.(fill|pressSequentially)\(.*$/, '')) : oneLine(code));
    note('button', entry?.action?.label && `${entry.action.label}${entry.action.kinds.length ? ` (${entry.action.kinds.join(', ')})` : ''}`);
    if (tool === 'browser_click')
      note('page', entry?.url);
    note('decided', entry?.decision && `${entry.decision}${entry.rule === undefined ? '' : `, rule ${entry.rule}`}`);
    if (['session_check', 'session_review', 'session_runbook', 'session_step'].includes(tool) && !failed)
      note('answer', oneLine(result ?? '', 500));
    note('FAILED', failed);
  }
  // Only the actions are numbered.
  let n = 0;
  return lines.map(line => /^\d+\. /.test(line) ? line.replace(/^\d+/, String(++n)) : line);
}

const parseLines = <T>(text: string): T[] => text.split('\n').flatMap(line => {
  try {
    return line.trim() ? [JSON.parse(line) as T] : [];
  } catch {
    return [];
  }
});

function find(title: string): string {
  const root = join(homedir(), '.claude/projects');
  if (!existsSync(root))
    throw new Error('No Claude Code transcripts on this machine. Name a file, or read the transcript of your client yourself.');
  const found = readdirSync(root).flatMap(folder => statSync(join(root, folder)).isDirectory() ? readdirSync(join(root, folder)).filter(name => name.endsWith('.jsonl')).map(name => join(root, folder, name)) : []).flatMap(path => {
    const titles = [...readFileSync(path, 'utf8').matchAll(/^\{"type":"(?:ai|custom)-title".*$/gm)].map(([line]) => JSON.parse(line)).map(row => row.customTitle ?? row.aiTitle ?? '');
    return titles.some(text => text.toLowerCase().includes(title.toLowerCase())) ? [{ path, title: titles.at(-1), at: statSync(path).mtime.toISOString().slice(0, 16) }] : [];
  }).sort((a, b) => b.at.localeCompare(a.at));
  if (found.length !== 1)
    throw new Error(found.length ? `More than one session has that in its title. Name the file:\n${found.map(({ at, title, path }) => `  ${at} ${title}\n    ${path}`).join('\n')}` : 'No session on this machine has that in its title.');
  return found[0].path;
}

function main() {
  const given = process.argv[2];
  if (!given)
    throw new Error("Name a transcript, or a part of its session's title.");
  const path = existsSync(given) ? given : find(given);
  let audit: Entry[] = [];
  try {
    audit = parseLines(execFileSync('docker', ['compose', 'exec', '-T', 'gateway', 'cat', '/data/audit.jsonl'], { cwd: join(import.meta.dirname, '../..'), encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    console.log('The audit log could not be read. Is the gateway running? The decisions, and the label, the page and what is sent for each button, are missing.');
  }
  const lines = describeRun(parseLines(readFileSync(path, 'utf8')), audit);
  console.log(`${path}\n${lines.length ? lines.join('\n') : 'No localbrowser calls in this transcript.'}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error: any) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
