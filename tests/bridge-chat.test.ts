import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiUsageSample } from '../shared/types';
import { LocalBridge, type SingleBridgeOptions } from '../electron/bridge';
import { HY4_EMPTY_OUTPUT_NOTICE, Hy4OutputTail, cleanHy4OutputText } from '../electron/bridge/hy4-output';
import { listenOnLoopback } from '../electron/bridge/listen';

const apiKey = 'sk-provider-credential-not-for-codex';
const token = 'local-proxy-credential-only';
const servers: Server[] = [];
const bridges: LocalBridge[] = [];
const closingTags = '</arg_value:6124c78e></tool_call:6124c78e></tool_calls:6124c78e>';
const browserFooter = '::browser-complete{title="Resolved TAPD defect"}';

async function upstream(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>): Promise<string> {
  const server = createServer((request, response) => { void handler(request, response); });
  servers.push(server);
  const port = await listenOnLoopback(server);
  return `http://127.0.0.1:${port}/provider/v1`;
}

async function proxy(baseUrl: string, overrides: Partial<SingleBridgeOptions> = {}, onUsage?: (sample: ApiUsageSample) => void): Promise<string> {
  const bridge = new LocalBridge(onUsage);
  bridges.push(bridge);
  const { port } = await bridge.start({ apiKey, token, baseUrl, model: 'custom-code', models: ['custom-code', 'custom-fast'], protocol: 'chat_completions', ...overrides });
  return `http://127.0.0.1:${port}`;
}

async function read(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function post(url: string, body: unknown): Promise<Response> {
  return fetch(`${url}/v1/responses`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function reply(response: ServerResponse, message: Record<string, unknown> = { content: 'Hello' }, finish = 'stop'): void {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ id: 'chatcmpl-upstream', choices: [{ message: { role: 'assistant', ...message }, finish_reason: finish }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } } }));
}

function sse(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\r\n\r\n`;
}

function events(text: string): Record<string, unknown>[] {
  return text.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as Record<string, unknown>);
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })));
});

describe('generic provider Chat Completions bridge', () => {
  it('rebinds an auto-assigned Fetch-blocked port before returning a usable listener', async () => {
    const server = createServer((_request, response) => response.end('ready'));
    servers.push(server);
    const address = vi.spyOn(server, 'address').mockReturnValueOnce({ address: '127.0.0.1', family: 'IPv4', port: 6000 });
    const port = await listenOnLoopback(server);
    expect(address.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(port).not.toBe(6000);
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('ready');
    address.mockRestore();
  });

  it('converts instructions, full history, images, controls and response usage without forwarding local credentials', async () => {
    let received: Record<string, unknown> = {};
    const baseUrl = await upstream(async (request, response) => {
      expect(request.url).toBe('/provider/v1/chat/completions');
      expect(request.headers.authorization).toBe(`Bearer ${apiKey}`);
      expect(request.headers['x-codex-account-id']).toBeUndefined();
      received = await read(request);
      reply(response, { content: '你好' });
    });
    const url = await proxy(baseUrl);
    const response = await post(url, {
      model: 'custom-fast', instructions: 'Be helpful', stream: false, max_output_tokens: 123, temperature: 0.5,
      reasoning: { effort: 'high' },
      input: [{ role: 'developer', content: [{ type: 'input_text', text: 'Project rules' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Explain' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'low' }] }],
    });
    expect(response.status).toBe(200);
    expect(received).toMatchObject({ model: 'custom-fast', stream: false, max_tokens: 123, temperature: 0.5, reasoning_effort: 'high', messages: [
      { role: 'system', content: 'Be helpful' }, { role: 'system', content: [{ type: 'text', text: 'Project rules' }] },
      { role: 'user', content: [{ type: 'text', text: 'Explain' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } }] },
    ] });
    const result = await response.json();
    expect(result).toMatchObject({ object: 'response', status: 'completed', model: 'custom-fast', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '你好', annotations: [] }] }], usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1 } } });
    expect(JSON.stringify(result)).not.toContain(apiKey);
    expect(JSON.stringify(received)).not.toContain(token);
  });

  it.each([
    ['tencent/hy4-flash', `可读答复。\n${browserFooter} ${closingTags}`, '可读答复。'],
    ['hy4', `${browserFooter}\n${closingTags}`, HY4_EMPTY_OUTPUT_NOTICE],
    ['custom-code', `${browserFooter}\n${closingTags}`, `${browserFooter}\n${closingTags}`],
  ])('only removes confirmed trailing tool markup from %s visible responses', async (model, content, expected) => {
    const baseUrl = await upstream((_request, response) => reply(response, { content }));
    const result = await post(await proxy(baseUrl, { model, models: [model] }), { model, input: 'Example', stream: false });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ output: [{ type: 'message', content: [{ type: 'output_text', text: expected }] }] });
  });

  it('preserves example markup, mixed nonces, and directives without a confirmed tail', () => {
    const fixtures = [
      `Example:\n\`\`\`text\n${browserFooter}\n${closingTags}`,
      `${closingTags}\nMore text`,
      closingTags.replace('tool_call:6124c78e', 'tool_call:6124c78f'),
      browserFooter,
    ];
    for (const content of fixtures) {
      const tail = new Hy4OutputTail();
      const streamed = [...content].map((delta) => tail.push(delta)).join('') + tail.finish();
      expect(streamed).toBe(content);
      expect(cleanHy4OutputText(content)).toBe(content);
    }

    const fenced = 'Example:\n~~~text\nDone\n~~~';
    const content = `${fenced}\n${browserFooter}\n${closingTags}`;
    const tail = new Hy4OutputTail();
    expect([...content].map((delta) => tail.push(delta)).join('') + tail.finish()).toBe(fenced);
    expect(cleanHy4OutputText(content)).toBe(fenced);
  });

  it('keeps Unicode intact at the bounded tail and across streaming deltas', () => {
    const footer = `\n${browserFooter}\n${closingTags}`;
    const prefix = `${'先'.repeat(800)}🧭${'中'.repeat(511 - footer.length)}`;
    const text = `${prefix}${footer}`;
    const chunks = [prefix.slice(0, 801), prefix.slice(801), ...footer];
    const tail = new Hy4OutputTail();
    const emitted = chunks.map((chunk) => tail.push(chunk)).concat(tail.finish());
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    expect(emitted.some((chunk) => loneSurrogate.test(chunk))).toBe(false);
    expect(emitted.join('')).toBe(prefix);
    expect(cleanHy4OutputText(text)).toBe(prefix);
  });

  it('keeps split Hy4 markup out of streamed and terminal text while preserving structured tool calls', async () => {
    const args = JSON.stringify({ sample: closingTags });
    const model = 'hy4';
    const baseUrl = await upstream((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(sse({ content: '正文。\n' }));
      response.write(sse({ tool_calls: [{ index: 0, id: 'call-fixture', function: { name: 'inspect_sample', arguments: args } }] }));
      for (const character of `${browserFooter} ${closingTags}`) response.write(sse({ content: character }));
      response.end(sse({}, 'tool_calls') + 'data: [DONE]\n\n');
    });
    const result = await post(await proxy(baseUrl, { model, models: [model] }), {
      model, input: 'Inspect this fixture', stream: true, tools: [{ type: 'function', name: 'inspect_sample' }],
    });
    expect(result.status).toBe(200);
    const frames = events(await result.text());
    expect(frames.filter((frame) => frame.type === 'response.output_text.delta').map((frame) => frame.delta).join('')).toBe('正文。');
    expect(frames.find((frame) => frame.type === 'response.output_text.done')).toMatchObject({ text: '正文。' });
    expect(frames.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [
      { type: 'message', content: [{ type: 'output_text', text: '正文。' }] },
      { type: 'function_call', call_id: 'call-fixture', arguments: args },
    ] } });
  });

  it('performs function and custom apply_patch tool round trips with namespaced tools and reasoning', async () => {
    const patch = '*** Begin Patch\n*** Add File: a.txt\n+hello\n*** End Patch';
    const tools = [{ type: 'namespace', name: 'functions', description: 'Project tools', tools: [
      { type: 'function', name: 'shell_command', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
      { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } },
    ] }];
    let round = 0;
    const baseUrl = await upstream(async (request, response) => {
      const input = await read(request);
      const supplied = input.tools as { function: { name: string; parameters: unknown } }[];
      expect(supplied.map((tool) => tool.function.name)).toEqual(['functions__shell_command', 'functions__apply_patch']);
      expect(supplied[1]?.function.parameters).toMatchObject({ required: ['input'], properties: { input: { type: 'string', description: expect.stringContaining('start: /.+/') } } });
      if (round++ === 0) reply(response, { content: null, reasoning_content: 'Need to inspect and patch', tool_calls: [
        { id: 'call-shell', type: 'function', function: { name: 'functions__shell_command', arguments: '{"command":"pwd"}' } },
        { id: 'call-patch', type: 'function', function: { name: 'functions__apply_patch', arguments: JSON.stringify({ input: patch }) } },
      ] }, 'tool_calls');
      else {
        expect(input.messages).toEqual([
          { role: 'user', content: 'Edit the project' },
          { role: 'assistant', content: null, reasoning_content: 'Need to inspect and patch', tool_calls: [
            { id: 'call-shell', type: 'function', function: { name: 'functions__shell_command', arguments: '{"command":"pwd"}' } },
            { id: 'call-patch', type: 'function', function: { name: 'functions__apply_patch', arguments: JSON.stringify({ input: patch }) } },
          ] },
          { role: 'tool', tool_call_id: 'call-shell', content: 'D:/project' },
          { role: 'tool', tool_call_id: 'call-patch', content: 'Applied successfully' },
        ]);
        reply(response, { content: 'Edited' });
      }
    });
    const url = await proxy(baseUrl);
    const first = await (await post(url, { input: 'Edit the project', tools, stream: false })).json();
    expect(first.output).toMatchObject([
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Need to inspect and patch' }] },
      { type: 'function_call', call_id: 'call-shell', namespace: 'functions', name: 'shell_command', arguments: '{"command":"pwd"}' },
      { type: 'custom_tool_call', call_id: 'call-patch', namespace: 'functions', name: 'apply_patch', input: patch },
    ]);
    const second = await post(url, { input: [
      { role: 'user', content: 'Edit the project' }, ...first.output,
      { type: 'function_call_output', call_id: 'call-shell', output: 'D:/project' },
      { type: 'custom_tool_call_output', call_id: 'call-patch', output: [{ type: 'input_text', text: 'Applied successfully' }] },
    ], tools, stream: false });
    expect(second.status).toBe(200);
    expect((await second.json()).output[0].content[0].text).toBe('Edited');
    expect(round).toBe(2);
  });

  it.each([false, true])('routes plaintext subagent instructions and results through Chat Completions (streaming: %s)', async (stream) => {
    const instructions = 'Return PONG from the child.';
    const tools = [{ type: 'namespace', name: 'collaboration', tools: [{
      type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: { message: { type: 'string', encrypted: true } } },
    }] }];
    const call = { id: 'call-worker', type: 'function', function: {
      name: 'collaboration__spawn_agent', arguments: JSON.stringify({ message: instructions }),
    } };
    const received: Record<string, unknown>[] = [];
    const baseUrl = await upstream(async (request, response) => {
      received.push(await read(request));
      if (!stream) {
        if (received.length === 1) reply(response, { content: null, tool_calls: [call] }, 'tool_calls');
        else reply(response, { content: 'PONG' });
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (received.length === 1) response.write(sse({ tool_calls: [{ index: 0, ...call }] }, 'tool_calls'));
      else response.write(sse({ content: 'PONG' }, 'stop'));
      response.end('data: [DONE]\n\n');
    });
    const url = await proxy(baseUrl);
    const initial = await post(url, { input: 'Start a worker', tools, stream });
    expect(initial.status).toBe(200);
    let output: Record<string, unknown>[];
    if (stream) {
      const frames = events(await initial.text());
      for (const type of ['response.output_item.added', 'response.output_item.done']) {
        expect(frames.find((event) => event.type === type)?.item).toMatchObject({ encrypted_function_args: [] });
      }
      output = (frames.at(-1)?.response as { output: Record<string, unknown>[] }).output;
    } else output = (await initial.json()).output;
    expect(output[0]).toMatchObject({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', encrypted_function_args: [] });
    expect(received[0]?.tools).toMatchObject([{ function: { name: 'collaboration__spawn_agent', parameters: { properties: { message: { type: 'string' } } } } }]);
    expect(JSON.stringify(received[0]?.tools)).not.toContain('encrypted');

    const child = await post(url, { input: [
      { role: 'user', content: 'Start a worker' }, ...output,
      { type: 'function_call_output', call_id: 'call-worker', output: 'Worker started' },
      { type: 'agent_message', author: 'parent', recipient: 'child', content: [{ type: 'input_text', text: instructions }] },
    ], stream });
    expect(child.status).toBe(200);
    await child.text();
    expect(received[1]?.tools).toBeUndefined();
    expect(received[1]?.messages).toEqual([
      { role: 'user', content: 'Start a worker' },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'call-worker', content: 'Worker started' },
      { role: 'user', content: [{ type: 'text', text: instructions }] },
    ]);

    const resumed = await post(url, { input: [
      { role: 'user', content: 'Start a worker' }, ...output,
      { type: 'function_call_output', call_id: 'call-worker', output: 'Worker started' },
      { type: 'agent_message', author: 'child', recipient: 'parent', content: [{ type: 'input_text', text: 'Worker returned PONG.' }] },
    ], tools, stream });
    expect(resumed.status).toBe(200);
    await resumed.text();
    expect(received[2]?.messages).toEqual([
      { role: 'user', content: 'Start a worker' },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'call-worker', content: 'Worker started' },
      { role: 'user', content: [{ type: 'text', text: 'Worker returned PONG.' }] },
    ]);
  });

  it('keeps opaque subagent content out of Chat Completions requests and errors', async () => {
    const opaque = 'opaque-agent-content-fixture';
    let providerCalls = 0;
    const baseUrl = await upstream((_request, response) => { providerCalls++; reply(response); });
    const result = await post(await proxy(baseUrl), { input: [
      { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', arguments: JSON.stringify({ message: opaque }), encrypted_function_args: ['opaque-marker'] },
      { type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: opaque }] },
    ] });
    expect(result.status).toBe(400);
    const error = await result.text();
    expect(error).toContain('Start a new chat to use subagents');
    expect(error).not.toContain(opaque);
    expect(providerCalls).toBe(0);
  });

  it('converts split UTF-8 SSE into sequential Responses text and reasoning events', async () => {
    const recordUsage = vi.fn();
    const baseUrl = await upstream(async (request, response) => {
      expect(await read(request)).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const raw = Buffer.from(sse({ reasoning_content: '思考' }) + sse({ content: '你' }) + sse({ content: '好' }, 'stop') + `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\r\n\r\ndata: [DONE]\r\n\r\n`);
      for (let offset = 0; offset < raw.length; offset += 7) response.write(raw.subarray(offset, offset + 7));
      response.end();
    });
    const response = await post(await proxy(baseUrl, { usageProfileId: 'openai-compatible' }, recordUsage), { input: 'hello', stream: true });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const result = events(await response.text());
    expect(result.map((event) => event.sequence_number)).toEqual(result.map((_, index) => index));
    expect(result.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta)).toEqual(['你', '好']);
    expect(result.at(-1)).toMatchObject({ type: 'response.completed', response: { status: 'completed', output: [
      { type: 'reasoning', summary: [{ text: '思考' }] }, { type: 'message', content: [{ text: '你好' }] },
    ], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } });
    expect(result.some((event) => event.type === 'response.content_part.done')).toBe(true);
    expect(result.some((event) => event.type === 'response.reasoning_summary_text.done')).toBe(true);
    await expect.poll(() => recordUsage.mock.calls).toEqual([[{
      profileId: 'openai-compatible', model: 'custom-code', inputTokens: 4, outputTokens: 2, cachedInputTokens: null,
    }]]);
  });

  it('records usage reported on the DeepSeek terminal choice with explicit cache hits and misses', async () => {
    const recordUsage = vi.fn();
    const baseUrl = await upstream((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const final = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: 6, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 20 } };
      response.end(sse({ content: 'Hello' }) + `data: ${JSON.stringify(final)}\n\ndata: [DONE]\n\n`);
    });
    const response = await post(await proxy(baseUrl, { usageProfileId: 'deepseek' }, recordUsage), { input: 'hello', model: 'custom-fast', stream: true });
    expect(events(await response.text()).at(-1)).toMatchObject({ type: 'response.completed' });
    await expect.poll(() => recordUsage.mock.calls).toEqual([[{ profileId: 'deepseek', model: 'custom-fast', inputTokens: 60, outputTokens: 6, cachedInputTokens: 40 }]]);
  });

  it('streams parallel function arguments and restores custom tool input without JSON wrapper', async () => {
    const patch = '*** Begin Patch\n*** End Patch';
    const encoded = JSON.stringify({ input: patch });
    const baseUrl = await upstream(async (request, response) => {
      await read(request);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(sse({ tool_calls: [
        { index: 0, id: 'call-a', type: 'function', function: { name: 'shell', arguments: '{"cmd":' } },
        { index: 1, id: 'call-b', type: 'function', function: { name: 'apply_patch', arguments: encoded.slice(0, 10) } },
      ] }));
      response.write(sse({ tool_calls: [{ index: 1, function: { arguments: encoded.slice(10) } }, { index: 0, function: { arguments: '"pwd"}' } }] }));
      response.end(sse({}, 'tool_calls') + 'data: [DONE]\n\n');
    });
    const response = await post(await proxy(baseUrl), { input: 'edit', stream: true, tools: [{ type: 'function', name: 'shell', parameters: {} }, { type: 'custom', name: 'apply_patch' }] });
    const result = events(await response.text());
    expect(result.filter((event) => event.type === 'response.function_call_arguments.delta').map((event) => event.delta).join('')).toBe('{"cmd":"pwd"}');
    expect(result.find((event) => event.type === 'response.custom_tool_call_input.done')).toMatchObject({ input: patch, output_index: 1 });
    expect(result.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [
      { type: 'function_call', call_id: 'call-a', name: 'shell', arguments: '{"cmd":"pwd"}' },
      { type: 'custom_tool_call', call_id: 'call-b', name: 'apply_patch', input: patch },
    ] } });
    const added = result.filter((event) => event.type === 'response.output_item.added');
    const done = result.filter((event) => event.type === 'response.output_item.done');
    expect(added.map((event) => (event.item as { id: string }).id)).toEqual(done.map((event) => (event.item as { id: string }).id));
  });

  it.each(['length', 'content_filter'])('reports %s as incomplete, not a successful generation', async (finish) => {
    const baseUrl = await upstream((_request, response) => reply(response, { content: 'partial' }, finish));
    const result = await (await post(await proxy(baseUrl), { input: 'hello' })).json();
    expect(result.status).toBe('incomplete');
    expect(result.incomplete_details.reason).toBe(finish === 'length' ? 'max_output_tokens' : 'content_filter');
  });

  it.each([
    { previous_response_id: 'resp-stored', input: 'continue' },
    { input: 'search', tools: [{ type: 'web_search' }] },
    { input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file-1' }] }] },
    { input: [{ type: 'item_reference', id: 'item-1' }] },
    { input: 'hello', conversation: 'conv-1' },
    { input: 'hello', background: true },
  ])('rejects unsupported context explicitly before any provider request: %j', async (body) => {
    let calls = 0;
    const baseUrl = await upstream((_request, response) => { calls++; reply(response); });
    const response = await post(await proxy(baseUrl), body);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('native Responses');
    expect(calls).toBe(0);
  });

  it('inlines attached text files and forwards attached images for chat providers', async () => {
    let received: { messages?: { role: string; content: unknown }[] } = {};
    const baseUrl = await upstream(async (request, response) => {
      received = await read(request) as typeof received;
      reply(response);
    });
    const text = Buffer.from('line one\nline two').toString('base64');
    const response = await post(await proxy(baseUrl), { input: [{ role: 'user', content: [
      { type: 'input_text', text: 'Read these' },
      { type: 'input_file', filename: 'notes.md', file_data: `data:text/markdown;base64,${text}` },
      { type: 'input_file', filename: 'shot.png', file_data: 'data:image/png;base64,AAAA' },
    ] }] });
    expect(response.status).toBe(200);
    expect(received.messages?.at(-1)?.content).toEqual([
      { type: 'text', text: 'Read these' },
      { type: 'text', text: '<file name="notes.md">\nline one\nline two\n</file>' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
  });

  it('rejects binary attachments that cannot be represented as text', async () => {
    let calls = 0;
    const baseUrl = await upstream((_request, response) => { calls++; reply(response); });
    const response = await post(await proxy(baseUrl), { input: [{ role: 'user', content: [
      { type: 'input_file', filename: 'report.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' },
    ] }] });
    expect(response.status).toBe(400);
    expect(calls).toBe(0);
  });

  it('rejects provider tool calls that were not declared and never exposes a provider error body', async () => {
    const baseUrl = await upstream((_request, response) => reply(response, { content: null, tool_calls: [{ id: 'bad', type: 'function', function: { name: apiKey, arguments: '{}' } }] }, 'tool_calls'));
    const response = await post(await proxy(baseUrl), { input: 'hello' });
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(apiKey);
  });

  it('rejects invalid JSON custom-tool wrappers rather than executing corrupted freeform input', async () => {
    const baseUrl = await upstream((_request, response) => reply(response, { content: null, tool_calls: [{ id: 'bad', type: 'function', function: { name: 'apply_patch', arguments: 'raw patch without JSON wrapper' } }] }, 'tool_calls'));
    const response = await post(await proxy(baseUrl), { input: 'edit', tools: [{ type: 'custom', name: 'apply_patch' }] });
    expect(response.status).toBe(502);
  });

  it('never emits completed after a truncated Chat stream', async () => {
    const baseUrl = await upstream((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(sse({ content: 'unfinished' }));
    });
    const response = await post(await proxy(baseUrl), { input: 'hello', stream: true });
    const result = events(await response.text());
    expect(result.at(-1)).toMatchObject({ type: 'response.failed', response: { status: 'failed', error: { code: 'invalid_chat_response' } } });
    expect(result.some((event) => event.type === 'response.completed')).toBe(false);
  });

  it('converts a provider SSE error into a sanitized Responses failure', async () => {
    const baseUrl = await upstream((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ error: { message: apiKey } })}\n\n`);
    });
    const response = await post(await proxy(baseUrl), { input: 'hello', stream: true });
    const text = await response.text();
    expect(text).not.toContain(apiKey);
    expect(events(text).at(-1)).toMatchObject({ type: 'response.failed', response: { status: 'failed' } });
  });

  it('aborts the provider stream when its local client disconnects', async () => {
    let providerClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => { providerClosed = resolve; });
    const baseUrl = await upstream(async (request, response) => {
      await read(request);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(sse({ content: 'working' }));
      response.once('close', () => providerClosed?.());
    });
    const controller = new AbortController();
    const url = await proxy(baseUrl);
    const response = await fetch(`${url}/v1/responses`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ input: 'hello', stream: true }), signal: controller.signal });
    await response.body?.getReader().read();
    controller.abort();
    await Promise.race([closed, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('Provider stream was not cancelled')), 1500))]);
  });

  it('uses an exact per-profile allowlist and independent upstream credentials', async () => {
    const received: string[] = [];
    const baseUrl = await upstream(async (request, response) => {
      received.push(`${request.headers.authorization}:${(await read(request)).model}`);
      reply(response);
    });
    const a = await proxy(baseUrl, { apiKey: 'key-one', model: 'model-a', models: ['model-a'] });
    const b = await proxy(baseUrl, { apiKey: 'key-two', model: 'model-b', models: ['model-b'] });
    expect((await post(a, { input: 'hello', model: 'deepseek-flash' })).status).toBe(400);
    expect((await post(a, { input: 'hello', model: 'model-b' })).status).toBe(400);
    expect((await post(a, { input: 'hello' })).status).toBe(200);
    expect((await post(b, { input: 'hello' })).status).toBe(200);
    expect(received).toEqual(['Bearer key-one:model-a', 'Bearer key-two:model-b']);
  });

  it('keeps /models transparent for Chat Completions connections', async () => {
    const baseUrl = await upstream((request, response) => {
      expect(request.url).toBe('/provider/v1/models');
      expect(request.headers.authorization).toBe(`Bearer ${apiKey}`);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"data":[{"id":"discovered-model"}]}');
    });
    const response = await fetch(`${await proxy(baseUrl)}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
    expect(await response.json()).toEqual({ data: [{ id: 'discovered-model' }] });
  });

  it.each([404, 405, 501])('auto falls back only after an explicitly unsupported Responses route (%i)', async (status) => {
    const routes: string[] = [];
    const baseUrl = await upstream(async (request, response) => {
      routes.push(request.url ?? '');
      const body = await read(request);
      expect(body.model).toBe('custom-fast');
      if (request.url?.endsWith('/responses')) { expect(body.input).toBe('hello'); response.writeHead(status); response.end('unsupported'); }
      else { expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]); reply(response); }
    });
    const response = await post(await proxy(baseUrl, { protocol: 'auto' }), { input: 'hello', model: 'custom-fast' });
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe('completed');
    expect(routes).toEqual(['/provider/v1/responses', '/provider/v1/chat/completions']);
  });

  it.each([400, 401, 403, 429, 500, 502, 503])('auto never retries ambiguous, authentication or rate-limit failures (%i)', async (status) => {
    let calls = 0;
    const baseUrl = await upstream(async (request, response) => { await read(request); calls++; response.writeHead(status); response.end(apiKey); });
    const response = await post(await proxy(baseUrl, { protocol: 'auto' }), { input: 'hello' });
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(apiKey);
    expect(calls).toBe(1);
  });

  it('auto never retries an ambiguous disconnected request', async () => {
    let calls = 0;
    const baseUrl = await upstream(async (request) => { await read(request); calls++; request.socket.destroy(); });
    const response = await post(await proxy(baseUrl, { protocol: 'auto' }), { input: 'hello' });
    expect(response.status).toBe(502);
    expect(calls).toBe(1);
  });

  it('auto retains native Responses bodies and event bytes when supported', async () => {
    const native = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"native-id","status":"completed"}}\n\n';
    const baseUrl = await upstream(async (request, response) => {
      expect(request.url).toBe('/provider/v1/responses');
      expect(await read(request)).toMatchObject({ input: 'hello', tools: [{ type: 'web_search' }] });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(native);
    });
    const response = await post(await proxy(baseUrl, { protocol: 'auto' }), { input: 'hello', tools: [{ type: 'web_search' }], stream: true });
    expect(await response.text()).toBe(native);
  });
});
