import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { useMemo } from 'react';
import { ProjectProvider, useProject } from './ProjectContext';
import WelcomeScreen from './WelcomeScreen';
import EditorScreen from './EditorScreen';
import { useAiSettings } from './components/ai/aiSettings';
import { useStudioModels } from './components/studio/studioModels';
import { createWorkspaceAssets } from './project/instance';
import { KeyboardShortcutProvider } from './components/shortcuts/KeyboardShortcutProvider';
import { AppSettingsProvider } from './components/settings/AppSettings';

function AppRoutes({ ai, models }: { ai: ReturnType<typeof useAiSettings>; models: ReturnType<typeof useStudioModels> }) {
    const { activeWorkspaceId, instance } = useProject();
    const assetBase = instance?.assetBase;
    const assets = useMemo(() => activeWorkspaceId && assetBase ? createWorkspaceAssets(assetBase, activeWorkspaceId) : null,
        [activeWorkspaceId, assetBase]);

    return (
        <Routes>
            <Route path="/" element={<WelcomeScreen />} />
            <Route 
                path="/editor" 
                element={assets ? <EditorScreen key={assets.workspaceId} ai={ai} models={models} assets={assets} /> : <Navigate to="/" replace />}
            />
        </Routes>
    );
}

export default function App() {
    const ai = useAiSettings();
    const models = useStudioModels(ai.settings.enabled, ai.settings.agyEnabled);
    return (
        <KeyboardShortcutProvider>
            <AppSettingsProvider ai={ai} models={models}>
                <BrowserRouter>
                    <ProjectProvider>
                        <AppRoutes ai={ai} models={models} />
                    </ProjectProvider>
                </BrowserRouter>
            </AppSettingsProvider>
        </KeyboardShortcutProvider>
    );
}
