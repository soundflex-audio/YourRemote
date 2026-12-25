import React, { useEffect, useId, useRef, useState } from 'react';
import { lv1SpriteUrl, useZipAssetsVersion } from '../lv1Skin';

interface RotaryKnobProps {
  /** Normalized primary value in `[0, 1]`. */
  value: number;
  /** Optional normalized secondary value (e.g. Stereo Pan Width adjusted with Ctrl+Drag). */
  secondaryValue?: number;
  /** Optional normalized tertiary value (e.g. Stereo Pan Rotate adjusted with Ctrl+Alt+Drag). */
  tertiaryValue?: number;
  /**
   * - `'pan'`: LV1 OVVFaderLarge sequence (`18599` + `21118..21224` + `18688`)
   * - `'input'`: LV1 OVVInput 71-frame stereo Gain / Trim sequence (`18171` + `18100..18170` + `18172`)
   * - `'mono-gain'`: LV1 OVVInput 71-frame mono Gain sequence (`17171` + `17100..17170` + `17172`)
   */
  variant: 'pan' | 'input' | 'mono-gain';
  useSprites: boolean;
  rotated90?: boolean;
  selected?: boolean;
  resetValue?: number;
  secondaryResetValue?: number;
  tertiaryResetValue?: number;
  onChange: (nextNorm: number) => void;
  onSecondaryChange?: (nextNorm: number) => void;
  onTertiaryChange?: (nextNorm: number) => void;
  onDoubleClick?: () => void;
  onHoverChange?: (hovering: boolean) => void;
  onDragChange?: (dragging: boolean) => void;
  onDragModeChange?: (mode: 'primary' | 'secondary' | 'tertiary' | null) => void;
}

const START_ANGLE_DEG = -135;
const SWEEP_DEG = 270;
// OVVFaderLarge 21100..21241 covers 360 deg (21171 = 12 o'clock); -135..+135 deg maps to 21118..21224.
const PAN_FRAME_MIN = 21118;
const PAN_FRAME_SPAN = 106;

export const RotaryKnob = React.memo(function RotaryKnob({
  value,
  secondaryValue,
  tertiaryValue,
  variant,
  useSprites,
  rotated90 = false,
  selected = false,
  resetValue = 0.5,
  secondaryResetValue = 0.5,
  tertiaryResetValue = 0.5,
  onChange,
  onSecondaryChange,
  onTertiaryChange,
  onDoubleClick,
  onHoverChange,
  onDragChange,
  onDragModeChange,
}: RotaryKnobProps) {
  useZipAssetsVersion();
  const gradId = useId();
  const [localVal, setLocalVal] = useState<number>(Math.max(0, Math.min(1, value)));
  const [dragging, setDragging] = useState<boolean>(false);
  const draggingRef = useRef<boolean>(false);
  const dragModeRef = useRef<'primary' | 'secondary' | 'tertiary'>('primary');
  const didMoveRef = useRef<boolean>(false);
  const startCoordRef = useRef<number>(0);
  const startValRef = useRef<number>(value);
  const dragScalePxRef = useRef<number>(145);
  const lockUntilRef = useRef<number>(0);
  const lastEmitRef = useRef<number>(0);

  useEffect(() => {
    if (!draggingRef.current && performance.now() > lockUntilRef.current) {
      setLocalVal(Math.max(0, Math.min(1, value)));
    }
  }, [value]);

  const emitPrimary = (next: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    onChange(next);
  };

  const emitSecondary = (next: number, force: boolean) => {
    if (!onSecondaryChange) return;
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    onSecondaryChange(next);
  };

  const emitTertiary = (next: number, force: boolean) => {
    if (!onTertiaryChange) return;
    const now = performance.now();
    if (!force && now - lastEmitRef.current < 28) return;
    lastEmitRef.current = now;
    onTertiaryChange(next);
  };

  const readDeltaUp = (e: React.PointerEvent<HTMLDivElement>) =>
    rotated90 ? e.clientX - startCoordRef.current : startCoordRef.current - e.clientY;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.stopPropagation();

    const hasCtrl = e.ctrlKey || e.metaKey;
    const canTertiary = onTertiaryChange !== undefined && tertiaryValue !== undefined;
    const canSecondary = onSecondaryChange !== undefined && secondaryValue !== undefined;

    // Alt + Click (no Ctrl) resets primary; Shift+Alt+Click resets Stereo Width.
    // Ctrl+Alt+Drag adjusts Stereo Pan Rotate (or resets Rotate on click without drag).
    if (e.altKey && !hasCtrl) {
      e.preventDefault();
      if (e.shiftKey && canSecondary) {
        emitSecondary(Math.max(0, Math.min(1, secondaryResetValue)), true);
      } else {
        const clamped = Math.max(0, Math.min(1, resetValue));
        setLocalVal(clamped);
        lockUntilRef.current = performance.now() + 260;
        emitPrimary(clamped, true);
      }
      return;
    }

    if (e.altKey && hasCtrl && !canTertiary) {
      e.preventDefault();
      if (canSecondary) {
        emitSecondary(Math.max(0, Math.min(1, secondaryResetValue)), true);
      }
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    const mode: 'primary' | 'secondary' | 'tertiary' =
      e.altKey && hasCtrl && canTertiary
        ? 'tertiary'
        : hasCtrl && canSecondary
          ? 'secondary'
          : 'primary';
    dragModeRef.current = mode;
    didMoveRef.current = false;
    draggingRef.current = true;
    setDragging(true);
    onDragChange?.(true);
    onDragModeChange?.(mode);
    startCoordRef.current = rotated90 ? e.clientX : e.clientY;
    startValRef.current =
      mode === 'tertiary'
        ? (tertiaryValue ?? 0.5)
        : mode === 'secondary'
          ? (secondaryValue ?? 0.5)
          : localVal;
    const rect = e.currentTarget.getBoundingClientRect();
    const dim = rotated90 ? rect.width : rect.height;
    dragScalePxRef.current = Math.max(72, Math.min(200, dim * 3.1));
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    e.stopPropagation();
    const dy = readDeltaUp(e);
    if (Math.abs(dy) >= 2) didMoveRef.current = true;
    const scale = e.shiftKey ? dragScalePxRef.current * 3 : dragScalePxRef.current;
    const next = Math.max(0, Math.min(1, startValRef.current + dy / scale));
    if (dragModeRef.current === 'tertiary') {
      emitTertiary(next, false);
    } else if (dragModeRef.current === 'secondary') {
      emitSecondary(next, false);
    } else {
      setLocalVal(next);
      emitPrimary(next, false);
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    e.stopPropagation();
    const mode = dragModeRef.current;
    const moved = didMoveRef.current;
    draggingRef.current = false;
    dragModeRef.current = 'primary';
    setDragging(false);
    onDragChange?.(false);
    onDragModeChange?.(null);
    lockUntilRef.current = performance.now() + 260;
    const dy = readDeltaUp(e);
    const scale = e.shiftKey ? dragScalePxRef.current * 3 : dragScalePxRef.current;
    if (mode === 'tertiary' && !moved) {
      emitTertiary(Math.max(0, Math.min(1, tertiaryResetValue)), true);
    } else if (Math.abs(dy) >= 1) {
      const next = Math.max(0, Math.min(1, startValRef.current + dy / scale));
      if (mode === 'tertiary') {
        emitTertiary(next, true);
      } else if (mode === 'secondary') {
        emitSecondary(next, true);
      } else {
        setLocalVal(next);
        emitPrimary(next, true);
      }
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    onDoubleClick?.();
  };

  const clampedVal = Math.max(0, Math.min(1, localVal));
  const degFromTop = START_ANGLE_DEG + clampedVal * SWEEP_DEG;

  if (variant === 'input' || variant === 'mono-gain') {
    const isMonoGain = variant === 'mono-gain';
    const bgId = isMonoGain ? 17171 : 18171;
    const selId = isMonoGain ? 17172 : 18172;
    const frameId = (isMonoGain ? 17100 : 18100) + Math.round(clampedVal * 70);

    return (
      <div
        className="lv1-knob-box"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={handleDoubleClick}
      >
        {useSprites ? (
          <>
            <img
              className="lv1-knob-layer"
              src={lv1SpriteUrl('OVVInput', bgId)}
              alt=""
              draggable={false}
            />
            <img
              className="lv1-knob-layer"
              src={lv1SpriteUrl('OVVInput', frameId)}
              alt=""
              draggable={false}
            />
            {dragging && (
              <img
                className="lv1-knob-layer"
                src={lv1SpriteUrl('OVVInput', selId)}
                alt=""
                draggable={false}
              />
            )}
          </>
        ) : (
          <svg className="lv1-knob-layer" viewBox="0 0 48 48" aria-hidden="true">
            <circle cx="24" cy="24" r="20" fill="#2c2f32" stroke="#168058" strokeWidth="3.5" />
            <g transform={`rotate(${degFromTop.toFixed(1)} 24 24)`}>
              <line
                x1="24"
                y1="24"
                x2="24"
                y2="7"
                stroke="#ececec"
                strokeWidth="3"
                strokeLinecap="round"
              />
            </g>
          </svg>
        )}
      </div>
    );
  }

  // LV1 Pan / Balance dial (54x54 inside 94px strip):
  // Exact 3-layer native WebP stack from OVVFaderLarge/GUIXML/1000.xml:
  // 18599.webp (outer gray ring + dark base) + 21118..21224.webp (-135..+135 deg) + 18688.webp (yellow ring)
  const ringActive = selected || dragging;
  const panFrameId = PAN_FRAME_MIN + Math.round(clampedVal * PAN_FRAME_SPAN);

  return (
    <div
      className="lv1-knob-box"
      onPointerEnter={() => onHoverChange?.(true)}
      onPointerLeave={() => onHoverChange?.(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={handleDoubleClick}
    >
      {useSprites ? (
        <>
          <img
            className="lv1-knob-layer"
            src={lv1SpriteUrl('OVVFaderLarge', 18599)}
            alt=""
            draggable={false}
          />
          <img
            className="lv1-knob-layer"
            src={lv1SpriteUrl('OVVFaderLarge', panFrameId)}
            alt=""
            draggable={false}
          />
          {ringActive && (
            <img
              className="lv1-knob-layer lv1-pan-sel-ring"
              src={lv1SpriteUrl('OVVFaderLarge', 18688)}
              alt=""
              draggable={false}
            />
          )}
        </>
      ) : (
        <svg className="lv1-knob-layer" viewBox="0 0 54 54" aria-hidden="true">
          <defs>
            <radialGradient id={`${gradId}-pan`} cx="42%" cy="34%" r="68%">
              <stop offset="0%" stopColor="#6c6f73" />
              <stop offset="68%" stopColor="#484b4e" />
              <stop offset="100%" stopColor="#323538" />
            </radialGradient>
          </defs>
          <circle
            cx="27"
            cy="27"
            r="22.5"
            fill={`url(#${gradId}-pan)`}
            stroke={ringActive ? '#e5e100' : '#d8d8d8'}
            strokeWidth="2.2"
          />
          <g transform={`rotate(${degFromTop.toFixed(1)} 27 27)`}>
            <line
              x1="27"
              y1="27"
              x2="27"
              y2="6.5"
              stroke="#efefef"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
          </g>
        </svg>
      )}
    </div>
  );
});
