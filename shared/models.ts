import type { ApiProfileConfig, ProviderPreset } from './types';

export const ALL_API_PROFILE_ID = 'all-api';
export const BUILT_IN_DEEPSEEK_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'ultra', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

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

export function modelAcceptsImages(profile: Pick<ApiProfileConfig, 'preset' | 'imageInputOverrides'>, model: string): boolean {
  const overrides = profile.imageInputOverrides;
  if (overrides && Object.hasOwn(overrides, model)) return overrides[model]!;
  return profile.preset === 'deepseek' && model === 'deepseek-flash';
}

export function profileModelReasoning(profile: ApiProfileConfig, model: string): {
  efforts: readonly ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
} {
  if (profile.preset === 'deepseek') return { efforts: DEEPSEEK_REASONING_EFFORTS, defaultEffort: 'high' };

  const configuredEfforts = profile.reasoningEfforts;
  const efforts = configuredEfforts && Object.hasOwn(configuredEfforts, model) ? configuredEfforts[model] ?? [] : [];
  return { efforts, defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] ?? null };
}
