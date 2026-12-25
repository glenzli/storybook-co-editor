import { useState, type ReactNode } from 'react';
import { ClipboardPaste, Copy, RotateCcw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ImageAdjustments, PageImageRegion, ProjectState, SelectiveColor } from '../../project/model';
import { ColorEyedropperButton, ColorPickerPanel, InspectorGroup, SliderControl } from './InspectorControls';
import { imageCoverScale, replacePageImageAdjustments } from './inspectorSettings';

function hexToHue(hex: string): number {
  if (hex.length !== 7) return 0;
  const r = parseInt(hex.slice(1,3), 16) / 255;
  const g = parseInt(hex.slice(3,5), 16) / 255;
  const b = parseInt(hex.slice(5,7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return Math.round(h * 60); // 0 to 360
}

function hueToHex(hue: number): string {
  const h = hue / 360;
  const hue2rgb = (p: number, q: number, t: number) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1/6) return p + (q - p) * 6 * t;
      if (t < 1/2) return q;
      if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
      return p;
  };
  const q = 0.5 * (1 + 1); // S=1, L=0.5 -> q=1
  const p = 2 * 0.5 - q;   // p=0
  const r = Math.round(hue2rgb(p, q, h + 1/3) * 255);
  const g = Math.round(hue2rgb(p, q, h) * 255);
  const b = Math.round(hue2rgb(p, q, h - 1/3) * 255);
  return '#' + [r,g,b].map(x => x.toString(16).padStart(2, '0')).join('');
}

let clipboardAdjustments: ImageAdjustments | null = null;

const TONE_CONTROLS = ['brightness', 'contrast', 'saturate', 'temperature'] as const;
const ADVANCED_TONE_CONTROLS = ['exposure', 'highlights', 'shadows', 'tint'] as const;
const SELECTIVE_CONTROLS = [
  { field: 'd_hue', label: 'hueShift', min: -180, max: 180, initial: 0 },
  { field: 'd_sat', label: 'localSaturation', min: -100, max: 100, initial: 0 },
  { field: 'd_lum', label: 'localLightness', min: -100, max: 100, initial: 0 },
  { field: 'range', label: 'influenceRange', min: 5, max: 90, initial: 25 },
] as const;
const responsiveControls = { gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))' };

interface ImageInspectorProps {
  project: ProjectState;
  index: number;
  imageMeta: { width: number; height: number } | null;
  hasImage: boolean;
  colors: string[];
  isCurrent: () => boolean;
  updateProjectState: (updates: Partial<ProjectState>) => void;
  region?: PageImageRegion;
  onRegionChange?: (adjustments: Partial<ImageAdjustments>, fit?: PageImageRegion['fit']) => void;
  frameGeometry?: ReactNode;
}

const DEFAULT_REGION_ADJUSTMENTS: ImageAdjustments = {
  scale: 1, offset_x: 0, offset_y: 0, bg_color: 'transparent', brightness: 0,
  exposure: 0, highlights: 0, shadows: 0, contrast: 0, saturate: 0, temperature: 0,
  tint: 0, selective_colors: [], remove_white_bg: 0, remove_bg_color: '#ffffff',
};

export function CanvasImageInspector({ project, index, imageMeta, hasImage, colors, isCurrent, updateProjectState, region, onRegionChange, frameGeometry }: ImageInspectorProps) {
  const { t } = useTranslation();
  const key = String(index);
  const overrides = project.image_adjustments || {};
  const adjustment = region ? region.adjustments || {} : overrides[key] || {};
  const [hasClipboard, setHasClipboard] = useState(clipboardAdjustments !== null);
  const replaceAdjustments = (next: ImageAdjustments) => {
    if (region && onRegionChange) onRegionChange({ ...DEFAULT_REGION_ADJUSTMENTS, ...next });
    else updateProjectState({ image_adjustments: replacePageImageAdjustments(overrides, key, next) });
  };
  const updateAdjustment = (patch: Partial<ImageAdjustments>) => {
    if (region && onRegionChange) onRegionChange(patch);
    else replaceAdjustments({ ...adjustment, ...patch });
  };
  const copyAdjustments = () => {
    clipboardAdjustments = structuredClone(adjustment);
    setHasClipboard(true);
  };

  const coverScale = region ? 1 : imageCoverScale({ width: project.canvas_width || 1024, height: project.canvas_height || 1024 }, imageMeta);
  const scale = adjustment.scale ?? 1;
  const offsetX = adjustment.offset_x ?? 0;
  const offsetY = adjustment.offset_y ?? 0;
  const centered = offsetX === 0 && offsetY === 0;
  const chooseFit = (name: PageImageRegion['fit'], nextScale: number) => {
    if (region && onRegionChange) onRegionChange({ scale: 1, offset_x: 0, offset_y: 0 }, name);
    else updateAdjustment({ scale: nextScale, offset_x: 0, offset_y: 0 });
  };
  const toneSlider = (field: typeof TONE_CONTROLS[number] | typeof ADVANCED_TONE_CONTROLS[number]) => (
    <SliderControl key={field} field={field} label={t(`rightSidebar.${field === 'saturate' ? 'saturation' : field}`)} value={adjustment[field] ?? 0}
      min={-100} max={100} defaultValue={0} onChange={value => updateAdjustment({ [field]: value })} />
  );

  const localColors = adjustment.selective_colors || [];
  const addSelectiveColor = (hex: string) => {
    const added: SelectiveColor = { id: crypto.randomUUID(), target_hue: hexToHue(hex), d_hue: 0, d_sat: 0, d_lum: 0 };
    updateAdjustment({ selective_colors: [...localColors, added] });
  };
  const actionStyle = 'flex min-w-0 flex-1 items-center justify-center gap-1 rounded border border-border px-1 py-1.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

  const summaryStyle = 'cursor-pointer rounded py-0.5 font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
  return <>
    {(hasImage || region) && <InspectorGroup id="composition" title={t('rightSidebar.imageFraming')}>
      <div role="group" aria-label={t('rightSidebar.imageFit')} className="grid grid-cols-2 gap-1 rounded border border-border bg-muted/50 p-0.5">
        {([{ name: 'contain', scale: 1, label: t('rightSidebar.fitImage') }, { name: 'cover', scale: coverScale, label: t('rightSidebar.fillImage') }] as const).map(fit => {
          const pressed = region ? region.fit === fit.name : centered && fit.scale !== undefined && Math.abs(fit.scale - scale) < 0.0001
            && (fit.name === 'contain' || Math.abs(fit.scale - 1) >= .0001);
          return <button type="button" key={fit.name} data-image-fit={fit.name} disabled={fit.scale === undefined}
            aria-pressed={pressed} onClick={() => { if (fit.scale !== undefined) chooseFit(fit.name, fit.scale); }}
            className={`rounded px-1 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40 ${pressed ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
            {fit.label}
          </button>;
        })}
      </div>
      {hasImage && <>
        <SliderControl field="scale" label={t('rightSidebar.imageZoom')} value={scale} min={0.1} max={Math.max(3, Math.ceil((coverScale || 1) * 20) / 20, scale)} step={0.05}
          defaultValue={1} unit="×" valueFormat={value => value.toFixed(2)} onChange={value => updateAdjustment({ scale: value })} />
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <SliderControl field="offset-x" label={t('rightSidebar.imagePanX')} value={offsetX} min={-100} max={100} defaultValue={0} unit="%" stacked onChange={value => updateAdjustment({ offset_x: value })} />
          <SliderControl field="offset-y" label={t('rightSidebar.imagePanY')} value={offsetY} min={-100} max={100} defaultValue={0} unit="%" stacked onChange={value => updateAdjustment({ offset_y: value })} />
        </div>
      </>}
    </InspectorGroup>}

    {hasImage && <InspectorGroup id="tone" title={t('rightSidebar.lightAndColor')}>
      <div className="grid min-w-0 gap-x-3 gap-y-2" style={responsiveControls}>{TONE_CONTROLS.map(toneSlider)}</div>
    </InspectorGroup>}

    {frameGeometry && <details data-canvas-inspector-section="image-frame" className="border-t border-border pt-2.5 text-xs">
      <summary className={summaryStyle}>{t('rightSidebar.imageFrame')}</summary>
      <div className="grid gap-2 pt-2.5">
        {frameGeometry}
        <ColorPickerPanel colors={colors} value={adjustment.bg_color || 'transparent'} allowTransparent isCurrent={isCurrent}
          onChange={color => updateAdjustment({ bg_color: color })} title={t(region ? 'layout.regionBackground' : 'rightSidebar.canvasColor')} />
      </div>
    </details>}

    {hasImage && <details data-canvas-inspector-section="advanced" className="border-t border-border pt-2.5 text-xs">
      <summary className={summaryStyle}>{t('rightSidebar.advancedAdjustments')}</summary>
      <div className="grid min-w-0 gap-3 pt-2.5">
        <div role="group" aria-label={t('rightSidebar.imageAdjustments')} className="grid min-w-0 grid-cols-2 gap-1" data-image-actions>
          <button type="button" className={actionStyle} data-image-copy onClick={copyAdjustments}>
            <Copy size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.copyAdjustments')}
          </button>
          <button type="button" className={actionStyle} disabled={!hasClipboard} data-image-paste
            onClick={() => { if (clipboardAdjustments) replaceAdjustments(clipboardAdjustments); }}>
            <ClipboardPaste size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.pasteAdjustments')}
          </button>
          <button type="button" className={`${actionStyle} col-span-2`} disabled={region ? !Object.keys(adjustment).length : !(key in overrides)}
            data-image-reset onClick={() => replaceAdjustments({})}>
            <RotateCcw size={13} className="shrink-0" aria-hidden="true" />{t('rightSidebar.resetAdjustments')}
          </button>
        </div>
        <div className="grid min-w-0 gap-x-3 gap-y-2" style={responsiveControls}>{ADVANCED_TONE_CONTROLS.map(toneSlider)}</div>
        <div className="grid min-w-0 gap-2 border-t border-border pt-2">
          <ColorPickerPanel colors={colors} value={adjustment.remove_bg_color || '#ffffff'} isCurrent={isCurrent}
            title={t('rightSidebar.removeColor')} onChange={color => updateAdjustment({ remove_bg_color: color })} />
          <SliderControl field="removal-strength" label={t('rightSidebar.removalStrength')} value={adjustment.remove_white_bg ?? 0}
            min={0} max={100} defaultValue={0} onChange={value => updateAdjustment({ remove_white_bg: value })} />
        </div>
        <div className="grid min-w-0 gap-2 border-t border-border pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">{t('rightSidebar.selectiveColor')}</span>
            <ColorEyedropperButton label={t('rightSidebar.addSelectiveColor')} isCurrent={isCurrent} onColor={addSelectiveColor} />
          </div>
          {!localColors.length && <span className="text-[11px] text-muted-foreground">{t('rightSidebar.noSelectiveColors')}</span>}
          {localColors.map(color => <div key={color.id} className="grid min-w-0 gap-2 border-b border-border pb-2 last:border-0">
            <div className="flex items-center gap-1.5">
              <span className="size-4 rounded-full border border-border" style={{ backgroundColor: hueToHex(color.target_hue) }} />
              <span className="font-mono text-[11px] text-muted-foreground">{color.target_hue}°</span>
              <button type="button" aria-label={t('rightSidebar.removeSelectiveColor')} title={t('rightSidebar.removeSelectiveColor')}
                className="ml-auto rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                onClick={() => updateAdjustment({ selective_colors: localColors.filter(item => item.id !== color.id) })}><Trash2 size={13} aria-hidden="true" /></button>
            </div>
            {SELECTIVE_CONTROLS.map(({ field, label, min, max, initial }) => <SliderControl key={field} field={field} label={t(`rightSidebar.${label}`)}
              value={color[field] ?? initial} min={min} max={max} defaultValue={initial}
              onChange={value => updateAdjustment({ selective_colors: localColors.map(item => item.id === color.id ? { ...item, [field]: value } : item) })} />)}
          </div>)}
        </div>
      </div>
    </details>}
  </>;
}

