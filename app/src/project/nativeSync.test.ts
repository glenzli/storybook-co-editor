import { beforeEach, describe, expect, it, vi } from 'vitest';
import { movePage } from '../editor/pageCollection';
import { createProjectLanguage } from './languages';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from './migrate';
import type { ProjectState } from './model';
import { needsNativeMigration, reconcileNativeSnapshot, synchronizeProject, type ActiveProject } from './nativeSync';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));

const base = migrateProjectState({
  schema_version: PROJECT_SCHEMA_VERSION, project_name: 'Lantern', last_modified: '2026-12-15T00:00:00.000Z',
  visible_images: ['cover.png', 'first.png', 'second.png'], trashed_images: [], canvas_width: 640, canvas_height: 480,
  default_language: 'en-US', languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nLantern\n[1]\nFirst\n[2]\nSecond') },
});
const revision = (milliseconds: number) => new Date(Date.parse(base.last_modified) + milliseconds).toISOString();
const workspaceId = 'native-sync-fixture';
const info = (state: ProjectState) => ({ workspace_id: workspaceId, state });

function setup(state = base) {
  const project: ActiveProject = { workspaceId, path: null, state, nativeState: base, needsMigration: false };
  const receive = vi.fn(update => reconcileNativeSnapshot(project, update));
  const sync = () => synchronizeProject(project, () => true, receive);
  return { project, receive, sync };
}

beforeEach(() => { transport.invoke.mockReset(); });

describe('native project synchronization recovery', () => {
  it('finds an external native edit even when the local cache appears clean and that event was lost', async () => {
    const { project, receive, sync } = setup();
    const external = { ...base, last_modified: revision(1), canvas_width: 800 };
    transport.invoke.mockResolvedValue(info(external));

    expect(await sync()).toEqual(external);
    expect(project.state).toEqual(external);
    expect(project.nativeState).toEqual(external);
    expect(receive).toHaveBeenCalledOnce();
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('get_active_project_state', { workspaceId });

    await sync();
    expect(receive).toHaveBeenCalledOnce();
    expect(transport.invoke.mock.calls.map(([command]) => command)).toEqual(['get_active_project_state', 'get_active_project_state']);
  });

  it('rebases a stale CAS against the native revision, preserving a local drag and an edit made during the read', async () => {
    const firstId = base.storyboard!.page_ids[1];
    const { project, receive, sync } = setup({ ...base, ...movePage(base, 1, 2), last_modified: revision(1) });
    const external = { ...base, last_modified: revision(2),
      languages: { 'en-US': { ...base.languages!['en-US'], page_text_overrides: { '1': { offset_x: 19 } } } } };
    let stored = external;
    transport.invoke.mockImplementation(async (command, args) => {
      if (command === 'get_active_project_state') {
        // A foreground edit arrived while the native store was being read.
        project.state = { ...project.state, last_modified: revision(3),
          storyboard: { ...project.state.storyboard!, scenes: { [firstId]: 'Keep this local direction' } } };
        return info(stored);
      }
      if (args.expectedLastModified !== stored.last_modified) throw 'STALE_PROJECT_STATE';
      stored = args.state;
    });

    const result = await sync();
    expect(transport.invoke.mock.calls.map(([command, args]) => [command, args.expectedLastModified]))
      .toEqual([['update_project_state', base.last_modified], ['get_active_project_state', undefined], ['update_project_state', external.last_modified]]);
    expect(result.visible_images).toEqual(['cover.png', 'second.png', 'first.png']);
    expect(result.storyboard!.page_ids[2]).toBe(firstId);
    expect(result.storyboard!.scenes[firstId]).toBe('Keep this local direction');
    expect(result.languages!['en-US'].page_text_overrides).toEqual({ '2': { offset_x: 19 } });
    expect(Date.parse(result.last_modified)).toBeGreaterThan(Date.parse(revision(3)));
    expect(stored).toBe(project.nativeState);
    expect(receive.mock.results[0].value.conflict).toBe(false);
  });

  it('keeps conflicting local changes and reports the conflict before publishing a rebased revision', async () => {
    const local = { ...base, canvas_width: 700, last_modified: revision(1) };
    const external = { ...base, canvas_width: 800, canvas_height: 900, last_modified: revision(2) };
    const { project, receive, sync } = setup(local);
    transport.invoke.mockRejectedValueOnce('STALE_PROJECT_STATE').mockResolvedValueOnce(info(external)).mockResolvedValueOnce(undefined);

    const result = await sync();
    expect(result).toMatchObject({ canvas_width: 700, canvas_height: 900 });
    expect(receive.mock.results[0].value.conflict).toBe(true);
    expect(project.nativeState).toBe(result);
    expect(transport.invoke).toHaveBeenLastCalledWith('update_project_state', {
      state: result, workspaceId, expectedLastModified: external.last_modified,
    });
  });

  it('does not regress an external event received while a stale native read was in flight', async () => {
    const { project, receive, sync } = setup();
    const older = { ...base, canvas_width: 700, last_modified: revision(1) };
    const newer = { ...older, canvas_width: 900, last_modified: revision(2) };
    let resolveNative!: (value: ReturnType<typeof info>) => void;
    transport.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveNative = resolve; }))
      .mockResolvedValueOnce(info(newer));
    const pending = sync();
    receive({ ...info(newer), base_last_modified: older.last_modified, source: 'mcp' });
    resolveNative(info(older));
    expect(await pending).toEqual(newer);
    expect(receive).toHaveBeenCalledOnce();
    expect(reconcileNativeSnapshot(project, { ...info(older), base_last_modified: base.last_modified, source: 'mcp' })).toBeNull();
    expect(project.state).toEqual(newer);
  });

  it('does not mistake a native event with the local publishing timestamp for a successful CAS', async () => {
    const local = { ...base, canvas_width: 700, last_modified: revision(1) };
    const older = { ...base, canvas_height: 500, last_modified: local.last_modified };
    const newer = { ...older, canvas_height: 900, last_modified: revision(2) };
    const { project, receive, sync } = setup(local);
    let rejectCas!: (error: string) => void;
    transport.invoke.mockImplementationOnce(() => new Promise((_, reject) => { rejectCas = reject; }))
      .mockResolvedValueOnce(info(newer)).mockResolvedValueOnce(undefined);

    const pending = sync();
    receive({ ...info(newer), base_last_modified: local.last_modified, source: 'mcp' });
    receive({ ...info(older), base_last_modified: base.last_modified, source: 'mcp' });
    expect(project.state).toBe(local);
    expect(project.nativeState).toBe(base);
    rejectCas('STALE_PROJECT_STATE');
    const result = await pending;
    expect(result).toMatchObject({ canvas_width: 700, canvas_height: 900 });
    expect(transport.invoke).toHaveBeenLastCalledWith('update_project_state', {
      state: result, workspaceId, expectedLastModified: newer.last_modified,
    });
    expect(project.deferredNativeUpdate).toBeUndefined();
  });

  it('merges an event following a successful write against that actual published state', async () => {
    const local = { ...base, canvas_width: 700, last_modified: revision(1) };
    const external = { ...local, canvas_width: 900, last_modified: revision(2) };
    const { project, receive, sync } = setup(local);
    let resolveCas!: () => void;
    transport.invoke.mockImplementationOnce(() => new Promise<void>(resolve => { resolveCas = resolve; })).mockResolvedValueOnce(undefined);
    const pending = sync();
    project.state = { ...local, canvas_height: 600, last_modified: revision(3) };
    receive({ ...info(external), base_last_modified: local.last_modified, source: 'mcp' });
    resolveCas();
    const result = await pending;
    // The native width followed the actual CAS; the intervening local height is independent.
    expect(result).toMatchObject({ canvas_width: 900, canvas_height: 600 });
    expect(receive.mock.results[1].value.conflict).toBe(false);
    expect(project.nativeState).toBe(result);
  });

  it('limits CAS retries and allows a later retry from the most recent observed revision', async () => {
    const { project, sync } = setup({ ...base, canvas_width: 700, last_modified: revision(1) });
    let external = base;
    let rejected = 0;
    transport.invoke.mockImplementation(async (command, args) => {
      if (command === 'get_active_project_state') return info(external);
      if (rejected < 3) {
        external = { ...external, canvas_height: 480 + ++rejected, last_modified: revision(rejected + 1) };
        throw 'STALE_PROJECT_STATE';
      }
      expect(args.expectedLastModified).toBe(external.last_modified);
      external = args.state;
    });
    await expect(sync()).rejects.toThrow('STALE_PROJECT_STATE');
    expect(transport.invoke).toHaveBeenCalledTimes(6);
    expect(project.publishing).toBeUndefined();
    expect(project.state.canvas_width).toBe(700);
    expect(await sync()).toMatchObject({ canvas_width: 700, canvas_height: 483 });
    expect(project.nativeState).toBe(external);
  });

  it('refuses another or closed workspace and ignores the native serialization of an empty character list', async () => {
    const { project, sync } = setup();
    transport.invoke.mockResolvedValueOnce({ ...info(base), workspace_id: 'other' });
    await expect(sync()).rejects.toThrow('PROJECT_WORKSPACE_CHANGED');
    expect(project.state).toBe(base);
    await expect(synchronizeProject(project, () => false, vi.fn())).rejects.toThrow('PROJECT_WORKSPACE_CHANGED');
    expect(transport.invoke).toHaveBeenCalledOnce();
    const { characters: _, ...storyboard } = base.storyboard!;
    void _;
    expect(needsNativeMigration({ ...base, storyboard }, base)).toBe(false);
  });
});
