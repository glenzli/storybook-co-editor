import { invoke } from '@tauri-apps/api/core';

export interface CodexModelOption {
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

export function listCodexModels(): Promise<CodexModelOption[]> {
  return invoke<CodexModelOption[]>('list_codex_models');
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
