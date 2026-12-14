import { useEffect, useState } from 'react';
import { listCodexModels, type CodexModelOption } from '../ai/codexModels';

const MODEL_KEY = 'storybook-studio-model';
const DEFAULT_STUDIO_MODEL = 'gpt-6.2-sol';
const DEFAULT_STUDIO_EFFORT = 'high';
const effortKey = (model: string) => `${MODEL_KEY}.effort.${model}`;

export interface StudioModelSelection {
  model: string;
  effort?: string;
}

export function resolveStudioModel(models: CodexModelOption[], storage: Pick<Storage, 'getItem'>) {
  const preferred = storage.getItem(MODEL_KEY);
  const option = models.find(model => model.model === preferred)
    ?? models.find(model => model.model === DEFAULT_STUDIO_MODEL)
    ?? models.find(model => model.isDefault) ?? models[0];
  const efforts = [...new Set(option?.supportedReasoningEfforts?.filter(effort => typeof effort === 'string' && effort.length > 0) ?? [])];
  const storedEffort = storage.getItem(effortKey(option?.model ?? ''));
  const defaultEffort = option?.model === DEFAULT_STUDIO_MODEL && efforts.includes(DEFAULT_STUDIO_EFFORT)
    ? DEFAULT_STUDIO_EFFORT : efforts.find(effort => effort === option?.defaultReasoningEffort);
  const effort = storedEffort && efforts.includes(storedEffort) ? storedEffort : defaultEffort;
  return { selection: { model: option?.model ?? '', effort }, efforts };
}

export function useStudioModels(enabled: boolean) {
  const [result, setResult] = useState<{ generation: number; catalog: CodexModelOption[]; error: unknown }>({
    generation: -1, catalog: [], error: null,
  });
  const [reload, setReload] = useState(0);
  const [, invalidateSelection] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setResult({ generation: -1, catalog: [], error: null });
      return;
    }
    let active = true;
    listCodexModels().then(models => {
      if (active) setResult({ generation: reload, catalog: models, error: null });
    }).catch(error => {
      if (active) setResult(current => ({ ...current, generation: reload, error }));
    });
    return () => { active = false; };
  }, [enabled, reload]);

  const catalog = enabled ? result.catalog : [];
  const loading = enabled && result.generation !== reload;
  const error = enabled && !loading ? result.error : null;
  const selected = resolveStudioModel(catalog, localStorage);
  const setModel = (model: string) => {
    localStorage.setItem(MODEL_KEY, model);
    invalidateSelection(current => current + 1);
  };
  const setEffort = (effort: string) => {
    if (effort) localStorage.setItem(effortKey(selected.selection.model), effort);
    else localStorage.removeItem(effortKey(selected.selection.model));
    invalidateSelection(current => current + 1);
  };
  return { ...selected, catalog, loading, error, setModel, setEffort, retry: () => setReload(current => current + 1) };
}
