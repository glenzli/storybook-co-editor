import { invoke } from '@tauri-apps/api/core';

export interface CodexModelOption {
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

let pendingCatalog: Promise<CodexModelOption[]> | undefined;

export function listCodexModels(): Promise<CodexModelOption[]> {
  pendingCatalog ??= invoke<CodexModelOption[]>('list_codex_models').finally(() => { pendingCatalog = undefined; });
  return pendingCatalog;
}

export function preferredCodexModel(
  models: CodexModelOption[],
  storageKey: string,
): string {
  const storedModel = localStorage.getItem(storageKey);
  return models.find(option => option.model === storedModel)?.model
    || models.find(option => option.isDefault)?.model
    || models[0]?.model
    || '';
}
