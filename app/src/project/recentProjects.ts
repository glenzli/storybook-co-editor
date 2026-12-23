import { invoke } from '@tauri-apps/api/core';

const MAX_RECENT_PROJECTS = 10;
let pendingUpdate: Promise<void> = Promise.resolve();

export interface RecentProject {
  path: string;
  name: string;
  lastOpened: number;
}

function recentProjectCommand(command: string, args?: Record<string, unknown>): Promise<RecentProject[]> {
  const update = pendingUpdate.then(() => invoke<RecentProject[]>(command, args));
  pendingUpdate = update.then(() => undefined, () => undefined);
  return update;
}

export function loadRecentProjects(): Promise<RecentProject[]> {
  return recentProjectCommand('list_recent_storybook_projects');
}

export function rememberRecentProject(path: string, name: string): Promise<RecentProject[]> {
  return recentProjectCommand('remember_recent_storybook_project', { path, name });
}

export function forgetRecentProject(path: string): Promise<RecentProject[]> {
  return recentProjectCommand('forget_recent_storybook_project', { path });
}

export function withRecentProject(
  projects: RecentProject[],
  path: string,
  name: string,
  lastOpened = Date.now(),
): RecentProject[] {
  const filtered = projects.filter(project => project.path !== path);
  return [{ path, name, lastOpened }, ...filtered].slice(0, MAX_RECENT_PROJECTS);
}
