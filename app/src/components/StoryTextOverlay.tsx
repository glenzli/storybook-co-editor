import { useEffect, useState, useId, type Ref } from 'react';
import { layoutStoryPageText, type StoryPage, type StoryTextLayer } from '../utils/storyPageRenderer';

interface StoryTextOverlayProps {
  layer: StoryTextLayer;
  pageWidth: number;
  pageHeight: number;
  scale?: number;
  textRef?: Ref<HTMLDivElement>;
  hideOnPdfExport?: boolean;
  interactive?: boolean;
  overflowLabel?: string;
}

/** Editor and print preview use the same frozen geometry as canvas/PDF/publication. */
export function StoryTextOverlay({ layer, pageWidth, pageHeight, scale = 1, textRef,
  hideOnPdfExport = false, interactive = false, overflowLabel }: StoryTextOverlayProps) {
  const clipId = useId();
  const [, setFontRevision] = useState(0);
  useEffect(() => {
    let active = true;
    const refresh = () => { if (active) setFontRevision(v => v + 1); };
    document.fonts.ready.then(refresh);
    document.fonts.addEventListener('loadingdone', refresh);
    return () => { active = false; document.fonts.removeEventListener('loadingdone', refresh); };
  }, []);
  const context = document.createElement('canvas').getContext('2d');
  if (!context || !layer.text) return null;
  const page = { width: pageWidth, height: pageHeight, textLayers: [layer] } as StoryPage;
  const [layout] = layoutStoryPageText(context, page);
  const { x, y, width, height } = layout.region ?? layout.bounds;
  const textAnchor = layout.alignment === 'left' ? 'start' : layout.alignment === 'right' ? 'end' : 'middle';
  return <div ref={textRef} className={hideOnPdfExport ? 'hide-on-export' : undefined}
    data-text-region-overflow={layout.regionOverflow || undefined}
    style={{ position: 'absolute', left: x * scale, top: y * scale,
      width: width * scale, height: height * scale, pointerEvents: interactive ? 'auto' : 'none' }}>
    <svg role="img" aria-label={layer.text} width="100%" height="100%" viewBox={`${x} ${y} ${width} ${height}`}
      style={{ overflow: layout.region ? 'hidden' : 'visible', display: 'block' }}>
      {layout.backdrop?.pigment && layout.backdrop.path ? <>
        <defs>
          <clipPath id={clipId}><path d={layout.backdrop.path} /></clipPath>
          {layout.backdrop.pigment.map((pass, index) => {
            const wash = layout.backdrop!;
            const bleed = Math.max(pass.blur * 4, pass.strokeWidth || 0);
            // Explicit SVG filters work in WKWebView as well as Chromium. CSS blur on
            // an overflowing SVG path can silently render as a hard edge in WebKit.
            return <filter key={index} id={`${clipId}-wash-${index}`} filterUnits="userSpaceOnUse"
              x={wash.x - bleed} y={wash.y - bleed} width={wash.width + bleed * 2} height={wash.height + bleed * 2}
              colorInterpolationFilters="sRGB">
              <feGaussianBlur stdDeviation={pass.blur} />
            </filter>;
          })}
        </defs>
        {layout.backdrop.pigment.map((pass, index) => <g key={index} clipPath={pass.clip ? `url(#${clipId})` : undefined}>
          <path d={pass.path} opacity={pass.opacity} fill={pass.strokeWidth ? 'none' : layout.backdrop!.color}
            stroke={pass.strokeWidth ? layout.backdrop!.color : undefined} strokeWidth={pass.strokeWidth}
            filter={`url(#${clipId}-wash-${index})`} />
        </g>)}
      </> : layout.backdrop && (layout.backdrop.path
        ? <path d={layout.backdrop.path} fill={layout.backdrop.color} style={{ filter: `blur(${layout.backdrop.feather}px)` }} />
        : <rect x={layout.backdrop.x} y={layout.backdrop.y} width={layout.backdrop.width} height={layout.backdrop.height}
          rx={layout.backdrop.radius} fill={layout.backdrop.color} />)}
      <g fontFamily={layout.fontFamilyStack} fontWeight={layout.fontWeight} fontSize={layout.fontSize}
        textAnchor={textAnchor} strokeLinejoin="round">
        {layout.shadow && layout.lines.map((line, index) => <text key={`h${index}`} x={line.x} y={line.y}
          dominantBaseline="text-after-edge"
          fill="none" stroke={layout.shadow!.color} strokeWidth={layout.shadow!.spread * 2}
          style={{ whiteSpace: 'pre', filter: `drop-shadow(0px 0px ${layout.shadow!.blur / 2}px ${layout.shadow!.color})` }}>{line.text}</text>)}
        {layout.lines.map((line, index) => <text key={index} x={line.x} y={line.y}
          dominantBaseline="text-after-edge"
          fill={layout.color} stroke={layout.stroke?.color || 'none'} strokeWidth={layout.stroke?.width || 0}
          paintOrder="stroke fill" style={{ whiteSpace: 'pre' }}>{line.text}</text>)}
      </g>
    </svg>
    {layout.regionOverflow && overflowLabel && <span role="status" className="composition-text-overflow">{overflowLabel}</span>}
  </div>;
}
