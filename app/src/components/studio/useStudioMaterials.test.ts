import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { MAX_STUDIO_ATTACHMENTS, MAX_STUDIO_REFERENCES, type StudioDockProps } from '../../storyboard/contract';
import { buildStudioContext } from '../../storyboard/preview';
import { useStudioMaterials } from './useStudioMaterials';

const transport = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: transport.open }));
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const workspaceId = 'picture-book';
const pageId = 'body-page';
const language = 'en-US';
const revision = 'revision-1';
const reference = (number: number) => `style-ref-${number.toString(16).padStart(64, '0')}.png`;

function setup(references: string[] = []) {
  const project: ProjectState = {
    project_name: 'Lantern', last_modified: revision, canvas_width: 512, canvas_height: 512,
    visible_images: ['cover.png', 'lantern.png'], trashed_images: [], default_language: language,
    languages: { [language]: createProjectLanguage(language, '[Cover]\nLantern\n[1]\nA lantern on the river') },
    storyboard: { page_ids: ['cover-page', pageId], scenes: {}, source: '', style: 'Watercolor', references },
  };
  const apply = vi.fn<StudioDockProps['apply']>();
  const prepareGeneration = vi.fn<StudioDockProps['prepareGeneration']>().mockResolvedValue({ workspaceId });
  const context = () => buildStudioContext({ workspace_id: workspaceId, state: project }, language, pageId);
  const host = { project, workspaceId, apply, context, prepareGeneration };

  let materials!: ReturnType<typeof useStudioMaterials>;
  function Session() {
    materials = useStudioMaterials(() => host);
    return null;
  }
  renderToStaticMarkup(createElement(Session));
  return { materials, apply, prepareGeneration, changeRevision: () => { project.last_modified = 'revision-2'; } };
}

beforeEach(() => {
  transport.invoke.mockReset();
  transport.open.mockReset();
});

describe('Studio one-turn image attachments', () => {
  it('imports a full draft independently of saved references and releases only sent or detached draft slots', async () => {
    const savedStyle = Array.from({ length: MAX_STUDIO_REFERENCES }, (_, index) => reference(index + 1));
    const { materials, apply } = setup(savedStyle);
    const attached = Array.from({ length: MAX_STUDIO_ATTACHMENTS }, (_, index) => reference(index + 20));
    for (const filename of attached) transport.invoke.mockResolvedValueOnce(filename);

    await materials.importPaths(attached.map((_, index) => `/pictures/attachment-${index}.png`));
    expect(transport.invoke).toHaveBeenCalledTimes(MAX_STUDIO_ATTACHMENTS);
    expect(transport.invoke).toHaveBeenNthCalledWith(1, 'storyboard_import_reference', {
      workspaceId, path: '/pictures/attachment-0.png',
    });
    await materials.pasteAttachment();
    expect(transport.invoke).toHaveBeenCalledTimes(MAX_STUDIO_ATTACHMENTS);

    materials.consumeAttachments(attached.slice(0, 2));
    transport.invoke.mockResolvedValueOnce(reference(60));
    await materials.pasteAttachment();
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_import_reference', { workspaceId, clipboard: true });
    expect(materials.reuseAttachment(reference(61))).toBe(true);
    expect(materials.reuseAttachment(reference(62))).toBe(false);
    materials.removeAttachment(attached[2]);
    expect(materials.reuseAttachment(reference(62))).toBe(true);
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps deliberate style imports persistent while the composer image chooser remains local to the draft', async () => {
    const { materials, apply } = setup([reference(1)]);
    transport.open.mockResolvedValueOnce(['/pictures/one-turn.png']).mockResolvedValueOnce(['/pictures/project-style.png']);
    transport.invoke.mockResolvedValueOnce(reference(10)).mockResolvedValueOnce(reference(11));

    await materials.chooseAttachments();
    expect(apply).not.toHaveBeenCalled();
    await materials.chooseReferences();
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ type: 'materials', references: [reference(1), reference(11)] }], revision);
  });

  it('imports images for an independent fit without editing the project or consuming composer attachment slots', async () => {
    const { materials, apply } = setup([reference(1)]);
    transport.open.mockResolvedValueOnce(['/pictures/fit-one.png', '/pictures/fit-two.png']);
    transport.invoke.mockResolvedValueOnce(reference(20)).mockResolvedValueOnce(reference(21));
    await expect(materials.chooseFitReferences(2)).resolves.toEqual([
      { filename: reference(20), name: 'fit-one.png' }, { filename: reference(21), name: 'fit-two.png' },
    ]);
    expect(apply).not.toHaveBeenCalled();
    for (let index = 0; index < MAX_STUDIO_ATTACHMENTS; index++) expect(materials.reuseAttachment(reference(index + 60))).toBe(true);
    expect(materials.reuseAttachment(reference(100))).toBe(false);
    transport.open.mockResolvedValueOnce(['/pictures/too-many.png', '/pictures/another.png']);
    await expect(materials.chooseFitReferences(1)).resolves.toBeUndefined();
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });

  it('collects the chosen body illustration as a one-turn asset without changing project materials', async () => {
    const { materials, prepareGeneration, apply } = setup();
    transport.invoke.mockResolvedValueOnce([reference(40)]);
    await materials.attachPageArt(pageId);
    expect(prepareGeneration).toHaveBeenCalledExactlyOnceWith(workspaceId, revision);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('storyboard_collect_style_references', {
      workspaceId, expectedLastModified: revision, language, attachmentFilenames: [], pageIds: [pageId],
    });
    expect(apply).not.toHaveBeenCalled();
  });

  it('does not attach a collected page reference if its project revision changed before completion', async () => {
    const { materials, changeRevision, apply } = setup();
    transport.invoke.mockImplementationOnce(async () => {
      changeRevision();
      return [reference(40)];
    });
    await materials.attachPageArt(pageId);
    for (let index = 0; index < MAX_STUDIO_ATTACHMENTS; index++) expect(materials.reuseAttachment(reference(index + 60))).toBe(true);
    expect(materials.reuseAttachment(reference(100))).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });
});
