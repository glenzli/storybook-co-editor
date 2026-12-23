import { beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));

beforeEach(() => {
  vi.resetModules();
  transport.invoke.mockReset();
});

describe('Storybook window bootstrap', () => {
  it('shares one native invocation and the consumed startup path across StrictMode-style calls', async () => {
    const { getStorybookInstance } = await import('./instance');
    let complete!: (value: unknown) => void;
    transport.invoke.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const first = getStorybookInstance();
    const second = getStorybookInstance();
    expect(first).toBe(second);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('get_storybook_instance');
    complete({ instanceId: 'window-one', assetBase: 'http://127.0.0.1:49217', startupProject: '/books/另一 本.scproj' });
    expect(await first).toEqual({ instanceId: 'window-one', assetBase: 'http://127.0.0.1:49217', startupProject: '/books/另一 本.scproj' });
    expect(await getStorybookInstance()).toBe(await second);
    expect(transport.invoke).toHaveBeenCalledOnce();
  });

  it('allows an explicit retry when the first native bootstrap fails', async () => {
    const { getStorybookInstance } = await import('./instance');
    transport.invoke.mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce({ instanceId: 'window-one', assetBase: 'http://127.0.0.1:49218', startupProject: null });
    await expect(getStorybookInstance()).rejects.toThrow('temporarily unavailable');
    expect(await getStorybookInstance()).toMatchObject({ assetBase: 'http://127.0.0.1:49218', startupProject: null });
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });

  it('opens a new welcome window or an exact selected project path', async () => {
    const { openStorybookWindow } = await import('./instance');
    transport.invoke.mockResolvedValue(undefined);
    await openStorybookWindow(null);
    await openStorybookWindow('/books/Book.scproj');
    expect(transport.invoke.mock.calls).toEqual([
      ['open_storybook_window', { projectPath: null }],
      ['open_storybook_window', { projectPath: '/books/Book.scproj' }],
    ]);
  });
});

describe('workspace asset resolver', () => {
  it('preserves original scopes across ports and workspaces and keeps generated images in their own route', async () => {
    const { createWorkspaceAssets } = await import('./instance');
    const first = createWorkspaceAssets('http://127.0.0.1:49217', 'book one');
    const second = createWorkspaceAssets('http://127.0.0.1:49218', 'book/二');
    const next = createWorkspaceAssets('http://127.0.0.1:49217', 'new-book');
    expect(first.image('cover 一.png')).toBe('http://127.0.0.1:49217/workspaces/book%20one/images/cover%20%E4%B8%80.png');
    expect(second.image('cover 一.png')).toBe('http://127.0.0.1:49218/workspaces/book%2F%E4%BA%8C/images/cover%20%E4%B8%80.png');
    expect(next.image('cover 一.png')).toContain('/workspaces/new-book/images/');
    expect(first.generated('candidate.png')).toBe('http://127.0.0.1:49217/workspaces/book%20one/generated-images/candidate.png');
    expect(['blank://page-id', 'raw.png'].map(first.image)).toEqual([
      'blank://page-id', 'http://127.0.0.1:49217/workspaces/book%20one/images/raw.png',
    ]);
    expect(() => createWorkspaceAssets('http://127.0.0.1:49217', '')).toThrow('PROJECT_WORKSPACE_CHANGED');
    expect(() => createWorkspaceAssets('https://example.com:49217', 'book')).toThrow('STORYBOOK_INSTANCE_INVALID');
  });
});
