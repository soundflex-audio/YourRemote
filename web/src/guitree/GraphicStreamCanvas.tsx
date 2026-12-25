import React, { useEffect, useRef } from 'react';
import type { PluginGraphFrame, TrackId } from '../types';
import type { WmsdClientStore } from '../wmsdClient';

export interface GraphicStreamCanvasProps {
  store: WmsdClientStore;
  track: TrackId;
  slot: number;
  width: number;
  height: number;
}

/**
 * Zero-React-re-render `<canvas>` overlay rendering real-time Waves `GraphicStream` (`0x04`)
 * vector frames (RTA spectrum, dynamic EQ curves, compressor graphs, waveforms) directly in
 * native plugin pixel coordinates on top of `WavesGUITreeRenderer`.
 */
export const GraphicStreamCanvas: React.FC<GraphicStreamCanvasProps> = ({
  store,
  track,
  slot,
  width,
  height,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    store.setSubscribedPluginGraph(track, slot);
    const unsub = store.addPluginGraphListener((frame: PluginGraphFrame) => {
      if (
        frame.track.track_type !== track.track_type ||
        frame.track.index !== track.index ||
        frame.slot !== slot
      ) {
        return;
      }
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.max(1, Math.round(width * dpr));
      const targetH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      for (const prim of frame.primitives) {
        if (prim.points.length < 2) continue;
        const [r, g, b, a] = prim.rgba;
        const alpha = a / 255;
        if (alpha <= 0.002) continue;

        ctx.beginPath();
        const ox = frame.frameX;
        const oy = frame.frameY;
        ctx.moveTo(ox + prim.points[0][0], oy + prim.points[0][1]);
        for (let i = 1; i < prim.points.length; i++) {
          ctx.lineTo(ox + prim.points[i][0], oy + prim.points[i][1]);
        }

        if (prim.isFill) {
          ctx.closePath();
          ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
          ctx.fill();
        } else {
          ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
          ctx.lineWidth = Math.max(0.75, prim.strokeWidth);
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          ctx.stroke();
        }
      }
      ctx.restore();
    });

    return () => {
      unsub();
      store.setSubscribedPluginGraph(null, null);
    };
  }, [store, track.track_type, track.index, slot, width, height]);

  if (width <= 0 || height <= 0) return null;

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: `${width}px`,
        height: `${height}px`,
        pointerEvents: 'none',
        zIndex: 900,
      }}
    />
  );
};
