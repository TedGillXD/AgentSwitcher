import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalBridge, type BridgeOptions } from '../electron/bridge';
import { listenOnLoopback } from '../electron/bridge/listen';

const apiKey = 'sk-codebuddy-local-fixture';
const token = 'codebuddy-local-test-token';
const servers: Server[] = [];
const bridges: LocalBridge[] = [];

async function gateway(handler: (request: IncomingMessage, response: ServerResponse, body: Record<string, any>) => void) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    handler(request, response, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
  });
  servers.push(server);
  return `http://127.0.0.1:${await listenOnLoopback(server)}/custom/v2`;
}

async function proxy(baseUrl: string, extra: Partial<BridgeOptions> = {}) {
  const bridge = new LocalBridge();
  bridges.push(bridge);
  const options = { token, model: 'private-vision', models: ['private-vision'], baseUrl, apiKey, protocol: 'codebuddy', ...extra } as BridgeOptions;
  return `http://127.0.0.1:${(await bridge.start(options)).port}`;
}

function post(base: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/v1/responses`, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers,
  }, body: JSON.stringify(body) });
}

function reply(response: ServerResponse, message: unknown, finishReason = 'stop') {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message, finish_reason: finishReason }] }));
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

describe('CodeBuddy gateway bridge', () => {
  it('uses the configured endpoint and authenticates with gateway headers for image and namespaced tool round trips', async () => {
    const received: { request: IncomingMessage; body: Record<string, any> }[] = [];
    const baseUrl = await gateway((request, response, body) => {
      received.push({ request, body });
      if (received.length === 1) reply(response, { content: null, tool_calls: [{
        type: 'function', id: 'inspect_call', function: { name: 'fixture__inspect', arguments: '{"value":7}' },
      }] }, 'tool_calls');
      else reply(response, { content: 'Fixture inspected.' });
    });
    const base = await proxy(baseUrl);
    const tools = [{ type: 'namespace', name: 'fixture', tools: [{ type: 'function', name: 'inspect', parameters: { type: 'object' } }] }];
    const input = [{ role: 'user', content: [
      { type: 'input_text', text: 'Inspect this image.' },
      { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
    ] }];
    const first = await post(base, { input, tools, prompt_cache_key: 'fixture-session', stream: false }, { 'X-Codex-Account-ID': 'private-account' });
    expect(first.status).toBe(200);
    const output = (await first.json()).output;
    expect(output).toEqual([expect.objectContaining({ type: 'function_call', namespace: 'fixture', name: 'inspect', call_id: 'inspect_call', arguments: '{"value":7}' })]);
    const second = await post(base, { input: [...input, ...output, { type: 'function_call_output', call_id: 'inspect_call', output: '7' }], tools, prompt_cache_key: 'fixture-session' });
    expect(second.status).toBe(200);
    expect((await second.json()).output[0].content[0].text).toBe('Fixture inspected.');
    expect(received).toHaveLength(2);
    expect(received[0]!.request.url).toBe('/custom/v2/chat/completions');
    expect(received[0]!.request.headers).toMatchObject({ authorization: `Bearer ${apiKey}`, 'x-codebuddy-request': '1', 'x-agent-intent': 'craft', 'x-ide-name': 'AgentSwitcher' });
    expect(received[0]!.request.headers['x-codex-account-id']).toBeUndefined();
    expect(received[0]!.request.headers['x-conversation-id']).toMatch(/^[a-f0-9]{64}$/);
    expect(received[1]!.request.headers['x-conversation-id']).toBe(received[0]!.request.headers['x-conversation-id']);
    expect(received[0]!.body.messages[0].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } });
    expect(received[0]!.body.tools[0].function.description).toBeTruthy();
    expect(received[1]!.body.messages.slice(-2)).toEqual([
      expect.objectContaining({ role: 'assistant', tool_calls: [expect.objectContaining({ id: 'inspect_call' })] }),
      { role: 'tool', tool_call_id: 'inspect_call', content: '7' },
    ]);
    const models = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await models.json()).data.map((entry: { id: string }) => entry.id)).toEqual(['private-vision']);
    expect(received).toHaveLength(2);
  });

  it('routes mixed protocols independently and converts streamed collaboration calls back to Codex V2', async () => {
    const seen: IncomingMessage[] = [];
    const baseUrl = await gateway((request, response, body) => {
      seen.push(request);
      if (request.url!.endsWith('/responses')) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{"id":"resp_native","output":[]}');
        return;
      }
      expect(body.model).toBe('private-vision');
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const frames = [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'send_fixture', type: 'function', function: { name: 'collaboration__send_message', arguments: '{"target":"child","message":"fixture"}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ];
      response.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n');
    });
    const bridge = new LocalBridge();
    bridges.push(bridge);
    const { port } = await bridge.start({ token, model: 'gateway/private-vision', routes: [
      { slug: 'gateway/private-vision', upstreamModel: 'private-vision', baseUrl, apiKey, protocol: 'codebuddy' },
      { slug: 'other/native', upstreamModel: 'native', baseUrl, apiKey: 'sk-other-fixture', protocol: 'responses' },
    ] });
    const response = await post(`http://127.0.0.1:${port}`, { model: 'gateway/private-vision', input: 'Delegate fixture', stream: true, tools: [{
      type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'send_message', parameters: { type: 'object' } }],
    }] });
    expect(response.status).toBe(200);
    const events = (await response.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    const result = events.find((event) => event.type === 'response.completed').response;
    expect(result.model).toBe('gateway/private-vision');
    expect(result.output[0]).toMatchObject({ type: 'function_call', namespace: 'collaboration', name: 'send_message', arguments: '{"target":"child","message":"fixture"}', encrypted_function_args: [] });
    const native = await post(`http://127.0.0.1:${port}`, { model: 'other/native', input: 'fixture' });
    expect(native.status).toBe(200);
    expect(seen[0]!.headers['x-codebuddy-request']).toBe('1');
    expect(seen[1]!.headers['x-codebuddy-request']).toBeUndefined();
    expect(seen[1]!.headers.authorization).toBe('Bearer sk-other-fixture');
  });
});
