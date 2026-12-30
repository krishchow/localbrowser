// Client for `opencode serve` (v2 HTTP API) on the inference host. Only the calls a task needs.
// Shapes were read from the server's own /openapi.json and from live responses (v2.6.7).

export type OpenCodeOptions = {
  url: string;
  password: string;
  agent: string;
  model: { providerID: string, id: string };
  // Name of this gateway in OpenCode's MCP configuration.
  mcpServer: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type OpenCodeMessage = {
  id: string;
  type: 'user' | 'assistant' | 'idle' | string;
  text?: string;
  outcome?: string;
  finish?: string;
  error?: unknown;
  content?: { type: string, [key: string]: unknown }[];
};

export class OpenCodeError extends Error {}

export class OpenCode {
  private _options: OpenCodeOptions;

  constructor(options: OpenCodeOptions) {
    this._options = { ...options, url: options.url.replace(/\/+$/, '') };
  }

  get mcpServer(): string {
    return this._options.mcpServer;
  }

  async createSession(title: string): Promise<string> {
    const { agent, model } = this._options;
    const result = await this._request('POST', '/api/session', { title, agent, model });
    const id = result?.data?.id;
    if (typeof id !== 'string' || !id)
      throw new OpenCodeError('OpenCode did not return a session id.');
    return id;
  }

  // Returns once the message is queued, not when the agent finishes.
  async prompt(sessionId: string, text: string): Promise<string> {
    const result = await this._request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text });
    return String(result?.data?.id ?? '');
  }

  async running(sessionId: string): Promise<boolean> {
    const result = await this._request('GET', '/api/session/active');
    return !!result?.data && Object.hasOwn(result.data, sessionId);
  }

  // Newest first.
  async messages(sessionId: string, limit = 100): Promise<OpenCodeMessage[]> {
    const result = await this._request('GET', `/api/session/${encodeURIComponent(sessionId)}/message?limit=${limit}`);
    return Array.isArray(result?.data) ? result.data : [];
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const result = await this._request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`);
    return result?.interrupted === true;
  }

  // 'connected' when OpenCode has a live MCP connection back to this gateway; otherwise the reason.
  async gatewayLink(): Promise<string> {
    const result = await this._request('GET', '/api/mcp');
    const entry = (Array.isArray(result?.data) ? result.data : []).find((server: any) => server?.name === this._options.mcpServer);
    if (!entry)
      return `OpenCode has no MCP server named "${this._options.mcpServer}"`;
    const status = entry.status?.status ?? 'unknown';
    return status === 'connected' ? 'connected' : `${status}${entry.status?.error ? `: ${entry.status.error}` : ''}`;
  }

  private async _request(method: string, path: string, body?: unknown): Promise<any> {
    const { url, password, timeoutMs = 20_000 } = this._options;
    let response: Response;
    try {
      response = await (this._options.fetch ?? fetch)(url + path, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error: any) {
      throw new OpenCodeError(`The agent host did not answer (${error?.cause?.code ?? error?.name ?? 'network error'}). Is opencode serve running and reachable from this gateway?`);
    }
    const text = await response.text();
    if (response.status === 401)
      throw new OpenCodeError('The agent host rejected the gateway\'s password (OPENCODE_PASSWORD).');
    if (!response.ok)
      throw new OpenCodeError(`The agent host answered ${response.status} to ${method} ${path.split('?')[0]}: ${text.slice(0, 200)}`);
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new OpenCodeError(`The agent host sent something that is not JSON for ${method} ${path.split('?')[0]}.`);
    }
  }
}
