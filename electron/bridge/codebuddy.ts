import type { ChatRequest } from './chat-completions';
import { BridgeRequestError } from './errors';

type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function records(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(object) : [];
}

export function codeBuddyHeaders(conversationId?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': 'AgentSwitcher',
    'x-codebuddy-request': '1',
    'x-agent-intent': 'craft',
    'x-agent-purpose': 'conversation',
    'x-private-data': 'false',
    'x-ide-type': 'CLI',
    'x-ide-name': 'AgentSwitcher',
    ...(conversationId && /^[a-zA-Z0-9_.:-]{1,128}$/.test(conversationId) ? { 'x-conversation-id': conversationId } : {}),
  };
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  return records(value).map(part => typeof part.text === 'string' ? part.text : '').join('');
}

function userParts(value: unknown): JsonObject[] {
  if (typeof value === 'string') return value ? [{ type: 'text', text: value }] : [];
  return records(value).map(part => part.type === 'image_url' && object(part.image_url)
    ? { type: 'image_url', image_url: { url: part.image_url.url } }
    : part);
}

function userContent(parts: JsonObject[]): string | JsonObject[] {
  if (!parts.length) return '';
  const first = parts[0];
  return parts.length === 1 && first?.type === 'text' && typeof first.text === 'string' ? first.text : parts;
}

function safeArguments(value: unknown): string {
  if (typeof value !== 'string') return '{}';
  if (!value) return '';
  try { if (JSON.parse(value) !== null) return value; } catch { /* Replay the malformed value inside valid JSON. */ }
  return JSON.stringify({ _malformed_arguments: value });
}

function orphanResult(message: JsonObject): JsonObject {
  const id = typeof message.tool_call_id === 'string' && message.tool_call_id ? message.tool_call_id : 'unknown';
  return { role: 'user', content: `[Tool result ${id}]\n${textContent(message.content) || '(no output)'}` };
}

function geminiAssistantContent(content: string, calls: Map<string, JsonObject>): string {
  const replay = [...calls.values()].map(call => `[Previous tool call]\n${JSON.stringify(call)}`);
  return [content, ...replay].filter(Boolean).join('\n\n');
}

function appendMessage(messages: JsonObject[], message: JsonObject): void {
  const previous = messages.at(-1);
  if (previous?.role === 'user' && message.role === 'user') {
    messages[messages.length - 1] = { role: 'user', content: userContent([...userParts(previous.content), ...userParts(message.content)]) };
  } else messages.push(message);
}

/** The gateway accepts completed tool groups followed by their results in call order. */
function prepareMessages(history: unknown, model: string): JsonObject[] {
  const messages = records(history);
  const result: JsonObject[] = [];
  const replayToolCalls = !model.startsWith('gemini-');
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'user') {
      appendMessage(result, { role: 'user', content: userContent(userParts(message.content)) });
      continue;
    }
    if (message.role === 'tool') {
      appendMessage(result, orphanResult(message));
      continue;
    }
    const content = textContent(message.content);
    if (message.role !== 'assistant') {
      result.push({ role: message.role, content });
      continue;
    }

    const calls = new Map<string, JsonObject>();
    for (const call of records(message.tool_calls)) {
      if (typeof call.id === 'string' && call.id && !calls.has(call.id) && object(call.function)) {
        calls.set(call.id, {
          id: call.id,
          type: 'function',
          function: { name: call.function.name, arguments: safeArguments(call.function.arguments) },
        });
      }
    }
    if (!replayToolCalls) {
      const replay = geminiAssistantContent(content, calls);
      if (replay) result.push({ role: 'assistant', content: replay });
      continue;
    }
    const replies = new Map<string, JsonObject>();
    const deferred: JsonObject[] = [];
    while (replies.size < calls.size && index + 1 < messages.length) {
      const following = messages[index + 1]!;
      if (following.role === 'assistant') break;
      index += 1;
      const id = following.tool_call_id;
      if (following.role === 'tool' && typeof id === 'string' && calls.has(id) && !replies.has(id)) {
        replies.set(id, { role: 'tool', tool_call_id: id, content: textContent(following.content) || '(no output)' });
      } else if (following.role === 'tool') deferred.push(orphanResult(following));
      else deferred.push(following.role === 'user'
        ? { role: 'user', content: userContent(userParts(following.content)) }
        : { role: following.role, content: textContent(following.content) });
    }
    const matched = [...calls].filter(([id]) => replies.has(id));
    if (matched.length) {
      result.push({
        role: 'assistant', content, tool_calls: matched.map(([, call]) => call),
        ...(typeof message.reasoning_content === 'string' && message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
      });
      for (const [id] of matched) result.push(replies.get(id)!);
    } else if (content) result.push({ role: 'assistant', content });
    for (const following of deferred) appendMessage(result, following);
  }
  return result;
}

/** Neutral system prompt for gateway models that reject a conversation without one. */
export const CODEBUDDY_DEFAULT_SYSTEM = 'You are a helpful assistant.';

/**
 * The gateway answers Claude requests that contain no system message with
 * HTTP 400 `invalid_parameter_value`; the same request with any system
 * message succeeds. Other vendors accept either shape.
 */
export function ensureSystemMessage(messages: JsonObject[], model: string): JsonObject[] {
  if (!model.startsWith('claude-') || messages.some((message) => message.role === 'system')) return messages;
  return [{ role: 'system', content: CODEBUDDY_DEFAULT_SYSTEM }, ...messages];
}

/**
 * Project the generic bridge request onto the CodeBuddy Chat Completions contract.
 * Codex's `ultra` level has no gateway equivalent (HTTP 400); the gateway's
 * deepest level is `max`, so `ultra` is sent as `max`.
 */
export function prepareCodeBuddyRequest(chat: ChatRequest): ChatRequest {
  const source = chat.body;
  const model = String(source.model);
  const tools = records(source.tools).flatMap(tool => {
    if (!object(tool.function) || typeof tool.function.name !== 'string') return [];
    const { name, description } = tool.function;
    return [{ ...tool, function: { ...tool.function, description: typeof description === 'string' && description.trim() ? description : name } }];
  });
  const body: JsonObject = {
    ...source,
    messages: ensureSystemMessage(prepareMessages(source.messages, model), model),
    ...(tools.length ? { tools } : {}),
    ...(source.reasoning_effort === 'ultra' ? { reasoning_effort: 'max' } : {}),
  };
  return { ...chat, body };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function preferredTokenCount(...values: unknown[]): number | undefined {
  let reported: number | undefined;
  for (const value of values) {
    const count = tokenCount(value);
    if (count) return count;
    reported ??= count;
  }
  return reported;
}

function gatewayCacheCount(value: unknown): number | undefined {
  if (object(value)) return tokenCount(value.cached_tokens);
  let total: number | undefined;
  for (const detail of records(value)) {
    const count = tokenCount(detail.cached_tokens);
    if (count !== undefined) total = (total ?? 0) + count;
  }
  return tokenCount(total);
}

/** CodeBuddy mixes native token aliases with zero-filled OpenAI fields. */
export function normalizeCodeBuddyResponseChunk(value: unknown): unknown {
  if (!object(value)) return value;
  if (value.extError || (value.code !== undefined && value.code !== null && value.code !== 0 && value.code !== '0')) {
    throw new BridgeRequestError(502, 'CodeBuddy returned an error while generating a response.');
  }
  const source = value.usage;
  const result: JsonObject = { ...value };
  if (Array.isArray(result.choices)) result.choices = result.choices.map((choice: unknown) => {
    if (!object(choice)) return choice;
    // Intermediate chunks may carry `finish_reason: ""` and `tool_calls: []`.
    let next: JsonObject = choice.finish_reason === '' ? { ...choice, finish_reason: null } : choice;
    if (object(next.delta) && Array.isArray(next.delta.tool_calls) && next.delta.tool_calls.length === 0) {
      const { tool_calls: _empty, ...delta } = next.delta;
      next = { ...next, delta };
    }
    if (!object(next.message) && typeof next.finish_reason === 'string' && (next.delta === null || next.delta === undefined)) {
      return { ...next, delta: {} };
    }
    return next;
  });
  if (!object(source)) return result;

  const inputDetails = object(source.prompt_tokens_details) ? source.prompt_tokens_details : {};
  const hits = tokenCount(source.prompt_cache_hit_tokens);
  const misses = tokenCount(source.prompt_cache_miss_tokens);
  const input = preferredTokenCount(source.prompt_tokens, source.inputTokens, hits !== undefined && misses !== undefined ? hits + misses : undefined);
  const output = preferredTokenCount(source.completion_tokens, source.outputTokens);
  const total = preferredTokenCount(source.total_tokens, source.totalTokens, input !== undefined && output !== undefined ? input + output : undefined);
  const cacheAliases = [source.cache_read_input_tokens, source.cacheReadInputTokens, gatewayCacheCount(source.inputTokensDetails),
    inputDetails.cached_tokens, hits, source.cached_tokens];
  const cached = preferredTokenCount(...cacheAliases.map(tokenCount).filter(count => count !== undefined && (input === undefined || count <= input)));
  if (!(input || output || total || cached)) delete result.usage;
  else result.usage = {
    ...source,
    ...(input !== undefined ? { prompt_tokens: input } : {}),
    ...(output !== undefined ? { completion_tokens: output } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
    ...(cached !== undefined ? { prompt_tokens_details: { ...inputDetails, cached_tokens: cached } } : {}),
  };
  if (result.choices === undefined) result.choices = [];
  return result;
}
