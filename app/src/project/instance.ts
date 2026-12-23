import { invoke } from '@tauri-apps/api/core';
import { isProjectRecord } from './history';

export interface StorybookInstance {
  instanceId: string;
  assetBase: string;
  startupProject: string | null;
}

export interface WorkspaceAssets {
  workspaceId: string;
  image: (filename: string) => string;
  generated: (filename: string) => string;
}

export type WorkspaceImageResolver = WorkspaceAssets['image'];

let bootstrap: Promise<StorybookInstance> | undefined;

function assetOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw new Error('STORYBOOK_INSTANCE_INVALID');
  return url.origin;
}

function readInstance(value: unknown): StorybookInstance {
  if (!isProjectRecord(value) || typeof value.instanceId !== 'string' || !value.instanceId
    || typeof value.assetBase !== 'string' || value.startupProject !== null && typeof value.startupProject !== 'string') {
    throw new Error('STORYBOOK_INSTANCE_INVALID');
  }
  return { instanceId: value.instanceId, assetBase: assetOrigin(value.assetBase), startupProject: value.startupProject };
}

// The native bootstrap response consumes the startup project path. Every route
// and StrictMode mount in this window shares its successful invocation.
export function getStorybookInstance(): Promise<StorybookInstance> {
  bootstrap ??= invoke<unknown>('get_storybook_instance').then(readInstance).catch(error => {
    bootstrap = undefined;
    throw error;
  });
  return bootstrap;
}

export function openStorybookWindow(projectPath: string | null): Promise<void> {
  return invoke('open_storybook_window', { projectPath });
}

// Bind once to the captured workspace. A stale preview, export or candidate URL
// keeps the old scope even after another project is installed in this window.
export function createWorkspaceAssets(assetBase: string, workspaceId: string): WorkspaceAssets {
  if (!workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
  const scope = `${assetOrigin(assetBase)}/workspaces/${encodeURIComponent(workspaceId)}`;
  return {
    workspaceId,
    image: filename => filename.startsWith('blank://') ? filename : `${scope}/images/${encodeURIComponent(filename)}`,
    generated: filename => `${scope}/generated-images/${encodeURIComponent(filename)}`,
  };
}
