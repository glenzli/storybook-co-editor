import { useId, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Copy, Scissors } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { CaptionStyle, PageTextOverride, ProjectState, TextSettings } from '../../project/model';
import { PUNCTUATION_SPACING_OPTIONS } from '../../project/model';
import { getPageComposition, getPageRegionText, getPageRegionTextStyle, regionTextKey } from '../../project/pageComposition';
import { getStoryboard } from '../../project/storyboard';
import { splitCaptionSelection, type CaptionSelection, type PageTextGroupEdit } from '../../project/pageTextEditing';
import { resolveCaptionSpans, validCaptionSelection } from '../../story/captionFormatting';
import { getStoryTags, hasStoryTitle, replaceStoryAuthorText, replaceStoryRegionText, validateStoryScript, type StoryPageRole } from '../../story/script';
import { normalizeTextAlignment, STORY_TEXT_LINE_HEIGHT, STORY_TEXT_MIN_LINE_HEIGHT, STORY_TEXT_MAX_LINE_HEIGHT } from '../../story/textLayout';
import { normalizeTextReadabilityStrength, resolveTextReadabilityMode } from '../../utils/storyPageRenderer';
import { normalizeEffects } from '../../text-design/effects';
import { TextReadabilityControls } from '../right-sidebar/TextReadabilityControls';
import type { BackdropSamplingContext } from '../right-sidebar/backdropSampling';
import { RegionGeometryControls, type RegionEditHandler, type RegionRectCommit } from './CompositionInspector';
import { type CompositionRegion } from './compositionGeometry';
import type { StoryRegionRects } from './storyRegionRects';
import { ColorPickerPanel, FontControls, InspectorGroup, SliderControl, TextAlignmentControl } from './InspectorControls';
import { clearPageTypography, hasPageTypographyOverride, resolveInspectorTypography, type TypographyFields } from './inspectorSettings';
import { CaptionRangeControls } from './CaptionRangeControls';

type TextRegion = Extract<CompositionRegion, { kind: 'text' }>;
type TypographyScope = 'page' | 'bodyDefault';
export type RegionTextDrafts = Record<string, { base: string; value: string; failed?: boolean }>;

interface CanvasTextInspectorProps {
  project: ProjectState;
  index: number;
  pageId: string;
  language: string;
  pageRole: StoryPageRole;
  region: TextRegion;
  composed: boolean;
  updateProjectState: (updates: Partial<ProjectState>) => void;
  setGlobalScript: (script: string, expectedScript: string) => boolean;
  onFormatCaption: (regionId: string, selection: CaptionSelection, style: CaptionStyle | null) => boolean;
  onEditTextGroups: (operation: PageTextGroupEdit) => boolean;
  availableTextRegions: number;
  drafts: RegionTextDrafts;
  setDrafts: Dispatch<SetStateAction<RegionTextDrafts>>;
  textRegionRects: StoryRegionRects;
  onEdit: RegionEditHandler;
  onRectCommit: RegionRectCommit;
  systemFonts: string[];
  colors: string[];
  isCurrent: () => boolean;
  sampling?: BackdropSamplingContext;
}

export function CanvasTextInspector(props: CanvasTextInspectorProps) {
  const { t } = useTranslation();
  const { project, index, pageId, language, pageRole, region, setGlobalScript, drafts, setDrafts, isCurrent, onFormatCaption, onEditTextGroups, availableTextRegions,
    textRegionRects, onEdit, onRectCommit } = props;
  const script = project.global_script || '';
  const text = getPageRegionText(project, pageId, region);
  const draftKey = `${pageId}/${region.id}/${language}`;
  const draft = drafts[draftKey]?.value !== text ? drafts[draftKey] : undefined;
  const conflict = Boolean(draft && (draft.base !== text || draft.failed));
  const invalid = Boolean(draft && (getStoryTags(draft.value).length || validateStoryScript(draft.value).length || draft.value.includes('\0')));
  const value = draft?.value ?? text;
  const [selection, setSelection] = useState<CaptionSelection | null>(null);
  const activeSelection = !invalid && !conflict && selection?.text === value && validCaptionSelection(selection)
    && value.slice(selection.start, selection.end).trim() ? selection : null;
  const split = region.role !== 'author' && selection?.text === value ? splitCaptionSelection(selection) : undefined;
  const input = useRef<HTMLTextAreaElement>(null);
  const statusId = useId();
  const coverLayer = pageRole === 'cover' && (region.role === 'author' ? 'author' : region.slot === 1 ? 'title' : undefined);
  const format = (style: CaptionStyle | null) => {
    if (!activeSelection || !isCurrent() || !onFormatCaption(region.id, activeSelection, style)) return;
    if (draft) {
      clearDraft();
      const trimStart = value.length - value.trimStart().length;
      const text = value.trim();
      setSelection({ text, start: Math.max(0, activeSelection.start - trimStart), end: Math.min(text.length, activeSelection.end - trimStart) });
    }
  };
  const selectedTypography = () => {
    const { settings, overrides } = getPageRegionTextStyle(project, pageId, region);
    return {
      ...resolveInspectorTypography(settings, overrides, region.role === 'author' ? 16 : pageRole === 'cover' ? 40 : pageRole === 'title' ? 32 : 20),
      color: (overrides?.text_color ?? settings?.text_color) || '#ffffff',
    };
  };

  const clearDraft = () => setDrafts(current => {
    const next = { ...current };
    delete next[draftKey];
    return next;
  });
  const save = () => {
    if (!draft || invalid) return;
    let candidate = region.role === 'author' ? replaceStoryAuthorText(script, draft.value) : replaceStoryRegionText(script, index, region.slot, draft.value);
    if (region.role === 'author' && text && !draft.value.trim() && candidate === script) {
      // The edition has a legacy byline fallback. An empty Author tag suppresses it in this edition.
      candidate = `${script.trimEnd()}${script.trim() ? '\n\n' : ''}[Author]\n`;
    }
    if (isCurrent() && setGlobalScript(candidate, script)) {
      clearDraft();
      input.current?.focus({ preventScroll: true });
    } else setDrafts(current => ({ ...current, [draftKey]: { ...draft, failed: true } }));
  };

  return <>
    <section className="grid min-w-0 gap-2" data-region-text-content>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={`${statusId}-input`} className="text-xs text-muted-foreground">{t('rightSidebar.textContent')}</label>
        <button type="button" title={t('rightSidebar.duplicateTextBox')} aria-label={t('rightSidebar.duplicateTextBox')}
          disabled={Boolean(draft) || availableTextRegions < 1}
          onClick={() => { if (isCurrent()) onEditTextGroups({ action: 'duplicate', regionId: region.id }); }}
          className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40">
          <Copy size={13} aria-hidden="true" />
        </button>
      </div>
      <textarea id={`${statusId}-input`} ref={input} rows={3} data-region-textarea={region.id} data-cover-text-content={coverLayer || undefined}
          aria-invalid={invalid} aria-describedby={invalid || conflict ? statusId : undefined}
          value={value} onSelect={event => {
            const { value: text, selectionStart: start, selectionEnd: end } = event.currentTarget;
            setSelection(start < end ? { text, start, end } : null);
          }} onChange={event => {
            const value = event.currentTarget.value;
            setSelection(null);
            if (value === text) clearDraft();
            else setDrafts(current => ({ ...current, [draftKey]: { base: draft?.base ?? text, value } }));
          }} className="min-w-0 resize-y rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary" />
      {activeSelection && (() => {
        const typography = selectedTypography();
        return <CaptionRangeControls selection={activeSelection} systemFonts={props.systemFonts}
          spans={resolveCaptionSpans(project.region_text_overrides?.[regionTextKey(pageId, region.id)]?.formatting, value)}
          family={typography.font_family} weight={typography.font_weight} size={typography.font_size}
          color={typography.color} simulateBold={typography.simulate_bold} onChange={format} />;
      })()}
      {invalid && <p id={statusId} role="alert" className="text-[11px] text-destructive">{t('rightSidebar.coverTextInvalid')}</p>}
      {!invalid && conflict && <p id={statusId} role="status" className="text-[11px] text-muted-foreground">{t('layout.textConflict')}</p>}
      {(split || draft) && <div className="flex flex-wrap justify-end gap-1.5">
        {split && selection && <button type="button" data-split-caption
          disabled={invalid || conflict || split.parts.length - 1 > availableTextRegions}
          onClick={() => {
            if (isCurrent() && onEditTextGroups({ action: 'split', slot: region.slot, selection })) {
              clearDraft();
              setSelection(null);
              input.current?.focus({ preventScroll: true });
            }
          }}
          className="me-auto inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-40">
          <Scissors size={13} aria-hidden="true" />{t('rightSidebar.splitCaptionSelection')}
        </button>}
        {conflict && <button type="button" onClick={() => { clearDraft(); input.current?.focus({ preventScroll: true }); }}
          className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">{t('studio.reload')}</button>}
        {draft && <button type="button" data-region-save-text={region.id} data-cover-text-save={coverLayer || undefined} disabled={invalid} onClick={save}
          className="rounded bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40">
          {t(conflict ? 'rightSidebar.applyScriptDraft' : 'rightSidebar.saveText')}
        </button>}
      </div>}
    </section>
    <details data-canvas-inspector-section="region-geometry" className="border-t border-border pt-2.5 text-xs">
      <summary className="cursor-pointer font-semibold">{t('rightSidebar.textBoxPosition')}</summary>
      <div className="mt-2">
        <RegionGeometryControls region={region} project={project} pageId={pageId} textRegionRects={textRegionRects}
          onEdit={onEdit} onRectCommit={onRectCommit} />
      </div>
    </details>
    <TextFormatting {...props} />
  </>;
}

const SYNC_FIELDS = ['alignment', 'color', 'readability'] as const;
type SyncField = typeof SYNC_FIELDS[number];

function TextFormatting({ project, index, pageId, pageRole, region, composed, updateProjectState, systemFonts, colors, isCurrent, sampling }: CanvasTextInspectorProps) {
  const { t } = useTranslation();
  const primaryBody = pageRole === 'body' && region.slot === 1;
  const author = region.role === 'author';
  const sizeDefault = author ? 16 : pageRole === 'cover' ? 40 : pageRole === 'title' ? 32 : 20;
  const settingsKey = author ? 'author_text_settings' : pageRole === 'cover' ? 'cover_text_settings' : pageRole === 'title' ? 'title_text_settings' : 'inner_text_settings';
  const { settings: shared, overrides: override } = getPageRegionTextStyle(project, pageId, region);
  const key = String(index);
  const pageOverrides = project.page_text_overrides ?? {};
  const regionOverrides = project.region_text_overrides ?? {};
  const regionKey = regionTextKey(pageId, region.id);
  const local = regionOverrides[regionKey];
  const [scope, setScope] = useState<TypographyScope>('page');
  const typography = resolveInspectorTypography(shared, scope === 'page' ? override : undefined, sizeDefault);
  const hasOverride = hasPageTypographyOverride(override);
  const alignment = normalizeTextAlignment(override?.text_align ?? shared?.text_align);
  const color = (override?.text_color ?? shared?.text_color) || '#ffffff';
  const mode = override?.readability_mode ?? resolveTextReadabilityMode(shared);
  const strength = normalizeTextReadabilityStrength(override?.readability_strength ?? shared?.readability_strength);
  const effects = override?.text_effects ?? shared?.text_effects;

  const updateShared = (updates: Partial<TextSettings>) => updateProjectState({ [settingsKey]: { ...shared, ...updates } });
  const updatePage = (updates: Partial<PageTextOverride>) => {
    if (composed || local?.style) {
      updateProjectState({ region_text_overrides: { ...regionOverrides, [regionKey]: { ...local, style: { ...local?.style, ...updates } } } });
    } else if (primaryBody) {
      updateProjectState({ page_text_overrides: { ...pageOverrides, [key]: { ...pageOverrides[key], ...updates } } });
    } else updateShared(updates);
  };
  const updateTypography = (updates: TypographyFields) => {
    if (primaryBody && scope === 'bodyDefault') updateShared(updates);
    else updatePage(updates);
  };
  const inheritTypography = () => {
    const next = { ...regionOverrides };
    if (local?.style) {
      const remaining = clearPageTypography({ [regionKey]: local.style }, regionKey)[regionKey];
      if (remaining || local.rect || local.formatting) next[regionKey] = { ...local, style: remaining };
      else delete next[regionKey];
    }
    updateProjectState({ page_text_overrides: clearPageTypography(pageOverrides, key), region_text_overrides: next });
  };

  const syncPatch: Record<SyncField, Partial<PageTextOverride>> = {
    alignment: { text_align: alignment }, color: { text_color: color },
    readability: { readability_mode: mode, readability_strength: strength, text_effects: effects },
  };
  const activeEffects = effects && normalizeEffects(effects);
  const actualMode = activeEffects ? activeEffects.backdrop !== 'none' ? activeEffects.backdrop
    : activeEffects.outline ? 'outline' : activeEffects.halo ? 'halo' : 'none' : mode;
  const actualStrength = activeEffects ? actualMode === 'outline' ? activeEffects.outline
    : actualMode === 'halo' ? activeEffects.halo : activeEffects.strength : strength;
  const syncLabels: Record<SyncField, string> = {
    alignment: t('rightSidebar.syncAlignment', { value: t(`rightSidebar.textAlignments.${alignment}`) }),
    color: t('rightSidebar.syncColor'),
    readability: t('rightSidebar.syncReadability', {
      mode: t(actualMode === 'wash' && activeEffects?.wash_style !== 'soft' ? 'textDesign.legacyWash' : `rightSidebar.readabilityModes.${actualMode}`),
      strength: Math.round(actualStrength),
    }),
  };
  const sync = (fields: SyncField[]) => {
    if (!fields.length) return;
    const patch: PageTextOverride = Object.assign({}, ...fields.map(field => syncPatch[field]));
    const nextPages = { ...pageOverrides };
    const nextRegions = { ...regionOverrides };
    const ids = getStoryboard(project).page_ids;
    for (let i = hasStoryTitle(project.global_script || '') ? 2 : 1; i < ids.length; i++) {
      if (i === index) continue;
      const caption = getPageComposition(project, ids[i])?.text_regions.find(item => item.slot === 1);
      if (!caption) continue;
      nextPages[String(i)] = { ...nextPages[String(i)], ...patch };
      const targetKey = regionTextKey(ids[i], caption.id);
      const target = nextRegions[targetKey];
      if (target?.style) nextRegions[targetKey] = { ...target, style: { ...target.style, ...patch } };
    }
    updateProjectState({ page_text_overrides: nextPages, region_text_overrides: nextRegions });
  };

  return <div className="grid min-w-0 gap-3" data-cover-typography={pageRole === 'cover' && (author || region.slot === 1) ? author ? 'author' : 'title' : undefined}>
    <InspectorGroup id="typography" title={t('rightSidebar.typography')}
      action={primaryBody && scope === 'page' && hasOverride ? <button type="button" data-typography-reset-inheritance
        className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        onClick={inheritTypography}>{t('rightSidebar.inheritTypography')}</button> : undefined}>
      {primaryBody && <div role="group" aria-label={t('rightSidebar.typographyScope')} className="grid grid-cols-2 gap-0.5 rounded border border-border bg-muted/50 p-0.5">
        {(['page', 'bodyDefault'] as const).map(option => <button key={option} type="button" data-typography-scope={option} aria-pressed={scope === option}
          onClick={() => setScope(option)} className={`rounded px-1 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${scope === option ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
          {t(option === 'page' ? 'rightSidebar.currentPage' : 'rightSidebar.bodyDefaultTypography')}
        </button>)}
      </div>}
      <FontControls fontFamily={typography.font_family} fontWeight={typography.font_weight} systemFonts={systemFonts} onChange={updateTypography} />
      <label className="flex w-fit items-center gap-1.5 text-xs text-muted-foreground" title={t('rightSidebar.simulateTextBoxBoldHint')}>
        <input type="checkbox" data-simulate-text-box-bold className="size-3.5 accent-primary" checked={typography.simulate_bold}
          onChange={event => updateTypography({ simulate_bold: event.currentTarget.checked })} />
        {t('rightSidebar.simulateTextBoxBold')}
      </label>
      <div className="grid min-w-0 grid-cols-2 gap-2">
        <SliderControl field="font-size" label={t('rightSidebar.fontSize')} value={typography.font_size} min={author || composed ? 8 : 12}
          max={Math.max(100, typography.font_size)} step={author || composed ? 1 : 2} defaultValue={sizeDefault} unit="px" stacked onChange={font_size => updateTypography({ font_size })} />
        <SliderControl field="line-height" label={t('rightSidebar.lineHeight')} value={typography.line_height} min={STORY_TEXT_MIN_LINE_HEIGHT} max={STORY_TEXT_MAX_LINE_HEIGHT} step={0.05}
          defaultValue={STORY_TEXT_LINE_HEIGHT} stacked valueFormat={value => value.toFixed(2)} onChange={line_height => updateTypography({ line_height })} />
      </div>
      <label className="grid gap-1 text-xs text-muted-foreground" title={t('rightSidebar.punctuationSpacingHint')}>
        {t('rightSidebar.punctuationSpacing')}
        <select data-punctuation-spacing value={typography.punctuation_spacing}
          onChange={event => {
            const punctuation_spacing = PUNCTUATION_SPACING_OPTIONS.find(option => option === event.currentTarget.value);
            if (punctuation_spacing) updateTypography({ punctuation_spacing });
          }} className="w-full min-w-0 rounded border border-border bg-background px-2 py-1.5 text-foreground focus-visible:ring-1 focus-visible:ring-primary">
          {PUNCTUATION_SPACING_OPTIONS.map(option => <option key={option} value={option}>{t(`rightSidebar.punctuationSpacingOptions.${option}`)}</option>)}
        </select>
      </label>
      <TextAlignmentControl value={alignment} onChange={text_align => updatePage({ text_align })} />
      {alignment === 'left' && <label className="flex w-fit items-center gap-1.5 text-xs text-muted-foreground" title={t('rightSidebar.opticalQuoteAlignmentHint')}>
        <input type="checkbox" className="size-3.5 accent-primary" data-optical-quote-alignment
          checked={override?.optical_quote_alignment ?? shared?.optical_quote_alignment ?? false}
          onChange={event => updatePage({ optical_quote_alignment: event.currentTarget.checked })} />
        {t('rightSidebar.opticalQuoteAlignment')}
      </label>}
      <ColorPickerPanel colors={colors} value={color} isCurrent={isCurrent} onChange={text_color => updatePage({ text_color })} />
    </InspectorGroup>
    <TextReadabilityControls effects={effects} textColor={color} mode={mode} strength={strength} pageSpecific={primaryBody || composed}
      backdropSampling={sampling} onEffectsChange={text_effects => updatePage({ text_effects })}
      onModeChange={(readability_mode, text_effects) => updatePage({ readability_mode, text_effects: { ...text_effects, seed: author ? text_effects.seed : index + 1 } })}
      onStrengthChange={readability_strength => updatePage({ readability_strength })} />
    {primaryBody && <SyncTextSettings labels={syncLabels} color={color} onSync={sync} />}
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
