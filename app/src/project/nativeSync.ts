import { invoke } from '@tauri-apps/api/core';
import type { ProjectInfo, ProjectState } from './model';
import type { ExternalProjectUpdate } from './externalUpdates';
import { migrateProjectState } from './migrate';
import { sameProjectValue } from './history';
import { nextProjectRevision, reconcileExternalProject } from './reconcile';

export interface ActiveProject {
    workspaceId: string;
    path: string | null;
    state: ProjectState;
    nativeState: ProjectState;
    needsMigration: boolean;
    publishing?: ProjectState;
    deferredNativeUpdate?: ExternalProjectUpdate;
    versionKind?: 'raw' | 'restore' | 'structure';
    versionMetadataRevision?: number;
}

function isEarlierRevision(incoming: string, current: string): boolean {
    return Date.parse(incoming) < Date.parse(current);
}

export function needsNativeMigration(raw: ProjectState, migrated: ProjectState): boolean {
    // Rust omits the empty characters list in its serialized storyboard.
    const storyboard = raw.storyboard && { ...raw.storyboard, characters: raw.storyboard.characters ?? [] };
    return !sameProjectValue({ ...raw, storyboard }, migrated);
}

/** Rebase local edits against a newer authoritative native state, including missed events. */
export function reconcileNativeSnapshot(project: ActiveProject, update: ExternalProjectUpdate) {
    if (update.workspace_id !== project.workspaceId) return null;
    if (project.publishing) {
        // A matching timestamp alone cannot establish that the in-flight CAS succeeded.
        // Hold the newest full native snapshot until the actual write result is known.
        const deferred = project.deferredNativeUpdate;
        if (!deferred || !isEarlierRevision(update.state.last_modified, deferred.state.last_modified)) {
            project.deferredNativeUpdate = update;
        }
        return null;
    }
    const incoming = migrateProjectState(update.state);
    if (incoming.last_modified === project.nativeState.last_modified
        || isEarlierRevision(incoming.last_modified, project.nativeState.last_modified)) return null;
    const { state: merged, conflict } = reconcileExternalProject(project.nativeState, project.state, incoming);
    const state = sameProjectValue(merged, incoming) ? incoming : {
        ...merged, last_modified: nextProjectRevision(
            isEarlierRevision(project.state.last_modified, incoming.last_modified)
                ? incoming.last_modified : project.state.last_modified,
        ),
    };
    project.nativeState = incoming;
    project.needsMigration = needsNativeMigration(update.state, incoming);
    project.state = state;
    return { state, conflict };
}

/** Serialize callers in the provider. Retries use a fresh CAS baseline and never force a write. */
export async function synchronizeProject(
    project: ActiveProject, isActive: () => boolean,
    receiveNativeUpdate: (update: ExternalProjectUpdate) => void,
): Promise<ProjectState> {
    const verifyWorkspace = () => {
        if (!isActive()) throw new Error('PROJECT_WORKSPACE_CHANGED');
    };
    const readNative = async () => {
        const previous = project.nativeState;
        const info = await invoke<ProjectInfo>('get_active_project_state', { workspaceId: project.workspaceId });
        verifyWorkspace();
        if (info.workspace_id !== project.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
        // An external event can deliver a newer snapshot while the native read is in flight.
        if (project.nativeState !== previous
            || isEarlierRevision(info.state.last_modified, previous.last_modified)) return false;
        // Native content mutations advance the revision. Reading the same published revision
        // can yield harmless differences in omitted optional JSON fields.
        if (info.state.last_modified !== previous.last_modified) {
            receiveNativeUpdate({ ...info, source: 'native-sync' });
        }
        return true;
    };
    const published = () => !project.needsMigration && sameProjectValue(project.state, project.nativeState);

    for (let attempt = 0; attempt < 3; attempt += 1) {
        verifyWorkspace();
        if (published()) {
            // A clean frontend cache can still be stale if an external native update event was lost.
            if (await readNative() && published()) return project.nativeState;
            continue;
        }
        const state = project.state;
        const expected = project.nativeState;
        const versionKind = project.versionKind;
        project.publishing = state;
        let written = false;
        try {
            await invoke('update_project_state', {
                state, workspaceId: project.workspaceId, expectedLastModified: expected.last_modified,
                ...(versionKind && { versionKind }),
            });
            verifyWorkspace();
            written = true;
            if (project.nativeState === expected) {
                project.nativeState = state;
                project.needsMigration = false;
                if (project.state === state) project.versionKind = undefined;
            }
        } catch (error) {
            const code = error instanceof Error ? error.message : String(error);
            if (!/^(STALE_PROJECT_STATE|PROJECT_CONFLICT)(?:$|[:|])/.test(code)) throw error;
        } finally {
            project.publishing = undefined;
            const deferred = project.deferredNativeUpdate;
            project.deferredNativeUpdate = undefined;
            if (deferred && isActive()) receiveNativeUpdate(deferred);
        }
        if (written) {
            if (project.nativeState === state) return state;
            continue;
        }
        verifyWorkspace();
        if (await readNative() && published()) return project.nativeState;
    }
    throw new Error('STALE_PROJECT_STATE');
}

