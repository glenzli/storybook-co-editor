import { describe, expect, it } from 'vitest';
import type { ProjectState } from './model';
import {
  addProjectLanguage,
  getProjectLanguage,
  getProjectLanguageTags,
  MAX_PROJECT_LANGUAGE_TAG_LENGTH,
  normalizeProjectLanguageTag,
  renameProjectLanguage,
  resolveProjectLanguageState,
  routeProjectLanguageUpdates,
  updateProjectLanguageScript,
} from './languages';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from './migrate';

const projectState: ProjectState = {
  schema_version: PROJECT_SCHEMA_VERSION,
  project_name: 'Languages',
  last_modified: '2026-09-06T00:00:00Z',
  visible_images: ['cover.png'],
  trashed_images: [],
  canvas_width: 1024,
  canvas_height: 1024,
  default_language: 'zh-CN',
  languages: {
    'zh-CN': {
      script: '[Cover]\n月亮',
      inner_text_settings: { font_size: 20 },
      page_text_overrides: { '0': { offset_x: 1, offset_y: 2 } },
      publication_metadata: { title: '月亮', language: 'zh-CN' },
    },
  },
};

describe('project content languages', () => {
  it('normalizes BCP 47 language tags', () => {
    expect(normalizeProjectLanguageTag('en_us')).toBe('en-US');
    expect(normalizeProjectLanguageTag('not a language')).toBeNull();
  });

  it('adds an independent language', () => {
    const patch = addProjectLanguage(projectState, 'en-US');
    const updated = { ...projectState, ...patch };

    expect(getProjectLanguage(updated, 'zh-CN').script).toBe('[Cover]\n月亮');
    expect(getProjectLanguage(updated, 'en-US').script).toBe('');
    expect(getProjectLanguage(updated, 'en-US').page_text_overrides).toEqual({});
  });

  it('seeds a translated script and publication information without copying layout overrides', () => {
    const patch = addProjectLanguage(projectState, 'en-US', {
      script: '[Cover]\nThe Moon',
      publication_metadata: {
        title: 'The Moon',
        contributors: [{ role: 'author', name: 'Glen Li' }],
        language: 'zh-CN',
        identifiers: [{ scheme: 'DOI', value: '10.5281/example' }],
      },
    });
    const updated = { ...projectState, ...patch };
    const english = getProjectLanguage(updated, 'en-US');

    expect(english.script).toBe('[Cover]\nThe Moon');
    expect(english.publication_metadata).toEqual({
      title: 'The Moon',
      contributors: [{ role: 'author', name: 'Glen Li' }],
      language: 'en-US',
      identifiers: [{ scheme: 'DOI', value: '10.5281/example' }],
    });
    expect(english.page_text_overrides).toEqual({});
    expect(getProjectLanguage(updated, 'zh-CN').publication_metadata?.title).toBe('月亮');
  });

  it('routes text changes only to the active language', () => {
    const withEnglish = { ...projectState, ...addProjectLanguage(projectState, 'en-US') };
    const patch = routeProjectLanguageUpdates(withEnglish, 'en-US', {
      global_script: '[Cover]\nThe Moon',
      inner_text_settings: { font_size: 18 },
    });
    const updated = { ...withEnglish, ...patch };

    expect(getProjectLanguage(updated, 'zh-CN').script).toBe('[Cover]\n月亮');
    expect(getProjectLanguage(updated, 'zh-CN').inner_text_settings?.font_size).toBe(20);
    expect(resolveProjectLanguageState(updated, 'en-US').global_script).toBe('[Cover]\nThe Moon');
    expect(resolveProjectLanguageState(updated, 'en-US').publication_metadata?.language).toBe('en-US');
  });

  it('renames the default edition and its publication language without changing shared project fields', () => {
    const withEnglish = { ...projectState, ...addProjectLanguage(projectState, 'en-US', { script: 'The Moon' }) };
    const originalEdition = getProjectLanguage(withEnglish, 'zh-CN');
    const originalState = structuredClone(withEnglish);
    const patch = renameProjectLanguage(withEnglish, 'zh-CN', 'fr_fr');
    const updated = { ...withEnglish, ...patch };

    expect(patch).toEqual({
      default_language: 'fr-FR',
      languages: {
        'fr-FR': { ...originalEdition, publication_metadata: { title: '月亮', language: 'fr-FR' } },
        'en-US': withEnglish.languages?.['en-US'],
      },
    });
    expect(getProjectLanguageTags(updated)).toEqual(['fr-FR', 'en-US']);
    expect(resolveProjectLanguageState(updated).page_text_overrides).toEqual(originalEdition.page_text_overrides);
    expect(updated.visible_images).toBe(withEnglish.visible_images);
    expect(updated.canvas_width).toBe(withEnglish.canvas_width);
    expect(withEnglish).toEqual(originalState);
  });

  it('keeps the default edition when changing a different edition', () => {
    const withEnglish = { ...projectState, ...addProjectLanguage(projectState, 'en-US', { script: 'The Moon' }) };
    const patch = renameProjectLanguage(withEnglish, 'en-US', 'ar');
    const updated = { ...withEnglish, ...patch };

    expect(patch?.default_language).toBe('zh-CN');
    expect(getProjectLanguage(updated, 'ar').script).toBe('The Moon');
    expect(updated.languages?.['zh-CN']).toBe(withEnglish.languages?.['zh-CN']);
    expect(updated.languages?.['en-US']).toBeUndefined();
  });

  it('rejects canonically equivalent collisions and invalid, oversized, missing, or unchanged choices', () => {
    const legacyEnglish = { ...projectState, ...addProjectLanguage(projectState, 'en_us') };
    const longTag = `en-x-${Array<string>(11).fill('abcdefgh').join('-')}`;
    expect(normalizeProjectLanguageTag(longTag)!.length).toBeGreaterThan(MAX_PROJECT_LANGUAGE_TAG_LENGTH);
    expect(renameProjectLanguage(legacyEnglish, 'zh-CN', 'en-US')).toBeNull();
    expect(renameProjectLanguage(legacyEnglish, 'zh-CN', 'not a tag')).toBeNull();
    expect(renameProjectLanguage(legacyEnglish, 'zh-CN', longTag)).toBeNull();
    expect(renameProjectLanguage(legacyEnglish, 'it-IT', 'fr-FR')).toBeNull();
    expect(renameProjectLanguage(legacyEnglish, 'zh-CN', 'ZH_cn')).toBeNull();
  });

  it('migrates the legacy script, page styles, and publication fields to the renamed edition', () => {
    const legacy: ProjectState = {
      ...projectState,
      schema_version: 2,
      languages: undefined,
      default_language: undefined,
      global_script: '[Cover]\nLegacy text',
      cover_text_settings: { font_size: 28 },
      page_text_overrides: { '0': { offset_x: 0, offset_y: 12 } },
      publication_metadata: { language: 'zh-CN', title: 'Legacy book', identifiers: [{ scheme: 'ISBN', value: '1' }] },
    };
    for (const state of [legacy, migrateProjectState(legacy)]) {
      const patched = { ...state, ...renameProjectLanguage(state, 'zh-CN', 'en-GB') };
      expect(patched.default_language).toBe('en-GB');
      expect(getProjectLanguage(patched, 'en-GB')).toMatchObject({
        script: '[Cover]\nLegacy text',
        cover_text_settings: { font_size: 28 },
        page_text_overrides: { '0': { offset_y: 12 } },
        publication_metadata: { language: 'en-GB', title: 'Legacy book', identifiers: [{ scheme: 'ISBN', value: '1' }] },
      });
    }
  });

  it('rejects a delayed script draft if its language was removed or its source changed', () => {
    const localized = { ...projectState, ...addProjectLanguage(projectState, 'en-US', { script: '[Cover]\nNew title' }) };
    expect(updateProjectLanguageScript(localized, 'en-US', '[Cover]\nMy draft', '[Cover]\nOld title')).toBeNull();
    expect(updateProjectLanguageScript(localized, 'fr-FR', '[Cover]\nLe titre')).toBeNull();
    const draft = updateProjectLanguageScript(localized, 'en-US', '[Cover]\nMy draft', '[Cover]\nNew title');
    expect(draft?.languages?.['en-US'].script).toBe('[Cover]\nMy draft');
    expect(draft?.languages?.['zh-CN']).toEqual(localized.languages?.['zh-CN']);
  });
});
