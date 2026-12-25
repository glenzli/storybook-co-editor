import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectLanguage } from '../../project/languages';
import type { ProjectState } from '../../project/model';
import { buildStudioContext } from '../../storyboard/preview';
import {
  applyStyleProfile, cancelStyleFit, chooseStyleFitModel, continueStyleFit, getStyleFitAsset, getStyleProfile,
  getStyleProfilePreview, importStyleProfile, listStyleFitJobs, listStyleProfiles, matchingStyleProfile,
  preferredStyleFitJob, removeStyleProfile, resolveStyleFitRound, saveCurrentStyleProfile, saveStyleFitProfile,
  searchStyleProfiles, startStyleFit, styleFitRoundCanSave, styleFitRoundCounts, stylePromptDigest,
  type StyleFitJob, type StyleFitRound, type StyleProfileSummary,
} from './styleToolsApi';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: transport.invoke }));
vi.mock('../../i18n', () => ({ localizeAppError: String }));

const profileId = '5834e784-bfcc-4d99-bb58-6e58d9e41e5c';
const reference = `style-ref-${'a'.repeat(64)}.png`;
const otherReference = `style-ref-${'b'.repeat(64)}.png`;
const workspaceId = 'book';
const revision = 'revision-1';
const fitOptions = {
  name: 'Pastel', referenceFilenames: [reference], generatorModel: 'catalog-model', criticModel: 'catalog-model',
  generatorEffort: 'high', maxRounds: 4, validationImages: 2, threshold: 80,
};
const summary = (id = profileId, name = 'Pastel'): StyleProfileSummary => ({
  id, name, revision: 1, status: 'experimental', previewAvailable: true,
  promptSha256: 'digest', createdAt: '2026-12-24T01:00:00Z', updatedAt: '2026-12-24T01:00:00Z',
});

function setup() {
  let project: ProjectState = {
    project_name: 'Lantern', last_modified: revision, canvas_width: 512, canvas_height: 512,
    visible_images: ['cover.png'], trashed_images: [], default_language: 'en-US',
    languages: { 'en-US': createProjectLanguage('en-US', '[Cover]\nLantern') },
    storyboard: { page_ids: ['cover'], scenes: {}, source: '', style: 'Pencil', references: [reference, otherReference] },
  };
  const getProjectSnapshot = () => ({ workspace_id: workspaceId, state: project });
  const prepareGeneration = vi.fn(async () => ({ workspaceId }));
  const getProps = () => ({
    workspaceId, getProjectSnapshot, prepareGeneration, context: () => buildStudioContext(getProjectSnapshot(), 'en-US', 'cover'),
  });
  return { getProps, prepareGeneration, getProjectSnapshot, replace: (next: ProjectState) => { project = next; } };
}

const evaluation = { score: 85, contentPass: true, dimensions: { materials: 4, lines: 3, forms: 3, color: 4, composition: 3 },
  observations: 'Observed paper texture', improvements: 'A little less grain' };
const candidate: StyleFitRound = {
  id: 'round-initial', index: 1, kind: 'fit', condition: 'references', scene: 'Lantern at dawn', prompt: 'Pastel paper',
  status: 'completed', startedAt: 1, completedAt: 10, assetId: 'asset-initial', evaluation,
};
const validated: StyleFitRound = { ...candidate, id: 'validation', kind: 'validation', assetId: 'sample-cross-scene', condition: 'textOnly' };
const job: StyleFitJob = {
  id: 'fit-id', name: 'Pastel', status: 'running', phase: 'generating', createdAt: 1, updatedAt: 20, config: {
    ...fitOptions, criticEffort: 'high',
  }, references: [{ id: 'ref-1', filename: reference, role: 'generationReference', sha256: 'a' }], rounds: [candidate, validated],
  bestRoundId: candidate.id, validationPassed: false,
};

beforeEach(() => transport.invoke.mockReset());

describe('native style fit and library transport', () => {
  it('starts and resumes a fitting job against a synchronized workspace revision and actual language', async () => {
    const { getProps, prepareGeneration } = setup();
    transport.invoke.mockResolvedValue(job);
    await expect(startStyleFit(getProps, fitOptions)).resolves.toEqual(job);
    expect(prepareGeneration).toHaveBeenCalledExactlyOnceWith(workspaceId, revision);
    expect(prepareGeneration.mock.invocationCallOrder[0]).toBeLessThan(transport.invoke.mock.invocationCallOrder[0]);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_fit_start', { request: {
      ...fitOptions, workspaceId, expectedLastModified: revision, language: 'en-US',
    } });
    await continueStyleFit(getProps, job.id, undefined, 'Recover this round.');
    expect(transport.invoke).toHaveBeenLastCalledWith('style_fit_continue', { request: {
      workspaceId, expectedLastModified: revision, jobId: job.id, additionalRounds: undefined, feedback: 'Recover this round.',
    } });
    await cancelStyleFit(workspaceId, job.id);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_fit_cancel', { workspaceId, jobId: job.id });
    await listStyleFitJobs(workspaceId);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_fit_list', { workspaceId });
  });

  it('does not start or overwrite a style on a revision that became stale during synchronization', async () => {
    const { getProps, prepareGeneration, getProjectSnapshot, replace } = setup();
    prepareGeneration.mockImplementationOnce(async () => {
      replace({ ...getProjectSnapshot().state, last_modified: 'changed' });
      return { workspaceId };
    });
    await expect(startStyleFit(getProps, fitOptions)).rejects.toThrow('STALE_PROJECT_STATE');
    const basis = getProps().context();
    prepareGeneration.mockImplementationOnce(async () => {
      replace({ ...getProjectSnapshot().state, last_modified: 'changed-again' });
      return { workspaceId };
    });
    await expect(applyStyleProfile(getProps, profileId, basis)).rejects.toThrow('STALE_PROJECT_STATE');
    expect(transport.invoke).not.toHaveBeenCalled();
  });

  it('applies through one native project operation and waits for the corresponding local project update', async () => {
    const { getProps, getProjectSnapshot, replace } = setup();
    const oldState = getProjectSnapshot().state;
    const newState = { ...oldState, last_modified: 'accepted-revision',
      storyboard: { ...oldState.storyboard!, style: 'Pastel' } };
    transport.invoke.mockImplementationOnce(async () => {
      setTimeout(() => replace(newState), 5);
      return { ...newState };
    });
    await expect(applyStyleProfile(getProps, profileId)).resolves.toEqual(newState);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith('style_profile_apply', { request: {
      workspaceId, expectedLastModified: revision, profileId,
    } });
    expect(getProjectSnapshot().state.visible_images).toEqual(oldState.visible_images);
    expect(getProjectSnapshot().state.storyboard?.references).toEqual([reference, otherReference]);
  });

  it('reports a native apply result that changes the book’s reference images', async () => {
    const { getProps, getProjectSnapshot } = setup();
    const state = getProjectSnapshot().state;
    transport.invoke.mockResolvedValueOnce({
      ...state, last_modified: 'incompatible-revision',
      storyboard: { ...state.storyboard, style: 'Pastel', references: [reference] },
    });
    await expect(applyStyleProfile(getProps, profileId)).rejects.toThrow('STYLE_PROFILE_REFERENCES_CHANGED');
    expect(transport.invoke).toHaveBeenCalledTimes(1);
  });

  it('waits for the exact updated sample even when the preset prompt already matches', async () => {
    const { getProps, getProjectSnapshot, replace } = setup();
    const original = getProjectSnapshot().state;
    const expected = { ...original, last_modified: 'second-revision', storyboard: { ...original.storyboard!, preset_style_sample: reference } };
    transport.invoke.mockImplementationOnce(async () => {
      replace({ ...original, last_modified: 'unrelated-revision' });
      setTimeout(() => replace(expected), 5);
      return expected;
    });
    await expect(applyStyleProfile(getProps, profileId)).resolves.toEqual(expected);
  });

  it('saves the chosen initial, later and independent validation versions using their exact identities', async () => {
    const second = { ...candidate, id: 'round-2' };
    for (const round of [candidate, second, validated]) {
      transport.invoke.mockResolvedValueOnce(summary(round.id));
      expect(styleFitRoundCanSave(round)).toBe(true);
      await saveStyleFitProfile(workspaceId, job.id, round.id, round.id);
      expect(transport.invoke).toHaveBeenLastCalledWith('style_fit_save_profile', { request: {
        workspaceId, jobId: job.id, roundId: round.id, name: round.id,
      } });
    }
    expect(styleFitRoundCanSave({ ...candidate, status: 'failed' })).toBe(false);
    await getStyleFitAsset(workspaceId, job.id, validated.assetId!);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_fit_asset', { workspaceId, jobId: job.id, assetId: validated.assetId });
  });

  it('lists, reads, imports and removes library profiles, and saves the book’s prompt', async () => {
    const { getProps } = setup();
    await listStyleProfiles();
    expect(transport.invoke).toHaveBeenLastCalledWith('style_profiles_list');
    await importStyleProfile('/tmp/pastel.scstyle');
    expect(transport.invoke).toHaveBeenLastCalledWith('style_profile_import', { path: '/tmp/pastel.scstyle' });
    await getStyleProfile(profileId);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_profile_get', { profileId });
    await getStyleProfilePreview(profileId);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_profile_asset', { profileId, assetId: 'preview' });
    await saveCurrentStyleProfile(getProps, 'New name');
    expect(transport.invoke).toHaveBeenLastCalledWith('style_profile_save_current', { request: { workspaceId, expectedLastModified: revision, name: 'New name' } });
    await removeStyleProfile(profileId);
    expect(transport.invoke).toHaveBeenLastCalledWith('style_profile_remove', { profileId });
  });

  it('refuses to save a book with only reference images and a blank style prompt', async () => {
    const { getProps, getProjectSnapshot, replace } = setup();
    const state = getProjectSnapshot().state;
    replace({ ...state, storyboard: { ...state.storyboard!, style: '  ' } });
    await expect(saveCurrentStyleProfile(getProps, 'References only')).rejects.toThrow('STYLE_PROFILE_EMPTY');
    expect(transport.invoke).not.toHaveBeenCalled();
  });
});

describe('style fit selection and restored library identity', () => {
  it('matches the exact prompt without relying on legacy reference fields, and avoids ambiguous matches', async () => {
    const hash = await stylePromptDigest('粉彩');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const first = { ...summary(), promptSha256: hash };
    const second = { ...first, id: 'second', name: 'Another pastel' };
    expect(matchingStyleProfile([first], hash)).toBe(first);
    expect(matchingStyleProfile([first], await stylePromptDigest('粉彩 '))).toBeUndefined();
    expect(matchingStyleProfile([first, second], hash)).toBeUndefined();
    expect(matchingStyleProfile([first, second], hash, second.id)).toBe(second);
    expect(searchStyleProfiles([first, second], '  another PASTEL  ')).toEqual([second]);
  });

  it('restores the running job ahead of terminal history and follows best by default while retaining explicit round selections', () => {
    const complete = { ...job, id: 'complete', status: 'completed' as const, updatedAt: job.updatedAt + 100 };
    expect(preferredStyleFitJob([complete, job])).toBe(job);
    expect(preferredStyleFitJob([complete])).toBe(complete);
    expect(resolveStyleFitRound(job)).toBe(candidate);
    expect(resolveStyleFitRound(job, validated.id)).toBe(validated);
    expect(styleFitRoundCounts(job)).toEqual({ fit: 1, validation: 1 });
  });

  it('uses available Codex catalogue models and allows model-native default reasoning effort', () => {
    const rows = [
      { key: 'agy:other', provider: 'agy' as const, model: 'other', displayName: 'Other', description: '', isDefault: false },
      { key: 'codex:real', provider: 'codex' as const, model: 'real', displayName: 'Real', description: '',
        isDefault: true, supportedReasoningEfforts: ['high', 'max'], defaultReasoningEffort: 'high' },
      { key: 'codex:default-only', provider: 'codex' as const, model: 'default-only', displayName: 'Default', description: '', isDefault: false },
    ];
    expect(chooseStyleFitModel(rows, { model: 'missing', effort: 'max' })).toEqual({ model: 'real', effort: 'max' });
    expect(chooseStyleFitModel(rows, { model: 'default-only' })).toEqual({ model: 'default-only', effort: '' });
  });
});
