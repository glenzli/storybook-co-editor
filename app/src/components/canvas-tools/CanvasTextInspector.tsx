import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { PageTextOverride, ProjectState, TextSettings } from '../../project/model';
import { getStoryTags, hasStoryTitle, parseStoryScript, replaceStoryAuthorText, replaceStoryPageText, validateStoryScript } from '../../story/script';
import { normalizeTextAlignment, STORY_TEXT_LINE_HEIGHT, STORY_TEXT_MIN_LINE_HEIGHT, STORY_TEXT_MAX_LINE_HEIGHT } from '../../story/textLayout';
import { normalizeStoryTextWidthPercent, normalizeTextReadabilityStrength, resolveTextReadabilityMode, STORY_TEXT_MIN_WIDTH_PERCENT, STORY_TEXT_MAX_WIDTH_PERCENT } from '../../utils/storyPageRenderer';
import { normalizeEffects } from '../../text-design/effects';
import { TextReadabilityControls } from '../right-sidebar/TextReadabilityControls';
import type { BackdropSamplingContext } from '../right-sidebar/backdropSampling';
import { ColorPickerPanel, FontControls, InspectorGroup, SliderControl, TextAlignmentControl } from './InspectorControls';
import { clearPageTypography, hasPageTypographyOverride, resolveInspectorTypography, type TypographyFields } from './inspectorSettings';

type CoverLayer = 'title' | 'author';
type TypographyScope = 'page' | 'bodyDefault';
export type CoverTextDrafts = Record<string, { base: string; text: string; saveFailed?: boolean }>;
type AxisBounds = { minX: number; maxX: number; minY: number; maxY: number };

interface CanvasTextInspectorProps {
  project: ProjectState;
  index: number;
  pageId: string;
  language: string;
  updateProjectState: (updates: Partial<ProjectState>) => void;
  setGlobalScript: (script: string, expectedScript: string) => boolean;
  coverDrafts: CoverTextDrafts;
  setCoverDrafts: Dispatch<SetStateAction<CoverTextDrafts>>;
  systemFonts: string[];
  colors: string[];
  xyBounds: AxisBounds;
  authorBounds: AxisBounds;
  isCurrent: () => boolean;
  samplingFor: (layer: 'main' | 'author') => BackdropSamplingContext | undefined;
}

export function CanvasTextInspector(props: CanvasTextInspectorProps) {
  const { t } = useTranslation();
  const { project, index, pageId, language, setGlobalScript, coverDrafts, setCoverDrafts } = props;
  const script = project.global_script || '';
  const [coverLayer, setCoverLayer] = useState<CoverLayer>('title');
  const isCover = index === 0;
  const parsed = isCover ? parseStoryScript(script) : null;
  const savedText = coverLayer === 'title' ? parsed?.pageText.get(0) ?? '' : parsed?.author ?? '';
  const draftKey = `${language}/${coverLayer}`;
  const draft = coverDrafts[draftKey]?.text !== savedText ? coverDrafts[draftKey] : undefined;
  const conflict = Boolean(draft && (draft.base !== savedText || draft.saveFailed));
  const invalid = Boolean(draft && (getStoryTags(draft.text).length || validateStoryScript(draft.text).length || draft.text.includes('\0')));
  const coverInput = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const statusId = useId();

  useEffect(() => { if (!isCover) setCoverLayer('title'); }, [isCover]);
  useEffect(() => {
    if (!isCover) return;
    setCoverDrafts(current => {
      if (current[draftKey]?.text !== savedText) return current;
      const next = { ...current };
      delete next[draftKey];
      return next;
    });
  }, [draftKey, savedText, isCover, setCoverDrafts]);

  const clearDraft = () => setCoverDrafts(current => {
    const next = { ...current };
    delete next[draftKey];
    return next;
  });
  const save = () => {
    if (!draft || invalid) return;
    const candidate = coverLayer === 'title' ? replaceStoryPageText(script, 0, draft.text) : replaceStoryAuthorText(script, draft.text);
    if (setGlobalScript(candidate, script)) {
      clearDraft();
      coverInput.current?.focus({ preventScroll: true });
    } else setCoverDrafts(current => ({ ...current, [draftKey]: { ...draft, saveFailed: true } }));
  };
  const layer = isCover && coverLayer === 'author' ? 'author' : 'main';

  return <>
    {isCover && <section data-canvas-inspector-section="cover-content" className="grid min-w-0 gap-2">
      <div role="group" aria-label={t('rightSidebar.coverText')} className="grid grid-cols-2 gap-0.5 rounded border border-border bg-muted/50 p-0.5">
        {(['title', 'author'] as const).map(option => <button key={option} type="button" data-cover-text-layer={option}
          aria-pressed={coverLayer === option} onClick={() => setCoverLayer(option)}
          className={`rounded px-1 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${coverLayer === option ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
          {t(option === 'title' ? 'rightSidebar.coverTitle' : 'studio.author')}
        </button>)}
      </div>
      <label htmlFor={inputId} className="sr-only">{t('rightSidebar.textContent')}</label>
      <textarea ref={coverInput} id={inputId} rows={2} data-cover-text-content={coverLayer}
        aria-label={t(coverLayer === 'title' ? 'rightSidebar.coverTitle' : 'studio.author')}
        aria-invalid={invalid} aria-describedby={invalid || conflict ? statusId : undefined}
        value={draft?.text ?? savedText} onChange={event => {
          const text = event.currentTarget.value;
          if (text === savedText) clearDraft();
          else setCoverDrafts(current => ({ ...current, [draftKey]: { base: draft?.base ?? savedText, text, saveFailed: draft?.saveFailed } }));
        }} className="w-full min-w-0 resize-y rounded border border-border bg-background px-2 py-1.5 text-xs outline-none focus:ring-1 focus:ring-primary" />
      {invalid && <p id={statusId} role="alert" className="text-[11px] text-destructive">{t('rightSidebar.coverTextInvalid')}</p>}
      {!invalid && conflict && <p id={statusId} role="status" className="text-[11px] text-muted-foreground">{t('rightSidebar.coverTextConflict')}</p>}
      {draft && <div className="flex flex-wrap justify-end gap-1.5">
        {conflict && <button type="button" onClick={() => { clearDraft(); coverInput.current?.focus({ preventScroll: true }); }}
          className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">{t('studio.reload')}</button>}
        <button type="button" data-cover-text-save={coverLayer} disabled={invalid} onClick={save}
          className="rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40">
          {t(conflict ? 'rightSidebar.applyScriptDraft' : 'rightSidebar.saveText')}
        </button>
      </div>}
    </section>}
    <TextFormatting key={`${pageId}/${language}/${layer}`} {...props} layer={layer} />
  </>;
}

const responsiveControls = { gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))' };
const SYNC_FIELDS = ['alignment', 'color', 'offsetX', 'offsetY', 'readability', 'width'] as const;
type SyncField = typeof SYNC_FIELDS[number];

function TextFormatting({ project, index, layer, updateProjectState, systemFonts, colors, xyBounds, authorBounds, isCurrent, samplingFor }: CanvasTextInspectorProps & { layer: 'main' | 'author' }) {
  const { t } = useTranslation();
  const hasTitle = hasStoryTitle(project.global_script || '');
  const isCover = index === 0;
  const isTitle = hasTitle && index === 1;
  const isAuthor = layer === 'author';
  const isBody = !isCover && !isTitle;
  const sizeDefault = isAuthor ? 16 : isCover ? 40 : isTitle ? 32 : 20;
  const settingsKey = isAuthor ? 'author_text_settings' : isCover ? 'cover_text_settings' : isTitle ? 'title_text_settings' : 'inner_text_settings';
  const shared = project[settingsKey];
  const key = String(index);
  const overrides = project.page_text_overrides || {};
  const override = isBody ? overrides[key] : undefined;
  const [scope, setScope] = useState<TypographyScope>('page');
  const typography = resolveInspectorTypography(shared, scope === 'page' ? override : undefined, sizeDefault);
  const hasOverride = hasPageTypographyOverride(override);
  const alignment = normalizeTextAlignment(override?.text_align ?? shared?.text_align);
  const color = (override?.text_color ?? shared?.text_color) || '#ffffff';
  const offsetX = override?.offset_x ?? shared?.offset_x ?? 0;
  const offsetY = override?.offset_y ?? shared?.offset_y ?? 0;
  const mode = override?.readability_mode ?? resolveTextReadabilityMode(shared);
  const strength = normalizeTextReadabilityStrength(override?.readability_strength ?? shared?.readability_strength);
  const effects = override?.text_effects ?? shared?.text_effects;
  const width = normalizeStoryTextWidthPercent(override?.max_width_percent ?? shared?.max_width_percent);
  const bounds = isAuthor ? authorBounds : xyBounds;

  const updateShared = (updates: Partial<TextSettings>) => updateProjectState({ [settingsKey]: { ...shared, ...updates } });
  const updatePage = (updates: Partial<PageTextOverride>) => {
    if (isBody) updateProjectState({ page_text_overrides: { ...overrides, [key]: { ...override, ...updates } } });
    else updateShared(updates);
  };
  const updateTypography = (updates: TypographyFields) => {
    if (isBody && scope === 'page') updatePage(updates);
    else updateShared(updates);
  };

  const syncPatch: Record<SyncField, Partial<PageTextOverride>> = {
    alignment: { text_align: alignment }, color: { text_color: color }, offsetX: { offset_x: offsetX }, offsetY: { offset_y: offsetY },
    readability: { readability_mode: mode, readability_strength: strength, text_effects: effects }, width: { max_width_percent: width },
  };
  const activeEffects = effects && normalizeEffects(effects);
  const actualMode = activeEffects ? activeEffects.backdrop !== 'none' ? activeEffects.backdrop
    : activeEffects.outline ? 'outline' : activeEffects.halo ? 'halo' : 'none' : mode;
  const actualStrength = activeEffects ? actualMode === 'outline' ? activeEffects.outline
    : actualMode === 'halo' ? activeEffects.halo : activeEffects.strength : strength;
  const syncLabels: Record<SyncField, string> = {
    alignment: t('rightSidebar.syncAlignment', { value: t(`rightSidebar.textAlignments.${alignment}`) }),
    color: t('rightSidebar.syncColor'), offsetX: t('rightSidebar.syncOffsetX', { value: offsetX }), offsetY: t('rightSidebar.syncOffsetY', { value: offsetY }),
    readability: t('rightSidebar.syncReadability', {
      mode: t(actualMode === 'wash' && activeEffects?.wash_style !== 'soft' ? 'textDesign.legacyWash' : `rightSidebar.readabilityModes.${actualMode}`),
      strength: Math.round(actualStrength),
    }),
    width: t('rightSidebar.syncTextWidth', { value: Math.round(width) }),
  };

  const sync = (fields: SyncField[]) => {
    if (!fields.length) return;
    const patch = Object.assign({}, ...fields.map(field => syncPatch[field]));
    const next = { ...overrides };
    for (let i = hasTitle ? 2 : 1; i < project.visible_images.length; i++) {
      if (i !== index) next[String(i)] = { ...next[String(i)], ...patch };
    }
    updateProjectState({ page_text_overrides: next });
  };

  return <div className="grid min-w-0 gap-3" data-cover-typography={isCover ? isAuthor ? 'author' : 'title' : undefined}>
    <InspectorGroup id="typography" title={t('rightSidebar.typography')}
      action={isBody && scope === 'page' && hasOverride ? <button type="button" data-typography-reset-inheritance
        className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        onClick={() => updateProjectState({ page_text_overrides: clearPageTypography(overrides, key) })}>{t('rightSidebar.inheritTypography')}</button> : undefined}>
      {isBody && <div role="group" aria-label={t('rightSidebar.typographyScope')} className="grid grid-cols-2 gap-0.5 rounded border border-border bg-muted/50 p-0.5">
        {(['page', 'bodyDefault'] as const).map(option => <button key={option} type="button" data-typography-scope={option} aria-pressed={scope === option}
          onClick={() => setScope(option)} className={`rounded px-1 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${scope === option ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
          {t(option === 'page' ? 'rightSidebar.currentPage' : 'rightSidebar.bodyDefaultTypography')}
        </button>)}
      </div>}
      <FontControls fontFamily={typography.font_family} fontWeight={typography.font_weight} systemFonts={systemFonts} onChange={updateTypography} />
      <div className="grid min-w-0 grid-cols-2 gap-2">
        <SliderControl field="font-size" label={t('rightSidebar.fontSize')} value={typography.font_size} min={isAuthor ? 8 : 12} max={100}
          step={isAuthor ? 1 : 2} defaultValue={sizeDefault} unit="px" stacked onChange={font_size => updateTypography({ font_size })} />
        <SliderControl field="line-height" label={t('rightSidebar.lineHeight')} value={typography.line_height} min={STORY_TEXT_MIN_LINE_HEIGHT} max={STORY_TEXT_MAX_LINE_HEIGHT} step={0.05}
          defaultValue={STORY_TEXT_LINE_HEIGHT} stacked valueFormat={value => value.toFixed(2)} onChange={line_height => updateTypography({ line_height })} />
      </div>
    </InspectorGroup>

    <InspectorGroup id="placement" title={t('rightSidebar.textPlacement')} action={isBody ? <span className="text-[10px] text-muted-foreground">{t('rightSidebar.currentPage')}</span> : undefined}>
      <TextAlignmentControl value={alignment} onChange={text_align => updatePage({ text_align })} />
      <ColorPickerPanel colors={colors} value={color} isCurrent={isCurrent} onChange={text_color => updatePage({ text_color })} />
      <SliderControl field="text-width" label={t('rightSidebar.textWidth')} value={width} min={STORY_TEXT_MIN_WIDTH_PERCENT} max={STORY_TEXT_MAX_WIDTH_PERCENT}
        defaultValue={90} unit="%" onChange={max_width_percent => updatePage({ max_width_percent })} />
      <div className="grid min-w-0 gap-x-3 gap-y-2" style={responsiveControls}>
        <SliderControl field="text-offset-x" label={t('rightSidebar.horizontalOffset')} value={offsetX} min={bounds.minX} max={bounds.maxX}
          defaultValue={0} unit="px" onChange={offset_x => updatePage({ offset_x })} />
        <SliderControl field="text-offset-y" label={t('rightSidebar.verticalOffset')} value={offsetY} min={bounds.minY} max={bounds.maxY}
          defaultValue={0} unit="px" onChange={offset_y => updatePage({ offset_y })} />
      </div>
    </InspectorGroup>

    <TextReadabilityControls effects={effects} textColor={color} mode={mode} strength={strength} pageSpecific={isBody} backdropSampling={samplingFor(layer)}
      onEffectsChange={text_effects => updatePage({ text_effects })}
      onModeChange={(readability_mode, text_effects) => updatePage({ readability_mode, text_effects: { ...text_effects, seed: isAuthor ? text_effects.seed : index + 1 } })}
      onStrengthChange={readability_strength => updatePage({ readability_strength })} />

    {isBody && <SyncTextSettings labels={syncLabels} color={color} onSync={sync} />}
  </div>;
}

function SyncTextSettings({ labels, color, onSync }: { labels: Record<SyncField, string>; color: string; onSync: (fields: SyncField[]) => void }) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState(false);
  const [selected, setSelected] = useState<SyncField[]>([]);
  const toggle = (field: SyncField) => setSelected(current => current.includes(field) ? current.filter(value => value !== field) : [...current, field]);
  const close = () => { setOpened(false); setSelected([]); };
  return <section data-canvas-inspector-section="sync" className="border-t border-border pt-2">
    <button type="button" aria-expanded={opened} onClick={() => opened ? close() : setOpened(true)}
      title={t('rightSidebar.syncDescription')} className="w-full rounded px-1 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
      {t('rightSidebar.syncTitle')}
    </button>
    {opened && <div className="grid min-w-0 gap-2 pt-2">
      {SYNC_FIELDS.map(field => <label key={field} className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <input type="checkbox" data-sync-text-alignment={field === 'alignment' ? '' : undefined} data-sync-text-field={field}
          checked={selected.includes(field)} onChange={() => toggle(field)} className="size-3.5 accent-primary" />
        {labels[field]}{field === 'color' && <span className="size-3 rounded-full border border-border" style={{ backgroundColor: color }} />}
      </label>)}
      <div className="flex gap-1.5">
        <button type="button" disabled={!selected.length} data-sync-text-confirm onClick={() => { onSync(selected); close(); }}
          className="flex-1 rounded bg-primary px-1 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40">{t('rightSidebar.confirmSync')}</button>
        <button type="button" onClick={close} className="flex-1 rounded border border-border px-1 py-1 text-xs hover:bg-muted">{t('common.cancel')}</button>
      </div>
    </div>}
  </section>;
}
