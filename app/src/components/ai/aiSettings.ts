import { useCallback, useState } from 'react';

export type AiProvider = 'codex' | 'agy';

export interface AiSettings {
  enabled: boolean;
  agyEnabled: boolean;
  polishModel: string | null;
}

const ENABLED_STORAGE_KEY = 'storybook-ai-enabled';
const AGY_ENABLED_STORAGE_KEY = 'storybook-ai-agy-enabled';
const POLISH_MODEL_STORAGE_KEY = 'storybook-ai-polish-model';

export function loadAiSettings(storage: Pick<Storage, 'getItem'>): AiSettings {
  return {
    enabled: storage.getItem(ENABLED_STORAGE_KEY) !== 'false',
    agyEnabled: storage.getItem(AGY_ENABLED_STORAGE_KEY) !== 'false',
    polishModel: storage.getItem(POLISH_MODEL_STORAGE_KEY) || null,
  };
}

export function useAiSettings() {
  const [settings, setSettings] = useState<AiSettings>(() => loadAiSettings(localStorage));

  const setEnabled = useCallback((enabled: boolean) => {
    localStorage.setItem(ENABLED_STORAGE_KEY, String(enabled));
    setSettings(current => ({ ...current, enabled }));
  }, []);

  const setAgyEnabled = useCallback((agyEnabled: boolean) => {
    localStorage.setItem(AGY_ENABLED_STORAGE_KEY, String(agyEnabled));
    setSettings(current => ({ ...current, agyEnabled }));
  }, []);

  const setPolishModel = useCallback((polishModel: string | null) => {
    if (polishModel) localStorage.setItem(POLISH_MODEL_STORAGE_KEY, polishModel);
    else localStorage.removeItem(POLISH_MODEL_STORAGE_KEY);
    setSettings(current => ({ ...current, polishModel }));
  }, []);

  return { settings, setEnabled, setAgyEnabled, setPolishModel };
}
