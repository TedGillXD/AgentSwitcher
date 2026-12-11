import type { ApiProfileConfig, ProviderPreset } from './types';

export const ALL_API_PROFILE_ID = 'all-api';
export const BUILT_IN_DEEPSEEK_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'ultra', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
/** Codex's five levels, offered when a model has no explicit configuration. */
export const STANDARD_REASONING_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'ultra'];

/** Quick choices for the per-model context window, in tokens. */
export const CONTEXT_WINDOW_PRESETS: readonly { label: string; tokens: number }[] = [
  { label: '128K', tokens: 131072 },
  { label: '200K', tokens: 200000 },
  { label: '256K', tokens: 262144 },
  { label: '400K', tokens: 400000 },
  { label: '1M', tokens: 1000000 },
];

const DEEPSEEK_REASONING_EFFORTS = ['low', 'high', 'max'] as const;

export const MIN_CONTEXT_WINDOW = 4096;
export const MAX_CONTEXT_WINDOW = 10000000;
export const MIN_AUTO_COMPACT_TOKEN_LIMIT = 1024;
export const EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95;

/** Unknown models retain a conservative fallback until the user supplies their limits. */
export function defaultContextWindow(preset: ProviderPreset, model: string): number {
  return preset === 'deepseek' && BUILT_IN_DEEPSEEK_MODELS.some((id) => id === model) ? 1048576 : 131072;
}

/** Leave room for client overhead instead of allowing compaction beyond the usable window. */
export function maxAutoCompactTokenLimit(contextWindow: number): number {
  return Math.floor(contextWindow * EFFECTIVE_CONTEXT_WINDOW_PERCENT / 100);
}

/** The setting chooses the default; it does not restrict Codex to one model. */
export function availableDeepseekModels(defaultModel: string): string[] {
  return [...new Set([defaultModel, ...BUILT_IN_DEEPSEEK_MODELS])];
}

/**
 * Image and file attachments are allowed by default. The built-in DeepSeek
 * template keeps its published capabilities; any model can be overridden.
 */
export function modelAcceptsImages(profile: Pick<ApiProfileConfig, 'preset' | 'imageInputOverrides'>, model: string): boolean {
  const overrides = profile.imageInputOverrides;
  if (overrides && Object.hasOwn(overrides, model)) return overrides[model]!;
  if (profile.preset === 'deepseek' && BUILT_IN_DEEPSEEK_MODELS.some((id) => id === model)) return model === 'deepseek-flash';
  return true;
}

/**
 * Reasoning levels for a model. Unconfigured models get the standard levels;
 * an explicitly empty list turns reasoning controls off for that model.
 */
export function profileModelReasoning(profile: Pick<ApiProfileConfig, 'preset' | 'reasoningEfforts'>, model: string): {
  efforts: readonly ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
} {
  if (profile.preset === 'deepseek') return { efforts: DEEPSEEK_REASONING_EFFORTS, defaultEffort: 'high' };

  const configuredEfforts = profile.reasoningEfforts;
  const efforts = configuredEfforts && Object.hasOwn(configuredEfforts, model) ? configuredEfforts[model] ?? [] : STANDARD_REASONING_EFFORTS;
  return { efforts, defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] ?? null };
}
