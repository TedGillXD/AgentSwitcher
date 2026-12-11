import { describe, expect, it } from 'vitest';
import { codexApiProfile, codexModelCatalog, modelCatalog, profileModelCatalog } from '../electron/catalog';
import { ALL_API_PROFILE_ID, modelAcceptsImages } from '../shared/models';

interface CatalogModel {
  slug: string;
  display_name: string;
  priority: number;
  visibility: string;
  supported_in_api: boolean;
  input_modalities: string[];
  supports_image_detail_original: boolean;
  context_window: number;
  max_context_window: number;
}

function catalog(defaultModel: string): CatalogModel[] {
  return (JSON.parse(modelCatalog(defaultModel)) as { models: CatalogModel[] }).models;
}

describe('DeepSeek model catalog', () => {
  it.each(['deepseek-flash', 'deepseek-v4-pro'])(
    'exposes Flash and Pro together when the configured default is %s', (defaultModel) => {
      const models = catalog(defaultModel);
      expect(models.map((model) => model.slug).sort()).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
      expect(models[0]).toMatchObject({ slug: defaultModel, priority: 1 });
      expect(models.every((model) => model.visibility === 'list' && model.supported_in_api)).toBe(true);
    },
  );

  it('keeps a custom default alongside both built-in models without duplicates', () => {
    const models = catalog('custom-deepseek-model');
    expect(models.map((model) => model.slug)).toEqual(['custom-deepseek-model', 'deepseek-flash', 'deepseek-v4-pro']);
    expect(new Set(models.map((model) => model.slug)).size).toBe(models.length);
    expect(models[0]).toMatchObject({ priority: 1, display_name: 'custom-deepseek-model' });
  });

  it('preserves separate image capabilities for Flash and Pro', () => {
    const models = catalog('deepseek-v4-pro');
    expect(models.find((model) => model.slug === 'deepseek-flash')).toMatchObject({
      display_name: 'DeepSeek-Flash', input_modalities: ['text', 'image'], supports_image_detail_original: true,
    });
    expect(models.find((model) => model.slug === 'deepseek-v4-pro')).toMatchObject({
      display_name: 'DeepSeek-V4-Pro', input_modalities: ['text'], supports_image_detail_original: false,
    });
  });

  it('preserves built-in context windows and uses the conservative custom-model fallback', () => {
    const models = catalog('custom-deepseek-model');
    const custom = models.find((model) => model.slug === 'custom-deepseek-model');
    const builtIns = models.filter((model) => model.slug !== 'custom-deepseek-model');
    expect(custom).toMatchObject({ context_window: 131072, max_context_window: 131072 });
    expect(builtIns).toHaveLength(2);
    expect(builtIns.every((model) => model.context_window === 1048576 && model.max_context_window === 1048576)).toBe(true);
  });
});

describe('generic API profile model catalog', () => {
  it('preserves manually configured capabilities for a CodeBuddy gateway in an aggregate catalog', () => {
    const profile = {
      id: 'gateway', name: 'Gateway', preset: 'custom' as const,
      baseUrl: 'https://gateway.example/v2', protocol: 'codebuddy' as const,
      modelIds: ['manual-model'], defaultModel: 'manual-model',
      imageInputOverrides: { 'manual-model': true }, reasoningEfforts: { 'manual-model': ['medium', 'high'] as ('medium' | 'high')[] },
      modelContextSettings: { 'manual-model': { contextWindow: 300000, autoCompactTokenLimit: 250000 } },
    };
    const member = codexApiProfile(profile);
    const result = JSON.parse(codexModelCatalog({ id: ALL_API_PROFILE_ID, name: 'All APIs', models: [
      ...member.models.map((model) => ({ ...model, slug: `gateway/${model.slug}` })),
      ...codexApiProfile({ ...profile, id: 'other', imageInputOverrides: undefined, reasoningEfforts: undefined, modelContextSettings: undefined })
        .models.map((model) => ({ ...model, slug: `other/${model.slug}` })),
    ] })).models;
    expect(result).toMatchObject([
      { slug: 'gateway/manual-model', input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }], context_window: 300000, auto_compact_token_limit: 250000 },
      // Unconfigured models default to images on and the standard reasoning levels.
      { slug: 'other/manual-model', input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'ultra' }], context_window: 131072, auto_compact_token_limit: null },
    ]);
  });

  it('turns reasoning controls off for a model with an explicitly empty level list', () => {
    const models = JSON.parse(profileModelCatalog({
      id: 'custom', name: 'Custom', preset: 'custom', baseUrl: 'https://custom.example/v1', protocol: 'auto',
      modelIds: ['plain'], defaultModel: 'plain', reasoningEfforts: { plain: [] },
    })).models;
    expect(models[0]).toMatchObject({ default_reasoning_level: null, supported_reasoning_levels: [] });
  });

  it('publishes explicitly configured image input without claiming original-detail or changing context limits', () => {
    const models = JSON.parse(profileModelCatalog({
      id: 'custom', name: 'Custom', preset: 'custom', baseUrl: 'https://custom.example/v1', protocol: 'auto',
      modelIds: ['vision-model', 'text-model'], defaultModel: 'vision-model',
      imageInputOverrides: { 'vision-model': true, 'text-model': false },
    })).models;
    expect(models).toMatchObject([
      { slug: 'vision-model', input_modalities: ['text', 'image'], supports_image_detail_original: false, context_window: 131072 },
      { slug: 'text-model', input_modalities: ['text'], supports_image_detail_original: false, context_window: 131072 },
    ]);
  });

  it('can disable built-in image input while retaining its independent context window', () => {
    const models = JSON.parse(profileModelCatalog({
      id: 'deepseek', name: 'DeepSeek', preset: 'deepseek', baseUrl: 'https://api.deepseek.com', protocol: 'responses',
      modelIds: ['deepseek-flash', 'deepseek-v4-pro'], defaultModel: 'deepseek-flash',
      imageInputOverrides: { 'deepseek-flash': false, 'deepseek-v4-pro': true },
    })).models;
    expect(models).toMatchObject([
      { slug: 'deepseek-flash', input_modalities: ['text'], supports_image_detail_original: false, context_window: 1048576 },
      { slug: 'deepseek-v4-pro', input_modalities: ['text', 'image'], supports_image_detail_original: false, context_window: 1048576 },
    ]);
  });

  it('ignores inherited image overrides and respects an own constructor model setting', () => {
    // Inherited properties never count as an override; the default (on) applies.
    expect(modelAcceptsImages({ preset: 'custom', imageInputOverrides: Object.create({ constructor: false }) }, 'constructor')).toBe(true);
    expect(modelAcceptsImages({ preset: 'custom', imageInputOverrides: { constructor: false } }, 'constructor')).toBe(false);
    expect(modelAcceptsImages({ preset: 'deepseek', imageInputOverrides: Object.create({ 'deepseek-flash': false }) }, 'deepseek-flash')).toBe(true);
  });

  it('keeps each model context window and compaction threshold scoped to its connection', () => {
    const profile = {
      id: 'custom', name: 'Custom', preset: 'custom' as const, baseUrl: 'https://custom.example/v1', protocol: 'auto' as const,
      modelIds: ['large', 'small', 'automatic'], defaultModel: 'large',
      modelContextSettings: {
        large: { contextWindow: 262144, autoCompactTokenLimit: 220000 },
        small: { autoCompactTokenLimit: 80000 },
      },
    };
    const models = JSON.parse(profileModelCatalog(profile)).models;
    expect(models[0]).toMatchObject({ slug: 'large', context_window: 262144, max_context_window: 262144, auto_compact_token_limit: 220000 });
    expect(models[1]).toMatchObject({ slug: 'small', context_window: 131072, auto_compact_token_limit: 80000 });
    expect(models[2]).toMatchObject({ slug: 'automatic', context_window: 131072, auto_compact_token_limit: null });
    const otherConnection = JSON.parse(profileModelCatalog({ ...profile, id: 'other', modelContextSettings: undefined })).models;
    expect(otherConnection[0]).toMatchObject({ slug: 'large', context_window: 131072, auto_compact_token_limit: null });
  });

  it('includes only the selected profile models with its default first', () => {
    const models = JSON.parse(profileModelCatalog({
      id: 'kimi', name: 'Kimi', preset: 'kimi', baseUrl: 'https://kimi.example/v1', protocol: 'chat_completions',
      modelIds: ['kimi-small', 'kimi-main', 'kimi-small'], defaultModel: 'kimi-main',
    })).models;
    expect(models.map((model: CatalogModel) => model.slug)).toEqual(['kimi-main', 'kimi-small']);
    expect(models[0]).toMatchObject({ priority: 1, context_window: 131072, input_modalities: ['text', 'image'], description: 'Kimi via AgentSwitcher' });
    expect(models.every((model: CatalogModel) => !model.slug.startsWith('deepseek'))).toBe(true);
    expect(models[0].default_reasoning_level).toBe('medium');
    expect(models[0].supported_reasoning_levels.map((level: { effort: string }) => level.effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'ultra']);
    expect(models[0].supports_reasoning_summaries).toBe(false);
  });

  it('does not transfer DeepSeek-specific capabilities solely because another provider reuses a model name', () => {
    const models = JSON.parse(profileModelCatalog({
      id: 'custom', name: 'Custom', preset: 'custom', baseUrl: 'https://custom.example/v1', protocol: 'auto',
      modelIds: ['deepseek-flash'], defaultModel: 'deepseek-flash',
    })).models;
    // Generic defaults apply, not the built-in DeepSeek original-detail flag or 1M window.
    expect(models[0]).toMatchObject({ input_modalities: ['text', 'image'], supports_image_detail_original: false, context_window: 131072 });
  });
});

it('distinguishes matching model and configuration names in the combined catalog', () => {
  const members = ['first', 'second'].map((id) => codexApiProfile({
    id, name: 'Work', preset: 'custom', baseUrl: 'https://custom.example/v1', protocol: 'auto',
    modelIds: ['common-model'], defaultModel: 'common-model',
  }));
  const models = members.flatMap((member) => member.models.map((model) => ({ ...model, slug: `${member.id}/${model.slug}` })));
  const result = JSON.parse(codexModelCatalog({ id: ALL_API_PROFILE_ID, name: 'All APIs', models }));
  expect(result.models).toMatchObject([
    { slug: 'first/common-model', display_name: 'common-model · Work (1)' },
    { slug: 'second/common-model', display_name: 'common-model · Work (2)' },
  ]);
});

it('keeps image and context settings attached to the source profile and upstream ID in a combined catalog', () => {
  const members = ['first', 'second'].map((id, index) => codexApiProfile({
    id, name: id, preset: 'custom', baseUrl: 'https://custom.example/v1', protocol: 'auto',
    modelIds: ['shared-model'], defaultModel: 'shared-model', imageInputOverrides: { 'shared-model': index === 0 },
    modelContextSettings: { 'shared-model': index === 0 ? { contextWindow: 262144, autoCompactTokenLimit: 220000 } : { autoCompactTokenLimit: 80000 } },
  }));
  const models = members.flatMap((member) => member.models.map((model) => ({ ...model, slug: `${member.id}/${model.slug}` })));
  const result = JSON.parse(codexModelCatalog({ id: ALL_API_PROFILE_ID, name: 'All APIs', models }));
  expect(result.models).toMatchObject([
    { slug: 'first/shared-model', input_modalities: ['text', 'image'], supports_image_detail_original: false, context_window: 262144, auto_compact_token_limit: 220000 },
    { slug: 'second/shared-model', input_modalities: ['text'], supports_image_detail_original: false, context_window: 131072, auto_compact_token_limit: 80000 },
  ]);
});
