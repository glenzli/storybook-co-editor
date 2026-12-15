/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import type { ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from './i18n';
import type { ProjectInfo, ProjectState } from './project/model';
import type { NewStorybookOptions } from './project/newStorybook';
import { migrateProjectState } from './project/migrate';
import { ProjectHistory, sameProjectContent, sameProjectValue } from './project/history';
import { dispatchExternalProjectUpdate, type ExternalProjectUpdate } from './project/externalUpdates';
import { nextProjectRevision, reconcileExternalProject } from './project/reconcile';
import {
    loadRecentProjects,
    rememberRecentProject,
    forgetRecentProject,
    type RecentProject,
} from './project/recentProjects';

interface ProjectGuard {
    workspaceId?: string;
    expectedLastModified?: string;
}

type ProjectUpdate = Partial<ProjectState> | ((state: ProjectState) => Partial<ProjectState>);

interface ActiveProject {
    workspaceId: string;
    path: string | null;
    state: ProjectState;
    nativeState: ProjectState;
    needsMigration: boolean;
    publishing?: ProjectState;
}

interface ProjectContextType {
    activeWorkspaceId: string | null;
    projectState: ProjectState | null;
    getProjectSnapshot: () => ProjectInfo | null;
    prepareGeneration: (workspaceId: string, expectedLastModified: string) => Promise<{ workspaceId: string }>;
    recentProjects: RecentProject[];
    createNewProject: (options: NewStorybookOptions) => Promise<void>;
    openProject: () => Promise<void>;
    openRecentProject: (path: string) => Promise<void>;
    removeRecentProject: (path: string) => Promise<void>;
    saveProjectAs: () => Promise<void>;
    saveProject: (path?: string) => Promise<void>;
    closeProject: () => Promise<void>;
    updateProjectState: (update: ProjectUpdate, guard?: ProjectGuard) => ProjectState | null;
    currentProjectPath: string | null;
    isDirty: boolean;
    undo: () => void;
    redo: () => void;
    canUndo: boolean;
    canRedo: boolean;
    isSaving: boolean;
    saveProgress: { current: number, total: number } | null;
}

const ProjectContext = createContext<ProjectContextType | undefined>(undefined);

function isEarlierRevision(incoming: string, current: string): boolean {
    return Date.parse(incoming) < Date.parse(current);
}

export const ProjectProvider = ({ children }: { children: ReactNode }) => {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
    const [projectState, setProjectState] = useState<ProjectState | null>(null);
    const [recentProjects, setRecentProjects] = useState<RecentProject[]>([]);
    const [currentProjectPath, setCurrentProjectPath] = useState<string | null>(null);
    const [isDirty, setIsDirty] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [saveProgress, setSaveProgress] = useState<{ current: number, total: number } | null>(null);
    const [historyAvailability, setHistoryAvailability] = useState({ canUndo: false, canRedo: false });
    const active = useRef<ActiveProject | null>(null);
    const history = useRef(new ProjectHistory<ProjectState>(value => structuredClone(value), 50, sameProjectContent));
    const syncTail = useRef<Promise<unknown>>(Promise.resolve());
    const saving = useRef(false);
    const changingWorkspace = useRef(false);

    const refreshHistoryAvailability = useCallback(() => setHistoryAvailability({
        canUndo: history.current.canUndo,
        canRedo: history.current.canRedo,
    }), []);

    const installProject = useCallback((info: ProjectInfo | null, path: string | null) => {
        const state = info ? migrateProjectState(info.state) : null;
        active.current = info && state ? {
            workspaceId: info.workspace_id,
            path,
            state,
            nativeState: state,
            needsMigration: !sameProjectValue(state, info.state),
        } : null;
        history.current.reset(state ?? undefined);
        setActiveWorkspaceId(info?.workspace_id ?? null);
        setProjectState(state);
        setCurrentProjectPath(path);
        setIsDirty(info !== null && path === null);
        refreshHistoryAvailability();
    }, [refreshHistoryAvailability]);

    const getProjectSnapshot = useCallback((): ProjectInfo | null => {
        const project = active.current;
        return project ? { workspace_id: project.workspaceId, state: project.state } : null;
    }, []);

    const updateProjectState = useCallback((update: ProjectUpdate, guard?: ProjectGuard): ProjectState | null => {
        const project = active.current;
        if (guard?.workspaceId && project?.workspaceId !== guard.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
        if (guard?.expectedLastModified !== undefined && project?.state.last_modified !== guard.expectedLastModified) {
            throw new Error('STALE_PROJECT_STATE');
        }
        if (!project) return null;
        const current = project.state;
        const patch = typeof update === 'function' ? update(current) : update;
        const state = { ...current, ...patch };
        if (sameProjectValue(current, state)) return current;
        state.last_modified = sameProjectContent(current, state) ? current.last_modified : nextProjectRevision(current.last_modified);
        project.state = state;
        history.current.push(state);
        setProjectState(state);
        setIsDirty(true);
        refreshHistoryAvailability();
        return state;
    }, [refreshHistoryAvailability]);

    const synchronize = useCallback((workspaceId: string): Promise<ProjectState> => {
        const task = syncTail.current.then(async () => {
            const project = active.current;
            if (project?.workspaceId !== workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
            const state = project.state;
            const nativeState = project.nativeState;
            if (!project.needsMigration && sameProjectValue(state, nativeState)) return nativeState;
            project.publishing = state;
            try {
                await invoke('update_project_state', { state, workspaceId, expectedLastModified: nativeState.last_modified });
                if (active.current !== project) throw new Error('PROJECT_WORKSPACE_CHANGED');
                if (project.nativeState === nativeState) project.nativeState = state;
                project.needsMigration = false;
                return state;
            } finally {
                project.publishing = undefined;
            }
        });
        syncTail.current = task.catch(() => undefined);
        return task;
    }, []);

    const prepareGeneration = useCallback(async (workspaceId: string, expectedLastModified: string) => {
        const verifySnapshot = () => {
            const snapshot = getProjectSnapshot();
            if (changingWorkspace.current || snapshot?.workspace_id !== workspaceId) throw new Error('PROJECT_CHANGED');
            if (snapshot.state.last_modified !== expectedLastModified) throw new Error('STALE_PROJECT_STATE');
        };

        verifySnapshot();
        const published = await synchronize(workspaceId);
        verifySnapshot();
        if (published.last_modified !== expectedLastModified) throw new Error('STALE_PROJECT_STATE');
        return { workspaceId };
    }, [getProjectSnapshot, synchronize]);

    useEffect(() => {
        loadRecentProjects().then(setRecentProjects).catch(console.error);
    }, []);

    useEffect(() => {
        let disposed = false;
        const unlisten = [
            listen<{ current: number, total: number }>('save-progress', event => {
                if (!disposed && saving.current) setSaveProgress(event.payload);
            }),
            listen<ExternalProjectUpdate>('external-project-update', event => {
                const project = active.current;
                if (disposed || !project || event.payload.workspace_id !== project.workspaceId) return;
                const update = { ...event.payload, state: migrateProjectState(event.payload.state) };
                const incoming = update.state;
                if (isEarlierRevision(incoming.last_modified, project.nativeState.last_modified)) return;
                const publishing = project.publishing;
                const base = publishing && publishing.last_modified === update.base_last_modified
                    ? publishing : project.nativeState;
                const { state: merged, conflict } = reconcileExternalProject(base, project.state, incoming);
                const state = sameProjectValue(merged, incoming) ? incoming : {
                    ...merged, last_modified: nextProjectRevision(
                        isEarlierRevision(project.state.last_modified, incoming.last_modified)
                            ? incoming.last_modified : project.state.last_modified,
                    ),
                };
                project.nativeState = incoming;
                project.needsMigration = false;
                project.state = state;
                history.current.push(state);
                setProjectState(state);
                setIsDirty(true);
                refreshHistoryAvailability();
                dispatchExternalProjectUpdate({ ...update, state });
                if (conflict) alert(t('project.concurrentEditConflict', {
                    defaultValue: 'An external update overlapped with your edits. Your edits were kept.',
                }));
            }),
        ];
        return () => {
            disposed = true;
            for (const stop of unlisten) void stop.then(unsubscribe => unsubscribe()).catch(console.error);
        };
    }, [refreshHistoryAvailability, t]);

    useEffect(() => {
        if (!activeWorkspaceId || !projectState) return;
        const id = setTimeout(() => {
            void synchronize(activeWorkspaceId).catch(error => {
                if (!/STALE_PROJECT_STATE|PROJECT_CONFLICT|PROJECT_WORKSPACE_CHANGED/.test(String(error))) {
                    console.error('Failed to synchronize project', error);
                }
            });
        }, 300);
        return () => clearTimeout(id);
    }, [projectState, activeWorkspaceId, synchronize]);

    const addRecentProject = useCallback(async (path: string, name: string) => {
        setRecentProjects(await rememberRecentProject(path, name));
    }, []);

    const removeRecentProject = async (path: string) => {
        setRecentProjects(await forgetRecentProject(path));
    };

    const transitionWorkspace = async (action: () => Promise<void>) => {
        if (changingWorkspace.current || saving.current) return;
        changingWorkspace.current = true;
        try {
            await action();
        } finally {
            changingWorkspace.current = false;
        }
    };

    const createNewProject = async (options: NewStorybookOptions) => {
        if (changingWorkspace.current || saving.current) throw new Error(t('newStorybook.workspaceBusy'));
        await transitionWorkspace(async () => {
            const info = await invoke<ProjectInfo>('create_project', { options });
            installProject(info, null);
            navigate('/editor');
        });
    };

    const loadProject = async (path: string) => transitionWorkspace(async () => {
        const info = await invoke<ProjectInfo>('open_project', { archivePath: path });
        installProject(info, path);
        navigate('/editor');
        await addRecentProject(path, info.state.project_name);
    });

    const openProject = async () => {
        try {
            const path = await open({ filters: [{ name: t('common.projectFile'), extensions: ['scproj'] }] });
            if (typeof path === 'string') await loadProject(path);
        } catch (error) {
            console.error('Failed to open project', error);
            alert(t('project.openFailure', { error: localizeAppError(error) }));
        }
    };

    const openRecentProject = async (path: string) => {
        try {
            await loadProject(path);
        } catch (error) {
            console.error('Failed to open recent project', error);
            alert(t('project.openRecentFailure', { error: localizeAppError(error) }));
        }
    };

    const saveCurrent = useCallback(async (path?: string, options?: { choosePath?: boolean; automatic?: boolean }) => {
        const project = active.current;
        if (!project || saving.current || changingWorkspace.current) return;
        saving.current = true;
        setIsSaving(true);
        setSaveProgress({ current: 0, total: 1 });
        try {
            const targetPath = options?.choosePath ? null : (path || project.path);
            const chosenPath = targetPath || await save({ filters: [{ name: t('common.projectFile'), extensions: ['scproj'] }] });
            if (!chosenPath || active.current !== project) return;
            const filename = chosenPath.split(/[/\\]/).pop() || 'Untitled';
            const projectName = filename.replace(/\.scproj$/i, '');
            if (project.state.project_name !== projectName) {
                project.state = { ...project.state, project_name: projectName };
                setProjectState(project.state);
            }
            const snapshot = await synchronize(project.workspaceId);
            await invoke('save_project', { targetPath: chosenPath, workspaceId: project.workspaceId });
            if (active.current !== project) return;
            project.path = chosenPath;
            setCurrentProjectPath(chosenPath);
            setIsDirty(project.state !== snapshot && !sameProjectValue(project.state, snapshot));
            await addRecentProject(chosenPath, projectName);
        } catch (error) {
            console.error('Failed to save project', error);
            if (!options?.automatic) {
                alert(t(options?.choosePath ? 'project.saveAsFailure' : 'project.saveFailure', { error: localizeAppError(error) }));
            }
        } finally {
            saving.current = false;
            setIsSaving(false);
            setSaveProgress(null);
        }
    }, [addRecentProject, synchronize, t]);

    const saveProjectAs = useCallback(() => saveCurrent(undefined, { choosePath: true }), [saveCurrent]);
    const saveProject = useCallback((path?: string) => saveCurrent(path), [saveCurrent]);

    const closeProject = async () => transitionWorkspace(async () => {
        await invoke('close_project');
        installProject(null, null);
        navigate('/');
    });

    const stepHistory = useCallback((direction: 'undo' | 'redo') => {
        const project = active.current;
        if (!project) return;
        const snapshot = history.current[direction]();
        if (!snapshot) return;
        const state = {
            ...snapshot,
            project_name: project.state.project_name,
            last_modified: nextProjectRevision(project.state.last_modified),
        };
        project.state = state;
        setProjectState(state);
        setIsDirty(true);
        refreshHistoryAvailability();
        dispatchExternalProjectUpdate({ workspace_id: project.workspaceId, state, source: 'history' });
    }, [refreshHistoryAvailability]);

    const undo = useCallback(() => stepHistory('undo'), [stepHistory]);
    const redo = useCallback(() => stepHistory('redo'), [stepHistory]);

    // A save during another edit clears dirty only for the snapshot it captured.
    useEffect(() => {
        if (!isDirty || !currentProjectPath || isSaving) return;
        const id = setTimeout(() => void saveCurrent(currentProjectPath, { automatic: true }), 5000);
        return () => clearTimeout(id);
    }, [currentProjectPath, isDirty, isSaving, projectState, saveCurrent]);

    return (
        <ProjectContext.Provider value={{
            activeWorkspaceId,
            projectState,
            getProjectSnapshot,
            prepareGeneration,
            recentProjects,
            createNewProject,
            openProject,
            openRecentProject,
            removeRecentProject,
            saveProjectAs,
            saveProject,
            closeProject,
            updateProjectState,
            currentProjectPath,
            isDirty,
            undo,
            redo,
            ...historyAvailability,
            isSaving,
            saveProgress,
        }}>
            {children}
        </ProjectContext.Provider>
    );
};

export const useProject = () => {
    const context = useContext(ProjectContext);
    if (context === undefined) throw new Error('useProject must be used within a ProjectProvider');
    return context;
};
