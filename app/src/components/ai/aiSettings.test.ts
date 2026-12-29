import { describe, expect, it } from 'vitest';
import { loadAiSettings } from './aiSettings';

function storage(values: Record<string, string>): Pick<Storage, 'getItem'> {
  return {
    getItem: key => values[key] ?? null,
  };
}

describe('loadAiSettings', () => {
  it('discovers both local model catalogs on first run', () => {
    expect(loadAiSettings(storage({}))).toEqual({ enabled: true, agyEnabled: true, polishModel: null });
  });

  it('respects an explicit choice to disable built-in AI', () => {
    expect(loadAiSettings(storage({ 'storybook-ai-enabled': 'false' }))).toEqual({ enabled: false, agyEnabled: true, polishModel: null });
  });

  it('discovers AGY for existing installs that saved a Codex preference but never disabled AGY', () => {
    expect(loadAiSettings(storage({
      'storybook-ai-enabled': 'true',
      'storybook-ai-provider': 'codex',
    }))).toEqual({ enabled: true, agyEnabled: true, polishModel: null });
  });

  it('respects an explicit AGY opt-out independently of built-in AI', () => {
    expect(loadAiSettings(storage({ 'storybook-ai-agy-enabled': 'false' }))).toEqual({ enabled: true, agyEnabled: false, polishModel: null });
  });

  it('loads the optional service and an explicit polish model independently', () => {
    expect(loadAiSettings(storage({
      'storybook-ai-enabled': 'true',
      'storybook-ai-agy-enabled': 'true',
      'storybook-ai-polish-model': 'gemini-4-neon-xhigh',
    }))).toEqual({ enabled: true, agyEnabled: true, polishModel: 'gemini-4-neon-xhigh' });
  });
});
