import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalBridge } from '../electron/bridge';
import { listenOnLoopback } from '../electron/bridge/listen';

const providerKey = 'sk-private-rate-limit-fixture';
const token = 'local-rate-limit-fixture-token';
const servers: Server[] = [];
const bridges: LocalBridge[] = [];

async function upstream(handler: (response: ServerResponse) => void): Promise<string> {
  const server = createServer((request, response) => { request.resume(); handler(response); });
  servers.push(server);
  const port = await listenOnLoopback(server);
  return `http://127.0.0.1:${port}/v1`;
}

async function proxy(baseUrl: string): Promise<string> {
  const bridge = new LocalBridge();
  bridges.push(bridge);
  const { port } = await bridge.start({ baseUrl, apiKey: providerKey, token, model: 'fixture-model', models: ['fixture-model'], protocol: 'auto' });
  return `http://127.0.0.1:${port}/v1/responses`;
}

function post(url: string): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'fixture-model', input: 'fixture' }) });
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

describe('bridge HTTP 429 advice', () => {
  it.each(['0', '120', '000060', '86400', new Date(Date.now() + 3_600_000).toUTCString(), new Date(0).toUTCString()])(
    'preserves valid provider Retry-After %s without retrying or exposing provider details', async (retryAfter) => {
      let calls = 0;
      const base = await upstream((response) => {
        calls++;
        response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': retryAfter,
          'X-Provider-Debug': providerKey, 'Set-Cookie': `private=${providerKey}` });
        response.end(JSON.stringify({ error: { message: `private provider detail ${providerKey}`, code: 'arbitrary-provider-code', request_id: providerKey } }));
      });
      const response = await post(await proxy(base));
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe(retryAfter);
      expect(response.headers.get('x-provider-debug')).toBeNull();
      expect(response.headers.get('set-cookie')).toBeNull();
      const body = await response.json();
      expect(body).toEqual({ error: { message: 'The provider rate limit was reached. Try again later.', type: 'agent_switcher_proxy_error', code: 'provider_rate_limited' } });
      expect(JSON.stringify(body)).not.toContain(providerKey);
      expect(JSON.stringify(body)).not.toContain('arbitrary-provider-code');
      expect(calls).toBe(1);
    },
  );

  it.each([undefined, '', '-1', '1.5', '1e3', 'Infinity', '86401', '2147483648', '9'.repeat(65),
    'Sunday, 06-Nov-94 08:49:37 GMT', 'Sun, 06 Nov 1994 08:49:37 UTC', 'Mon, 01 Jan 2000 00:00:00 GMT',
    'Wed, 32 Dec 2026 00:00:00 GMT', '2026-12-10T00:00:00Z', new Date(Date.now() + 172_800_000).toUTCString(), new Date('9999-12-31T23:59:59Z').toUTCString()])(
    'omits missing or invalid provider Retry-After %s instead of inventing a delay', async (retryAfter) => {
      let calls = 0;
      const base = await upstream((response) => {
        calls++;
        response.writeHead(429, { 'Content-Type': 'application/json', ...(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }) });
        response.end('private provider body');
      });
      const response = await post(await proxy(base));
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBeNull();
      expect((await response.json()).error.code).toBe('provider_rate_limited');
      expect(calls).toBe(1);
    },
  );

  it('advises retry on the ninth local request and releases capacity when active requests finish', async () => {
    const held: ServerResponse[] = [];
    let released = false;
    let arrivals = 0;
    let allArrived: (() => void) | undefined;
    const eightArrived = new Promise<void>((resolve) => { allArrived = resolve; });
    const complete = (response: ServerResponse) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"object":"response","status":"completed","output":[]}');
    };
    const base = await upstream((response) => {
      arrivals++;
      if (released) complete(response);
      else held.push(response);
      if (arrivals === 8) allArrived?.();
    });
    const url = await proxy(base);
    const pending = Array.from({ length: 8 }, () => post(url).then(async (response) => ({ status: response.status, body: await response.text() })).catch((error: unknown) => ({ error })));
    try {
      await eightArrived;
      const refused = await post(url);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('1');
      expect(await refused.json()).toEqual({ error: { message: 'The local proxy is busy. Try again shortly.', type: 'agent_switcher_proxy_error', code: 'local_proxy_busy' } });
      expect(arrivals).toBe(8);
    } finally {
      released = true;
      held.forEach(complete);
      const results = await Promise.all(pending);
      expect(results).toHaveLength(8);
      expect(results.every((result) => 'status' in result && result.status === 200)).toBe(true);
    }
    const accepted = await post(url);
    expect(accepted.status).toBe(200);
    await accepted.text();
    expect(arrivals).toBe(9);
  });
});
