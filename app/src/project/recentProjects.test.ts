import { beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));

import { forgetRecentProject, loadRecentProjects, rememberRecentProject, withRecentProject, type RecentProject } from './recentProjects';

const projects = [
  { path: '/books/one.scproj', name: 'Same title', lastOpened: 30 },
  { path: '/books/two.scproj', name: 'Same title', lastOpened: 20 },
  { path: '/books/three.scproj', name: 'Third', lastOpened: 10 },
];
let disk: RecentProject[];
let failNextWrite: boolean;
beforeEach(() => {
  disk = structuredClone(projects);
  failNextWrite = false;
  transport.invoke.mockReset();
  transport.invoke.mockImplementation(async (command: string, args?: { path: string; name?: string }) => {
    if (command === 'list_recent_storybook_projects') return structuredClone(disk);
    if (failNextWrite) { failNextWrite = false; throw new Error('disk unavailable'); }
    if (command === 'forget_recent_storybook_project') disk = disk.filter(project => project.path !== args?.path);
    else if (command === 'remember_recent_storybook_project') disk = withRecentProject(disk, args!.path, args!.name!);
    else throw new Error(command);
    return structuredClone(disk);
  });
});

describe('recent project removal', () => {
  it('removes only the selected path, keeps ordering and unrelated preferences, and persists the result', async () => {
    expect(await forgetRecentProject('/books/two.scproj')).toEqual([projects[0], projects[2]]);
    expect(disk).toEqual([projects[0], projects[2]]);
    expect(await loadRecentProjects()).toEqual([projects[0], projects[2]]);
    expect(transport.invoke.mock.calls).toEqual([
      ['forget_recent_storybook_project', { path: '/books/two.scproj' }],
      ['list_recent_storybook_projects', undefined],
    ]);
  });
  it('serializes rapid removals and opening another project without restoring removed entries', async () => {
    const tasks = [forgetRecentProject('/books/one.scproj'), forgetRecentProject('/books/two.scproj'),
      rememberRecentProject('/books/three.scproj', 'Reopened')];
    await Promise.all(tasks);
    const remaining = await loadRecentProjects();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ path: '/books/three.scproj', name: 'Reopened' });
    expect(disk).toEqual(remaining);
  });
  it('keeps persisted history after a failed command and accepts the next removal', async () => {
    failNextWrite = true;
    await expect(forgetRecentProject('/books/one.scproj')).rejects.toThrow('disk unavailable');
    expect(await loadRecentProjects()).toEqual(projects);
    expect(disk).toEqual(projects);
    expect(await forgetRecentProject('/books/two.scproj')).toEqual([projects[0], projects[2]]);
  });
  it('can clear the last entry and add the project again when it is reopened', async () => {
    for (const project of projects) await forgetRecentProject(project.path);
    expect(await loadRecentProjects()).toEqual([]);
    const reopened = await rememberRecentProject(projects[0].path, projects[0].name);
    expect(reopened).toHaveLength(1);
    expect(reopened[0].path).toBe(projects[0].path);
  });
  it('keeps another window’s recent book when remembering or removing a project', async () => {
    await loadRecentProjects();
    disk = withRecentProject(disk, '/books/other.scproj', 'From another window');
    const updated = await rememberRecentProject('/books/one.scproj', 'Reopened');
    expect(updated.map(project => project.path)).toContain('/books/other.scproj');
    await forgetRecentProject('/books/two.scproj');
    expect((await loadRecentProjects()).map(project => project.path)).toContain('/books/other.scproj');
  });
});
