import { makeAnalyst } from './analysis.ts';
import { Approvals } from './approvals.ts';
import { AuditLog } from './audit.ts';
import { ExtensionBridge } from './bridge/extension.ts';
import { loadConfig } from './config.ts';
import { OpenCode } from './dispatch/opencode.ts';
import { LivePolicy } from './livePolicy.ts';
import { makeReviewer } from './reviewer.ts';
import { RunbookRepo } from './runbookRepo.ts';
import { createMcpHttpServer } from './server.ts';
import { SessionRegistry } from './sessions.ts';
import { Tasks } from './tasks.ts';
import { Toolbox } from './tools.ts';

const log = (message: string) => console.error(`${new Date().toISOString()} ${message}`);

const config = loadConfig();
const live = new LivePolicy(config.policyPath, log);

const bridge = new ExtensionBridge({ port: config.bridgePort, secret: config.extensionSecret, extensionId: config.extensionId, log });
const sessions = new SessionRegistry(bridge, log);
await sessions.init();
await bridge.start();
sessions.startIdleSweep(config.idleMinutes);

const audit = new AuditLog(config.auditPath, log);
const approvals = new Approvals(bridge, () => live.current.approval_timeout_seconds);
const tasks = config.opencode
  ? new Tasks({ opencode: new OpenCode(config.opencode), sessions, approvals, sessionWindow: config.sessionWindow, timeoutMinutes: config.opencode.timeoutMinutes, log })
  : undefined;
log(tasks ? `tasks: agent host ${config.opencode!.url}, agent "${config.opencode!.agent}"` : 'tasks: off (OPENCODE_URL is empty)');
const toolbox = new Toolbox({
  sessions, approvals, audit, enableCodeTools: config.enableCodeTools, sessionWindow: config.sessionWindow, tasks,
  runbooks: new RunbookRepo(config.runbooksPath, config.runbooksToken, log),
  // Read on every use: the file can change while the gateway runs.
  get policy() { return live.current; },
  policyStatus: () => live.status,
  analyst: config.analysis && makeAnalyst(config.analysis),
  get reviewer() { return live.current.reviewer && makeReviewer(live.current.reviewer); },
});
log(live.current.reviewer ? `reviewer: on, a no means ${live.current.reviewer.on_no}` : 'reviewer: off (none in the policy file)');
log(config.analysis ? `analysis: ${config.analysis.model} at ${config.analysis.url}` : 'analysis: off (ANALYSIS_URL is empty)');

const http = createMcpHttpServer({ port: config.mcpPort, tokens: { caller: config.callerToken, agent: config.agentToken }, brokerToken: config.brokerToken, toolbox, log,
  policy: () => live.status,
  extension: { status: () => ({ connected: bridge.connected, build: bridge.extensionBuild }), reload: () => bridge.reloadExtension() } });
http.listen(config.mcpPort, '0.0.0.0', () => log(`mcp: listening on port ${config.mcpPort}, ${toolbox.list('caller').length} tools for callers`));

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping)
      return;
    stopping = true;
    log(`${signal}: closing sessions`);
    void sessions.closeAll().then(() => bridge.stop()).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
