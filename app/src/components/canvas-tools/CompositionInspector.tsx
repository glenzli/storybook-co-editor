import { useId, useState, type Dispatch, type SetStateAction } from 'react';
import { ImageIcon, ImagePlus, Plus, Trash2, Type } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PageComposition, PageImageRegion, PageLayoutPreset, PageRegionEdit, PageTextOverride, PageTextRegion, ProjectState, RegionRect } from '../../project/model';
import { PAGE_LAYOUT_PRESETS } from '../../project/model';
import { diagonalLayoutRects, getPageRegionText, getPageRegionTextStyle, isDiagonalLayoutPreset, MAX_PAGE_REGIONS_PER_KIND, regionTextKey } from '../../project/pageComposition';
import { getStoryPageRole, getStoryTags, hasStoryTitle, validateStoryScript } from '../../story/script';
import { normalizeStoryTextLineHeight, normalizeTextAlignment, STORY_TEXT_LINE_HEIGHT, STORY_TEXT_MAX_LINE_HEIGHT, STORY_TEXT_MIN_LINE_HEIGHT } from '../../story/textLayout';
import { normalizeStoryTextWidthPercent, normalizeTextReadabilityStrength, resolveTextReadabilityMode, STORY_TEXT_MAX_WIDTH_PERCENT, STORY_TEXT_MIN_WIDTH_PERCENT,
  type StoryPage } from '../../utils/storyPageRenderer';
import { compositionRegions, editRegionRectField, regionLabel, sameRegionRect, type CompositionRegion } from './compositionGeometry';
import { automaticTextHeight, effectiveRegionRect, measureEditedRegionRect, textRegionHeightEdit, type StoryRegionRects } from './storyRegionRects';
import { ColorPickerPanel, FontControls, InspectorGroup, SliderControl, TextAlignmentControl } from './InspectorControls';
import { resolveInspectorTypography } from './inspectorSettings';
import { TextReadabilityControls } from '../right-sidebar/TextReadabilityControls';
import type { BackdropSamplingContext } from '../right-sidebar/backdropSampling';

export type RegionEditHandler = (edits: PageRegionEdit[], expectedText?: { regionId: string; text: string }) => boolean;
export type RegionTextDrafts = Record<string, { base: string; value: string; failed?: boolean }>;

const buttonStyle = 'flex min-w-0 items-center justify-center gap-1.5 rounded-md border border-border px-2 py-1.5 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-40';
const previewFrame = 'relative block h-8 w-[3.35rem] rounded-[2px] border border-current/50';

function presetRectStyle(rect: RegionRect) {
  return { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` };
}

function PresetPreview({ preset }: { preset: PageLayoutPreset }) {
  if (isDiagonalLayoutPreset(preset)) {
    return <span aria-hidden="true" className={previewFrame}>
      {[0, 1].flatMap(position => {
        const { image, text } = diagonalLayoutRects(preset, 2, position);
        return [
          <span key={`image-${position}`} className="absolute rounded-[1px] border border-current/40 bg-current/10" style={presetRectStyle(image)} />,
          <span key={`text-${position}`} className="absolute flex flex-col justify-center gap-[2px]" style={presetRectStyle(text)}>
            <span className="block h-px w-full bg-current/60" />
            <span className="block h-px w-[76%] bg-current/50" />
          </span>,
        ];
      })}
    </span>;
  }
  const cells: Record<Exclude<PageLayoutPreset, 'diagonal-down' | 'diagonal-up'>, RegionRect[]> = {
    single: [{ x: 0, y: 0, width: 1, height: 1 }],
    columns: [{ x: 0, y: 0, width: .47, height: 1 }, { x: .53, y: 0, width: .47, height: 1 }],
    rows: [{ x: 0, y: 0, width: 1, height: .46 }, { x: 0, y: .54, width: 1, height: .46 }],
    grid: [{ x: 0, y: 0, width: .47, height: .46 }, { x: .53, y: 0, width: .47, height: .46 },
      { x: 0, y: .54, width: .47, height: .46 }, { x: .53, y: .54, width: .47, height: .46 }],
    free: [{ x: .03, y: .02, width: .58, height: .55 }, { x: .38, y: .43, width: .59, height: .55 }],
  };
  return <span aria-hidden="true" className={previewFrame}>
    {cells[preset].map((cell, index) => <span key={index} className={`absolute rounded-[1px] border border-current/40 ${preset === 'free' ? 'bg-background' : 'bg-current/10'}`}
      style={presetRectStyle(cell)}>
      <span className="absolute bottom-[17%] left-[15%] right-[15%] h-px bg-current/50" />
      {preset !== 'grid' && <span className="absolute bottom-[26%] left-[25%] right-[25%] h-px bg-current/35" />}
    </span>)}
  </span>;
}

function PercentField({ field, value, readOnly = false, onCommit }: {
  field: keyof RegionRect; value: number; readOnly?: boolean; onCommit: (value: number) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const number = Math.round(value * 1000) / 10;
  return <label htmlFor={id} className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">
    {t(`layout.${field}`)}
    <span className="flex min-w-0 items-center gap-1 rounded border border-border bg-background px-1.5 focus-within:ring-1 focus-within:ring-primary">
      <input id={id} data-region-geometry={field} type="number" min={0} max={100} step={0.1} value={readOnly ? number : draft ?? number}
        readOnly={readOnly} className={`h-7 w-full min-w-0 border-none bg-transparent text-right font-mono text-xs outline-none ${readOnly ? 'text-muted-foreground' : 'text-foreground'}`}
        onChange={event => setDraft(event.target.value)} onBlur={() => {
          if (!readOnly && draft !== null && draft.trim() && Number.isFinite(Number(draft)) && Math.abs(Number(draft) - number) > .00001) onCommit(Number(draft) / 100);
          setDraft(null);
        }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setDraft(null); }} />
      <span aria-hidden="true">%</span>
    </span>
  </label>;
}

export function RegionGeometryControls({ region, project, pageId, storyPage, textRegionRects = {}, onEdit }: {
  region: CompositionRegion; project: ProjectState; pageId: string; storyPage?: StoryPage; textRegionRects?: StoryRegionRects; onEdit: RegionEditHandler;
}) {
  const { t } = useTranslation();
  const local = region.kind === 'text' && Boolean(project.region_text_overrides?.[regionTextKey(pageId, region.id)]?.rect);
  const autoHeight = automaticTextHeight(region);
  const rect = effectiveRegionRect(region, textRegionRects);
  const geometry = (next: RegionRect) => local ? { language_rect: next } : { rect: next };
  const applyRect = (next: RegionRect) => {
    if (sameRegionRect(next, rect)) return;
    onEdit([{ id: region.id, kind: region.kind, action: 'update', ...geometry(measureEditedRegionRect(storyPage, region, next)) }]);
  };
  return <div className="grid min-w-0 gap-2">
    <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
      {(['x', 'y', 'width', 'height'] as const).map(field => {
        const readOnly = autoHeight && field === 'height';
        return <PercentField key={`${field}/${readOnly}`} field={field} value={rect[field]} readOnly={readOnly}
          onCommit={value => applyRect(editRegionRectField(rect, field, value))} />;
      })}
    </div>
    {region.kind === 'text' && <label className="flex items-center gap-2 text-[11px] text-muted-foreground" title={t('layout.autoHeightHint')}>
      <input type="checkbox" checked={autoHeight} data-region-auto-height className="size-3.5 accent-primary"
        onChange={event => onEdit([textRegionHeightEdit(region, rect, local, event.currentTarget.checked)])} />
      {t('layout.autoHeight')}
    </label>}
    {region.kind === 'text' && <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
      <input type="checkbox" checked={local} data-region-language-geometry className="size-3.5 accent-primary"
        onChange={event => onEdit([{ id: region.id, kind: 'text', action: 'update', ...(event.target.checked ? { language_rect: rect } : { clear_language_rect: true }) }])} />
      {t('layout.thisLanguageGeometry')}
    </label>}
  </div>;
}

function FitControl({ region, onEdit }: { region: PageImageRegion; onEdit: RegionEditHandler }) {
  const { t } = useTranslation();
  return <div className="grid min-w-0 gap-1.5">
    <span className="text-[11px] text-muted-foreground">{t('rightSidebar.imageFit')}</span>
    <div className="grid grid-cols-2 gap-0.5 rounded border border-border bg-muted/50 p-0.5" role="group" aria-label={t('rightSidebar.imageFit')}>
      {(['contain', 'cover'] as const).map(fit => <button key={fit} type="button" data-layout-fit={fit} aria-pressed={region.fit === fit}
        onClick={() => onEdit([{ id: region.id, kind: 'image', action: 'update', fit, adjustments: { scale: 1, offset_x: 0, offset_y: 0 } }])}
        className={`rounded px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${region.fit === fit ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
        {t(fit === 'cover' ? 'rightSidebar.fillImage' : 'rightSidebar.fitImage')}
      </button>)}
    </div>
  </div>;
}

export function RegionPicker({ regions, selectedId, onSelect, onAdd, kind }: {
  regions: CompositionRegion[]; selectedId: string | null; onSelect: (region: CompositionRegion) => void;
  onAdd: (kind: 'image' | 'text') => void; kind: 'image' | 'text';
}) {
  const { t } = useTranslation();
  const id = useId();
  const choices = regions.filter(region => region.kind === kind);
  return <div className="grid min-w-0 gap-1">
    <label htmlFor={id} className="text-[11px] text-muted-foreground">{t(kind === 'image' ? 'layout.imageRegion' : 'layout.textRegion')}</label>
    <div className="flex min-w-0 items-center gap-1.5">
      <select id={id} data-region-picker={kind} value={choices.some(region => region.id === selectedId) ? selectedId! : ''}
        className="h-8 min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-xs outline-none focus:ring-1 focus:ring-primary"
        onChange={event => { const region = choices.find(item => item.id === event.target.value); if (region) onSelect(region); }}>
        <option value="" disabled>{t('layout.selectRegion')}</option>
        {choices.map(region => <option key={region.id} value={region.id}>{regionLabel(region, t)}{region.kind === 'image' && !region.source ? ` · ${t('layout.emptyImage')}` : ''}</option>)}
      </select>
      <button type="button" className={buttonStyle} data-add-region={kind} disabled={choices.length >= MAX_PAGE_REGIONS_PER_KIND}
        aria-label={t(kind === 'image' ? 'layout.addImage' : 'layout.addText')}
        onClick={() => onAdd(kind)}><Plus size={14} aria-hidden="true" /></button>
    </div>
  </div>;
}

interface LayoutInspectorProps {
  composition: PageComposition; project: ProjectState; pageId: string; storyPage?: StoryPage; textRegionRects: StoryRegionRects;
  selectedRegionId: string | null;
  onSelect: (region: CompositionRegion) => void; onClearSelection: () => void; onPreset: (preset: PageLayoutPreset) => void;
  onAdd: (kind: 'image' | 'text') => void; onEdit: RegionEditHandler; onOpenTool: (region: CompositionRegion) => void;
}

export function LayoutInspector({ composition, project, pageId, storyPage, textRegionRects, selectedRegionId, onSelect, onClearSelection,
  onPreset, onAdd, onEdit, onOpenTool }: LayoutInspectorProps) {
  const { t } = useTranslation();
  const regions = compositionRegions(composition);
  const selection = regions.find(region => region.id === selectedRegionId);
  return <>
    <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(5rem, 1fr))' }} role="group" aria-label={t('layout.presets')} data-layout-presets>
      {PAGE_LAYOUT_PRESETS.map(preset => <button key={preset} type="button" data-layout-preset={preset} aria-pressed={(composition.preset || 'free') === preset}
        title={preset === 'single' ? t('layout.singlePresetHint') : undefined}
        aria-description={preset === 'single' ? t('layout.singlePresetHint') : undefined}
        className={`flex min-w-0 flex-col items-center justify-center gap-1.5 rounded-md border px-1 py-2 text-[11px] leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${(composition.preset || 'free') === preset ? 'border-primary/70 bg-primary/5 font-medium text-primary' : 'border-border text-muted-foreground hover:bg-muted hover:text-foreground'}`}
        onClick={() => onPreset(preset)}>
        <PresetPreview preset={preset} />{t(`layout.preset.${preset}`)}
      </button>)}
    </div>
    <InspectorGroup id="layout-regions" title={t('layout.regions')}>
      <div className="grid grid-cols-2 gap-1.5">
        <button type="button" className={buttonStyle} data-add-region="image" disabled={composition.image_regions.length >= MAX_PAGE_REGIONS_PER_KIND} onClick={() => onAdd('image')}>
          <ImagePlus size={14} aria-hidden="true" />{t('layout.addImage')}
        </button>
        <button type="button" className={buttonStyle} data-add-region="text" disabled={composition.text_regions.length >= MAX_PAGE_REGIONS_PER_KIND} onClick={() => onAdd('text')}>
          <Type size={14} aria-hidden="true" />{t('layout.addText')}
        </button>
      </div>
      <div className="min-w-0 divide-y divide-border overflow-hidden rounded-md border border-border" role="group" aria-label={t('layout.regions')} data-layout-region-list>
        {regions.map(region => <button key={region.id} type="button" aria-pressed={region.id === selectedRegionId} data-layout-region-id={region.id}
          className={`flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${region.id === selectedRegionId ? 'bg-primary/10 font-medium text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
          onClick={() => region.id === selectedRegionId ? onClearSelection() : onSelect(region)}>
          {region.kind === 'image' ? <ImageIcon size={14} className="shrink-0" aria-hidden="true" /> : <Type size={14} className="shrink-0" aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate">{regionLabel(region, t)}</span>
          {region.kind === 'image' && !region.source && <span className="text-[10px]">{t('layout.emptyImage')}</span>}
          {region.kind === 'text' && region.slot > 1 && <span className="text-[10px]">.{region.slot}</span>}
        </button>)}
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">{t('layout.dragHint')}</p>
    </InspectorGroup>
    {selection && <InspectorGroup id="layout-selected" title={t(selection.kind === 'image' ? 'layout.imageRegion' : 'layout.textRegion')}
      action={<button type="button" title={t('layout.removeRegion')} aria-label={t('layout.removeRegion')} data-remove-region={selection.id}
        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        onClick={() => {
          if (window.confirm(t(selection.kind === 'image' ? 'layout.removeImageConfirm' : 'layout.removeTextConfirm'))) {
            onEdit([{ id: selection.id, kind: selection.kind, action: 'remove' }]);
          }
        }}><Trash2 size={14} aria-hidden="true" /></button>}>
      <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">{t('layout.name')}
        <input key={`${selection.id}/${selection.name}`} data-region-name type="text" defaultValue={regionLabel(selection, t)} maxLength={120}
          className="h-8 w-full min-w-0 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary"
          onBlur={event => {
            const name = event.target.value.trim();
            if (name && name !== regionLabel(selection, t)) onEdit([{ id: selection.id, kind: selection.kind, action: 'update', name }]);
            if (!name) event.target.value = regionLabel(selection, t);
          }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
      </label>
      <RegionGeometryControls key={selection.id} region={selection} project={project} pageId={pageId}
        storyPage={storyPage} textRegionRects={textRegionRects} onEdit={onEdit} />
      {selection.kind === 'image' && <FitControl region={selection} onEdit={onEdit} />}
      <button type="button" className={buttonStyle} data-edit-region={selection.kind} onClick={() => onOpenTool(selection)}>
        {t(selection.kind === 'image' ? 'layout.editImage' : 'layout.editText')}
      </button>
    </InspectorGroup>}
  </>;
}

export function RegionTextInspector({ region, project, storyPage, textRegionRects, pageId, index, language, systemFonts, colors, onEdit,
  drafts, setDrafts, isCurrent, sampling, geometry }: {
  region: PageTextRegion; project: ProjectState; pageId: string; index: number; language: string;
  storyPage?: StoryPage; textRegionRects: StoryRegionRects;
  systemFonts: string[]; colors: string[]; onEdit: RegionEditHandler; drafts: RegionTextDrafts;
  setDrafts: Dispatch<SetStateAction<RegionTextDrafts>>; isCurrent: () => boolean;
  sampling?: BackdropSamplingContext; geometry: CompositionRegion;
}) {
  const { t } = useTranslation();
  const key = `${pageId}/${region.id}/${language}`;
  const text = getPageRegionText(project, pageId, region);
  const draft = drafts[key]?.value === text ? undefined : drafts[key];
  const invalid = Boolean(draft && (getStoryTags(draft.value).length || validateStoryScript(draft.value).length || draft.value.includes('\0')));
  const conflict = Boolean(draft && (draft.base !== text || draft.failed));
  const clear = () => setDrafts(previous => { const next = { ...previous }; delete next[key]; return next; });
  const apply = () => {
    if (!draft || invalid) return;
    if (onEdit([{ id: region.id, kind: 'text', action: 'update', text: draft.value }], { regionId: region.id, text })) clear();
    else setDrafts(previous => ({ ...previous, [key]: { ...draft, failed: true } }));
  };
  const { settings, overrides } = getPageRegionTextStyle(project, pageId, region);
  const pageRole = getStoryPageRole(index, hasStoryTitle(project.global_script || ''));
  const sizeDefault = region.role === 'author' ? 16 : pageRole === 'cover' ? 40 : pageRole === 'title' ? 32 : 20;
  const typography = resolveInspectorTypography(settings, overrides, sizeDefault);
  const color = (overrides?.text_color ?? settings?.text_color) || '#ffffff';
  const mode = overrides?.readability_mode ?? resolveTextReadabilityMode(settings);
  const strength = normalizeTextReadabilityStrength(overrides?.readability_strength ?? settings?.readability_strength);
  const updateStyle = (style: PageTextOverride) => onEdit([{ id: region.id, kind: 'text', action: 'update', style }]);
  return <>
    <section className="grid min-w-0 gap-2" data-region-text-content>
      <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">{t('rightSidebar.textContent')}
        <textarea data-region-textarea={region.id} value={draft?.value ?? text} rows={3} aria-invalid={invalid}
          className="min-w-0 resize-y rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary"
          onChange={event => {
            const value = event.target.value;
            if (value === text) clear();
            else setDrafts(previous => ({ ...previous, [key]: { base: draft?.base ?? text, value } }));
          }} />
      </label>
      {invalid && <p role="alert" className="text-[11px] text-destructive">{t('rightSidebar.coverTextInvalid')}</p>}
      {!invalid && conflict && <p role="status" className="text-[11px] text-muted-foreground">{t('layout.textConflict')}</p>}
      {draft && <div className="flex justify-end gap-1.5">
        {conflict && <button type="button" onClick={clear} className={buttonStyle}>{t('studio.reload')}</button>}
        <button type="button" data-region-save-text={region.id} disabled={invalid} onClick={apply}
          className="rounded bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40">
          {t(conflict ? 'rightSidebar.applyScriptDraft' : 'rightSidebar.saveText')}
        </button>
      </div>}
    </section>
    <InspectorGroup id="typography" title={t('rightSidebar.typography')}>
      <FontControls fontFamily={typography.font_family} fontWeight={typography.font_weight} systemFonts={systemFonts} onChange={updateStyle} />
      <div className="grid min-w-0 grid-cols-2 gap-2">
        <SliderControl field="font-size" label={t('rightSidebar.fontSize')} value={typography.font_size} min={8} max={Math.max(100, typography.font_size)} step={1}
          defaultValue={sizeDefault} unit="px" stacked onChange={font_size => updateStyle({ font_size })} />
        <SliderControl field="line-height" label={t('rightSidebar.lineHeight')} value={normalizeStoryTextLineHeight(typography.line_height)} min={STORY_TEXT_MIN_LINE_HEIGHT}
          max={STORY_TEXT_MAX_LINE_HEIGHT} step={0.05} defaultValue={STORY_TEXT_LINE_HEIGHT} stacked valueFormat={value => value.toFixed(2)} onChange={line_height => updateStyle({ line_height })} />
      </div>
      <TextAlignmentControl value={normalizeTextAlignment(overrides?.text_align ?? settings?.text_align)} onChange={text_align => updateStyle({ text_align })} />
      <ColorPickerPanel value={color} colors={colors} isCurrent={isCurrent} onChange={text_color => updateStyle({ text_color })} />
      <SliderControl field="text-width" label={t('rightSidebar.textWidth')} value={normalizeStoryTextWidthPercent(overrides?.max_width_percent ?? settings?.max_width_percent)}
        min={STORY_TEXT_MIN_WIDTH_PERCENT} max={STORY_TEXT_MAX_WIDTH_PERCENT} defaultValue={90} unit="%" onChange={max_width_percent => updateStyle({ max_width_percent })} />
    </InspectorGroup>
    <TextReadabilityControls textColor={color} mode={mode} strength={strength} effects={overrides?.text_effects ?? settings?.text_effects}
      pageSpecific backdropSampling={sampling} onEffectsChange={text_effects => updateStyle({ text_effects })}
      onModeChange={(readability_mode, text_effects) => updateStyle({ readability_mode, text_effects })} onStrengthChange={readability_strength => updateStyle({ readability_strength })} />
    <InspectorGroup id="region-geometry" title={t('rightSidebar.textPlacement')}>
      <RegionGeometryControls region={geometry} project={project} pageId={pageId} storyPage={storyPage} textRegionRects={textRegionRects} onEdit={onEdit} />
      {region.legacy_layout && <p className="text-[11px] leading-4 text-muted-foreground">{t('layout.legacyPlacement')}</p>}
    </InspectorGroup>
  </>;
}
