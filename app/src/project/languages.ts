import type { ProjectLanguage, ProjectState, TextSettings } from './model';
import { parseStoryScript } from '../story/script';
import { normalizeStoryTextLineHeight, STORY_TEXT_BOTTOM } from '../story/textLayout';
import { normalizeStoryTextWidthPercent } from '../text-design/effects';

export type ProjectLanguageSeed = Pick<ProjectLanguage, 'script' | 'publication_metadata'>;

export const DEFAULT_PROJECT_LANGUAGE = 'zh-CN';
export const MAX_PROJECT_LANGUAGE_TAG_LENGTH = 80;

export const COMMON_PROJECT_LANGUAGE_TAGS = [
  DEFAULT_PROJECT_LANGUAGE, 'zh-TW', 'zh-HK', 'en-US', 'en-GB', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'es-419',
  'it-IT', 'pt-BR', 'pt-PT', 'ru-RU', 'uk-UA', 'nl-NL', 'sv-SE', 'pl-PL', 'cs-CZ', 'tr-TR', 'ar', 'he-IL', 'hi-IN',
  'th-TH', 'vi-VN', 'id-ID', 'ms-MY', 'fil-PH', 'bn-BD',
];

const LANGUAGE_STATE_KEYS = [
  'global_script',
  'cover_text_settings',
  'title_text_settings',
  'inner_text_settings',
  'author_text_settings',
  'page_text_overrides',
  'region_text_overrides',
  'publication_metadata',
] as const;

export function normalizeProjectLanguageTag(value: string): string | null {
  const candidate = value.trim().replace(/_/g, '-');
  if (!candidate) return null;
  try {
    return Intl.getCanonicalLocales(candidate)[0] || null;
  } catch {
    return null;
  }
}

export function isProjectLanguageTagTaken(tags: string[], target: string, source?: string): boolean {
  return tags.some(tag => tag !== source && (normalizeProjectLanguageTag(tag) || tag) === target);
}

export function suggestNewContentLanguage(tags: string[], source: string): string {
  const preferred = source.toLowerCase().startsWith('zh') ? 'en-US' : DEFAULT_PROJECT_LANGUAGE;
  return [preferred, ...COMMON_PROJECT_LANGUAGE_TAGS].find(tag => !isProjectLanguageTagTaken(tags, tag)) ?? '';
}

function estimatedTextTop(text: string, settings: TextSettings | undefined, fontSize: number, canvasWidth: number) {
  const maxWidth = canvasWidth * normalizeStoryTextWidthPercent(settings?.max_width_percent) / 100;
  // Estimate extra wrap lines conservatively in whole em units without consulting the DOM or fonts.
  const charactersPerLine = Math.max(1, Math.floor(maxWidth / fontSize));
  const rows = text.split(/\r?\n/).reduce((count, line) => (
    count + Math.max(1, Math.ceil(Array.from(line).length / charactersPerLine))
  ), 0);
  return (rows - 1) * fontSize * normalizeStoryTextLineHeight(settings?.line_height) + fontSize * 0.9;
}

function initializeCoverTextLayout(previous: ProjectLanguage, next: ProjectLanguage, canvasWidth: number, canvasHeight: number): ProjectLanguage {
  if (next.script === previous.script) return next;
  const before = parseStoryScript(previous.script);
  const after = parseStoryScript(next.script);
  const cover = after.pageText.get(0);
  if (!cover || !after.author || (before.pageText.get(0) && before.author)) return next;
  const settings = [previous.cover_text_settings, previous.author_text_settings, next.cover_text_settings, next.author_text_settings];
  if (settings.some(value => (value?.offset_x ?? 0) !== 0 || (value?.offset_y ?? 0) !== 0)) return next;

  const coverSize = next.cover_text_settings?.font_size || 40;
  const authorSize = next.author_text_settings?.font_size || 16;
  const coverTop = estimatedTextTop(cover, next.cover_text_settings, coverSize, canvasWidth);
  const authorTop = estimatedTextTop(after.author, next.author_text_settings, authorSize, canvasWidth);
  const gap = 5;
  if (before.pageText.get(0)) {
    // Preserve the existing title; only move the newly visible byline.
    const below = Math.ceil(coverSize / 4 + authorTop + gap);
    const maximumBelow = STORY_TEXT_BOTTOM - Math.ceil(authorSize / 4 + gap);
    const maximumAbove = Math.max(1, canvasHeight - STORY_TEXT_BOTTOM - Math.ceil(authorTop + gap));
    const offset = below <= maximumBelow ? below
      : -Math.min(maximumAbove, Math.ceil(coverTop + authorSize / 4 + gap));
    return { ...next, author_text_settings: { ...next.author_text_settings, offset_y: offset } };
  }
  // An existing or newly added author remains at the baseline, below the new title.
  const maximumAbove = Math.max(1, canvasHeight - STORY_TEXT_BOTTOM - Math.ceil(coverTop + gap));
  const offset = -Math.min(maximumAbove, Math.ceil(authorTop + coverSize / 4 + gap));
  return { ...next, cover_text_settings: { ...next.cover_text_settings, offset_y: offset } };
}

export function createProjectLanguage(language: string, script = '', canvasWidth = 1024, canvasHeight = 1024): ProjectLanguage {
  const next: ProjectLanguage = {
    script,
    cover_text_settings: { font_size: 40 },
    title_text_settings: { font_size: 32 },
    inner_text_settings: {},
    author_text_settings: { font_size: 16 },
    page_text_overrides: {},
    publication_metadata: { version: 1, language },
  };
  return initializeCoverTextLayout({ script: '' }, next, canvasWidth, canvasHeight);
}

function legacyProjectLanguage(projectState: ProjectState): ProjectLanguage {
  return {
    script: projectState.global_script || '',
    cover_text_settings: projectState.cover_text_settings,
    title_text_settings: projectState.title_text_settings,
    inner_text_settings: projectState.inner_text_settings,
    author_text_settings: projectState.author_text_settings,
    page_text_overrides: projectState.page_text_overrides,
    region_text_overrides: projectState.region_text_overrides,
    publication_metadata: projectState.publication_metadata,
  };
}

export function getProjectLanguageTags(projectState: ProjectState): string[] {
  const tags = Object.keys(projectState.languages || {}).sort();
  if (tags.length === 0) {
    return [projectState.default_language || projectState.publication_metadata?.language || DEFAULT_PROJECT_LANGUAGE];
  }
  const defaultLanguage = projectState.default_language;
  return defaultLanguage && tags.includes(defaultLanguage)
    ? [defaultLanguage, ...tags.filter(tag => tag !== defaultLanguage)]
    : tags;
}

export function getDefaultProjectLanguage(projectState: ProjectState): string {
  const tags = getProjectLanguageTags(projectState);
  return tags.includes(projectState.default_language || '')
    ? projectState.default_language!
    : tags[0];
}

export function getProjectLanguage(projectState: ProjectState, language?: string): ProjectLanguage {
  const selectedLanguage = language || getDefaultProjectLanguage(projectState);
  return projectState.languages?.[selectedLanguage]
    || projectState.languages?.[getDefaultProjectLanguage(projectState)]
    || legacyProjectLanguage(projectState);
}

export function resolveProjectLanguageState(projectState: ProjectState, language?: string): ProjectState {
  const selectedLanguage = language && projectState.languages?.[language]
    ? language
    : getDefaultProjectLanguage(projectState);
  const content = getProjectLanguage(projectState, selectedLanguage);
  const publicationMetadata = content.publication_metadata
    ? { ...content.publication_metadata, language: selectedLanguage }
    : { version: 1, language: selectedLanguage };

  return {
    ...projectState,
    global_script: content.script,
    cover_text_settings: content.cover_text_settings,
    title_text_settings: content.title_text_settings,
    inner_text_settings: content.inner_text_settings,
    author_text_settings: content.author_text_settings,
    page_text_overrides: content.page_text_overrides,
    region_text_overrides: content.region_text_overrides,
    publication_metadata: publicationMetadata,
  };
}

export function updateProjectLanguage(
  projectState: ProjectState,
  language: string,
  updates: Partial<ProjectLanguage>,
): Pick<ProjectState, 'languages'> {
  const current = getProjectLanguage(projectState, language);
  let next: ProjectLanguage = { ...current, ...updates };
  if (typeof updates.script === 'string') {
    next = initializeCoverTextLayout(current, next, projectState.canvas_width || 1024, projectState.canvas_height || 1024);
  }
  if ('publication_metadata' in updates) {
    next.publication_metadata = updates.publication_metadata
      ? { ...updates.publication_metadata, language }
      : undefined;
  }
  return {
    languages: {
      ...(projectState.languages || {}),
      [language]: next,
    },
  };
}

export function updateProjectLanguageScript(
  projectState: ProjectState,
  language: string,
  script: string,
  expectedScript?: string,
): Pick<ProjectState, 'languages'> | null {
  if (!getProjectLanguageTags(projectState).includes(language)) return null;
  if (expectedScript !== undefined && getProjectLanguage(projectState, language).script !== expectedScript) return null;
  return updateProjectLanguage(projectState, language, { script });
}

export function routeProjectLanguageUpdates(
  projectState: ProjectState,
  language: string,
  updates: Partial<ProjectState>,
): Partial<ProjectState> {
  const sharedUpdates = { ...updates };
  const languageUpdates: Partial<ProjectLanguage> = {};

  for (const key of LANGUAGE_STATE_KEYS) {
    if (!(key in updates)) continue;
    if (key === 'global_script') {
      languageUpdates.script = updates.global_script || '';
    } else {
      const languageKey = key as Exclude<typeof key, 'global_script'>;
      Object.assign(languageUpdates, { [languageKey]: updates[languageKey] });
    }
    delete sharedUpdates[key];
  }

  return {
    ...sharedUpdates,
    ...(Object.keys(languageUpdates).length > 0
      ? updateProjectLanguage(projectState, language, languageUpdates)
      : {}),
  };
}

export function addProjectLanguage(
  projectState: ProjectState,
  language: string,
  seed?: ProjectLanguageSeed,
): Partial<ProjectState> {
  if (projectState.languages?.[language]) return {};
  const defaultLanguage = getDefaultProjectLanguage(projectState);
  const existingLanguages = projectState.languages || {
    [defaultLanguage]: getProjectLanguage(projectState, defaultLanguage),
  };
  const nextLanguage = createProjectLanguage(language, seed?.script, projectState.canvas_width || 1024, projectState.canvas_height || 1024);
  if (seed?.publication_metadata) {
    nextLanguage.publication_metadata = {
      ...seed.publication_metadata,
      contributors: seed.publication_metadata.contributors?.map(contributor => ({ ...contributor })),
      keywords: seed.publication_metadata.keywords ? [...seed.publication_metadata.keywords] : undefined,
      identifiers: seed.publication_metadata.identifiers?.map(identifier => ({ ...identifier })),
      language,
    };
  }
  return {
    default_language: projectState.default_language || defaultLanguage,
    languages: {
      ...existingLanguages,
      [language]: nextLanguage,
    },
  };
}

export function renameProjectLanguage(
  projectState: ProjectState,
  source: string,
  target: string,
): Pick<ProjectState, 'languages' | 'default_language'> | null {
  const language = normalizeProjectLanguageTag(target);
  const tags = getProjectLanguageTags(projectState);
  if (!language || language.length > MAX_PROJECT_LANGUAGE_TAG_LENGTH || language === source
    || !tags.includes(source) || isProjectLanguageTagTaken(tags, language, source)) return null;

  const current = getProjectLanguage(projectState, source);
  const metadata = current.publication_metadata;
  const languages = { ...projectState.languages };
  delete languages[source];
  languages[language] = {
    ...current,
    ...(metadata && { publication_metadata: { ...metadata, language } }),
  };
  const defaultLanguage = getDefaultProjectLanguage(projectState);
  return { languages, default_language: defaultLanguage === source ? language : defaultLanguage };
}

export function removeProjectLanguage(projectState: ProjectState, language: string): Partial<ProjectState> {
  const languages = { ...(projectState.languages || {}) };
  delete languages[language];
  const remaining = Object.keys(languages);
  if (remaining.length === 0) return {};
  return {
    languages,
    default_language: projectState.default_language === language
      ? remaining[0]
      : projectState.default_language,
  };
}
