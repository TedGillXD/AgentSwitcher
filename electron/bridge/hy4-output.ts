export const HY4_EMPTY_OUTPUT_NOTICE = 'The provider returned tool-format text instead of a readable reply. Check the result of any tool actions before retrying.';

const hy4ModelNames = new Set(['hy4', 'hy4-flash', 'hy4-preview', 'hy4-fp8', 'hy4-preview-fp8']);
const tagStart = '</arg_value:';
const browserStart = '::browser-complete{title="';
const tailLength = 512;
const closingTags = /<\/arg_value:([a-fA-F0-9]{8})>[ \t\r\n]*<\/tool_call:\1>[ \t\r\n]*<\/tool_calls:\1>[ \t\r\n]*$/;
const browserDirective = /(^|\n)[ \t]*::browser-complete\{title="(?:[^"\\\r\n]|\\["\\]){1,160}"\}[ \t\r\n]*$/;

export function usesHy4ToolMarkup(upstreamModel: string): boolean {
  return hy4ModelNames.has(upstreamModel.toLowerCase().split('/').at(-1) ?? '');
}

function candidateStart(text: string, marker: string): number {
  const start = text.lastIndexOf(marker);
  if (start !== -1) return start;
  for (let length = Math.min(marker.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(marker.slice(0, length))) return text.length - length;
  }
  return text.length;
}

function beforeSplitSurrogate(text: string, index: number): number {
  const previous = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  // Keep a surrogate pair together even if a provider divides it across deltas.
  return previous >= 0xd800 && previous <= 0xdbff &&
    (index === text.length || next >= 0xdc00 && next <= 0xdfff) ? index - 1 : index;
}

/** Track Markdown fences without retaining the already rendered reply. */
class FenceState {
  private fence = '';
  private prefix = '';
  private moreText = false;

  private marker(): RegExpExecArray | null {
    return /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(this.prefix.trimEnd());
  }

  private finishLine(): void {
    const marker = this.marker();
    if (marker) {
      const delimiter = marker[1]!;
      if (!this.fence) this.fence = delimiter;
      else if (this.fence[0] === delimiter[0] && delimiter.length >= this.fence.length && !marker[2]?.trim() && !this.moreText) this.fence = '';
    }
    this.prefix = '';
    this.moreText = false;
  }

  push(text: string): void {
    for (const [index, part] of text.split('\n').entries()) {
      if (index) this.finishLine();
      const available = tailLength - this.prefix.length;
      this.prefix += part.slice(0, available);
      this.moreText ||= /\S/.test(part.slice(available));
    }
  }

  get inFence(): boolean { return Boolean(this.fence || this.marker()); }
  get atLineStart(): boolean { return !this.prefix.trim() && !this.moreText; }
}

/** Withhold only the bounded suffix that could be leaked Hy4 tool-format output. */
export class Hy4OutputTail {
  private pending = '';
  private readonly fence = new FenceState();
  private hasVisibleText = false;

  push(delta: string): string {
    const next = this.pending + delta;
    const tailStart = beforeSplitSurrogate(next, Math.max(0, next.length - tailLength));
    const tail = next.slice(tailStart);
    let split = Math.min(candidateStart(tail, tagStart), candidateStart(tail, browserStart));
    // Hold spacing around the candidate so it is removed only if the tag sequence is confirmed.
    while (split && /[ \t\r\n]/.test(tail[split - 1]!)) split--;
    const end = beforeSplitSurrogate(next, tailStart + split);
    const ready = next.slice(0, end);
    this.pending = next.slice(end);
    this.hasVisibleText ||= /\S/.test(ready);
    this.fence.push(ready);
    return ready;
  }

  finish(): string {
    const pending = this.pending;
    this.pending = '';
    const tag = closingTags.exec(pending);
    if (!tag) return pending;

    const beforeTag = pending.slice(0, tag.index);
    const directive = browserDirective.exec(beforeTag);
    const beforeLeak = directive && (directive[1] || directive.index > 0 || this.fence.atLineStart)
      ? beforeTag.slice(0, directive.index + (directive[1]?.length ?? 0))
      : beforeTag;
    this.fence.push(beforeLeak);
    if (this.fence.inFence) return pending;
    const readableTail = beforeLeak.trimEnd();
    return this.hasVisibleText || /\S/.test(readableTail) ? readableTail : HY4_EMPTY_OUTPUT_NOTICE;
  }
}

export function cleanHy4OutputText(text: string): string {
  const tail = new Hy4OutputTail();
  return tail.push(text) + tail.finish();
}
