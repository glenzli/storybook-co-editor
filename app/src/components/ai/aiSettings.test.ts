import { describe, expect, it } from 'vitest';
import { loadAiSettings } from './aiSettings';

function storage(values: Record<string, string>): Pick<Storage, 'getItem'> {
  return {
    getItem: key => values[key] ?? null,
  };
}

describe('loadAiSettings', () => {
  it('keeps AI support and optional AGY disabled until the user enables them', () => {
    expect(loadAiSettings(storage({}))).toEqual({ enabled: false, agyEnabled: false, polishModel: null });
  });

  it('preserves the master setting from a Codex-only installation', () => {
    expect(loadAiSettings(storage({
      'storybook-ai-enabled': 'true',
      'storybook-ai-provider': 'codex',
    }))).toEqual({ enabled: true, agyEnabled: false, polishModel: null });
  });

  it('loads the optional service and an explicit polish model independently', () => {
    expect(loadAiSettings(storage({
      'storybook-ai-enabled': 'true',
      'storybook-ai-agy-enabled': 'true',
      'storybook-ai-polish-model': 'gemini-4-neon-xhigh',
    }))).toEqual({ enabled: true, agyEnabled: true, polishModel: 'gemini-4-neon-xhigh' });
  });
});
