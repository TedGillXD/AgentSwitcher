import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeCodeBuddy } from '../electron/bridge/codebuddy-probe';
import { codeBuddyHeaders } from '../electron/bridge/codebuddy';
import { AppError } from '../electron/errors';

const base = 'https://gateway.example/v2';
const key = 'sk-private-probe-fixture';
const chunk = (delta: unknown, finish: unknown = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const completed = (delta: unknown = { content: 'pong' }, finish = 'stop') => chunk(delta) + chunk({}, finish) + 'data: [DONE]\n\n';

function sse(text: string, split = false): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    if (split) for (let offset = 0; offset < bytes.length; offset += 3) controller.enqueue(bytes.slice(offset, offset + 3));
    else controller.enqueue(bytes);
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function mockResponse(response: Response) { return vi.spyOn(globalThis, 'fetch').mockResolvedValue(response); }

async function rejectsSafely(result: Promise<void>, code = 'CONNECTION_FAILED') {
  const error = await result.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(AppError);
  expect(error).toMatchObject({ code, message: code });
  expect(String(error)).not.toContain(key);
  expect(String(error)).not.toContain('provider-private-detail');
}

afterEach(() => { vi.restoreAllMocks(); });

describe('CodeBuddy connection probe', () => {
  it('verifies a short completion with the gateway headers, timeout, and no redirect or retry', async () => {
    const fetcher = mockResponse(sse(completed()));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await expect(probeCodeBuddy(base + '/', key, 'gateway-model')).resolves.toBeUndefined();
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(base + '/chat/completions', expect.objectContaining({
      method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
      headers: { ...codeBuddyHeaders(), Authorization: `Bearer ${key}` },
    }));
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]!.body));
    expect(body).toEqual({ model: 'gateway-model', messages: [{ role: 'user', content: 'ping' }], stream: true, max_tokens: 16 });
  });

  it.each([
    completed({ content: '你好' }).replaceAll('\n', '\r\n'),
    ': heartbeat\n\n' + completed({ reasoning_content: 'thinking' }),
    completed({ reasoning: 'thinking' }, 'length'),
    chunk({ role: 'assistant' }) + chunk({ content: 'pong' }, 'stop') + 'data: {"choices":[],"usage":{"total_tokens":2}}\n\ndata: [DONE]\n\n',
    chunk({ content: 'pong' }) + chunk(null, 'stop') + 'data: [DONE]\n\n',
    chunk({ content: 'pong' }) + 'data: {"choices":[{"index":0,"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
  ])('accepts standard chunk boundaries, reasoning, terminal length, and usage', async text => {
    mockResponse(sse(text, true));
    await expect(probeCodeBuddy(base, key, 'fixture-model')).resolves.toBeUndefined();
  });

  it.each([401, 403])('reports rejected credentials for HTTP %s without provider details', async status => {
    const response = new Response(`provider-private-detail ${key}`, { status });
    const fetcher = mockResponse(response);
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'), 'API_KEY_REJECTED');
    expect(response.bodyUsed).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([302, 429, 500])('does not retry HTTP %s', async status => {
    const fetcher = mockResponse(new Response(`provider-private-detail ${key}`, { status }));
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reports a rejected model request (HTTP 400) separately, without retrying or leaking the body', async () => {
    const fetcher = mockResponse(new Response(`provider-private-detail ${key}`, { status: 400 }));
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'), 'MODEL_REQUEST_REJECTED');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('prepends a system message only for Claude models', async () => {
    const fetcher = mockResponse(sse(completed()));
    await probeCodeBuddy(base, key, 'claude-sonnet-5.5');
    mockResponse(sse(completed()));
    await probeCodeBuddy(base, key, 'gpt-6.2-sol');
    const roles = (call: number) => JSON.parse(String(fetcher.mock.calls[call]![1]!.body)).messages.map((m: { role: string }) => m.role);
    expect(roles(0)).toEqual(['system', 'user']);
    expect(roles(1)).toEqual(['user']);
  });

  it('accepts chunks that carry an empty tool_calls array', async () => {
    mockResponse(sse(chunk({ content: 'Pong', tool_calls: [], function_call: null }) + chunk({ content: '', tool_calls: [] }, 'stop') + 'data: [DONE]\n\n'));
    await expect(probeCodeBuddy(base, key, 'claude-sonnet-5.5')).resolves.toBeUndefined();
  });

  it('accepts a reply whose 16-token budget was spent on hidden reasoning', async () => {
    mockResponse(sse(chunk({}, 'length') + 'data: [DONE]\n\n'));
    await expect(probeCodeBuddy(base, key, 'gateway-model')).resolves.toBeUndefined();
  });

  it('sanitizes transport failures', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`provider-private-detail ${key}`));
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
  });

  it.each([
    '', 'data: [DONE]\n\n', chunk({ content: 'pong' }), chunk({ content: 'pong' }, 'stop'),
    chunk({}, 'stop') + 'data: [DONE]\n\n', completed({ content: '  ' }), completed({ content: 42 }),
    'data: invalid-json\n\n', 'data: null\n\n', 'data: {"choices":[]}\n\n',
    completed({ content: 'pong' }, 'tool_calls'), completed({ content: 'pong' }, 'content_filter'),
    chunk({ content: 'pong', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'x', arguments: '{}' } }] }, 'stop') + 'data: [DONE]\n\n',
    chunk({ content: 'pong' }, 'stop') + chunk({ content: 'extra' }) + 'data: [DONE]\n\n',
    'data: {"choices":[{"index":1,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    'data: {"choices":[{"index":0,"delta":null,"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    chunk(null) + completed(),
    'data: {"error":{"message":"provider-private-detail"}}\n\n',
    'data: {"code":11133,"msg":"provider-private-detail"}\n\n',
    'data: {"code":0,"extError":{"message":"provider-private-detail"}}\n\n',
    'event: error\ndata: {"choices":[]}\n\n',
    chunk({ content: 'pong' }, 'stop') + 'data: {"error":{"message":"provider-private-detail"}}\n\ndata: [DONE]\n\n',
  ])('rejects malformed, incomplete, empty, and business-error streams', async text => {
    mockResponse(sse(text));
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
  });

  it('rejects non-SSE success bodies and invalid UTF-8', async () => {
    mockResponse(Response.json({ error: { message: 'provider-private-detail' } }));
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array([255, 254]), { headers: { 'Content-Type': 'text/event-stream' } }));
    await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
  });

  it.each(['data: ' + 'x'.repeat(65 * 1024), completed({ content: 'x'.repeat(65 * 1024) }), ': heartbeat\n\n'.repeat(25_000)])(
    'bounds individual frames and total stream bytes', async text => {
      const response = sse(text);
      mockResponse(response);
      await rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
      expect(response.bodyUsed).toBe(true);
    },
  );

  it('cancels a stalled response when the timeout aborts', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    let reading: (() => void) | undefined;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const cancel = vi.fn();
    mockResponse(new Response(new ReadableStream<Uint8Array>({ pull() { reading?.(); }, cancel }), { headers: { 'Content-Type': 'text/event-stream' } }));
    const result = probeCodeBuddy(base, key, 'fixture-model');
    const check = rejectsSafely(result);
    await started;
    controller.abort(new Error(`provider-private-detail ${key}`));
    await check;
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('sanitizes aborts while waiting for response headers', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error(`provider-private-detail ${key}`)), { once: true });
    }));
    const check = rejectsSafely(probeCodeBuddy(base, key, 'fixture-model'));
    controller.abort();
    await check;
  });

  it.each([base + '?key=private', 'https://user:secret@gateway.example/v2', base + '#private'])('refuses unsafe endpoint URLs before fetching', async url => {
    const fetcher = vi.spyOn(globalThis, 'fetch');
    await rejectsSafely(probeCodeBuddy(url, key, 'fixture-model'));
    expect(fetcher).not.toHaveBeenCalled();
  });
});
