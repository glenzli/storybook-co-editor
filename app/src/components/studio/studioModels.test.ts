import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import type { useAiSettings } from '../ai/aiSettings';
import type { CodexModelOption } from '../ai/codexModels';
import { captureStudioModelPreferences, codexModelParams, groupAgyModels, isStudioSelectionAvailable, modelEfforts, polishDraftSelection,
  selectAgyModel, selectionForAgyId, studioModelName, studioModelOption, useStudioModels } from './studioModels';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
interface EditorRouteProps {
  ai: ReturnType<typeof useAiSettings>;
  models: ReturnType<typeof useStudioModels>;
}
const navigation = vi.hoisted(() => ({ path: '/', workspaceId: null as string | null, editor: null as EditorRouteProps | null }));
// Drive the actual catalog effects with controllable native promises.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const states = new Map<number, unknown>();
  const refs = new Map<number, { current: unknown }>();
  const effects = new Map<number, { deps: readonly unknown[]; setup: () => (() => void) | void; dispose?: () => void }>();
  let pending: (() => void)[] = [];
  return {
    begin: () => { cursor = 0; },
    flush: () => { const next = pending; pending = []; next.forEach(effect => effect()); },
    reset: () => { effects.forEach(effect => effect.dispose?.()); states.clear(); refs.clear(); effects.clear(); pending = []; },
    replayEffects: () => {
      effects.forEach(effect => effect.dispose?.());
      effects.forEach(effect => { effect.dispose = effect.setup() || undefined; });
    },
    useRef<T>(initial: T) {
      const key = cursor++;
      if (!refs.has(key)) refs.set(key, { current: initial });
      return refs.get(key) as { current: T };
    },
    useState<T>(initial: T | (() => T)) {
      const key = cursor++;
      if (!states.has(key)) states.set(key, typeof initial === 'function' ? (initial as () => T)() : initial);
      return [states.get(key), (next: T | ((previous: T) => T)) => states.set(key,
        typeof next === 'function' ? (next as (previous: T) => T)(states.get(key) as T) : next)] as const;
    },
    useEffect(effect: () => (() => void) | void, deps: readonly unknown[]) {
      const key = cursor++;
      const previous = effects.get(key);
      if (previous && deps.length === previous.deps.length && deps.every((value, index) => Object.is(value, previous.deps[index]))) return;
      pending.push(() => {
        previous?.dispose?.();
        effects.set(key, { deps, setup: effect, dispose: effect() || undefined });
      });
    },
  };
});
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(),
  useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect,
  useMemo: (compute: () => unknown) => compute(), useCallback: (callback: unknown) => callback,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
// Render App and its catalog owner while keeping navigation and unrelated UI providers isolated.
vi.mock('react-router-dom', async () => {
  const { Children, isValidElement } = await import('react');
  return {
    BrowserRouter: ({ children }: { children: ReactNode }) => children,
    Routes: ({ children }: { children: ReactNode }) => {
      for (const route of Children.toArray(children)) {
        if (isValidElement<{ path: string; element: ReactNode }>(route) && route.props.path === navigation.path) return route.props.element;
      }
      return null;
    },
    Route: () => null,
    Navigate: () => null,
  };
});
vi.mock('../../ProjectContext', () => ({
  ProjectProvider: ({ children }: { children: ReactNode }) => children,
  useProject: () => ({ activeWorkspaceId: navigation.workspaceId,
    instance: { instanceId: 'window-fixture', assetBase: 'http://127.0.0.1:18650', startupProject: null } }),
}));
vi.mock('../shortcuts/KeyboardShortcutProvider', () => ({
  KeyboardShortcutProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../settings/AppSettings', () => ({
  AppSettingsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../WelcomeScreen', async () => {
  const { createElement } = await import('react');
  return { default: () => createElement('main', { 'data-route': 'welcome' }) };
});
vi.mock('../../EditorScreen', async () => {
  const { createElement } = await import('react');
  return { default: (props: EditorRouteProps) => {
    navigation.editor = props;
    return createElement('main', { 'data-route': 'editor' });
  } };
});

const row = (model: string, displayName: string): CodexModelOption => ({ model, displayName, description: '', isDefault: false });
const agyModels = [row('gemini-4-neon-high', 'Gemini Neon (High)'), row('gemini-4-neon-xhigh', 'Gemini Neon (XHigh)'),
  row('gemini-4-neon-medium', 'Gemini Neon (Medium)'), row('gemini-4-neon-low', 'Gemini Neon (Low)'),
  row('gemini-4-carbon-medium', 'Gemini Carbon (Medium)'), row('gemini-4-carbon-high', 'Gemini Carbon (High)'),
  row('gemini-4-carbon-low', 'Gemini Carbon (Low)'), row('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'),
  row('gemini-pro-orchestrator', 'Orchestrator (Carbon)')];
const codexModels = [{ ...row('gpt-6.2-sol', 'GPT-6.2-Sol'), supportedReasoningEfforts: ['low', 'medium', 'high', 'max'], defaultReasoningEffort: 'medium' }];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: string) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function installStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  vi.stubGlobal('localStorage', { get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) });
}

function setup() {
  installStorage();
  return (enabled = true, agyEnabled = true) => {
    hooks.begin();
    const result = useStudioModels(enabled, agyEnabled);
    hooks.flush();
    return result;
  };
}

function renderApp(path: '/' | '/editor', workspaceId: string | null = null) {
  navigation.path = path;
  navigation.workspaceId = workspaceId;
  navigation.editor = null;
  hooks.begin();
  const markup = renderToStaticMarkup(createElement(App));
  hooks.flush();
  return markup;
}

function callsFor(provider: 'codex' | 'agy') {
  return transport.invoke.mock.calls.filter(([command]) => command === `list_${provider}_models`);
}

afterEach(() => { hooks.reset(); transport.invoke.mockReset(); vi.unstubAllGlobals(); navigation.editor = null; });

describe('AGY catalog choices', () => {
  it('groups only listed reasoning variants, retaining exact native IDs and distinct orchestrators', () => {
    const catalog = groupAgyModels(agyModels);
    expect(catalog.map(option => option.displayName)).toEqual(['Gemini Neon', 'Gemini Carbon', 'Orchestrator (Neon)', 'Orchestrator (Carbon)']);
    const [neon, carbon, orchestrator] = catalog;
    expect(modelEfforts(neon)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(modelEfforts(carbon)).toEqual(['low', 'medium', 'high']);
    expect(modelEfforts(orchestrator)).toEqual([]);
    expect(selectAgyModel(neon)).toEqual(selectionForAgyId('gemini-4-neon-high'));
    expect(selectAgyModel(neon, 'xhigh')).toEqual({ provider: 'agy', model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
    expect(selectAgyModel(orchestrator)).toEqual({ provider: 'agy', model: 'gemini-pro-orchestrator-neon', effort: undefined });
    expect(studioModelName(catalog, selectionForAgyId('gemini-4-neon-xhigh'), true)).toBe('Gemini Neon (XHigh)');
    expect(isStudioSelectionAvailable(catalog, selectionForAgyId('gemini-4-carbon-xhigh'))).toBe(false);
    expect(isStudioSelectionAvailable(catalog, { ...selectionForAgyId('gemini-4-neon-high'), effort: 'max' })).toBe(false);
  });

  it('creates a preset selection only for an explicit polish action', () => {
    expect(polishDraftSelection(null, true)).toBeNull();
    expect(polishDraftSelection('gemini-4-neon-medium', false)).toBeNull();
    expect(polishDraftSelection('gemini-4-neon-medium', true)).toEqual({ provider: 'agy', model: 'gemini-4-neon-medium', effort: 'medium' });
    expect(() => codexModelParams(selectionForAgyId('gemini-4-neon-medium'))).toThrow('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
  });

  it('keeps provider and effort fixed in the current window while sharing defaults with a newly opened window', async () => {
    const render = setup();
    transport.invoke.mockImplementation(command => Promise.resolve(command === 'list_codex_models' ? codexModels : agyModels));
    render();
    await vi.waitFor(() => expect(render().catalog.length).toBeGreaterThan(1));
    const models = render();
    const neon = studioModelOption(models.catalog, selectionForAgyId('gemini-4-neon-high'))!;
    models.setModel(neon);
    models.setEffort('xhigh', neon);
    expect(render().selection).toEqual(selectionForAgyId('gemini-4-neon-xhigh'));
    const secondWindow = captureStudioModelPreferences(localStorage);
    secondWindow.setItem('storybook-studio-provider', 'codex');
    secondWindow.setItem('storybook-studio-model.effort.gpt-6.2-sol', 'max');
    secondWindow.setItem('storybook-studio-agy-model', 'gemini-4-neon-low');
    expect(render().selection).toEqual(selectionForAgyId('gemini-4-neon-xhigh'));
    expect(render().codexSelection).toEqual({ model: 'gpt-6.2-sol', effort: 'high' });
    const thirdWindow = captureStudioModelPreferences(localStorage);
    expect(thirdWindow.getItem('storybook-studio-provider')).toBe('codex');
    expect(thirdWindow.getItem('storybook-studio-model.effort.gpt-6.2-sol')).toBe('max');
    expect(thirdWindow.getItem('storybook-studio-agy-model')).toBe('gemini-4-neon-low');
  });

  it('keeps Codex usable independently, preserves a selected AGY ID during refresh or failure, and invalidates only the changed runtime', async () => {
    const render = setup();
    const codex = deferred<CodexModelOption[]>();
    const agy = deferred<CodexModelOption[]>();
    transport.invoke.mockImplementation(command => command === 'list_codex_models' ? codex.promise : agy.promise);
    expect(render().codex.loading).toBe(true);
    codex.resolve(codexModels);
    await vi.waitFor(() => expect(render().codexAvailable).toBe(true));
    expect(render().agy.loading).toBe(true);
    expect(render().selection).toEqual({ model: 'gpt-6.2-sol', effort: 'high' });
    agy.resolve(agyModels);
    await vi.waitFor(() => expect(render().agy.rows).toEqual(agyModels));
    let models = render();
    const neon = studioModelOption(models.catalog, selectionForAgyId('gemini-4-neon-high'))!;
    models.setModel(neon);
    models.setEffort('xhigh', neon);
    models = render();
    const original = selectionForAgyId('gemini-4-neon-xhigh');
    expect(models.selection).toEqual(original);
    expect(models.codexSelection).toEqual({ model: 'gpt-6.2-sol', effort: 'high' });
    expect(models.canUse(models.selection)).toBe(true);
    const refresh = deferred<CodexModelOption[]>();
    transport.invoke.mockImplementation(command => command === 'list_agy_models' ? refresh.promise : Promise.resolve(codexModels));
    models.retry('agy');
    expect(render().agy.loading).toBe(true);
    expect(render().agy.runtimeRevision).toBe(0);
    expect(render().canUse(original)).toBe(true);
    refresh.reject('AGY_MODEL_LIST_FAILED');
    await vi.waitFor(() => expect(render().agy.error).toBe('AGY_MODEL_LIST_FAILED'));
    expect(render().selection).toEqual(original);
    expect(render().canUse(original)).toBe(false);
    expect(render().codexAvailable).toBe(true);
    transport.invoke.mockImplementation(command => command === 'list_agy_models' ? Promise.resolve(agyModels) : Promise.resolve(codexModels));
    render().retry('agy');
    await vi.waitFor(() => expect(render().canUse(original)).toBe(true));
    const changedRuntime = deferred<CodexModelOption[]>();
    transport.invoke.mockImplementation(command => command === 'list_agy_models' ? changedRuntime.promise : Promise.resolve(codexModels));
    render().retry('agy', true);
    expect(render().agy.loading).toBe(true);
    expect(render().agy.runtimeRevision).toBeGreaterThan(0);
    expect(render().codex.runtimeRevision).toBe(0);
    expect(render().canUse(original)).toBe(false);
    expect(render().codexAvailable).toBe(true);
    changedRuntime.resolve(agyModels.slice(1));
    await vi.waitFor(() => expect(render().agy.loading).toBe(false));
    expect(render(true, false).selection).toEqual({ model: 'gpt-6.2-sol', effort: 'high' });
  });
});

describe('Application model-catalog lifecycle', () => {
  it('preloads both enabled providers on Welcome, deduplicates StrictMode, and retains results across projects', async () => {
    installStorage({ 'storybook-ai-enabled': 'true', 'storybook-ai-agy-enabled': 'true' });
    const codex = deferred<CodexModelOption[]>();
    const agy = deferred<CodexModelOption[]>();
    transport.invoke.mockImplementation(command => command === 'list_codex_models' ? codex.promise : agy.promise);

    expect(renderApp('/')).toContain('data-route="welcome"');
    expect(transport.invoke.mock.calls.map(([command]) => command)).toEqual(['list_codex_models', 'list_agy_models']);
    // StrictMode replays setup, cleanup and setup while retaining refs.
    hooks.replayEffects();
    expect(transport.invoke).toHaveBeenCalledTimes(2);

    codex.resolve(codexModels);
    await vi.waitFor(() => {
      expect(renderApp('/editor', 'book-one')).toContain('data-route="editor"');
      expect(navigation.editor?.models.codex.rows).toEqual(codexModels);
      expect(navigation.editor?.models.agy.loading).toBe(true);
    });
    agy.resolve(agyModels);
    await vi.waitFor(() => {
      renderApp('/editor', 'book-one');
      expect(navigation.editor?.models.agy.rows).toEqual(agyModels);
    });
    const ready = navigation.editor!.models;
    expect(renderApp('/')).toContain('data-route="welcome"');
    renderApp('/editor', 'book-two');
    expect(navigation.editor?.models.codex.rows).toBe(ready.codex.rows);
    expect(navigation.editor?.models.agy.rows).toBe(ready.agy.rows);
    expect(transport.invoke).toHaveBeenCalledTimes(2);

    const refresh = deferred<CodexModelOption[]>();
    transport.invoke.mockImplementation(command => command === 'list_agy_models' ? refresh.promise : Promise.resolve(codexModels));
    navigation.editor!.models.retry('agy');
    renderApp('/');
    renderApp('/editor', 'book-three');
    expect(navigation.editor?.models.agy.loading).toBe(true);
    expect(navigation.editor?.models.agy.rows).toBe(ready.agy.rows);
    expect(callsFor('agy')).toHaveLength(2);
    expect(callsFor('codex')).toHaveLength(1);
    refresh.reject('AGY_MODEL_LIST_FAILED');
    await vi.waitFor(() => {
      renderApp('/');
      renderApp('/editor', 'book-four');
      expect(navigation.editor?.models.agy.error).toBe('AGY_MODEL_LIST_FAILED');
    });
    expect(navigation.editor?.models.codexAvailable).toBe(true);
    expect(callsFor('agy')).toHaveLength(2);
    transport.invoke.mockResolvedValue(agyModels);
    navigation.editor!.models.retry('agy');
    await vi.waitFor(() => {
      renderApp('/editor', 'book-four');
      expect(navigation.editor?.models.agy.rows).toEqual(agyModels);
      expect(navigation.editor?.models.agy.error).toBeNull();
    });
    expect(callsFor('agy')).toHaveLength(3);
  });

  it('respects the master and optional provider settings at startup and on changes', async () => {
    installStorage({ 'storybook-ai-enabled': 'false', 'storybook-ai-agy-enabled': 'false' });
    transport.invoke.mockImplementation(command => Promise.resolve(command === 'list_codex_models' ? codexModels : agyModels));
    renderApp('/');
    hooks.replayEffects();
    renderApp('/editor', 'book');
    expect(transport.invoke).not.toHaveBeenCalled();
    navigation.editor!.ai.setEnabled(true);
    await vi.waitFor(() => {
      renderApp('/editor', 'book');
      expect(navigation.editor?.models.codexAvailable).toBe(true);
    });
    expect(callsFor('codex')).toHaveLength(1);
    expect(callsFor('agy')).toHaveLength(0);
    navigation.editor!.ai.setAgyEnabled(true);
    await vi.waitFor(() => {
      renderApp('/editor', 'book');
      expect(navigation.editor?.models.agy.rows).toEqual(agyModels);
    });
    expect(callsFor('agy')).toHaveLength(1);
    navigation.editor!.ai.setEnabled(false);
    renderApp('/');
    renderApp('/editor', 'another');
    expect(navigation.editor?.models.catalog).toEqual([]);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });

  it.for(['codex', 'agy'] as const)('starts a fresh %s request for a path change while an old refresh is still pending', async provider => {
    const render = setup();
    const previousRows = provider === 'codex' ? codexModels : agyModels;
    const freshRows = [row(provider === 'codex' ? 'gpt-fresh' : 'gemini-fresh-high', 'Fresh')];
    const oldRefresh = deferred<CodexModelOption[]>();
    const changedPath = deferred<CodexModelOption[]>();
    const commandForProvider = `list_${provider}_models`;
    let providerRequests = 0;
    transport.invoke.mockImplementation(command => {
      if (command !== commandForProvider) return Promise.resolve(command === 'list_codex_models' ? codexModels : agyModels);
      providerRequests++;
      if (providerRequests === 1) return Promise.resolve(previousRows);
      return providerRequests === 2 ? oldRefresh.promise : changedPath.promise;
    });
    render();
    await vi.waitFor(() => expect(render()[provider].rows).toEqual(previousRows));
    render().retry(provider);
    expect(render()[provider].rows).toEqual(previousRows);
    expect(render()[provider].loading).toBe(true);
    expect(callsFor(provider)).toHaveLength(2);

    render().retry(provider, true);
    expect(render()[provider].rows).toEqual([]);
    expect(render()[provider].runtimeRevision).toBeGreaterThan(0);
    expect(callsFor(provider)).toHaveLength(3);
    changedPath.resolve(freshRows);
    await vi.waitFor(() => expect(render()[provider].rows).toEqual(freshRows));
    oldRefresh.resolve(previousRows);
    await Promise.resolve();
    expect(render()[provider].rows).toEqual(freshRows);
    expect(render()[provider].loading).toBe(false);
    expect(callsFor(provider === 'codex' ? 'agy' : 'codex')).toHaveLength(1);
  });
});
