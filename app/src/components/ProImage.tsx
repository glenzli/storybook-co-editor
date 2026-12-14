import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { applyProAdjustments } from '../utils/imageProcessor';
import type { ProAdjustments } from '../utils/imageProcessor';
import { loadPreviewImage } from '../editor/imagePreview';

export interface ProImageProps extends Omit<React.CanvasHTMLAttributes<HTMLCanvasElement>, 'onLoad'> {
    src: string;
    adjustments?: ProAdjustments;
    onLoad?: (img: HTMLImageElement) => void;
}

export const ProImage: React.FC<ProImageProps> = ({
    src, className, style, onLoad, adjustments
}) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const imgRef = useRef<HTMLImageElement | null>(null);
    const renderTimeoutRef = useRef<number | null>(null);
    const onLoadRef = useRef(onLoad);
    const adjustmentsRef = useRef(adjustments);

    useLayoutEffect(() => {
        onLoadRef.current = onLoad;
    }, [onLoad]);

    useLayoutEffect(() => {
        adjustmentsRef.current = adjustments;
    }, [adjustments]);

    const renderNow = useCallback((img: HTMLImageElement) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;

        if (canvas.width !== img.width || canvas.height !== img.height) {
            canvas.width = img.width;
            canvas.height = img.height;
        } else {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
        }

        ctx.drawImage(img, 0, 0);

        const activeAdjustments = adjustmentsRef.current;
        if (activeAdjustments && (
            activeAdjustments.brightness !== 0 || activeAdjustments.exposure !== 0 || activeAdjustments.highlights !== 0 || activeAdjustments.shadows !== 0 ||
            activeAdjustments.contrast !== 0 || activeAdjustments.saturate !== 0 || activeAdjustments.temperature !== 0 || activeAdjustments.tint !== 0 ||
            (activeAdjustments.remove_white_bg && activeAdjustments.remove_white_bg > 0) ||
            (activeAdjustments.selective_colors && activeAdjustments.selective_colors.length > 0)
        )) {
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            applyProAdjustments(imgData, activeAdjustments);
            ctx.putImageData(imgData, 0, 0);
        }
    }, []);

    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        if (!src) return;

        const cancelLoad = loadPreviewImage(src.startsWith('blank://')
            ? "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
            : src, img => {
            imgRef.current = img;
            onLoadRef.current?.(img);
            renderNow(img);
        }, img => {
            onLoadRef.current?.(img);
        });
        
        return () => {
            cancelLoad();
            if (renderTimeoutRef.current !== null) {
                cancelAnimationFrame(renderTimeoutRef.current);
                renderTimeoutRef.current = null;
            }
            imgRef.current = null;
            if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
            }
        };
    }, [src, renderNow]);

    const adjString = JSON.stringify(adjustments || {});
    useEffect(() => {
        if (imgRef.current) {
            if (renderTimeoutRef.current !== null) cancelAnimationFrame(renderTimeoutRef.current);
            renderTimeoutRef.current = requestAnimationFrame(() => {
                renderTimeoutRef.current = null;
                if (imgRef.current) {
                    renderNow(imgRef.current);
                }
            });
        }
    }, [adjString, renderNow]);

    return (
        <canvas 
            ref={canvasRef}
            className={className}
            style={style}
        />
    );
};
