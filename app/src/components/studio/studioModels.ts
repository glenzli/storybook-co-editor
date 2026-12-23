import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AiProvider } from '../ai/aiSettings';
import { listCodexModels, type CodexModelOption } from '../ai/codexModels';

const MODEL_KEY = 'storybook-studio-model';
const PROVIDER_KEY = 'storybook-studio-provider';
const AGY_MODEL_KEY = 'storybook-studio-agy-model';
const DEFAULT_STUDIO_MODEL = 'gpt-6.2-sol';
const DEFAULT_STUDIO_EFFORT = 'high';
const effortKey = (model: string) => `${MODEL_KEY}.effort.${model}`;
const agyEffortKey = (key: string) => `${AGY_MODEL_KEY}.effort.${key}`;
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

// localStorage supplies defaults for a newly opened window. Each mounted
// window owns its selection and per-model effort preferences from then on.
export function captureStudioModelPreferences(storage: Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>) {
  const values = new Map<string, string>();
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key || !(key === MODEL_KEY || key === PROVIDER_KEY || key === AGY_MODEL_KEY
      || key.startsWith(`${MODEL_KEY}.effort.`) || key.startsWith(`${AGY_MODEL_KEY}.effort.`))) continue;
    const value = storage.getItem(key);
    if (value !== null) values.set(key, value);
  }
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); storage.setItem(key, value); },
    removeItem: (key: string) => { values.delete(key); storage.removeItem(key); },
  };
}

export interface StudioModelSelection {
  model: string;
  effort?: string;
  provider?: AiProvider;
}

export type CodexStudioSelection = StudioModelSelection & { provider?: 'codex' };

interface AgyVariant {
  model: string;
  effort?: string;
  displayName: string;
}

export interface StudioCatalogOption extends CodexModelOption {
  key: string;
  provider: AiProvider;
  variants?: AgyVariant[];
}

export function resolveStudioModel(models: CodexModelOption[], storage: Pick<Storage, 'getItem'>) {
  const preferred = storage.getItem(MODEL_KEY);
  const option = models.find(model => model.model === preferred)
    ?? models.find(model => model.model === DEFAULT_STUDIO_MODEL)
    ?? models.find(model => model.isDefault) ?? models[0];
  const efforts = modelEfforts(option);
  const storedEffort = storage.getItem(effortKey(option?.model ?? ''));
  const defaultEffort = option?.model === DEFAULT_STUDIO_MODEL && efforts.includes(DEFAULT_STUDIO_EFFORT)
    ? DEFAULT_STUDIO_EFFORT : efforts.find(effort => effort === option?.defaultReasoningEffort);
  const effort = storedEffort && efforts.includes(storedEffort) ? storedEffort : defaultEffort;
  const selection: CodexStudioSelection = { model: option?.model ?? '', effort };
  return { selection, efforts };
}

export function modelEfforts(option?: CodexModelOption) {
  return [...new Set(option?.supportedReasoningEfforts?.filter(effort => typeof effort === 'string' && effort.length > 0) ?? [])];
}

function agyEffort(model: string) {
  const suffix = model.slice(model.lastIndexOf('-') + 1);
  return EFFORT_ORDER.includes(suffix) ? suffix : undefined;
}

// Each AGY catalog row is an executable model ID. Group only actual reasoning variants;
// labels such as "Orchestrator (Neon)" and "Orchestrator (Carbon)" remain separate models.
export function groupAgyModels(rows: CodexModelOption[]): StudioCatalogOption[] {
  const groups = new Map<string, StudioCatalogOption>();
  for (const row of rows) {
    const effort = agyEffort(row.model);
    const family = effort ? row.model.slice(0, -effort.length - 1) : row.model;
    const key = effort ? `agy:family:${family}` : `agy:model:${family}`;
    const displayName = effort
      ? (row.displayName || family).replace(new RegExp(`\\s*\\(${effort}\\)$`, 'i'), '') || family
      : row.displayName || row.model;
    let group = groups.get(key);
    if (!group) {
      group = { ...row, key, model: family, provider: 'agy', displayName, supportedReasoningEfforts: [], variants: [] };
      groups.set(key, group);
    }
    if (!group.variants!.some(variant => variant.model === row.model)) {
      group.variants!.push({ model: row.model, effort, displayName: row.displayName || row.model });
    }
  }
  return [...groups.values()].map(group => ({ ...group,
    supportedReasoningEfforts: EFFORT_ORDER.filter(effort => group.variants!.some(variant => variant.effort === effort)),
  }));
}

export function studioModelOption(catalog: StudioCatalogOption[], selection: StudioModelSelection) {
  return catalog.find(option => option.provider === (selection.provider ?? 'codex')
    && (option.variants ? option.variants.some(variant => variant.model === selection.model) : option.model === selection.model));
}

export function formatStudioModelName(name: string) {
  return name.replace(/^(GPT-\d+(?:\.\d+)*)-(Sol|Astra|Carbon)$/, '$1 $2');
}

export function studioModelName(catalog: StudioCatalogOption[], selection: StudioModelSelection, includeVariant = false) {
  const option = studioModelOption(catalog, selection);
  const name = includeVariant ? option?.variants?.find(variant => variant.model === selection.model)?.displayName : undefined;
  return formatStudioModelName(name ?? option?.displayName ?? selection.model);
}

export function selectAgyModel(option: StudioCatalogOption, effort?: string): StudioModelSelection {
  const variant = option.variants?.find(variant => variant.effort === effort) ?? option.variants?.[0];
  return { provider: 'agy', model: variant?.model ?? '', effort: variant?.effort };
}

export function selectionForAgyId(model: string): StudioModelSelection {
  return { provider: 'agy', model, effort: agyEffort(model) };
}

export function polishDraftSelection(defaultModel: string | null, explicitPolish: boolean) {
  return explicitPolish && defaultModel ? selectionForAgyId(defaultModel) : null;
}

export function isStudioSelectionAvailable(catalog: StudioCatalogOption[], selection: StudioModelSelection) {
  const option = studioModelOption(catalog, selection);
  if (!option) return false;
  if (!selection.effort) return true;
  if (option.provider === 'agy') return option.variants?.some(variant => variant.model === selection.model && variant.effort === selection.effort) ?? false;
  return modelEfforts(option).includes(selection.effort);
}

// Keep the native illustration commands strictly Codex-only, including callers that construct selections manually.
export function codexModelParams(selection: StudioModelSelection) {
  if (selection.provider === 'agy' || !selection.model) throw new Error('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
  return { model: selection.model, effort: selection.effort };
}

interface CatalogRequest {
  generation: number;
  minimumGeneration: number;
}

interface CatalogResult {
  generation: number;
  rows: CodexModelOption[];
  error: unknown;
}

const emptyCatalog: CatalogResult = { generation: -1, rows: [], error: null };

function useProviderCatalog(provider: AiProvider, enabled: boolean, request: CatalogRequest) {
  const { generation, minimumGeneration } = request;
  const [result, setResult] = useState<CatalogResult>(emptyCatalog);
  const requestRef = useRef<{ generation: number; promise: Promise<CodexModelOption[]> } | null>(null);
  useEffect(() => {
    if (!enabled) {
      requestRef.current = null;
      setResult(emptyCatalog);
      return;
    }
    // StrictMode replays the effect on startup. Reuse that generation's request,
    // while each explicit refresh or new runtime starts a fresh native query.
    if (requestRef.current?.generation !== generation) {
      const promise = provider === 'codex' ? listCodexModels() : invoke<CodexModelOption[]>('list_agy_models');
      requestRef.current = { generation, promise };
    }
    let active = true;
    requestRef.current.promise.then(rows => {
      if (active) setResult({ generation, rows, error: null });
    }).catch(error => {
      if (active) setResult({ generation, rows: [], error });
    });
    return () => { active = false; };
  }, [enabled, generation, provider]);
  const loading = enabled && result.generation !== generation;
  const rows = enabled && result.generation >= minimumGeneration ? result.rows : emptyCatalog.rows;
  return { rows, loading, error: enabled && !loading ? result.error : null, runtimeRevision: minimumGeneration };
}

export function useStudioModels(enabled: boolean, agyEnabled = false) {
  const [requests, setRequests] = useState<Record<AiProvider, CatalogRequest>>({
    codex: { generation: 0, minimumGeneration: 0 },
    agy: { generation: 0, minimumGeneration: 0 },
  });
  const [, invalidateSelection] = useState(0);
  const [preferences] = useState(() => captureStudioModelPreferences(localStorage));
  const codex = useProviderCatalog('codex', enabled, requests.codex);
  const agy = useProviderCatalog('agy', enabled && agyEnabled, requests.agy);
  const catalog = useMemo<StudioCatalogOption[]>(() => [
    ...codex.rows.map(row => ({ ...row, key: `codex:${row.model}`, provider: 'codex' as const })),
    ...groupAgyModels(agy.rows),
  ], [codex.rows, agy.rows]);
  const { selection: codexSelection } = resolveStudioModel(codex.rows, preferences);
  const savedAgy = preferences.getItem(AGY_MODEL_KEY);
  const selection = agyEnabled && preferences.getItem(PROVIDER_KEY) === 'agy' && savedAgy
    ? selectionForAgyId(savedAgy) : codexSelection;
  const canUse = (chosen: StudioModelSelection) => isStudioSelectionAvailable(catalog, chosen);
  const codexAvailable = enabled && canUse(codexSelection);

  const setModel = (option: StudioCatalogOption) => {
    preferences.setItem(PROVIDER_KEY, option.provider);
    if (option.provider === 'agy') {
      const chosen = selectAgyModel(option, preferences.getItem(agyEffortKey(option.key)) ?? undefined);
      preferences.setItem(AGY_MODEL_KEY, chosen.model);
    } else preferences.setItem(MODEL_KEY, option.model);
    invalidateSelection(current => current + 1);
  };

  const setEffort = (effort: string, option: StudioCatalogOption) => {
    preferences.setItem(PROVIDER_KEY, option.provider);
    if (option.provider === 'agy') {
      const chosen = selectAgyModel(option, effort || undefined);
      preferences.setItem(AGY_MODEL_KEY, chosen.model);
      if (effort) preferences.setItem(agyEffortKey(option.key), effort);
      else preferences.removeItem(agyEffortKey(option.key));
    } else {
      preferences.setItem(MODEL_KEY, option.model);
      if (effort) preferences.setItem(effortKey(option.model), effort);
      else preferences.removeItem(effortKey(option.model));
    }
    invalidateSelection(current => current + 1);
  };

  const retry = useCallback((provider?: AiProvider, invalidate = false) => {
    setRequests(current => {
      const advance = (id: AiProvider) => !provider || provider === id ? {
        generation: current[id].generation + 1,
        minimumGeneration: invalidate ? current[id].generation + 1 : current[id].minimumGeneration,
      } : current[id];
      return { codex: advance('codex'), agy: advance('agy') };
    });
  }, []);
  return { selection, codexSelection, catalog, codex, agy, agyEnabled, codexAvailable, canUse, setModel, setEffort, retry };
}
