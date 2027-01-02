import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, Paintbrush, Plus, RotateCcw, Sparkles, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DECORATION_GROUPS, DECORATION_PATHS } from '../decorations/presets';
import { MAX_PAGE_DECORATIONS } from '../project/decorations';
import type { DecorationShape, PageDecoration, RegionRect } from '../project/model';
import { normalizeTextRotation } from '../project/pageComposition';
import type { useDecorationExchange } from '../editor/useDecorationExchange';
import { editRegionRectField } from './canvas-tools/compositionGeometry';
import { RegionNumberField } from './canvas-tools/CompositionInspector';
import { InspectorGroup, SliderControl } from './canvas-tools/InspectorControls';

type DecorationGroup = keyof typeof DECORATION_GROUPS;
const groups = Object.keys(DECORATION_GROUPS) as DecorationGroup[];
const button = 'inline-flex min-w-0 items-center justify-center gap-1.5 rounded-md border border-border px-2 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

interface Props {
  pageId: string;
  layers: PageDecoration[];
  selected?: PageDecoration;
  onSelect: (id: string) => void;
  onClearSelection: () => void;
  onAdd: (shape: DecorationShape) => boolean;
  onChange: (layer: PageDecoration, changes: Partial<PageDecoration>) => void;
  onRemove: (id: string) => void;
  onReorder: (id: string, direction: number) => void;
  onRestore: (id: string) => void;
  onSendToPaint: (layer?: PageDecoration) => void;
  canGenerate: boolean;
  candidateUrl: (filename: string) => string;
  exchange: ReturnType<typeof useDecorationExchange>;
}

export function DecorationInspector({ pageId, layers, selected, onSelect, onClearSelection, onAdd, onChange, onRemove, onReorder, onRestore,
  onSendToPaint, canGenerate, candidateUrl, exchange }: Props) {
  const { t } = useTranslation();
  const [group, setGroup] = useState<DecorationGroup>('common');
  const [adding, setAdding] = useState(false);
  const galleryId = useId();
  const layerPicker = useRef<HTMLSelectElement>(null);
  const focusLayerAfterAdd = useRef(false);
  const [instructions, setInstructions] = useState('');
  const [generatingOpen, setGeneratingOpen] = useState(false);
  const selectedIndex = layers.findIndex(layer => layer.id === selected?.id);
  const full = layers.length >= MAX_PAGE_DECORATIONS;
  const angle = normalizeTextRotation(selected?.rotation);
  const label = (layer: PageDecoration) => t(layer.replaces_page ? 'decoration.paintedPage'
    : layer.shape && !layer.source ? `decoration.${layer.shape}` : 'decoration.bitmap');
  const iconButton = (name: string, Icon: typeof Eye, action: () => void, disabled = false) =>
    <button className={button} type="button" title={name} aria-label={name} onClick={action} disabled={disabled}><Icon size={14} aria-hidden="true" /></button>;
  const transform = (field: keyof RegionRect, value: number) => {
    if (selected) onChange(selected, { rect: editRegionRectField(selected.rect, field, value) });
  };
  useLayoutEffect(() => {
    if (!focusLayerAfterAdd.current) return;
    layerPicker.current?.focus({ preventScroll: true });
    focusLayerAfterAdd.current = false;
  }, [layers.length]);

  const pending = exchange.paint && { kind: 'paint' as const, ready: exchange.paint.phase === 'ready',
    message: t(`decoration.paintStatus.${exchange.paint.phase}`), target: exchange.paint.target, preview: exchange.paint.preview,
    close: exchange.closePaint };
  const generated = exchange.ai && { kind: 'ai' as const, ready: Boolean(exchange.ai.image),
    message: t(exchange.ai.image ? 'decoration.aiPreview' : 'decoration.generating'), target: exchange.ai.target,
    preview: exchange.ai.image ? candidateUrl(exchange.ai.image.filename) : undefined, close: exchange.closeAi };

  return <div data-canvas-inspector="decoration" className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
    {[pending, generated].map(task => task && <div key={task.kind} className="grid gap-2 rounded-md border border-border p-2" data-decoration-transfer={task.kind}>
      <div className="flex items-center justify-between gap-2">
        <span role="status">{task.message}{task.target.pageId !== pageId && ` · ${t('decoration.anotherPage')}`}</span>
        <button type="button" className={button} disabled={exchange.applying} onClick={task.close}>{t('common.cancel')}</button>
      </div>
      {task.preview && <img src={task.preview} alt={t('decoration.preview')} className="composition-transparency max-h-40 w-full rounded object-contain" />}
      {task.ready && <div className="flex flex-wrap gap-1.5">
        {exchange.canReplace(task.target) && <button type="button" className={button} disabled={exchange.applying}
          onClick={() => { void exchange.adopt(task.kind, true); }}>{t(task.target.layer ? 'decoration.replaceLayer' : 'decoration.replacePage')}</button>}
        <button type="button" className={button} disabled={exchange.applying || (full && task.target.pageId === pageId)}
          onClick={() => { void exchange.adopt(task.kind, false); }}>{t('decoration.addLayer')}</button>
        {(task.target.layer || task.target.pageRevision) && !exchange.canReplace(task.target) && <span className="w-full text-muted-foreground">
          {t('decoration.targetChanged')}
        </span>}
      </div>}
    </div>)}
    {exchange.error && <p role="alert" className="text-destructive">{exchange.error}</p>}
    {layers.length > 0 && <div className="flex min-w-0 items-center gap-1.5">
      <select ref={layerPicker} data-decoration-layer-picker aria-label={t('decoration.layers')} value={selected?.id ?? ''}
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        onChange={event => {
          setAdding(false);
          if (event.currentTarget.value) onSelect(event.currentTarget.value);
          else onClearSelection();
        }}>
        <option value="">{t('decoration.selectLayer')}</option>
        {[...layers].reverse().map((layer, index) => <option key={layer.id} value={layer.id}>
          {layers.length - index}. {label(layer)}{layer.hidden ? ` · ${t('decoration.hiddenLayer')}` : ''}
        </option>)}
      </select>
      {selected && <button type="button" className={`${button} h-8 shrink-0`} aria-controls={adding ? galleryId : undefined} aria-expanded={adding}
        disabled={full} onClick={() => setAdding(value => !value)}>
        <Plus size={14} aria-hidden="true" />{t('decoration.addPreset')}
      </button>}
    </div>}
    {(!selected || adding) && <div id={galleryId} className="space-y-1.5">
      <div role="group" aria-label={t('decoration.presetCategories')} className="flex flex-wrap gap-0.5 rounded border border-border bg-muted/50 p-0.5">
        {groups.map(category => <button key={category} type="button" data-decoration-group={category}
          aria-pressed={group === category}
          className={`flex-1 rounded px-1.5 py-1 text-[11px] whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${group === category
            ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
          onClick={() => setGroup(category)}>{t(`decoration.groups.${category}`)}</button>)}
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        {DECORATION_GROUPS[group].map(shape => <button key={shape} type="button" data-add-decoration={shape} disabled={full}
          className={`${button} min-h-12 flex-col px-1 text-center leading-tight`} onClick={() => {
            focusLayerAfterAdd.current = onAdd(shape);
            setAdding(false);
          }}>
          <svg width="30" height="24" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" className="shrink-0">
            <path d={DECORATION_PATHS[shape]} fill="none" stroke="currentColor" strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="max-w-full break-words">{t(`decoration.${shape}`)}</span>
        </button>)}
      </div>
    </div>}
    {selected && <section data-canvas-inspector-section="decoration-selected" aria-label={t('decoration.appearance')} className="grid gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {iconButton(t('decoration.forward'), ArrowUp, () => onReorder(selected.id, 1), selectedIndex >= layers.length - 1)}
        {iconButton(t('decoration.backward'), ArrowDown, () => onReorder(selected.id, -1), selectedIndex <= 0)}
        {iconButton(t(selected.hidden ? 'decoration.showLayer' : 'decoration.hideLayer'), selected.hidden ? EyeOff : Eye,
          () => onChange(selected, { hidden: !selected.hidden }))}
        {iconButton(t('decoration.remove'), Trash2, () => onRemove(selected.id))}
        {selected.source && (selected.shape || selected.original_source) && <button type="button" className={button} onClick={() => onRestore(selected.id)}>
          <RotateCcw size={13} aria-hidden="true" />{t(selected.shape ? 'decoration.restoreVector' : 'decoration.restoreArtwork')}
        </button>}
      </div>
      {selected.shape && !selected.source && <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
        <label className="grid gap-1 text-muted-foreground">{t('decoration.color')}
          <input type="color" value={selected.color ?? '#252525'} className="h-7 w-12 rounded border border-border bg-background"
            onChange={event => onChange(selected, { color: event.currentTarget.value })} />
        </label>
        <SliderControl label={t('decoration.lineWidth')} value={selected.stroke_width ?? 5} min={0.5} max={24} defaultValue={5} step={0.5}
          onChange={stroke_width => onChange(selected, { stroke_width })} />
        <div className="col-span-2 flex flex-wrap gap-x-4 gap-y-1.5">
          {([
            ['stroke_variation', 'decoration.strokeVariation', 'decoration.strokeVariationHint'],
            ['brush_texture', 'decoration.brushTexture', 'decoration.brushTextureHint'],
          ] as const).map(([field, label, hint]) => <label key={field} className="flex items-center gap-1.5 text-muted-foreground">
            <input type="checkbox" className="size-3.5 shrink-0 accent-primary" checked={Boolean(selected[field])}
              aria-label={t(label)} title={t(hint)}
              onChange={event => onChange(selected, { [field]: event.currentTarget.checked || undefined })} />
            {t(label)}
          </label>)}
        </div>
      </div>}
      {!selected.replaces_page && <>
        <SliderControl label={t('decoration.opacity')} value={(selected.opacity ?? 1) * 100} min={0} max={100} defaultValue={100} unit="%"
          onChange={opacity => onChange(selected, { opacity: opacity / 100 })} />
        <details className="border-t border-border pt-2.5" data-decoration-geometry>
          <summary className="cursor-pointer font-semibold">{t('decoration.placement')}</summary>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            {(['x', 'y', 'width', 'height'] as const).map(field => <RegionNumberField key={field} field={field}
              value={selected.rect[field]} onCommit={value => transform(field, value)} />)}
            <RegionNumberField field="rotation" value={angle} onCommit={rotation => onChange(selected, { rotation })} />
            <button type="button" className={`${button} self-end`} disabled={!angle} onClick={() => onChange(selected, { rotation: 0 })}>
              {t('layout.resetRotation')}
            </button>
          </div>
        </details>
      </>}
    </section>}
    <InspectorGroup id="decoration-sources" title={t('decoration.sources')}>
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className={button} disabled={!canGenerate || (full && !selected)} aria-expanded={generatingOpen}
          onClick={() => setGeneratingOpen(value => !value)}><Sparkles size={14} aria-hidden="true" />{t('decoration.generate')}</button>
        <button type="button" className={button} disabled={!selected || Boolean(exchange.paint)} onClick={() => onSendToPaint(selected)}>
          <Paintbrush size={14} aria-hidden="true" />{t('decoration.paintSelection')}
        </button>
        <button type="button" className={button} disabled={Boolean(exchange.paint)} onClick={() => onSendToPaint()}>
          <Paintbrush size={14} aria-hidden="true" />{t('decoration.paintPage')}
        </button>
      </div>
      {generatingOpen && <form className="grid gap-1.5" onSubmit={event => {
        event.preventDefault();
        void exchange.generate(pageId, instructions, selected);
      }}>
        <textarea aria-label={t('decoration.prompt')} value={instructions} onChange={event => setInstructions(event.currentTarget.value)}
          placeholder={t('decoration.prompt')} maxLength={1200} rows={2} className="resize-y rounded-md border border-border bg-background p-2" />
        <button type="submit" className={`${button} justify-self-end`} disabled={Boolean(exchange.ai) || !instructions.trim()}>
          {t('decoration.generatePreview')}
        </button>
      </form>}
    </InspectorGroup>
  </div>;
}
