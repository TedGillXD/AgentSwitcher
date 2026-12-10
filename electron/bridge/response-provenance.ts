import { createHmac, timingSafeEqual } from 'node:crypto';
import { markPlaintextCollaborationCall } from './collaboration';
import { BridgeRequestError } from './errors';
import { cleanHy4OutputText, Hy4OutputTail } from './hy4-output';
import { MAX_SSE_FRAME_LENGTH, parseSseFrame, SSE_FRAME_BREAK, SSE_LINE_BREAK } from './sse';
import { responsesEventUsage, responsesUsage, type UsageObserver } from './usage';

const MAX_JSON_BYTES = 64 * 1024 * 1024;
const PROVENANCE_MARKER = 'agent-switcher-v1.';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function signature(value: string, key: Buffer): string {
  return createHmac('sha256', key).update(value).digest('base64url');
}

function wrap(value: string, key: Buffer): string {
  return `${PROVENANCE_MARKER}${signature(value, key)}.${value}`;
}

function unwrap(value: string, key: Buffer): string | undefined {
  if (!value.startsWith(PROVENANCE_MARKER)) return undefined;
  const separator = value.indexOf('.', PROVENANCE_MARKER.length);
  if (separator !== PROVENANCE_MARKER.length + 43) return undefined;
  const ciphertext = value.slice(separator + 1);
  const supplied = Buffer.from(value.slice(PROVENANCE_MARKER.length, separator));
  const expected = Buffer.from(signature(ciphertext, key));
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? ciphertext : undefined;
}

function restoreItem(item: Record<string, unknown>, key?: Buffer): Record<string, unknown> | undefined {
  const { encrypted_content: content, encrypted_function_args: args, ...portable } = item;
  const ciphertext = key && typeof content === 'string' ? unwrap(content, key) : undefined;
  const isCompaction = item.type === 'compaction' || item.type === 'context_compaction';
  if (isCompaction && ciphertext === undefined) return undefined;

  if (item.type === 'reasoning' && content != null && ciphertext === undefined) {
    const visible = (Array.isArray(item.summary) && item.summary.length > 0) || (Array.isArray(item.content) && item.content.length > 0);
    if (!visible) return undefined;
    delete portable.id;
    portable.encrypted_content = null;
  } else if (ciphertext !== undefined || content === null) {
    portable.encrypted_content = ciphertext ?? null;
  }

  if (key && Array.isArray(args)) {
    const restored = args.map((arg: unknown) => typeof arg === 'string' ? unwrap(arg, key) : undefined);
    if (restored.every((arg) => arg !== undefined)) portable.encrypted_function_args = restored;
  }
  return portable;
}

export function prepareRoutedInput(input: Record<string, unknown>, key?: Buffer): Record<string, unknown> {
  const requiresFullHistory = 'Combined API connections require full conversation history. Start a new chat to use this model.';
  if (input.previous_response_id != null || input.conversation != null) {
    throw new BridgeRequestError(400, requiresFullHistory);
  }
  if (!Array.isArray(input.input)) return input;
  const history: unknown[] = [];
  for (const item of input.input as unknown[]) {
    if (object(item) && item.type === 'item_reference') throw new BridgeRequestError(400, requiresFullHistory);
    // Restore authenticated opaque fields for this route and preserve the portable history.
    const restored = object(item) ? restoreItem(item, key) : item;
    if (restored !== undefined) history.push(restored);
  }
  return { ...input, input: history };
}

function cleanText(value: Record<string, unknown>): boolean {
  if (typeof value.text !== 'string') return false;
  const clean = cleanHy4OutputText(value.text);
  if (clean === value.text) return false;
  value.text = clean;
  return true;
}

function adaptItem(item: unknown, key?: Buffer, cleanHy4 = false): boolean {
  if (!object(item)) return false;
  // Codex treats the empty list on collaboration calls as an explicit plaintext delivery marker.
  let changed = markPlaintextCollaborationCall(item);
  if (cleanHy4 && item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
    for (const part of item.content as unknown[]) {
      if (object(part) && part.type === 'output_text' && cleanText(part)) changed = true;
    }
  }
  if (!key) return changed;
  if (typeof item.encrypted_content === 'string' && item.encrypted_content) {
    item.encrypted_content = wrap(item.encrypted_content, key);
    changed = true;
  }
  if (Array.isArray(item.encrypted_function_args) && item.encrypted_function_args.length > 0) {
    item.encrypted_function_args = item.encrypted_function_args.map((arg: unknown) => typeof arg === 'string' ? wrap(arg, key) : arg);
    changed = true;
  }
  return changed;
}

function adaptEnvelope(value: unknown, key?: Buffer, cleanHy4 = false): boolean {
  if (!object(value)) return false;
  const envelope = object(value.response) ? value.response : value;
  let changed = adaptItem(value.item, key, cleanHy4);
  if (Array.isArray(envelope.output)) {
    for (const item of envelope.output as unknown[]) if (adaptItem(item, key, cleanHy4)) changed = true;
  }
  return changed;
}

export async function adaptResponsesJson(body: ReadableStream<Uint8Array>, key?: Buffer, observeUsage?: UsageObserver, cleanHy4 = false): Promise<Buffer | string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_JSON_BYTES) throw new BridgeRequestError(502, 'The provider response is too large.');
      chunks.push(value);
    }
    const raw = Buffer.concat(chunks, bytes);
    let parsed: unknown;
    try { parsed = JSON.parse(raw.toString('utf8')); }
    catch { throw new BridgeRequestError(502, 'The provider returned invalid Responses JSON.'); }
    observeUsage?.(responsesUsage(parsed));
    return adaptEnvelope(parsed, key, cleanHy4) ? JSON.stringify(parsed) : raw;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

interface TextPosition {
  item_id: unknown;
  output_index: unknown;
  content_index: unknown;
}

function textPositionKey(position: TextPosition): string {
  return JSON.stringify([position.item_id ?? position.output_index, position.content_index]);
}

class Hy4ResponsesText {
  private readonly tails = new Map<string, Hy4OutputTail>();
  private addedEvents = 0;

  private finishPart(position: TextPosition, before: Record<string, unknown>[]): void {
    const key = textPositionKey(position);
    const delta = this.tails.get(key)?.finish();
    this.tails.delete(key);
    if (delta) before.push({ type: 'response.output_text.delta', ...position, delta });
  }

  private finishItem(item: unknown, outputIndex: unknown, before: Record<string, unknown>[]): void {
    if (!object(item) || item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) return;
    item.content.forEach((part: unknown, index: number) => {
      if (object(part) && part.type === 'output_text') {
        this.finishPart({ item_id: item.id, output_index: outputIndex, content_index: index }, before);
      }
    });
  }

  adapt(value: Record<string, unknown>, event?: string): { changed: boolean; before: Record<string, unknown>[] } {
    const type = value.type ?? event;
    const position = { item_id: value.item_id, output_index: value.output_index, content_index: value.content_index };
    let changed = false;
    const before: Record<string, unknown>[] = [];
    if (type === 'response.output_text.delta' && typeof value.delta === 'string') {
      const key = textPositionKey(position);
      const tail = this.tails.get(key) ?? new Hy4OutputTail();
      this.tails.set(key, tail);
      const visible = tail.push(value.delta);
      if (visible !== value.delta) {
        value.delta = visible;
        changed = true;
      }
    }
    const outputPart = object(value.part) && value.part.type === 'output_text' ? value.part : undefined;
    if (type === 'response.output_text.done' || (type === 'response.content_part.done' && outputPart)) {
      this.finishPart(position, before);
      changed = cleanText(outputPart ?? value);
    } else if (type === 'response.output_item.done') {
      this.finishItem(value.item, value.output_index, before);
    } else if (type === 'response.completed' && object(value.response) && Array.isArray(value.response.output)) {
      value.response.output.forEach((item: unknown, index: number) => this.finishItem(item, index, before));
    }
    // Flush withheld visible text before the done event and keep sequence numbers ordered.
    const sequence = value.sequence_number;
    for (const delta of before) {
      if (typeof sequence === 'number') delta.sequence_number = sequence + this.addedEvents;
      this.addedEvents++;
    }
    if (typeof sequence === 'number' && this.addedEvents) {
      value.sequence_number = sequence + this.addedEvents;
      changed = true;
    }
    return { changed, before };
  }
}

function adaptFrame(frame: string, key?: Buffer, observeUsage?: UsageObserver, hy4Text?: Hy4ResponsesText): string {
  const parsed = parseSseFrame(frame);
  if (!parsed) return frame;
  const { value, other, dataStart, event } = parsed;
  observeUsage?.(responsesEventUsage(value, event));
  const visible = hy4Text && object(value) ? hy4Text.adapt(value, event) : undefined;
  if (!adaptEnvelope(value, key, hy4Text !== undefined) && !visible?.changed && !visible?.before.length) return frame;
  const newline = SSE_LINE_BREAK.exec(frame)?.[0] ?? '\n';
  other.splice(dataStart, 0, `data: ${JSON.stringify(value)}`);
  const prefix = visible?.before.map(delta => `event: response.output_text.delta${newline}data: ${JSON.stringify(delta)}${newline}${newline}`).join('') ?? '';
  return prefix + other.join(newline);
}

export async function* adaptResponsesStream(body: ReadableStream<Uint8Array>, key?: Buffer, observeUsage?: UsageObserver, cleanHy4 = false): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const hy4Text = cleanHy4 ? new Hy4ResponsesText() : undefined;
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      let separator: RegExpExecArray | null;
      while ((separator = SSE_FRAME_BREAK.exec(pending))) {
        if (separator.index > MAX_SSE_FRAME_LENGTH) throw new BridgeRequestError(502, 'The provider response event is too large.');
        yield adaptFrame(pending.slice(0, separator.index), key, observeUsage, hy4Text) + separator[0];
        pending = pending.slice(separator.index + separator[0].length);
      }
      if (pending.length > MAX_SSE_FRAME_LENGTH) throw new BridgeRequestError(502, 'The provider response event is too large.');
      if (done) break;
    }
    if (pending) yield adaptFrame(pending, key, observeUsage, hy4Text);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
