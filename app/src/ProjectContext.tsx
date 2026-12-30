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
import { applyArtworkTransfer, artworkTransferBasis, type ArtworkTransfer } from './project/artworkTransfer';
import type { NewStorybookOptions } from './project/newStorybook';
import { migrateProjectState } from './project/migrate';
import { getArtworkTrashAfterChange, normalizeArtworkTrash } from './project/pageComposition';
import { ProjectHistory, sameProjectContent, sameProjectValue } from './project/history';
import { dispatchExternalProjectUpdate, type ExternalProjectUpdate } from './project/externalUpdates';
import { nextProjectRevision } from './project/reconcile';
import { needsNativeMigration, reconcileNativeSnapshot, synchronizeProject, type ActiveProject } from './project/nativeSync';
import { getStorybookInstance, openStorybookWindow, type StorybookInstance } from './project/instance';
import { canDispatchAppShortcut, readShortcutDispatchContext, shortcutActionForEvent } from './editor/keyboardShortcuts';
import { useKeyboardShortcuts } from './components/shortcuts/KeyboardShortcutProvider';
import {
    loadRecentProjects,
    rememberRecentProject,
    forgetRecentProject,
    type RecentProject,
} from './project/recentProjects';

interface ProjectGuard {
    workspaceId?: string;
    expectedLastModified?: string;
    versionKind?: ActiveProject['versionKind'];
}

interface ArtworkTransferGuard {
    workspaceId: string;
    expectedLastModified: string;
    signal?: AbortSignal;
}

type ProjectUpdate = Partial<ProjectState> | ((state: ProjectState) => Partial<ProjectState>);
type ConversationFlush = (mode: 'switch' | 'save-as') => Promise<() => void>;

interface ProjectContextType {
    instance: StorybookInstance | null;
    instanceError: string | null;
    retryInstance: () => void;
    activeWorkspaceId: string | null;
    projectState: ProjectState | null;
    getProjectSnapshot: () => ProjectInfo | null;
    prepareGeneration: (workspaceId: string, expectedLastModified?: string) => Promise<{ workspaceId: string }>;
    registerConversationFlush: (workspaceId: string, flush: ConversationFlush) => () => void;
    recentProjects: RecentProject[];
    createNewProject: (options: NewStorybookOptions) => Promise<void>;
    openProject: () => Promise<void>;
    openNewWindow: () => Promise<void>;
    openRecentProject: (path: string) => Promise<void>;
    removeRecentProject: (path: string) => Promise<void>;
    saveProjectAs: () => Promise<void>;
    saveProject: (path?: string) => Promise<void>;
    closeProject: () => Promise<void>;
    updateProjectState: (update: ProjectUpdate, guard?: ProjectGuard) => ProjectState | null;
    transferArtwork: (transfer: ArtworkTransfer, guard: ArtworkTransferGuard) => Promise<ArtworkTransfer>;
    markVersionMetadataDirty: (workspaceId: string) => void;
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

export const ProjectProvider = ({ children }: { children: ReactNode }) => {
    const { t } = useTranslation();
    const { overrides: shortcuts } = useKeyboardShortcuts();
    const navigate = useNavigate();
    const [instance, setInstance] = useState<StorybookInstance | null>(null);
    const [instanceError, setInstanceError] = useState<string | null>(null);
    const [bootstrapGeneration, setBootstrapGeneration] = useState(0);
    const startupHandled = useRef(false);
    const windowAction = useRef(false);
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
    const transferringArtwork = useRef<{ project: ActiveProject; transfer: ArtworkTransfer } | null>(null);
    const saving = useRef(false);
    const changingWorkspace = useRef(false);
    const conversationFlush = useRef<{ workspaceId: string; flush: ConversationFlush } | null>(null);

    const registerConversationFlush = useCallback((workspaceId: string, flush: ConversationFlush) => {
        const registration = { workspaceId, flush };
        conversationFlush.current = registration;
        return () => {
            if (conversationFlush.current === registration) conversationFlush.current = null;
        };
    }, []);

    const flushConversation = useCallback(async (mode: 'switch' | 'save-as') => {
        const registration = conversationFlush.current;
        return registration?.workspaceId === active.current?.workspaceId && registration
            ? registration.flush(mode) : undefined;
    }, []);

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
            needsMigration: needsNativeMigration(info.state, state),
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
        const pending = transferringArtwork.current;
        if (pending?.project === project && !sameProjectValue(
            artworkTransferBasis(current, pending.transfer), artworkTransferBasis(state, pending.transfer),
        )) throw new Error('ARTWORK_TRANSFER_BUSY');
        state.trashed_images = patch.trashed_images === undefined
            ? getArtworkTrashAfterChange(current, state) : normalizeArtworkTrash(state);
        if (sameProjectValue(current, state)) return current;
        state.last_modified = sameProjectContent(current, state) ? current.last_modified : nextProjectRevision(current.last_modified);
        project.state = state;
        if (guard?.versionKind) project.versionKind = guard.versionKind;
        history.current.push(state);
        setProjectState(state);
        setIsDirty(true);
        refreshHistoryAvailability();
        return state;
    }, [refreshHistoryAvailability]);

    const markVersionMetadataDirty = useCallback((workspaceId: string) => {
        const project = active.current;
        if (project?.workspaceId !== workspaceId) return;
        project.versionMetadataRevision = (project.versionMetadataRevision ?? 0) + 1;
        setIsDirty(true);
    }, []);

    const acceptNativeUpdate = useCallback((project: ActiveProject, update: ExternalProjectUpdate) => {
        if (active.current !== project) return;
        const result = reconcileNativeSnapshot(project, update);
        if (!result) return;
        const { state, conflict } = result;
        history.current.push(state);
        setProjectState(state);
        setIsDirty(true);
        refreshHistoryAvailability();
        dispatchExternalProjectUpdate({ ...update, state });
        if (conflict) alert(t('project.concurrentEditConflict', {
            defaultValue: 'An external update overlapped with your edits. Your edits were kept.',
        }));
    }, [refreshHistoryAvailability, t]);

    const synchronize = useCallback((workspaceId: string): Promise<ProjectState> => {
        const task = syncTail.current.then(async () => {
            const project = active.current;
            if (project?.workspaceId !== workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
            return synchronizeProject(project, () => active.current === project,
                update => acceptNativeUpdate(project, update));
        });
        syncTail.current = task.catch(() => undefined);
        return task;
    }, [acceptNativeUpdate]);

    const transferArtwork = useCallback(async (transfer: ArtworkTransfer, guard: ArtworkTransferGuard) => {
        const project = active.current;
        const isCurrent = () => active.current === project && !changingWorkspace.current;
        if (project?.workspaceId !== guard.workspaceId || !isCurrent()) throw new Error('PROJECT_WORKSPACE_CHANGED');
        if (project.state.last_modified !== guard.expectedLastModified) throw new Error('STALE_PROJECT_STATE');
        const basis = artworkTransferBasis(project.state, transfer);
        const accept = (update: ExternalProjectUpdate) => acceptNativeUpdate(project, update);
        const task = syncTail.current.then(async () => {
            guard.signal?.throwIfAborted();
            await synchronizeProject(project, isCurrent, accept);
            guard.signal?.throwIfAborted();
            if (!isCurrent()) throw new Error('PROJECT_WORKSPACE_CHANGED');
            const before = project.state;
            if (!sameProjectValue(before, project.nativeState)
                || !sameProjectValue(basis, artworkTransferBasis(before, transfer))) throw new Error('STALE_PROJECT_STATE');
            const result = applyArtworkTransfer(before, transfer);
            const state = { ...result.state, last_modified: nextProjectRevision(before.last_modified) };

            // Publish one exact revision before exposing the transfer to Undo. The native save
            // records both endpoints against the same before state and rolls back a failed write.
            transferringArtwork.current = { project, transfer };
            project.publishing = state;
            try {
                await invoke('update_project_state', {
                    state, workspaceId: project.workspaceId, expectedLastModified: before.last_modified,
                    artworkTransfer: result.transfer,
                });
                project.publishing = undefined;
                accept({ workspace_id: project.workspaceId, state, source: 'artwork-transfer', artworkTransfer: result.transfer });
                return result.transfer;
            } finally {
                transferringArtwork.current = null;
                project.publishing = undefined;
                const deferred = project.deferredNativeUpdate;
                project.deferredNativeUpdate = undefined;
                if (deferred) accept(deferred);
            }
        });
        syncTail.current = task.catch(() => undefined);
        return task;
    }, [acceptNativeUpdate]);

    const prepareGeneration = useCallback(async (workspaceId: string, expectedLastModified?: string) => {
        const verifySnapshot = () => {
            const snapshot = getProjectSnapshot();
            if (changingWorkspace.current || snapshot?.workspace_id !== workspaceId) throw new Error('PROJECT_CHANGED');
            if (expectedLastModified !== undefined && snapshot.state.last_modified !== expectedLastModified) throw new Error('STALE_PROJECT_STATE');
        };

        verifySnapshot();
        const published = await synchronize(workspaceId);
        verifySnapshot();
        if (expectedLastModified !== undefined && published.last_modified !== expectedLastModified) throw new Error('STALE_PROJECT_STATE');
        return { workspaceId };
    }, [getProjectSnapshot, synchronize]);

    useEffect(() => {
        let disposed = false;
        const refresh = () => { void loadRecentProjects().then(projects => {
            if (!disposed) setRecentProjects(projects);
        }).catch(console.error); };
        refresh();
        window.addEventListener('focus', refresh);
        return () => { disposed = true; window.removeEventListener('focus', refresh); };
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
                acceptNativeUpdate(project, event.payload);
            }),
        ];
        return () => {
            disposed = true;
            for (const stop of unlisten) void stop.then(unsubscribe => unsubscribe()).catch(console.error);
        };
    }, [acceptNativeUpdate]);

    useEffect(() => {
        if (!activeWorkspaceId || !projectState) return;
        const id = setTimeout(() => {
            void synchronize(activeWorkspaceId).catch(error => {
                if (!/STALE_PROJECT_STATE|PROJECT_CONFLICT|PROJECT_WORKSPACE_CHANGED/.test(String(error))) {
                    console.error('Failed to synchronize project', error);
                }
            });
        }, active.current?.versionKind ? 0 : 300);
        return () => clearTimeout(id);
    }, [projectState, activeWorkspaceId, synchronize]);

    const addRecentProject = useCallback(async (path: string, name: string) => {
        setRecentProjects(await rememberRecentProject(path, name));
    }, []);

    const removeRecentProject = async (path: string) => {
        setRecentProjects(await forgetRecentProject(path));
    };

    const transitionWorkspace = useCallback(async (action: () => Promise<void>) => {
        if (changingWorkspace.current || saving.current || transferringArtwork.current) return;
        changingWorkspace.current = true;
        let release: (() => void) | undefined;
        try {
            release = await flushConversation('switch');
            await action();
        } finally {
            changingWorkspace.current = false;
            release?.();
        }
    }, [flushConversation]);

    const createNewProject = async (options: NewStorybookOptions) => {
        if (changingWorkspace.current || saving.current) throw new Error(t('newStorybook.workspaceBusy'));
        await transitionWorkspace(async () => {
            await getStorybookInstance();
            const info = await invoke<ProjectInfo>('create_project', { options });
            installProject(info, null);
            navigate('/editor');
        });
    };

    const loadProject = useCallback(async (path: string) => transitionWorkspace(async () => {
        await getStorybookInstance();
        const info = await invoke<ProjectInfo>('open_project', { archivePath: path });
        installProject(info, path);
        navigate('/editor');
        await addRecentProject(path, info.state.project_name);
    }), [addRecentProject, installProject, navigate, transitionWorkspace]);

    useEffect(() => {
        let disposed = false;
        void getStorybookInstance().then(async info => {
            if (disposed) return;
            setInstance(info);
            setInstanceError(null);
            if (startupHandled.current) return;
            startupHandled.current = true;
            if (info.startupProject) {
                try {
                    await loadProject(info.startupProject);
                } catch (error) {
                    alert(t('project.openFailure', { error: localizeAppError(error) }));
                }
            }
        }).catch(error => {
            if (!disposed) setInstanceError(localizeAppError(error));
        });
        return () => { disposed = true; };
    }, [bootstrapGeneration, loadProject, t]);

    const retryInstance = () => {
        setInstanceError(null);
        setBootstrapGeneration(generation => generation + 1);
    };

    const openProject = useCallback(async () => {
        if (windowAction.current) return;
        windowAction.current = true;
        const inEditor = Boolean(active.current);
        try {
            await getStorybookInstance();
            const path = await open({ filters: [{ name: t('common.projectFile'), extensions: ['scproj'] }] });
            if (typeof path === 'string') {
                if (inEditor) await openStorybookWindow(path);
                else await loadProject(path);
            }
        } catch (error) {
            console.error('Failed to open project', error);
            alert(t('project.openFailure', { error: localizeAppError(error) }));
        } finally {
            windowAction.current = false;
        }
    }, [loadProject, t]);

    const openNewWindow = useCallback(async () => {
        if (windowAction.current) return;
        windowAction.current = true;
        try {
            await getStorybookInstance();
            await openStorybookWindow(null);
        } catch (error) {
            alert(t('project.windowOpenFailure', { error: localizeAppError(error) }));
        } finally {
            windowAction.current = false;
        }
    }, [t]);

    useEffect(() => {
        const keydown = (event: KeyboardEvent) => {
            const shortcut = shortcutActionForEvent(shortcuts, event);
            if ((shortcut !== 'newWindow' && shortcut !== 'openProject') || !canDispatchAppShortcut(shortcut, readShortcutDispatchContext(event), event)) return;
            event.preventDefault();
            if (!event.repeat) void (shortcut === 'newWindow' ? openNewWindow() : openProject());
        };
        window.addEventListener('keydown', keydown);
        return () => window.removeEventListener('keydown', keydown);
    }, [openNewWindow, openProject, shortcuts]);

    const openRecentProject = async (path: string) => {
        try {
            await getStorybookInstance();
            if (active.current) await openStorybookWindow(path);
            else await loadProject(path);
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
        let releaseConversation: (() => void) | undefined;
        try {
            const targetPath = options?.choosePath ? null : (path || project.path);
            const chosenPath = targetPath || await save({ filters: [{ name: t('common.projectFile'), extensions: ['scproj'] }] });
            if (!chosenPath || active.current !== project) return;
            if (chosenPath !== project.path) releaseConversation = await flushConversation('save-as');
            const filename = chosenPath.split(/[/\\]/).pop() || 'Untitled';
            const projectName = filename.replace(/\.scproj$/i, '');
            if (project.state.project_name !== projectName) {
                project.state = { ...project.state, project_name: projectName };
                setProjectState(project.state);
            }
            const snapshot = await synchronize(project.workspaceId);
            const versionsRevision = project.versionMetadataRevision;
            await invoke('save_project', { targetPath: chosenPath, workspaceId: project.workspaceId });
            if (active.current !== project) return;
            project.path = chosenPath;
            setCurrentProjectPath(chosenPath);
            setIsDirty(project.versionMetadataRevision !== versionsRevision || (project.state !== snapshot && !sameProjectValue(project.state, snapshot)));
            await addRecentProject(chosenPath, projectName);
        } catch (error) {
            console.error('Failed to save project', error);
            if (!options?.automatic) {
                alert(t(options?.choosePath ? 'project.saveAsFailure' : 'project.saveFailure', { error: localizeAppError(error) }));
            }
        } finally {
            releaseConversation?.();
            saving.current = false;
            setIsSaving(false);
            setSaveProgress(null);
        }
    }, [addRecentProject, flushConversation, synchronize, t]);

    const saveProjectAs = useCallback(() => saveCurrent(undefined, { choosePath: true }), [saveCurrent]);
    const saveProject = useCallback((path?: string) => saveCurrent(path), [saveCurrent]);

    const closeProject = async () => {
        try {
            await transitionWorkspace(async () => {
                await invoke('close_project');
                installProject(null, null);
                navigate('/');
            });
        } catch (error) {
            alert(localizeAppError(error));
        }
    };

    const stepHistory = useCallback((direction: 'undo' | 'redo') => {
        const project = active.current;
        if (!project) return;
        const step = () => {
            if (active.current !== project) return;
            const snapshot = history.current[direction]();
            if (!snapshot) return;
            const state = {
                ...snapshot,
                project_name: project.state.project_name,
                last_modified: nextProjectRevision(project.state.last_modified),
            };
            state.trashed_images = normalizeArtworkTrash(state);
            project.state = state;
            setProjectState(state);
            setIsDirty(true);
            refreshHistoryAvailability();
            dispatchExternalProjectUpdate({ workspace_id: project.workspaceId, state, source: 'history' });
        };
        if (transferringArtwork.current?.project === project) void syncTail.current.then(step);
        else step();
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
            instance,
            instanceError,
            retryInstance,
            activeWorkspaceId,
            projectState,
            getProjectSnapshot,
            prepareGeneration,
            registerConversationFlush,
            recentProjects,
            createNewProject,
            openProject,
            openNewWindow,
            openRecentProject,
            removeRecentProject,
            saveProjectAs,
            saveProject,
            closeProject,
            updateProjectState,
            transferArtwork,
            markVersionMetadataDirty,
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
