import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalBridge, type ProviderCredentials, type SingleBridgeOptions } from '../electron/bridge';
import { listenOnLoopback } from '../electron/bridge/listen';

const proxyToken = 'only-a-local-random-bearer-token';
const bridges: LocalBridge[] = [];
const upstreams: ReturnType<typeof createServer>[] = [];

async function upstream(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  upstreams.push(server);
  const port = await listenOnLoopback(server);
  return `http://127.0.0.1:${port}/provider/v1`;
}

function credentials(tokens: string[]): ProviderCredentials & { invalidated: number; calls: string[] } {
  const result = {
    invalidated: 0,
    calls: [] as string[],
    get: async () => {
      const token = tokens.shift() ?? 'reused';
      result.calls.push(token);
      return { token };
    },
    invalidate: () => { result.invalidated += 1; },
  };
  return result;
}

async function start(baseUrl: string, overrides: Partial<SingleBridgeOptions>): Promise<string> {
  const bridge = new LocalBridge();
  bridges.push(bridge);
  const { port } = await bridge.start({
    token: proxyToken,
    ...(overrides.apiKey === undefined ? {} : { apiKey: overrides.apiKey }),
    baseUrl,
    model: 'claude-sonnet-5.5',
    ...overrides,
  } as SingleBridgeOptions);
  return `http://127.0.0.1:${port}`;
}

function post(url: string): Promise<Response> {
  return fetch(`${url}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proxyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-5.5', input: 'hi', stream: false }),
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  await Promise.all(upstreams.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

describe('LocalBridge short-lived credentials', () => {
  it('refreshes once and replays the request when the provider rejects the token', async () => {
    const authorizations: string[] = [];
    const baseUrl = await upstream((request, response) => {
      authorizations.push(String(request.headers.authorization));
      if (authorizations.length === 1) {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end('{"error":"invalid_credentials"}');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"id":"resp_ok","output":[]}');
    });
    const auth = credentials(['first-token', 'second-token']);
    const url = await start(baseUrl, { credentials: auth, protocol: 'responses' });

    const result = await post(url);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ id: 'resp_ok', output: [] });
    expect(authorizations).toEqual(['Bearer first-token', 'Bearer second-token']);
    expect(auth.calls).toEqual(['first-token', 'second-token']);
    expect(auth.invalidated).toBe(1);
  });

  it('does not replay when the refreshed token is unchanged', async () => {
    const authorizations: string[] = [];
    const baseUrl = await upstream((request, response) => {
      authorizations.push(String(request.headers.authorization));
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end('{"error":"invalid_credentials"}');
    });
    const auth = credentials(['same-token', 'same-token']);
    const url = await start(baseUrl, { credentials: auth, protocol: 'responses' });

    const result = await post(url);
    expect(result.status).toBe(401);
    expect(authorizations).toEqual(['Bearer same-token']);
    expect(auth.invalidated).toBe(1);
  });

  it('passes the rejected token to invalidate', async () => {
    const baseUrl = await upstream((_request, response) => {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
    const invalidated: (string | undefined)[] = [];
    const tokens = ['first', 'second'];
    const url = await start(baseUrl, {
      protocol: 'responses',
      credentials: { get: async () => ({ token: tokens.shift() ?? 'second' }), invalidate: (token) => { invalidated.push(token); } },
    });
    await post(url);
    expect(invalidated).toEqual(['first']);
  });

  it('reports an unreachable sign-in service as 503 and a lapsed sign-in as 401', async () => {
    const baseUrl = await upstream((_request, response) => { response.writeHead(500); response.end(); });
    const failing = (code: string): ProviderCredentials => ({
      get: async () => { throw Object.assign(new Error(code), { code }); },
      invalidate: () => {},
    });
    const outage = await start(baseUrl, { protocol: 'responses', credentials: failing('CODEBUDDY_AUTH_UNAVAILABLE') });
    expect((await post(outage)).status).toBe(503);
    const lapsed = await start(baseUrl, { protocol: 'responses', credentials: failing('CODEBUDDY_AUTH_EXPIRED') });
    expect((await post(lapsed)).status).toBe(401);
  });

  it('adds a system message to Claude requests on CodeBuddy gateways', async () => {
    let received: { messages?: { role: string }[] } = {};
    const baseUrl = await upstream((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      });
    });
    const url = await start(baseUrl, { protocol: 'codebuddy', apiKey: 'sk-static', models: ['claude-sonnet-5.5'] });
    const result = await fetch(`${url}/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${proxyToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5.5', input: 'hi', stream: true }),
    });
    await result.text();
    expect(received.messages?.[0]?.role).toBe('system');
  });

  it('requires either a static key or a credential provider at startup', async () => {
    const bridge = new LocalBridge();
    bridges.push(bridge);
    await expect(bridge.start({
      token: proxyToken, baseUrl: 'http://127.0.0.1:9/v1', model: 'm', protocol: 'responses',
    } as SingleBridgeOptions)).rejects.toThrow(/credentials or model are invalid/);
  });
});
