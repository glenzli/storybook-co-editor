import { describe, expect, it, vi } from 'vitest';
import { EditorMenuStore } from './editorMenus';

const sidebar = { id: 'sidebar-page', area: 'editor' } as const;
const canvas = { id: 'canvas-page', area: 'editor' } as const;
const newPage = { id: 'new-page', area: 'editor' } as const;
const header = { id: 'header', area: 'editor' } as const;
const attachment = { id: 'attachment', area: 'studio' } as const;
const model = { id: 'model', area: 'studio' } as const;

describe('editor window transient menus', () => {
  it('switches right-click menus in each direction and retains the exact new page and region', () => {
    const store = new EditorMenuStore();
    const thumbnail = { pageId: 'other-page', index: 2, x: 40, y: 150 };
    const rightImage = { pageId: 'selected-page', index: 1, regionId: 'image-2', x: 590, y: 290 };
    store.update(sidebar, thumbnail);
    expect(store.read(sidebar)).toEqual(thumbnail);

    // The next contextmenu can be delivered without an intervening pointerdown.
    store.update(canvas, rightImage);
    expect(store.read(sidebar)).toBeNull();
    expect(store.read(canvas)).toEqual(rightImage);
    // An old document listener or unmount callback may still dismiss its old owner.
    store.update(sidebar, null);
    expect(store.read(canvas)).toEqual(rightImage);

    const leftImage = { ...rightImage, regionId: 'image-1', x: 380 };
    store.update(canvas, leftImage);
    expect(store.read(canvas)).toEqual(leftImage);
    store.update(sidebar, thumbnail);
    store.update(canvas, null);
    expect(store.read(canvas)).toBeNull();
    expect(store.read(sidebar)).toEqual(thumbnail);
  });

  it('supports repeated toolbar toggles without a stale close dismissing a newly opened menu', () => {
    const store = new EditorMenuStore();
    store.update(canvas, { pageId: 'page', regionId: 'image-2' });
    store.update(canvas, null); // outside-pointer capture
    store.update(newPage, true); // new trigger handler
    store.update(canvas, null); // old popup cleanup
    expect(store.read(newPage)).toBe(true);

    store.update(header, 'publication');
    store.update(newPage, null);
    expect(store.read(newPage)).toBeNull();
    expect(store.read(header)).toBe('publication');
    store.update<string>(header, current => current === 'settings' ? null : 'settings');
    expect(store.read(header)).toBe('settings');
    store.update<string>(header, current => current === 'settings' ? null : 'settings');
    expect(store.read(header)).toBeNull();

    store.update(newPage, true);
    store.update<boolean>(newPage, current => current ? null : true);
    expect(store.read(newPage)).toBeNull();
  });

  it('closes studio menus with the drawer lifecycle while retaining a newly opened canvas menu', () => {
    const store = new EditorMenuStore();
    const changed = vi.fn();
    const unsubscribe = store.subscribe(changed);
    store.update(attachment, true);
    store.update(model, 'quota');
    expect(store.read(attachment)).toBeNull();
    store.update(attachment, null);
    expect(changed).toHaveBeenCalledTimes(2);
    store.closeArea('studio');
    expect(store.read(model)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(3);

    store.update(attachment, true);
    const page = { pageId: 'p1', regionId: 'image-1' };
    store.update(canvas, page);
    store.closeArea('studio');
    expect(store.read(canvas)).toEqual(page);
    expect(store.read(attachment)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(5);
    unsubscribe();
    store.update(canvas, null);
    expect(changed).toHaveBeenCalledTimes(5);
  });

  it('does not share an open menu between editor windows', () => {
    const first = new EditorMenuStore();
    const second = new EditorMenuStore();
    first.update(header, 'settings');
    second.update(newPage, true);
    expect(first.read(header)).toBe('settings');
    expect(first.read(newPage)).toBeNull();
    expect(second.read(newPage)).toBe(true);
    expect(second.read(header)).toBeNull();
  });
});
