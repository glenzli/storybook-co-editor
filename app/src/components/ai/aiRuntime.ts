import { invoke } from '@tauri-apps/api/core';
import type { AiProvider } from './aiSettings';

export interface RuntimeStatus {
  provider: AiProvider;
  mode: 'auto' | 'manual' | 'environment';
  configuredPath?: string;
  resolvedPath?: string;
  version?: string;
  available: boolean;
  error?: string;
}

export type AiRuntimeStatus = Record<AiProvider, RuntimeStatus>;

export function getAiRuntimeStatus() {
  return invoke<AiRuntimeStatus>('get_ai_runtime_status');
}

export function setAiRuntimePath(provider: AiProvider, path: string | null) {
  return invoke<AiRuntimeStatus>('set_ai_runtime_path', { provider, path });
}
