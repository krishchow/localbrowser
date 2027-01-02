// Settings from the environment. The gateway refuses to start without its secrets.

import { createHmac } from 'node:crypto';

import type { AnalysisConfig } from './analysis.ts';

export type Config = {
  mcpPort: number;
  bridgePort: number;
  callerToken: string;
  agentToken: string;
  // Shows that a call came through the stdio adapter, which reads the same .env. Callers hold only CALLER_TOKEN.
  brokerToken: string;
  extensionSecret: string;
  extensionId: string;
  policyPath: string;
  auditPath: string;
  runbooksPath: string;
  // For a private runbook repository: a token that can read it.
  runbooksToken?: string;
  idleMinutes: number;
  enableCodeTools: boolean;
  sessionWindow: 'hidden' | 'current';
  // The agent host. Absent when OPENCODE_URL is empty: the task_* tools are then off.
  opencode?: { url: string, password: string, agent: string, model: { providerID: string, id: string }, mcpServer: string, timeoutMinutes: number };
  // The model that gives a second opinion in sign-off prompts. Absent when ANALYSIS_URL is empty.
  analysis?: AnalysisConfig;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const secret = (name: string): string => {
    const value = env[name]?.trim();
    if (!value || value.length < 32)
      throw new Error(`${name} must be set to at least 32 characters. Run scripts/init-env.sh to make a .env with fresh values.`);
    return value;
  };
  if (/^[a-z][a-z0-9+-]*:\/\//i.test(env.REVIEW_KEY?.trim() ?? ''))
    throw new Error('REVIEW_KEY is still a reference, not a key. Start the gateway through the tool that looks it up: see Reviewer in README.md.');
  if (/^[a-z][a-z0-9+-]*:\/\//i.test(env.RUNBOOKS_TOKEN?.trim() ?? ''))
    throw new Error('RUNBOOKS_TOKEN is still a reference, not a token. Start the gateway through the tool that looks it up: see Reviewer in README.md.');
  const config: Config = {
    mcpPort: Number(env.MCP_PORT ?? 8787),
    bridgePort: Number(env.BRIDGE_PORT ?? 8788),
    callerToken: secret('CALLER_TOKEN'),
    agentToken: secret('AGENT_TOKEN'),
    brokerToken: createHmac('sha256', secret('EXTENSION_SECRET')).update('localbrowser stdio adapter').digest('hex'),
    extensionSecret: secret('EXTENSION_SECRET'),
    extensionId: env.EXTENSION_ID?.trim() ?? '',
    policyPath: env.POLICY_PATH ?? '/config/policy.yaml',
    auditPath: env.AUDIT_PATH ?? '/data/audit.jsonl',
    runbooksPath: env.RUNBOOKS_PATH ?? '/data/runbooks',
    runbooksToken: env.RUNBOOKS_TOKEN?.trim() || undefined,
    idleMinutes: Number(env.SESSION_IDLE_MINUTES ?? 60),
    enableCodeTools: env.ENABLE_CODE_TOOLS === 'true',
    sessionWindow: env.SESSION_WINDOW === 'current' ? 'current' : 'hidden',
  };
  const opencodeUrl = env.OPENCODE_URL?.trim();
  if (opencodeUrl) {
    const [providerID, ...rest] = (env.OPENCODE_MODEL?.trim() || 'local/qwen3.5-4b').split('/');
    if (!/^https?:\/\//.test(opencodeUrl) || !env.OPENCODE_PASSWORD?.trim() || !providerID || !rest.length)
      throw new Error('OPENCODE_URL must be an http(s) URL, with OPENCODE_PASSWORD set and OPENCODE_MODEL as provider/model.');
    config.opencode = {
      url: opencodeUrl,
      password: env.OPENCODE_PASSWORD.trim(),
      agent: env.OPENCODE_AGENT?.trim() || 'browser',
      model: { providerID, id: rest.join('/') },
      mcpServer: env.OPENCODE_MCP_SERVER?.trim() || 'gw',
      timeoutMinutes: Number(env.TASK_TIMEOUT_MINUTES ?? 15),
    };
  }
  const analysisUrl = env.ANALYSIS_URL?.trim();
  if (analysisUrl) {
    const timeoutSeconds = Number(env.ANALYSIS_TIMEOUT_SECONDS || 20);
    if (!/^https?:\/\//.test(analysisUrl) || !env.ANALYSIS_MODEL?.trim() || !(timeoutSeconds > 0 && timeoutSeconds <= 120))
      throw new Error('ANALYSIS_URL must be an http(s) URL, with ANALYSIS_MODEL set and ANALYSIS_TIMEOUT_SECONDS between 1 and 120.');
    config.analysis = { url: analysisUrl, model: env.ANALYSIS_MODEL.trim(), key: env.ANALYSIS_KEY?.trim() || undefined, timeoutSeconds };
  }
  if (!/^[a-p]{32}$/.test(config.extensionId))
    throw new Error('EXTENSION_ID must be the 32-letter id of the localbrowser bridge extension.');
  if (config.callerToken === config.agentToken)
    throw new Error('CALLER_TOKEN and AGENT_TOKEN must differ: they carry different permissions.');
  return config;
}
