import { normalizeProviderBaseUrl } from '../../shared/provider-url';
import { AppError } from '../errors';
import { codeBuddyHeaders, ensureSystemMessage } from './codebuddy';
import { parseSseFrame, SSE_FRAME_BREAK, SSE_LINE_BREAK } from './sse';

const MAX_PROBE_BYTES = 256 * 1024;
const MAX_PROBE_FRAME_BYTES = 64 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failed(): never { throw new AppError('CONNECTION_FAILED'); }

/** Verify a short real completion; this gateway does not offer API-key model discovery. */
export async function probeCodeBuddy(base: string, key: string, model: string): Promise<void> {
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let onAbort: (() => void) | undefined;
  const signal = AbortSignal.timeout(10_000);
  try {
    if (!key || key.length > 4096 || /[\r\n\x00]/.test(key) || !model.trim()) failed();
    const messages = ensureSystemMessage([{ role: 'user', content: 'ping' }], model);
    response = await fetch(normalizeProviderBaseUrl(base) + '/chat/completions', {
      method: 'POST',
      headers: { ...codeBuddyHeaders(), Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, stream: true, max_tokens: 16 }),
      redirect: 'error',
      signal,
    });
    if (response.status === 401 || response.status === 403) throw new AppError('API_KEY_REJECTED');
    if (response.status === 400) throw new AppError('MODEL_REQUEST_REJECTED');
    if (!response.ok || !response.body ||
        !/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) failed();

    reader = response.body.getReader();
    const activeReader = reader;
    onAbort = () => { void activeReader.cancel().catch(() => {}); };
    signal.addEventListener('abort', onAbort, { once: true });
    signal.throwIfAborted();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';
    let total = 0;
    let content = false;
    let terminal = false;
    let truncated = false;
    const frame = (raw: string): boolean => {
      if (Buffer.byteLength(raw) > MAX_PROBE_FRAME_BYTES) failed();
      const data = raw.split(SSE_LINE_BREAK).filter(line => line.startsWith('data:') || line === 'data')
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data && !raw.split(SSE_LINE_BREAK).some(line => line.startsWith('data:') || line === 'data')) return false;
      if (data.trim() === '[DONE]') {
        // A 16-token budget can be spent entirely on hidden reasoning and end
        // with `length` and no visible text; that still proves the model answered.
        if (!terminal || (!content && !truncated)) failed();
        return true;
      }
      const parsed = parseSseFrame(raw);
      if (!parsed || parsed.event === 'error' || !object(parsed.value)) failed();
      const value = parsed.value;
      if (value.error != null || value.extError != null ||
          (value.code !== undefined && value.code !== 0 && value.code !== '0') || !Array.isArray(value.choices)) failed();
      if (!value.choices.length) {
        if (!object(value.usage)) failed();
        return false;
      }
      if (value.choices.length !== 1 || terminal) failed();
      const choice: unknown = value.choices[0];
      if (!object(choice) || choice.index !== 0) failed();
      const ends = choice.finish_reason === 'stop' || choice.finish_reason === 'length';
      const delta = object(choice.delta) ? choice.delta : choice.delta == null && ends ? {} : failed();
      for (const field of ['content', 'reasoning_content', 'reasoning']) {
        const text = delta[field];
        if (text !== undefined && text !== null && typeof text !== 'string') failed();
        if (typeof text === 'string' && text.trim()) content = true;
      }
      // Some upstream models send `tool_calls: []` on every chunk; only a real call is unexpected.
      if (delta.tool_calls !== undefined && delta.tool_calls !== null &&
          !(Array.isArray(delta.tool_calls) && delta.tool_calls.length === 0)) failed();
      // Some upstreams send `finish_reason: ""` on intermediate chunks.
      if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== '') {
        if (choice.finish_reason !== 'stop' && choice.finish_reason !== 'length') failed();
        terminal = true;
        truncated = choice.finish_reason === 'length';
      }
      return false;
    };
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) failed();
      total += next.value.byteLength;
      if (total > MAX_PROBE_BYTES) failed();
      pending += decoder.decode(next.value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = SSE_FRAME_BREAK.exec(pending))) {
        const raw = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        if (frame(raw)) return;
      }
      if (Buffer.byteLength(pending) > MAX_PROBE_FRAME_BYTES) failed();
    }
  } catch (error) {
    if (error instanceof AppError && (error.code === 'API_KEY_REJECTED' || error.code === 'MODEL_REQUEST_REJECTED')) throw error;
    throw new AppError('CONNECTION_FAILED');
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } else if (response?.body) await response.body.cancel().catch(() => {});
  }
}
