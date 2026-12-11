import { describe, expect, it } from 'vitest';
import { fromChatResponse, toChatRequest } from '../electron/bridge/chat-completions';
import { codeBuddyHeaders, normalizeCodeBuddyResponseChunk, prepareCodeBuddyRequest } from '../electron/bridge/codebuddy';
import { chatUsage } from '../electron/bridge/usage';

describe('CodeBuddy Chat Completions adapter', () => {
  it('sends Codex ultra reasoning as the gateway max level and leaves other levels unchanged', () => {
    const request = (effort: string) => prepareCodeBuddyRequest(toChatRequest({ input: 'hi', reasoning: { effort } }, 'gpt-6.2-sol', 'gpt-6.2-sol')).body.reasoning_effort;
    expect(request('ultra')).toBe('max');
    expect(request('xhigh')).toBe('xhigh');
    expect(request('low')).toBe('low');
  });

  it('preserves explicit options and sends exact user image parts', () => {
    const image = 'data:image/png;base64,cGljdHVyZQ==';
    const request = toChatRequest({
      instructions: 'Answer briefly.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Look at this.' }] },
        { role: 'user', content: [{ type: 'input_image', image_url: image, detail: 'high' }] },
      ],
      reasoning: { effort: 'high' },
      max_output_tokens: 240,
      top_p: 0.9,
      parallel_tool_calls: false,
      text: { format: { type: 'json_object' } },
      tool_choice: { type: 'function', name: 'lookup' },
      tools: [{ type: 'function', name: 'lookup', description: '  ', strict: false }],
      stream: true,
    }, 'vision-fixture', 'alias');
    const adapted = prepareCodeBuddyRequest(request);
    expect(adapted.body).toEqual({
      model: 'vision-fixture', messages: [
        { role: 'system', content: 'Answer briefly.' },
        { role: 'user', content: [{ type: 'text', text: 'Look at this.' }, { type: 'image_url', image_url: { url: image } }] },
      ],
      reasoning_effort: 'high', max_tokens: 240,
      top_p: 0.9, parallel_tool_calls: false, response_format: { type: 'json_object' },
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      tools: [{ type: 'function', function: { name: 'lookup', description: 'lookup', strict: false, parameters: { type: 'object', properties: {} } } }],
      stream: true, stream_options: { include_usage: true },
    });
    expect(adapted.model).toBe('alias');
    expect(adapted.tools).toBe(request.tools);
    expect(request.body.messages).toHaveLength(3);
    expect(JSON.stringify(request.body)).toContain('"detail":"high"');
    const nonStreaming = prepareCodeBuddyRequest(toChatRequest({ input: 'hello', reasoning: { effort: 'high' } }, 'gateway-model'));
    expect(nonStreaming.body).toMatchObject({ stream: false, reasoning_effort: 'high' });
    expect(nonStreaming.body).not.toHaveProperty('reasoning_summary');
  });

  it('replays matched parallel results together in call order and repairs damaged tool history', () => {
    const request = toChatRequest({ input: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Check both sources.' }] },
      { type: 'function_call', name: 'first', call_id: 'a', arguments: '{bad' },
      { type: 'function_call', name: 'second', call_id: 'b', arguments: '{"page":2}' },
      { type: 'function_call', name: 'interrupted', call_id: 'missing', arguments: '{}' },
      { type: 'function_call_output', call_id: 'b', output: 'Fetched b.' },
      { type: 'function_call_output', call_id: 'orphan', output: 'Older result.' },
      { role: 'user', content: 'Status from a subagent.' },
      { type: 'function_call_output', call_id: 'a', output: '' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Finished reading.' }] },
    ] }, 'tool-fixture');
    const adapted = prepareCodeBuddyRequest(request);
    expect(adapted.body.messages).toEqual([
      { role: 'assistant', content: '', reasoning_content: 'Check both sources.', tool_calls: [
        { id: 'a', type: 'function', function: { name: 'first', arguments: '{"_malformed_arguments":"{bad"}' } },
        { id: 'b', type: 'function', function: { name: 'second', arguments: '{"page":2}' } },
      ] },
      { role: 'tool', tool_call_id: 'a', content: '(no output)' },
      { role: 'tool', tool_call_id: 'b', content: 'Fetched b.' },
      { role: 'user', content: [
        { type: 'text', text: '[Tool result orphan]\nOlder result.' },
        { type: 'text', text: 'Status from a subagent.' },
      ] },
      { role: 'assistant', content: 'Finished reading.' },
    ]);
    expect(JSON.stringify(request.body)).toContain('"interrupted"');
  });

  it('preserves Gemini tool history as plain text and keeps current tool declarations', () => {
    const request = toChatRequest({
      input: [
        { type: 'function_call', name: 'lookup', call_id: 'keep-id', arguments: '{"page":2}' },
        { type: 'function_call_output', call_id: 'keep-id', output: 'Found page two.' },
      ],
      tools: [{ type: 'function', name: 'lookup', description: 'Look up a page.' }],
    }, 'gemini-fixture');
    const adapted = prepareCodeBuddyRequest(request);
    expect(adapted.body.messages).toEqual([
      { role: 'assistant', content: '[Previous tool call]\n{"id":"keep-id","type":"function","function":{"name":"lookup","arguments":"{\\"page\\":2}"}}' },
      { role: 'user', content: '[Tool result keep-id]\nFound page two.' },
    ]);
    expect(adapted.body.tools).toMatchObject([{ function: { name: 'lookup', description: 'Look up a page.' } }]);
  });

  it('uses gateway headers with AgentSwitcher identity and an optional opaque cache partition', () => {
    expect(codeBuddyHeaders('opaque-123')).toMatchObject({
      'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': 'AgentSwitcher',
      'x-codebuddy-request': '1', 'x-agent-intent': 'craft', 'x-agent-purpose': 'conversation',
      'x-private-data': 'false', 'x-ide-name': 'AgentSwitcher', 'x-conversation-id': 'opaque-123',
    });
    expect(codeBuddyHeaders('unsafe\r\nheader')).not.toHaveProperty('x-conversation-id');
    expect(codeBuddyHeaders()).not.toHaveProperty('authorization');
  });

  it('normalizes mixed usage aliases and ignores empty samples without changing tool output', () => {
    const upstream = {
      choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"page":2}' } },
      ] } }],
      usage: {
        prompt_tokens: 0, inputTokens: 20, completion_tokens: 0, outputTokens: 5,
        cache_read_input_tokens: 0, inputTokensDetails: [{ cached_tokens: 3 }, { cached_tokens: 4 }],
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 2 },
      },
    };
    const normalized = normalizeCodeBuddyResponseChunk(upstream);
    expect(chatUsage(normalized)).toEqual({ inputTokens: 20, outputTokens: 5, cachedInputTokens: 7 });
    const request = toChatRequest({ input: 'find page two', tools: [{ type: 'function', name: 'lookup' }] }, 'gemini-fixture');
    expect(fromChatResponse(normalized, request)).toMatchObject({
      output: [{ type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"page":2}' }],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 2 } },
    });
    expect(upstream.usage.prompt_tokens).toBe(0);
    expect(normalizeCodeBuddyResponseChunk({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } })).toEqual({ choices: [] });
    expect(normalizeCodeBuddyResponseChunk({ choices: [{ finish_reason: 'stop', delta: null }] })).toEqual({ choices: [{ finish_reason: 'stop', delta: {} }] });
    // Claude chunks: empty finish reason and empty tool call list on every intermediate frame.
    expect(normalizeCodeBuddyResponseChunk({ choices: [{ index: 0, finish_reason: '', delta: { content: 'Pong', tool_calls: [], function_call: null } }] }))
      .toEqual({ choices: [{ index: 0, finish_reason: null, delta: { content: 'Pong', function_call: null } }] });
  });

  it('distinguishes unknown cache usage from an explicitly reported zero', () => {
    const counts = { inputTokens: 20, outputTokens: 5, inputTokensDetails: [{ other: 0 }] };
    const unknown = normalizeCodeBuddyResponseChunk({ choices: [], usage: counts });
    expect(chatUsage(unknown)).toEqual({ inputTokens: 20, outputTokens: 5, cachedInputTokens: null });
    expect(unknown).not.toHaveProperty('usage.prompt_tokens_details');
    const zero = normalizeCodeBuddyResponseChunk({ choices: [], usage: { ...counts, cache_read_input_tokens: 0 } });
    expect(chatUsage(zero)).toEqual({ inputTokens: 20, outputTokens: 5, cachedInputTokens: 0 });
    const hitsAndMisses = normalizeCodeBuddyResponseChunk({ choices: [], usage: { prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 13, outputTokens: 5 } });
    expect(chatUsage(hitsAndMisses)).toEqual({ inputTokens: 20, outputTokens: 5, cachedInputTokens: 7 });
  });

  it('rejects gateway error envelopes with a sanitized 502 even if choices are present', () => {
    const safeError = { status: 502, message: 'CodeBuddy returned an error while generating a response.' };
    expect(() => normalizeCodeBuddyResponseChunk({ choices: [], code: 11133, msg: 'PRIVATE gateway request data' }))
      .toThrow(expect.objectContaining(safeError));
    expect(() => normalizeCodeBuddyResponseChunk({ choices: [{ finish_reason: 'stop', delta: {} }], code: 0, extError: { message: 'PRIVATE tool argument' } }))
      .toThrow(expect.objectContaining(safeError));
    expect(normalizeCodeBuddyResponseChunk({ code: '0', choices: [] })).toEqual({ code: '0', choices: [] });
  });
});
