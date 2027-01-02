import { useId, useState, type ReactNode } from 'react';
import { AlignCenterHorizontal, AlignCenterVertical, ImageIcon, ImagePlus, Plus, RotateCcw, Trash2, Type } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isUnmodifiedDeleteKey } from '../../editor/keyboardShortcuts';
import type { PageComposition, PageLayoutPreset, PageRegionEdit, ProjectState, RegionRect } from '../../project/model';
import { getProjectLanguageTags } from '../../project/languages';
import { PAGE_LAYOUT_PRESETS } from '../../project/model';
import { diagonalLayoutRects, isDiagonalLayoutPreset, MAX_PAGE_REGIONS_PER_KIND, normalizeTextRotation, regionHorizontalLimits, regionTextKey } from '../../project/pageComposition';
import type { StoryPageRole } from '../../story/script';
import { centerRegionRect, compositionRegions, editRegionRectField, regionLabel, sameRegionRect,
  type CenterAxis, type CompositionRegion } from './compositionGeometry';
import { automaticTextHeight, effectiveRegionRect, textRegionHeightEdit, type StoryRegionRects } from './storyRegionRects';
import { InspectorGroup } from './InspectorControls';

export type RegionEditHandler = (edits: PageRegionEdit[]) => boolean;
export type RegionRectCommit = (region: CompositionRegion, rect: RegionRect, scope?: 'language' | 'shared', center?: CenterAxis) => void;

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

export function RegionNumberField({ field, value, onCommit, hint, bounds }: {
  field: keyof RegionRect | 'rotation'; value: number; onCommit: (value: number) => void; hint?: string;
  bounds?: { min: number; max: number };
}) {
  const { t } = useTranslation();
  const id = useId();
  const angle = field === 'rotation';
  const number = Math.round(value * (angle ? 10 : 1000)) / 10;
  const [draft, setDraft] = useState<{ value: string; base: number } | null>(null);
  return <label htmlFor={id} className="grid min-w-0 gap-1 text-[11px] text-muted-foreground"
    title={hint}>
    {t(`layout.${field}`)}
    <span className="flex min-w-0 items-center gap-1 rounded border border-border bg-background px-1.5 focus-within:ring-1 focus-within:ring-primary">
      <input id={id} data-region-geometry={field} type="number"
        min={bounds ? Math.round(bounds.min * 1000) / 10 : angle ? -180 : 0}
        max={bounds ? Math.round(bounds.max * 1000) / 10 : angle ? 180 : 100}
        step={0.1} value={draft?.value ?? number}
        className="h-7 w-full min-w-0 border-none bg-transparent text-right font-mono text-xs text-foreground outline-none"
        onChange={event => setDraft({ value: event.target.value, base: draft?.base ?? value })} onBlur={() => {
          if (draft && draft.base === value && draft.value.trim()) {
            const next = Number(draft.value);
            if (Number.isFinite(next) && next !== number) {
              onCommit(angle ? normalizeTextRotation(Math.round(next * 10) / 10) : next / 100);
            }
          }
          setDraft(null);
        }} onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
          if (event.key === 'Escape') { event.stopPropagation(); setDraft(null); }
        }} />
      <span aria-hidden="true">{angle ? '°' : '%'}</span>
    </span>
  </label>;
}

export function RegionGeometryControls({ region, project, pageId, textRegionRects = {}, onEdit, onRectCommit }: {
  region: CompositionRegion; project: ProjectState; pageId: string; textRegionRects?: StoryRegionRects;
  onEdit: RegionEditHandler; onRectCommit: RegionRectCommit;
}) {
  const { t } = useTranslation();
  const local = region.kind === 'text' && Boolean(project.region_text_overrides?.[regionTextKey(pageId, region.id)]?.rect);
  const autoHeight = automaticTextHeight(region);
  const rect = effectiveRegionRect(region, textRegionRects);
  const text = region.kind === 'text';
  const rotation = text ? normalizeTextRotation(region.rotation) : 0;
  const fields = text ? ['x', 'y', 'width'] as const : ['x', 'y', 'width', 'height'] as const;
  const commit = (field: keyof RegionRect, value: number) => {
    const next = editRegionRectField(rect, field, value, region.kind);
    if (!sameRegionRect(next, rect)) onRectCommit(region, next);
  };
  const commitRotation = (value: number) => {
    if (value !== rotation) onEdit([{ id: region.id, kind: 'text', action: 'update', rotation: value }]);
  };
  return <div className="grid min-w-0 gap-2">
    <div className={`grid gap-x-2 gap-y-1.5 ${text ? 'grid-cols-3' : 'grid-cols-2'}`}>
      {fields.map(field => <RegionNumberField key={field} field={field} value={rect[field]} onCommit={value => commit(field, value)}
        bounds={text && field === 'x' ? regionHorizontalLimits(rect.width, 'text') : undefined}
        hint={text && field === 'x' ? t('layout.textHorizontalPlacementHint') : undefined} />)}
    </div>
    <div className="grid grid-cols-2 gap-1.5">
      <button type="button" className={buttonStyle} data-region-center="horizontal"
        onClick={() => onRectCommit(region, centerRegionRect(rect, 'horizontal'), undefined, 'horizontal')}>
        <AlignCenterHorizontal size={13} aria-hidden="true" />{t('layout.centerHorizontally')}
      </button>
      <button type="button" className={buttonStyle} data-region-center="vertical"
        onClick={() => onRectCommit(region, centerRegionRect(rect, 'vertical'), undefined, 'vertical')}>
        <AlignCenterVertical size={13} aria-hidden="true" />{t('layout.centerVertically')}
      </button>
    </div>
    {text && <div className="grid grid-cols-2 items-end gap-1.5">
      <RegionNumberField field="rotation" value={rotation} onCommit={commitRotation} hint={t('layout.sharedRotation')} />
      <button type="button" data-region-reset-rotation className={buttonStyle} disabled={!rotation} onClick={() => commitRotation(0)}>
        <RotateCcw size={13} aria-hidden="true" />{t('layout.resetRotation')}
      </button>
    </div>}
    {text && !autoHeight && <RegionNumberField field="height" value={rect.height} onCommit={value => commit('height', value)} />}
    {text && !region.legacy_layout && <label className="flex items-center gap-2 text-[11px] text-muted-foreground" title={t('layout.autoHeightHint')}>
      <input type="checkbox" checked={autoHeight} data-region-auto-height className="size-3.5 accent-primary"
        onChange={event => onEdit([textRegionHeightEdit(region, rect, local, event.currentTarget.checked)])} />
      {t('layout.autoHeight')}
    </label>}
    {text && !region.legacy_layout && getProjectLanguageTags(project).length > 1 && <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
      <input type="checkbox" checked={local} data-region-language-geometry className="size-3.5 accent-primary"
        onChange={event => {
          if (event.currentTarget.checked) onRectCommit(region, rect, 'language');
          else onEdit([{ id: region.id, kind: 'text', action: 'update', clear_language_rect: true }]);
        }} />
      {t('layout.thisLanguageGeometry')}
    </label>}
  </div>;
}

function RemoveRegionButton({ region, onRemove, compact = false }: {
  region: CompositionRegion; onRemove: (region: CompositionRegion) => void; compact?: boolean;
}) {
  const { t } = useTranslation();
  const label = t(region.kind === 'text' ? 'layout.removeTextRegion' : 'layout.removeRegion');
  return <button type="button" title={label} aria-label={label} data-remove-region={region.id}
    className={compact
      ? 'rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
      : `${buttonStyle} h-8 w-8 shrink-0 hover:text-destructive`}
    onClick={() => onRemove(region)}><Trash2 size={14} aria-hidden="true" /></button>;
}

export function RegionPicker({ regions, selectedId, onSelect, onAdd, onRemove, kind, pageRole, action }: {
  regions: CompositionRegion[]; selectedId: string | null; onSelect: (region: CompositionRegion) => void;
  onAdd: (kind: 'image' | 'text') => void; onRemove?: (region: CompositionRegion) => void;
  kind: 'image' | 'text'; pageRole: StoryPageRole; action?: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const choices = regions.filter(region => region.kind === kind);
  const selected = choices.find(region => region.id === selectedId);
  return <div className="grid min-w-0 gap-1">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
      <label htmlFor={id} className="text-[11px] text-muted-foreground">{t(kind === 'image' ? 'layout.imageRegion' : 'layout.textRegion')}</label>
      {action}
    </div>
    <div className="flex min-w-0 items-center gap-1.5">
      <select id={id} data-region-picker={kind} value={selected?.id ?? ''}
        className="h-8 min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-xs outline-none focus:ring-1 focus:ring-primary"
        aria-keyshortcuts={selected && onRemove ? 'Backspace Delete' : undefined}
        onChange={event => { const region = choices.find(item => item.id === event.target.value); if (region) onSelect(region); }}
        onKeyDown={event => {
          if (!selected || !onRemove || !isUnmodifiedDeleteKey(event.nativeEvent)) return;
          event.preventDefault();
          if (!event.repeat) onRemove(selected);
        }}>
        <option value="" disabled>{t('layout.selectRegion')}</option>
        {choices.map(region => <option key={region.id} value={region.id}>{regionLabel(region, t, pageRole)}{region.kind === 'image' && !region.source ? ` · ${t('layout.emptyImage')}` : ''}</option>)}
      </select>
      <button type="button" className={`${buttonStyle} h-8 w-8 shrink-0`} data-add-region={kind} disabled={choices.length >= MAX_PAGE_REGIONS_PER_KIND}
        aria-label={t(kind === 'image' ? 'layout.addImage' : 'layout.addText')} title={t(kind === 'image' ? 'layout.addImage' : 'layout.addText')}
        onClick={() => onAdd(kind)}><Plus size={14} aria-hidden="true" /></button>
      {selected && onRemove && <RemoveRegionButton region={selected} onRemove={onRemove} />}
    </div>
  </div>;
}

interface LayoutInspectorProps {
  composition: PageComposition; project: ProjectState; pageId: string; pageRole: StoryPageRole;
  selectedRegionId: string | null;
  onSelect: (region: CompositionRegion) => void; onClearSelection: () => void; onPreset: (preset: PageLayoutPreset) => void;
  onAdd: (kind: 'image' | 'text') => void; onEdit: RegionEditHandler; onOpenTool: (region: CompositionRegion) => void; onRectCommit: RegionRectCommit;
  onRemoveRegion: (region: CompositionRegion) => void;
}

export function LayoutInspector({ composition, project, pageId, pageRole, selectedRegionId, onSelect, onClearSelection,
  onPreset, onAdd, onEdit, onOpenTool, onRectCommit, onRemoveRegion }: LayoutInspectorProps) {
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
          aria-keyshortcuts={region.id === selectedRegionId ? 'Backspace Delete' : undefined}
          onClick={() => region.id === selectedRegionId ? onClearSelection() : onSelect(region)}
          onKeyDown={event => {
            if (region.id !== selectedRegionId || !isUnmodifiedDeleteKey(event.nativeEvent)) return;
            event.preventDefault();
            if (!event.repeat) onRemoveRegion(region);
          }}>
          {region.kind === 'image' ? <ImageIcon size={14} className="shrink-0" aria-hidden="true" /> : <Type size={14} className="shrink-0" aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate">{regionLabel(region, t, pageRole)}</span>
          {region.kind === 'image' && !region.source && <span className="text-[10px]">{t('layout.emptyImage')}</span>}
          {region.kind === 'text' && region.slot > 1 && <span className="text-[10px]">.{region.slot}</span>}
        </button>)}
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">{t('layout.dragHint')}</p>
    </InspectorGroup>
    {selection && <InspectorGroup id="layout-selected" title={t(selection.kind === 'image' ? 'layout.imageRegion' : 'layout.textRegion')}
      action={<RemoveRegionButton region={selection} onRemove={onRemoveRegion} compact />}>
      <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">{t('layout.name')}
        <input key={`${selection.id}/${selection.name}`} data-region-name type="text" defaultValue={regionLabel(selection, t, pageRole)} maxLength={120}
          className="h-8 w-full min-w-0 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary"
          onBlur={event => {
            const name = event.target.value.trim();
            if (name && name !== regionLabel(selection, t, pageRole)) onEdit([{ id: selection.id, kind: selection.kind, action: 'update', name }]);
            if (!name) event.target.value = regionLabel(selection, t, pageRole);
          }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
      </label>
      {selection.kind === 'image' && <RegionGeometryControls key={selection.id} region={selection} project={project} pageId={pageId}
        onEdit={onEdit} onRectCommit={onRectCommit} />}
      <button type="button" className={buttonStyle} data-edit-region={selection.kind} onClick={() => onOpenTool(selection)}>
        {t(selection.kind === 'image' ? 'layout.editImage' : 'layout.editTextAndPosition')}
      </button>
    </InspectorGroup>}
  </>;
}
