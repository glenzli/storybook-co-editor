import type { ProjectState, TextSettings } from '../project/model';

export const BUNDLED_FONT_FAMILIES = [
  'LXGW WenKai',
  'Yozai',
  'Xiaolai',
  'Smiley Sans',
  'ZCOOL QingKe HuangYou',
  'ZCOOL XiaoWei',
  'ZCOOL KuaiLe',
  'Noto Serif SC',
  'Noto Sans SC',
] as const;

export const BUILT_IN_FONT_OPTIONS = [
  { value: 'serif', translationKey: 'serif' },
  { value: 'sans', translationKey: 'sans' },
  { value: 'LXGW WenKai', translationKey: 'lxgwWenkai' },
  { value: 'Yozai', translationKey: 'yozai' },
  { value: 'Xiaolai', translationKey: 'xiaolai' },
  { value: 'Smiley Sans', translationKey: 'smileySans' },
  { value: 'ZCOOL QingKe HuangYou', translationKey: 'zcoolQingKeHuangYou' },
  { value: 'ZCOOL XiaoWei', translationKey: 'zcoolXiaoWei' },
  { value: 'ZCOOL KuaiLe', translationKey: 'zcoolKuaiLe' },
  { value: 'Noto Serif SC', translationKey: 'notoSerifSc' },
  { value: 'Noto Sans SC', translationKey: 'notoSansSc' },
] as const;

const quoteFontFamily = (family: string) => `"${family.replace(/"/g, '\\"')}"`;

export function getFontFamilyStack(fontFamily?: string): string {
  const ff = fontFamily || 'serif';

  if (ff === 'sans') {
    return '"Noto Sans SC", "PingFang SC", "Helvetica Neue", Arial, sans-serif';
  }

  if (ff === 'serif') {
    return '"Noto Serif SC", "Songti SC", Georgia, serif';
  }

  if (ff === 'LXGW WenKai') {
    return '"LXGW WenKai", "Noto Serif SC", "Songti SC", serif';
  }

  if (ff === 'Yozai') {
    return '"Yozai", "LXGW WenKai", "Noto Serif SC", "Songti SC", serif';
  }

  if (ff === 'Xiaolai') {
    return '"Xiaolai", "LXGW WenKai", "Noto Serif SC", "Songti SC", serif';
  }

  if (ff === 'Smiley Sans') {
    return '"Smiley Sans", "Noto Sans SC", "PingFang SC", sans-serif';
  }

  if (ff === 'ZCOOL QingKe HuangYou') {
    return '"ZCOOL QingKe HuangYou", "Noto Sans SC", "PingFang SC", sans-serif';
  }

  if (ff === 'ZCOOL XiaoWei') {
    return '"ZCOOL XiaoWei", "Noto Serif SC", "Songti SC", serif';
  }

  if (ff === 'ZCOOL KuaiLe') {
    return '"ZCOOL KuaiLe", "Noto Sans SC", "PingFang SC", sans-serif';
  }

  if (ff === 'Noto Serif SC') {
    return '"Noto Serif SC", "Songti SC", Georgia, serif';
  }

  if (ff === 'Noto Sans SC') {
    return '"Noto Sans SC", "PingFang SC", "Helvetica Neue", Arial, sans-serif';
  }

  return `${quoteFontFamily(ff)}, "Noto Sans SC", "PingFang SC", "Helvetica Neue", Arial, sans-serif`;
}

const PUBLICATION_TEXT_FAMILIES = new Set([
  'serif',
  'sans',
  'LXGW WenKai',
  'Yozai',
  'Xiaolai',
  'Noto Serif SC',
  'Noto Sans SC',
]);

export function getPublicationFontFamily(projectState: ProjectState): string {
  const innerFontFamily = projectState.inner_text_settings?.font_family || 'serif';
  return PUBLICATION_TEXT_FAMILIES.has(innerFontFamily)
    ? innerFontFamily
    : 'Noto Sans SC';
}

export const DEFAULT_FONT_WEIGHT = 400;

const BUNDLED_FONT_WEIGHTS: Record<string, readonly number[]> = {
  'LXGW WenKai': [300, 400],
  Yozai: [300, 400],
  Xiaolai: [400],
  'Noto Sans SC': [400, 700],
  'Noto Serif SC': [400, 700],
};

export function getAvailableFontWeights(fontFamily?: string): readonly number[] {
  return BUNDLED_FONT_WEIGHTS[getPrimaryLoadFamily(fontFamily)] || [DEFAULT_FONT_WEIGHT];
}

export function normalizeFontWeight(fontFamily?: string, fontWeight?: number): number {
  const weights = getAvailableFontWeights(fontFamily);
  const requested = Number.isFinite(fontWeight) ? fontWeight as number : DEFAULT_FONT_WEIGHT;
  return weights.reduce((closest, weight) => (
    Math.abs(weight - requested) < Math.abs(closest - requested) ? weight : closest
  ), weights[0] ?? DEFAULT_FONT_WEIGHT);
}

function getPrimaryLoadFamily(fontFamily?: string): string {
  const ff = fontFamily || 'serif';
  if (ff === 'sans') return 'Noto Sans SC';
  if (ff === 'serif') return 'Noto Serif SC';
  return ff;
}

function collectSettingFamilies(projectState: ProjectState | null | undefined): string[] {
  const settings: Array<TextSettings | undefined> = [
    projectState?.cover_text_settings,
    projectState?.title_text_settings,
    projectState?.inner_text_settings,
    projectState?.author_text_settings,
    ...Object.values(projectState?.page_text_overrides || {}),
    ...Object.values(projectState?.region_text_overrides || {}).map(region => region.style),
  ];
  Object.values(projectState?.languages || {}).forEach(language => {
    settings.push(
      language.cover_text_settings,
      language.title_text_settings,
      language.inner_text_settings,
      language.author_text_settings,
      ...Object.values(language.page_text_overrides || {}),
      ...Object.values(language.region_text_overrides || {}).map(region => region.style),
    );
  });
  const families = settings.map(setting => setting?.font_family || 'serif');
  const allOverrides = [projectState?.region_text_overrides, ...Object.values(projectState?.languages || {}).map(edition => edition.region_text_overrides)];
  for (const overrides of allOverrides) for (const region of Object.values(overrides ?? {})) {
    for (const span of region.formatting?.spans ?? []) if (span.font_family) families.push(span.font_family);
  }
  if (projectState) {
    families.push(getPublicationFontFamily(projectState));
    Object.values(projectState.languages || {}).forEach(language => {
      families.push(language.inner_text_settings?.font_family || 'serif');
    });
  }

  return [...new Set(families)];
}

export const MAX_STUDIO_FONT_OPTIONS = 256;
export const MAX_STUDIO_FONT_FAMILY_LENGTH = 128;
export interface StudioFontOption {
  family: string;
  weights: readonly number[];
}

export function isStudioFontFamilyName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STUDIO_FONT_FAMILY_LENGTH
    && value.trim() === value && Array.from(value).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
}

export function getStudioFontOptions(project?: ProjectState, systemFonts: readonly string[] = []): StudioFontOption[] {
  const families = [
    ...BUILT_IN_FONT_OPTIONS.map(option => option.value),
    ...collectSettingFamilies(project),
    ...systemFonts,
  ];
  return [...new Set(families.filter(isStudioFontFamilyName))]
    .slice(0, MAX_STUDIO_FONT_OPTIONS)
    .map(family => ({ family, weights: getAvailableFontWeights(family) }));
}

export async function waitForProjectFonts(projectState: ProjectState | null | undefined): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return;

  const fontSet = document.fonts;
  const families = collectSettingFamilies(projectState);
  const loadFamilies = new Set<string>();

  families.forEach(family => {
    const primary = getPrimaryLoadFamily(family);
    if (primary === 'serif' || primary === 'sans') return;
    loadFamilies.add(primary);
  });

  // Generic aliases now resolve to bundled Noto fonts, so preload them when present.
  if (families.includes('serif')) loadFamilies.add('Noto Serif SC');
  if (families.includes('sans')) loadFamilies.add('Noto Sans SC');

  const loads = [...loadFamilies].flatMap(family => {
    const quoted = quoteFontFamily(family);
    return getAvailableFontWeights(family).map(weight => fontSet.load(`${weight} 32px ${quoted}`, 'A’ʼ'));
  });

  await Promise.allSettled(loads);
  await fontSet.ready;
}
