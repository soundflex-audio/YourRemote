import React, { useEffect, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { isAltResetActive, resolveAltResetValue, useUiStore } from '../stores/uiStore';
import { getSpriteDimsByUrl, rememberSpriteDims } from './zipStore';
import {
  formatParamDisplay,
  getNormalizedParamDefault,
  normalizedToRealWorld,
  realWorldToNormalized,
  type GuiBitmapFrame,
  type GuiColor,
  type GuiController,
  type GuiParamRef,
  type GuiFont,
  type GuiImageEntry,
  type GuiRect,
  type GuiTextWin,
  type ParsedParam,
  type ParsedParamTable,
} from './parser';

export interface GuiDisplayFormat {
  suffix: string;
  decimals: number;
  plusSign?: boolean;
}

export interface GuiParamOption {
  value: number;
  label: string;
}

export interface GuiTreeBinding {
  hasParam?(name: string): boolean;
  getValue(name: string): number;
  getDisplay(name: string): string;
  getDisplayFormat?(name: string): GuiDisplayFormat | undefined;
  getStepCount?(name: string): number;
  getParamOptions?(name: string): GuiParamOption[] | undefined;
  setValue(name: string, val: number): void;
  beginGesture?(names: string[]): void;
  endGesture?(names: string[]): void;
  previewLinkedValue?(name: string, val: number): void;
  scheduleReconcile?(names: string[]): void;
  isVisible?(name: string): boolean;
  isDisabled?(name: string): boolean;
  /** Momentary Push-To-Talk button that latches ON when pressed while Ctrl is held. */
  isPttLatch?(name: string): boolean;
  isParamDisabled?(paramName: string): boolean;
  getParamSubSeq?(paramName: string): number;
  getParamImageIdx?(paramName: string): number | undefined;
  setAlgParam?(paramName: string, realWorld: number, optimisticNorm?: number): void;
  getMeter?(name: string): number;
  /** High-frequency (33 Hz) direct meter subscription so VuWidget updates DOM refs with zero React re-renders. */
  subscribeMeter?(name: string, listener: (norm: number, clip?: boolean) => void): () => void;
  /** Optional dynamic `<ControlColor>` fill override (e.g. LV1 strip palette color on Name / Channel Number bg). */
  getControlColor?(name: string): string | undefined;
  /** Optional dynamic contrast text color override paired with `getControlColor`. */
  getControlTextColor?(name: string): string | undefined;
  /** Optional normalized default value (0..1) for Alt+click and double-click reset when ParamXML lacks a linear scale. */
  getDefaultValue?(name: string): number | null | undefined;
  onAction?(name: string, payload?: unknown): void;
  getMenuItems?(name: string): string[];
}

export interface GuiWidgetProps {
  controller: GuiController;
  bindKey: string;
  param?: ParsedParam;
  paramTable?: ParsedParamTable | null;
  binding: GuiTreeBinding;
  resolveSprite: (resId: string) => string | undefined;
  resolveSpriteScale?: (resId: string) => number;
  viewRect?: GuiRect;
  disabled: boolean;
  isFocused?: boolean;
  scale: number;
  subComp?: string;
  bypassed?: boolean;
  /** Effective host/session sample rate in Hz (defaults to 48000 when unavailable). */
  sampleRate?: number;
  controllersByName?: Map<string, GuiController>;
}

export type GuiWidgetComponent = React.ComponentType<GuiWidgetProps>;

/**
 * Pluggable widget registry keyed by exact controller Name or `<Class Type="...">` name
 * (e.g. `GraphCEQ`, `GraphCFilters`, `OvvPlugin`).
 */
export type CustomWidgetRegistry = Record<string, GuiWidgetComponent>;

// ---------------------------------------------------------------------------
// Shared Styling & Geometry Helpers
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function performControlReset(
  binding: GuiTreeBinding,
  bindKey: string,
  param: ParsedParam | undefined,
): void {
  const bindingDef = binding.getDefaultValue?.(bindKey);
  const paramDef = param ? getNormalizedParamDefault(param) : undefined;
  const defVal = resolveAltResetValue(bindKey, bindingDef, paramDef);
  binding.setValue(bindKey, defVal);
  binding.onAction?.(bindKey, { reset: true });
}

export function cssColor(c: GuiColor | undefined, fallback = '#e7e7e7'): string {
  if (!c) return fallback;
  if (c.a >= 255) return `rgb(${c.r}, ${c.g}, ${c.b})`;
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${(c.a / 255).toFixed(3)})`;
}

/**
 * Convert Waves GUIXML font metrics to CSS px.
 * Waves Windows GUIXML font sizes are scaled ~1.56x relative to Mac/CSS px
 * (e.g. Win=25 vs Mac=16 inside a 20px rect).
 */
export function resolveCssFontPx(font: GuiFont | undefined, rectHeight?: number): number {
  let px = 11;
  if (font) {
    if (font.macSize && font.macSize > 0) {
      px = font.macSize;
    } else if (font.winSize && font.winSize > 0) {
      px = Math.round(font.winSize * 0.64);
    } else if (font.size && font.size > 0) {
      px = font.size;
    }
  }
  if (rectHeight && rectHeight > 6) {
    const maxForRect = rectHeight <= 16 ? rectHeight - 4 : rectHeight - 2;
    if (px > maxForRect) {
      px = Math.max(8, Math.floor(maxForRect));
    }
  }
  return Math.max(8, px);
}

export function fontStyleFromTextWin(
  tw: GuiTextWin | undefined,
  rectHeight?: number,
  fallbackColor = '#000000',
): React.CSSProperties {
  const font = tw?.font;
  const alignH = font?.alignH ?? 'center';
  const justifyContent =
    alignH === 'left' ? 'flex-start' : alignH === 'right' ? 'flex-end' : 'center';
  const textAlign: React.CSSProperties['textAlign'] = alignH;

  return {
    fontFamily: font?.name ? `'${font.name}', 'Montserrat', sans-serif` : "'Montserrat', sans-serif",
    fontSize: `${resolveCssFontPx(font, rectHeight)}px`,
    fontWeight: font?.bold ? 600 : 500,
    color: cssColor(font?.color, fallbackColor),
    display: 'flex',
    alignItems: 'center',
    justifyContent,
    textAlign,
    lineHeight: 1.1,
    whiteSpace: (tw?.numOfLines ?? 1) > 1 ? 'pre-wrap' : 'pre',
    overflow: 'hidden',
    textOverflow: tw?.truncRule ? 'ellipsis' : 'clip',
    userSelect: 'none',
    pointerEvents: 'none',
  };
}

function baseControlStyle(rect: GuiRect, zIndex: number, interactive: boolean, disabled: boolean): React.CSSProperties {
  return {
    position: 'absolute',
    left: `${rect.l}px`,
    top: `${rect.t}px`,
    width: `${rect.w}px`,
    height: `${rect.h}px`,
    zIndex,
    boxSizing: 'border-box',
    userSelect: 'none',
    touchAction: interactive ? 'none' : undefined,
    cursor: disabled ? 'default' : interactive ? 'pointer' : 'default',
    opacity: disabled ? 0.5 : 1,
  };
}

function isDisplayOnlyController(controller: GuiController): boolean {
  if (controller.params.length === 0) return true;
  const allRegs = controller.params.flatMap((p) => p.registerTypes.map((r) => r.type.toLowerCase()));
  if (allRegs.length === 0) return false;
  return allRegs.every((r) => r === 'displayonly' || r === 'none');
}

/**
 * Resolve drag axis from Waves `<RegisterType>` on the primary param (matching
 * `WavesLib` `WCGUIControl::MouseDrag`, where `MouseVertical` consumes `dy` and
 * `MouseHorizontal` consumes `dx`), falling back to `<Direction>` only when neither
 * mouse-drag RegisterType is declared.
 */
function resolveDragAxis(controller: GuiController): 'horizontal' | 'vertical' | 'both' {
  const primary =
    controller.params.find((p) => p.leadParam) ??
    controller.params.find((p) => p.name === controller.primaryParam) ??
    controller.params[0];
  const regs = (
    primary && primary.registerTypes.length > 0
      ? primary.registerTypes
      : controller.params.flatMap((p) => p.registerTypes)
  ).map((r) => r.type.toLowerCase());
  const hasH = regs.some(
    (r) =>
      r === 'mousehorizontal' ||
      r === 'mousehorizontalnomousewheel' ||
      r === 'mousedrawhorizontal' ||
      r === 'absmousemovehorizontal',
  );
  const hasV = regs.some(
    (r) =>
      r === 'mousevertical' ||
      r === 'mouseverticalnomousewheel' ||
      r === 'mousedrawvertical' ||
      r === 'absmousemovevertical',
  );
  if (hasH && hasV) return 'both';
  if (hasH) return 'horizontal';
  if (hasV) return 'vertical';
  return controller.direction === 'horizontal' ? 'horizontal' : 'vertical';
}

function projectDragDelta(
  axis: 'horizontal' | 'vertical' | 'both',
  dx: number,
  dy: number,
): number {
  if (axis === 'horizontal') return dx;
  if (axis === 'vertical') return dy;
  return dx + dy;
}

function isRectContainedIn(inner: GuiRect, outer: GuiRect): boolean {
  const eps = 3;
  return (
    inner.l >= outer.l - eps &&
    inner.t >= outer.t - eps &&
    inner.l + inner.w <= outer.l + outer.w + eps &&
    inner.t + inner.h <= outer.t + outer.h + eps
  );
}

/**
 * Returns true when a TextWin should be rendered in the root view-coordinate overlay
 * rather than clipped inside the controller's own ControlRect.
 */
export function hasExternalTextWin(controller: GuiController, twOverride?: GuiTextWin): boolean {
  const tw = twOverride ?? controller.textWin;
  if (!tw || !tw.rect) return false;
  if (tw.rect.w <= 0 || tw.rect.h <= 0) return false;
  return !isRectContainedIn(tw.rect, controller.rect);
}

/**
 * Returns all direct `<TextWin>` entries on a controller that must be rendered
 * in view coordinates via `ExternalTextWinOverlay` (any external `PositionRect`
 * plus any auxiliary direct `TextWin` other than the widget's inline `controller.textWin`).
 */
export function getExternalTextWins(controller: GuiController): GuiTextWin[] {
  const list = controller.directTextWins?.length
    ? controller.directTextWins
    : controller.textWin
      ? [controller.textWin]
      : [];
  const out: GuiTextWin[] = [];
  for (const tw of list) {
    if (!tw.rect || tw.rect.w <= 0 || tw.rect.h <= 0) continue;
    const isExternal = !isRectContainedIn(tw.rect, controller.rect);
    if (isExternal || tw !== controller.textWin) {
      out.push(tw);
    }
  }
  return out;
}

export interface ExternalBitmapWinEntry {
  paramRef: GuiParamRef;
  rect: GuiRect;
}

/**
 * Returns true when a `<Param>`'s `<BitmapWin><PositionRect>` sits outside the owning
 * controller's `ControlRect` (e.g. L2 IDR logo above Dither, MetaFlanger Waveform display,
 * C6/Enigma VU Clip LEDs, Enigma Stereo graphic).
 */
export function isExternalBitmapParam(controller: GuiController, paramRef: GuiParamRef): boolean {
  const r = paramRef.bitmapRect;
  if (!r || r.w <= 0 || r.h <= 0) return false;
  return !isRectContainedIn(r, controller.rect);
}

/**
 * Collects all external `<BitmapWin>` overlays on a controller that must be rendered
 * in root view coordinates rather than clipped inside the controller's `ControlRect`.
 */
export function getExternalBitmapWins(controller: GuiController): ExternalBitmapWinEntry[] {
  if (controller.primitive === 'Marker' || controller.primitive === 'Custom' || controller.primitive === 'NoGUI') {
    return [];
  }
  const out: ExternalBitmapWinEntry[] = [];
  for (const pRef of controller.params) {
    if (pRef.bitmapFrames.length === 0) continue;
    if (pRef.bitmapRect && isExternalBitmapParam(controller, pRef)) {
      out.push({ paramRef: pRef, rect: pRef.bitmapRect });
    }
  }
  return out;
}

function resolveDisplayText(
  controller: GuiController,
  bindKey: string,
  binding: GuiTreeBinding,
  param: ParsedParam | undefined,
  val: number,
  textWinOverride?: GuiTextWin,
  fromStateList = false,
): string {
  const tw = textWinOverride ?? controller.textWin;
  const twType = tw?.type?.toLowerCase() ?? '';
  if (twType === 'label') {
    if (controller.classType.includes('ModSource')) {
      const hostDisp = binding.getDisplay(bindKey);
      return hostDisp && hostDisp !== 'Off' && hostDisp !== 'None' && hostDisp !== '0' ? hostDisp : '';
    }
    return param?.label || controller.name;
  }
  if (twType === 'units') {
    return param?.units || '';
  }
  if (twType === 'free') {
    if (!fromStateList) {
      return tw?.freeText ?? '';
    }
    const hostDisp = binding.getDisplay(bindKey);
    const stateCount = controller.stateTextWins?.length ?? 0;
    const paramSteps =
      param && param.scaleType.toLowerCase() === 'toggle' && param.resolution >= 2
        ? Math.round(param.resolution)
        : 0;
    // When a shared TextWinList has more slots than the param's actual states (e.g. EQ1 Type's
    // 13-slot filter table on a 4-state band), or an entry is explicitly blank, prefer hostDisp.
    if (hostDisp && (tw?.freeText === '' || (paramSteps > 0 && stateCount > paramSteps))) {
      return hostDisp;
    }
    if (tw?.freeText !== undefined && tw.freeText !== '') {
      return tw.freeText;
    }
    if (hostDisp !== undefined && hostDisp !== '') return hostDisp;
    return '';
  }
  const hostDisp = binding.getDisplay(bindKey);
  if (hostDisp !== undefined && hostDisp !== '') return hostDisp;

  // Fallback to static XML MenuItemList (own or sibling Popup sharing primaryParam) when host
  // TranslateController display is unavailable (e.g. OVox Note Mapper Root, TRACT Type/Banding Popups).
  const menuLabels =
    controller.menuItems && controller.menuItems.length > 0
      ? controller.menuItems
      : controller.fallbackMenuItems;
  const menuStates =
    controller.menuItems && controller.menuItems.length > 0
      ? controller.menuItemStates
      : controller.fallbackMenuItemStates;
  if (
    menuLabels &&
    menuLabels.length > 0 &&
    (controller.primitive === 'Popup' ||
      controller.primitive === 'DynamicPopup' ||
      param?.scaleType.toLowerCase() === 'toggle')
  ) {
    if (menuStates && menuStates.some((s) => s !== undefined) && param) {
      const rw = Math.round(normalizedToRealWorld(param, clamp01(val)));
      const stateIdx = menuStates.findIndex((s) => s === rw);
      if (stateIdx >= 0 && menuLabels[stateIdx]) return menuLabels[stateIdx];
    }
    const idx = Math.max(
      0,
      Math.min(
        menuLabels.length - 1,
        val > 1 ? Math.round(val) : Math.round(clamp01(val) * (menuLabels.length - 1)),
      ),
    );
    if (menuLabels[idx] !== undefined && menuLabels[idx] !== '') {
      return menuLabels[idx];
    }
  }

  if (param) {
    const df = param.displayFunction?.toLowerCase() ?? '';
    // Unbound host-string placeholders (DisplayTheSame with no host display text) stay blank
    if (df === 'displaythesame') {
      return '';
    }
    // DynamicPopup / Popup without static MenuItemList or ParamXML discreteLabels whose custom
    // C++ DisplayFunction produces names (e.g. TRACT Smaart Views/Meas/Avg, OVox Scale/Chord
    // presets) must not stamp raw table indices (63, 7, 16) when host display text is unavailable.
    if (
      (controller.primitive === 'Popup' || controller.primitive === 'DynamicPopup') &&
      (!menuLabels || menuLabels.length === 0) &&
      Object.keys(param.discreteLabels).length === 0 &&
      (df === '' ||
        !/^display(?:float|int|db|freq|hz|ms|sec|percent|gain|time|pan|ratio|num)/i.test(df))
    ) {
      return '';
    }
    if (df.includes('off') && val <= 0.0005) {
      return 'OFF';
    }
    const fmt = binding.getDisplayFormat?.(bindKey);
    if (fmt && param.scaleType.toLowerCase() !== 'toggle') {
      const rw = normalizedToRealWorld(param, val);
      const rounded = Math.abs(rw) < Math.pow(10, -(fmt.decimals + 1)) ? 0 : rw;
      const sign = fmt.plusSign && rounded > 0 ? '+' : '';
      // Trust LV1's learned suffix literally ("" means LV1 displays no unit, e.g. EMO-F2 Hz;
      // " dB" means LV1 displays dB, e.g. Center) — never inject ParamXML <Units> over it.
      return `${sign}${rounded.toFixed(fmt.decimals)}${fmt.suffix}`;
    }
  }
  const wantUnits = Boolean(tw?.type && tw.type.toLowerCase().includes('unit'));
  return formatParamDisplay(param, val, wantUnits);
}

function useAnimatedFrame(frame: GuiBitmapFrame | undefined): string | undefined {
  const [tick, setTick] = useState(0);
  const isAnim = frame?.kind === 'animation';
  const intervalMs = isAnim ? frame.animation.intervalMs : 0;
  const frameCount = isAnim ? frame.animation.frames.length : 0;

  useEffect(() => {
    if (!isAnim || frameCount <= 1) return;
    const id = window.setInterval(() => {
      setTick((t) => (t + 1) % frameCount);
    }, Math.max(80, intervalMs));
    return () => window.clearInterval(id);
  }, [isAnim, intervalMs, frameCount]);

  if (!frame) return undefined;
  if (frame.kind === 'image') return frame.resId;
  if (frame.animation.frames.length === 0) return undefined;
  return frame.animation.frames[tick % frame.animation.frames.length];
}

function SpriteImg({
  src,
  style,
}: {
  src: string | undefined;
  style?: React.CSSProperties;
}) {
  if (!src) return null;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        objectFit: 'fill',
        pointerEvents: 'none',
        userSelect: 'none',
        ...style,
      }}
    />
  );
}

/**
 * Sprite image for Toggle/Button controls that may have a bitmap logically larger than their
 * hit-test `ControlRect` (e.g. Silk Vocal `Mid Solo` 219×265 sprite on a 219×165 hit rect).
 * Mirrors WavesLib's top-left native logical drawing without squashing oversized sprites.
 */
function NativeOverflowSpriteImg({
  resId,
  src,
  rect,
  resolveSpriteScale,
  style,
}: {
  resId?: string;
  src: string | undefined;
  rect: GuiRect;
  resolveSpriteScale?: (resId: string) => number;
  style?: React.CSSProperties;
}) {
  // Store raw natural pixel dimensions (NOT pre-divided by scale) so any later
  // calibration update to `resolveSpriteScale` immediately recomputes logical size.
  const cachedDims = getSpriteDimsByUrl(src);
  const [fallbackDims, setFallbackDims] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setFallbackDims(null);
  }, [src, resId]);

  if (!src) return null;

  const naturalDims = cachedDims ?? fallbackDims;
  const spriteScale = resId && resolveSpriteScale ? Math.max(1, resolveSpriteScale(resId)) : 1;
  const lw = naturalDims ? Math.round(naturalDims.w / spriteScale) : 0;
  const lh = naturalDims ? Math.round(naturalDims.h / spriteScale) : 0;

  const overflowStyle: React.CSSProperties =
    naturalDims &&
    (lw > rect.w + 2 ||
      lh > rect.h + 2 ||
      (Math.abs(lw - rect.w) <= 2 && lh < rect.h - 4 && lh >= rect.h * 0.5))
      ? {
          inset: 'auto',
          left: 0,
          top: 0,
          width: `${lw}px`,
          height: `${lh}px`,
        }
      : {
          inset: 0,
          width: '100%',
          height: '100%',
        };

  return (
    <img
      src={src}
      alt=""
      draggable={false}
      onLoad={(e) => {
        const nw = e.currentTarget.naturalWidth;
        const nh = e.currentTarget.naturalHeight;
        if (nw <= 0 || nh <= 0) return;
        rememberSpriteDims(src, nw, nh);
        if (cachedDims && cachedDims.w === nw && cachedDims.h === nh) return;
        setFallbackDims((prev) =>
          prev && prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh },
        );
      }}
      style={{
        position: 'absolute',
        objectFit: 'fill',
        pointerEvents: 'none',
        userSelect: 'none',
        ...overflowStyle,
        ...style,
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 1. StaticPicture (used for <Pict_List> Base layers and static images)
// ---------------------------------------------------------------------------

export const StaticPictureWidget: React.FC<{
  image: GuiImageEntry;
  viewRect: GuiRect;
  resolveSprite: (resId: string) => string | undefined;
  resolveSpriteScale?: (resId: string) => number;
  onMeasure?: (resId: string, naturalW: number, expectedW: number) => void;
  zIndex?: number;
}> = ({ image, viewRect, resolveSprite, resolveSpriteScale, onMeasure, zIndex = 0 }) => {
  const src = resolveSprite(image.resId);
  const cachedSize = getSpriteDimsByUrl(src);
  const [fallbackSize, setFallbackSize] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setFallbackSize(null);
  }, [src, image.resId]);

  if (!src) return null;
  const nativeSize = cachedSize ?? fallbackSize;

  // Full-canvas Base picts (without PositionRect) in collapsible plugins like Silk Vocal
  // ship at full expanded size (e.g. 594×460 @2x = 1188×920) while collapsed ViewRect is
  // shorter (594×354). Draw them at true 1:1 logical dimensions anchored at (0,0) so the
  // outer canvas `overflow: hidden` clips cleanly instead of squashing the background vertically.
  let drawW = image.rect ? image.rect.w : viewRect.w;
  let drawH = image.rect ? image.rect.h : viewRect.h;
  if (!image.rect && nativeSize && nativeSize.w > 0 && nativeSize.h > 0) {
    const rw = viewRect.w > 0 ? nativeSize.w / viewRect.w : 0;
    const rh = viewRect.h > 0 ? nativeSize.h / viewRect.h : 0;
    const snapScale = (ratio: number) =>
      ratio >= 1.75 && ratio <= 2.25 ? 2 : ratio >= 0.85 && ratio <= 1.15 ? 1 : 0;
    const sw = snapScale(rw);
    const sh = snapScale(rh);
    const scale =
      sw > 0
        ? sw
        : sh > 0
          ? sh
          : resolveSpriteScale
            ? Math.max(1, resolveSpriteScale(image.resId))
            : 1;
    const lw = Math.round(nativeSize.w / scale);
    const lh = Math.round(nativeSize.h / scale);
    if (lw > 0 && lh > 0 && (lh > viewRect.h + 2 || lw > viewRect.w + 2)) {
      drawW = lw;
      drawH = lh;
    }
  }

  const r = image.rect ?? { l: 0, t: 0, w: drawW, h: drawH };
  const style: React.CSSProperties = {
    position: 'absolute',
    left: `${r.l}px`,
    top: `${r.t}px`,
    width: drawW > 0 ? `${drawW}px` : undefined,
    height: drawH > 0 ? `${drawH}px` : undefined,
    zIndex,
    pointerEvents: 'none',
    userSelect: 'none',
  };
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      onLoad={(e) => {
        const nw = e.currentTarget.naturalWidth;
        const nh = e.currentTarget.naturalHeight;
        if (nw > 0 && nh > 0) {
          rememberSpriteDims(src, nw, nh);
          if (!cachedSize || cachedSize.w !== nw || cachedSize.h !== nh) {
            setFallbackSize((prev) =>
              prev && prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh },
            );
          }
          if (onMeasure && viewRect.w > 0) {
            onMeasure(image.resId, nw, image.rect?.w || viewRect.w);
          }
        }
      }}
      style={style}
    />
  );
};

// ---------------------------------------------------------------------------
// 2. NoGUI
// ---------------------------------------------------------------------------

export const NoGuiWidget: GuiWidgetComponent = () => null;

// ---------------------------------------------------------------------------
// 3. Toggle (with BitmapWin, Selection overlays, Animation, TextWin)
// ---------------------------------------------------------------------------

export const ToggleWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  paramTable,
  binding,
  resolveSprite,
  resolveSpriteScale,
  disabled,
  isFocused,
}) => {
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const pttPointerRef = useRef<number | null>(null);
  const bindingRef = useRef(binding);
  bindingRef.current = binding;
  const isPttLatch = Boolean(binding.isPttLatch?.(bindKey));

  useEffect(() => {
    if (!isPttLatch) return;
    const releaseIfArmed = () => {
      if (pttPointerRef.current !== null) {
        pttPointerRef.current = null;
        setPressed(false);
        bindingRef.current.setValue(bindKey, 0);
      }
    };
    const onVisChange = () => {
      if (document.hidden) releaseIfArmed();
    };
    window.addEventListener('blur', releaseIfArmed);
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      window.removeEventListener('blur', releaseIfArmed);
      document.removeEventListener('visibilitychange', onVisChange);
      releaseIfArmed();
    };
  }, [isPttLatch, bindKey]);
  const val = binding.getValue(bindKey);
  const displayOnly = isDisplayOnlyController(controller);

  const fixedReg = controller.params
    .flatMap((p) => p.registerTypes)
    .find((r) => r.type.toLowerCase() === 'fixedstate' && r.state !== undefined);
  const fixedState = fixedReg?.state;
  const isFixedState = fixedState !== undefined;
  const curDiscreteState = param
    ? Math.round(normalizedToRealWorld(param, clamp01(val)))
    : val > 1
      ? Math.round(val)
      : Math.round(clamp01(val));
  const isActive = isFixedState ? curDiscreteState === fixedState : val >= 0.5;

  // When a Toggle declares a separate <Param> owning <BitmapWin> (e.g. Feedback Hunter Setup &
  // TRACT Measure Run Test: PARAM_FILTER_MODE for MouseUp click + PARAM_FILTER_MODE_DISPLAY for
  // DisplayOnly 3-frame BitmapWin), drive the visual frame from the BitmapWin's owning param
  // while keeping click writes bound to `bindKey` (primaryParam).
  // Exclude external <BitmapWin><PositionRect> entries rendered by ExternalBitmapWinOverlay
  // so buttons like L2 IDR Type & MetaFlanger WaveForm keep their own Selection Idle sprite.
  const bitmapParams = controller.params.filter(
    (p) => p.bitmapFrames.length > 0 && !isExternalBitmapParam(controller, p),
  );
  const inlineBitmapFrames = bitmapParams.flatMap((p) => p.bitmapFrames);
  const singleBmpParamRef = bitmapParams.length === 1 ? bitmapParams[0] : undefined;
  const bmpBindKey =
    singleBmpParamRef && singleBmpParamRef.name && singleBmpParamRef.name !== controller.primaryParam
      ? singleBmpParamRef.name
      : bindKey;
  const bmpParam =
    bmpBindKey !== bindKey
      ? (paramTable?.byName.get(bmpBindKey) ?? param)
      : param;
  const bmpVal = bmpBindKey !== bindKey ? binding.getValue(bmpBindKey) : val;
  const bmpDiscreteState = bmpParam
    ? Math.round(normalizedToRealWorld(bmpParam, clamp01(bmpVal)))
    : bmpVal > 1
      ? Math.round(bmpVal)
      : Math.round(clamp01(bmpVal));
  const bmpIsActive = isFixedState ? bmpDiscreteState === fixedState : bmpVal >= 0.5;

  const hostOptions = binding.getParamOptions?.(bmpBindKey);
  const hostSteps =
    hostOptions && hostOptions.length > 0
      ? hostOptions.length
      : (binding.getStepCount?.(bmpBindKey) ?? 0);
  const paramSteps =
    bmpParam && bmpParam.scaleType.toLowerCase() === 'toggle' && bmpParam.max > bmpParam.min
      ? Math.round(bmpParam.max - bmpParam.min) + 1
      : 0;
  const frameCount = inlineBitmapFrames.length;
  const discreteSteps =
    hostSteps > 1 ? hostSteps : paramSteps > 1 ? paramSteps : frameCount;
  const curStepIdx =
    discreteSteps > 1
      ? Math.max(
          0,
          Math.min(
            discreteSteps - 1,
            bmpVal > 1 ? Math.round(bmpVal) : Math.round(clamp01(bmpVal) * (discreteSteps - 1)),
          ),
        )
      : 0;

  const singleAlgImgIdx =
    singleBmpParamRef?.name !== undefined
      ? binding.getParamImageIdx?.(singleBmpParamRef.name)
      : undefined;
  const stateIdx =
    frameCount > 1 && singleAlgImgIdx !== undefined && singleAlgImgIdx >= 0
      ? Math.max(0, Math.min(frameCount - 1, singleAlgImgIdx))
      : frameCount > 1
        ? isFixedState && frameCount === 2
          ? bmpIsActive
            ? 1
            : 0
          : Math.max(0, Math.min(frameCount - 1, curStepIdx))
        : bmpIsActive
          ? 1
          : 0;

  const activeBitmapFrame =
    frameCount > 0 ? inlineBitmapFrames[Math.min(stateIdx, frameCount - 1)] : undefined;
  const activeResId = useAnimatedFrame(activeBitmapFrame);

  const pushedClassImg = controller.classImages.find((i) => i.type === 'Pushed')?.resId;
  const releasedClassImg = controller.classImages.find((i) => i.type === 'Released')?.resId;
  const classStateResId =
    pushedClassImg || releasedClassImg
      ? isActive || pressed
        ? (pushedClassImg ?? releasedClassImg)
        : (releasedClassImg ?? pushedClassImg)
      : undefined;

  const sel = controller.selectionImages;
  const baseResId =
    activeResId ??
    classStateResId ??
    (disabled && sel.Disabled
      ? sel.Disabled
      : pressed && sel.Active
        ? sel.Active
        : isActive && sel.Active
          ? sel.Active
          : sel.Idle ?? controller.backgroundImages[0]);

  const hasDedicatedStateImg = Boolean(activeResId || classStateResId);
  const overlayResId =
    disabled && sel.Disabled && hasDedicatedStateImg
      ? sel.Disabled
      : pressed && sel.Active && hasDedicatedStateImg
        ? sel.Active
        : hovered && sel.Selected && !displayOnly
          ? sel.Selected
          : undefined;

  // Support multi-<Param> <BitmapWin> layering (e.g. TRACT Band 1..8 Selector, Q10, REQ, H-EQ, F6)
  const multiParamLayers: Array<{ resId: string; src: string }> = [];
  if (bitmapParams.length >= 2) {
    const ordered = [...bitmapParams].sort((a, b) => {
      const aSel = /select/i.test(a.name) ? 1 : 0;
      const bSel = /select/i.test(b.name) ? 1 : 0;
      return aSel - bSel;
    });
    for (const pRef of ordered) {
      const pFrames = pRef.bitmapFrames;
      const liveImgIdx = binding.getParamImageIdx?.(pRef.name);
      let pIdx = 0;
      if (pFrames.length > 1 && liveImgIdx !== undefined && liveImgIdx >= 0) {
        pIdx = Math.max(0, Math.min(pFrames.length - 1, liveImgIdx));
      } else {
        const pVal = binding.getValue(pRef.name);
        const pDef = paramTable?.byName.get(pRef.name);
        const pSteps =
          pDef && pDef.scaleType.toLowerCase() === 'toggle' && pDef.max > pDef.min
            ? Math.round(pDef.max - pDef.min) + 1
            : pFrames.length;
        pIdx =
          pFrames.length > 1
            ? Math.max(
                0,
                Math.min(
                  pFrames.length - 1,
                  pVal > 1 ? Math.round(pVal) : Math.round(clamp01(pVal) * Math.max(1, pSteps - 1)),
                ),
              )
            : 0;
      }
      const bf = pFrames[pIdx];
      const rid = bf?.kind === 'image' ? bf.resId : bf?.kind === 'animation' ? bf.animation.frames[0] : undefined;
      const s = rid ? resolveSprite(rid) : undefined;
      if (rid && s) multiParamLayers.push({ resId: rid, src: s });
    }
  }

  const baseSrc = baseResId ? resolveSprite(baseResId) : undefined;
  const overlaySrc = overlayResId ? resolveSprite(overlayResId) : undefined;

  // Support multi-state <TextWinList> (e.g. EMO-Track Off=light text vs On=dark text,
  // or Comp Knee Soft/Normal/Hard inside button while direct <TextWin Type="Label"> renders above).
  const hasStateList = Boolean(controller.stateTextWins && controller.stateTextWins.length > 0);
  const tw = hasStateList
    ? (controller.stateTextWins[Math.min(stateIdx, controller.stateTextWins.length - 1)] ??
      controller.stateTextWins[0])
    : controller.textWin;
  const showHoverOk =
    Boolean(isFocused) || pressed || (Boolean(controller.flags.SetOnHover) && hovered);
  const showInlineText = Boolean(
    tw && !tw.hidden && !hasExternalTextWin(controller, tw) && (!tw.showOnHover || showHoverOk),
  );
  const textContent = showInlineText
    ? resolveDisplayText(controller, bindKey, binding, param, val, tw, hasStateList)
    : '';
  const inlineTextBox: React.CSSProperties = tw?.rect
    ? {
        position: 'absolute',
        left: `${tw.rect.l - controller.rect.l}px`,
        top: `${tw.rect.t - controller.rect.t}px`,
        width: `${tw.rect.w}px`,
        height: `${tw.rect.h}px`,
      }
    : {
        position: 'absolute',
        inset: 0,
        padding: '0 2px',
      };

  const fixedParamEntry = controller.params
    .flatMap((p) => p.registerTypes.map((r) => ({ p, r })))
    .find((x) => x.r.type.toLowerCase() === 'fixedstate' && x.r.state !== undefined);

  const handleClick = (e: React.MouseEvent) => {
    if (disabled || displayOnly) return;
    e.stopPropagation();
    if (isFixedState && fixedParamEntry) {
      const targetParamName = fixedParamEntry.p.name;
      const targetParamDef = paramTable?.byName.get(targetParamName) ?? param;
      const toggleWithOff = controller.classType.toLowerCase().includes('withoff');
      const targetRw = toggleWithOff && isActive ? 0 : fixedState!;
      const nextNorm = targetParamDef
        ? realWorldToNormalized(targetParamDef, targetRw)
        : frameCount > 1
          ? clamp01(targetRw / (frameCount - 1))
          : targetRw > 0
            ? 1
            : 0;
      if (
        binding.setAlgParam &&
        (controller.flags.Automatable !== true ||
          targetParamName.toUpperCase().includes('SELECTED_BAND'))
      ) {
        binding.setAlgParam(targetParamName, targetRw, nextNorm);
      } else {
        binding.setValue(bindKey, nextNorm);
      }
    } else {
      const clickHostOpts = binding.getParamOptions?.(bindKey);
      const clickHostSteps =
        clickHostOpts && clickHostOpts.length > 0
          ? clickHostOpts.length
          : (binding.getStepCount?.(bindKey) ?? 0);
      const clickParamSteps =
        param && param.scaleType.toLowerCase() === 'toggle' && param.max > param.min
          ? Math.round(param.max - param.min) + 1
          : 0;
      const multiSteps =
        clickHostSteps > 1
          ? clickHostSteps
          : clickParamSteps > 1
            ? clickParamSteps
            : bmpBindKey === bindKey
              ? frameCount
              : 2;
      if (multiSteps > 2) {
        const curIdx = Math.max(
          0,
          Math.min(
            multiSteps - 1,
            val > 1 ? Math.round(val) : Math.round(clamp01(val) * (multiSteps - 1)),
          ),
        );
        const nextIdx = (curIdx + 1) % multiSteps;
        binding.setValue(bindKey, nextIdx / (multiSteps - 1));
      } else {
        binding.setValue(bindKey, val >= 0.5 ? 0 : 1);
      }
    }
    binding.onAction?.(bindKey);
  };

  // Only apply dynamic `<ControlColor>` override on controllers that actually declare `<ControlColor>` in XML
  const dynamicBgColor = controller.controlColor ? binding.getControlColor?.(bindKey) : undefined;
  const dynamicTextColor = binding.getControlTextColor?.(bindKey);

  const releasePtt = (pointerId: number) => {
    if (pttPointerRef.current !== pointerId) return;
    pttPointerRef.current = null;
    setPressed(false);
    binding.setValue(bindKey, 0);
  };

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !displayOnly, disabled),
        backgroundColor:
          dynamicBgColor ?? (controller.controlColor ? cssColor(controller.controlColor) : undefined),
        ...(isPttLatch ? { touchAction: 'none', userSelect: 'none' as const } : {}),
      }}
      onContextMenu={isPttLatch ? (e) => e.preventDefault() : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        setHovered(false);
        if (!isPttLatch) setPressed(false);
      }}
      onPointerDown={(e) => {
        if (disabled || displayOnly) return;
        if (isPttLatch) {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          setPressed(true);
          const ctrlActive = e.ctrlKey || e.metaKey || useUiStore.getState().ctrlHeld;
          if (val >= 0.5) {
            pttPointerRef.current = null;
            binding.setValue(bindKey, 0);
          } else if (ctrlActive) {
            pttPointerRef.current = null;
            binding.setValue(bindKey, 1);
          } else {
            pttPointerRef.current = e.pointerId;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {}
            binding.setValue(bindKey, 1);
          }
          return;
        }
        setPressed(true);
      }}
      onPointerUp={(e) => {
        setPressed(false);
        if (isPttLatch) releasePtt(e.pointerId);
      }}
      onPointerCancel={(e) => {
        setPressed(false);
        if (isPttLatch) releasePtt(e.pointerId);
      }}
      onLostPointerCapture={(e) => {
        if (isPttLatch) releasePtt(e.pointerId);
      }}
      onClick={isPttLatch ? (e) => e.stopPropagation() : handleClick}
      onDoubleClick={(e) => {
        if (disabled || displayOnly) return;
        if (controller.classType !== 'CDoubleClickBypassToggle') return;
        const bypassParam = controller.params.find((p) =>
          /state$/i.test(p.name) || /bypass/i.test(p.name),
        );
        if (!bypassParam) return;
        e.stopPropagation();
        const cur = binding.getValue(bypassParam.name);
        binding.setValue(bypassParam.name, cur >= 0.5 ? 0 : 1);
      }}
    >
      {multiParamLayers.length > 0 ? (
        multiParamLayers.map((layer, idx) => (
          <NativeOverflowSpriteImg
            key={idx}
            resId={layer.resId}
            src={layer.src}
            rect={controller.rect}
            resolveSpriteScale={resolveSpriteScale}
          />
        ))
      ) : (
        <NativeOverflowSpriteImg
          resId={baseResId}
          src={baseSrc}
          rect={controller.rect}
          resolveSpriteScale={resolveSpriteScale}
        />
      )}
      {overlaySrc && (
        <NativeOverflowSpriteImg
          resId={overlayResId}
          src={overlaySrc}
          rect={controller.rect}
          resolveSpriteScale={resolveSpriteScale}
        />
      )}
      {showInlineText && (
        <div
          style={{
            ...inlineTextBox,
            ...fontStyleFromTextWin(
              tw,
              tw?.rect?.h ?? controller.rect.h,
              controller.classType.includes('ModSource') ? '#e7e7e7' : '#000000',
            ),
            ...(dynamicTextColor ? { color: dynamicTextColor } : {}),
          }}
        >
          {textContent}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 4. RotationKnob (sequential ResID frames + drag + double-click reset)
// ---------------------------------------------------------------------------

export function parseNumericInputValue(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(/,/g, '');
  if (!s) return null;
  const kMatch = s.match(/^([+-]?\d*\.?\d+)\s*k(?:hz)?$/);
  if (kMatch) {
    const n = Number.parseFloat(kMatch[1]);
    return Number.isFinite(n) ? n * 1000 : null;
  }
  const numMatch = s.match(/^([+-]?\d*\.?\d+)/);
  if (!numMatch) return null;
  const n = Number.parseFloat(numMatch[1]);
  return Number.isFinite(n) ? n : null;
}

const RotationKnobWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  disabled,
  isFocused,
  scale,
}) => {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const dragRef = useRef<{ lastX: number; lastY: number; curVal: number } | null>(null);
  const dragAxis = resolveDragAxis(controller);
  const isMeter =
    controller.classType === 'RotationKnobMeter' ||
    controller.classType === 'RotationKnobDuoMeter' ||
    controller.classType === 'WaterfallMeter' ||
    controller.classType === 'PoolOutputMeter' ||
    controller.classType === 'ClimbingGlowOutputMeter';
  const rawVal = isMeter
    ? (binding.getMeter ? binding.getMeter(bindKey) : binding.getValue(bindKey))
    : binding.getValue(bindKey);
  const val = clamp01(rawVal);
  const displayOnly = isMeter || isDisplayOnlyController(controller);

  let spriteSrc: string | undefined;
  const subSteps =
    controller.subSequenceSteps && controller.subSequenceSteps > 0
      ? controller.subSequenceSteps
      : undefined;
  const totalSteps =
    controller.sequenceSteps && controller.sequenceSteps > 0
      ? controller.sequenceSteps
      : subSteps;
  const effectiveSteps = subSteps ?? totalSteps;
  if (controller.sequenceResId && effectiveSteps && effectiveSteps > 0) {
    const baseNum = Number.parseInt(controller.sequenceResId, 10);
    const stepInSub = Math.round(val * (effectiveSteps - 1));
    const subSeqIdx =
      subSteps && controller.primaryParam
        ? Math.max(0, binding.getParamSubSeq?.(controller.primaryParam) ?? 0)
        : 0;
    const rawFrame = subSteps ? stepInSub + subSeqIdx * subSteps : stepInSub;
    const maxFrame = Math.max(0, (totalSteps ?? effectiveSteps) - 1);
    const frameIdx = Math.max(0, Math.min(maxFrame, rawFrame));
    if (Number.isFinite(baseNum)) {
      spriteSrc =
        resolveSprite(String(baseNum + frameIdx)) ??
        resolveSprite(controller.sequenceResId);
    } else {
      spriteSrc = resolveSprite(controller.sequenceResId);
    }
  } else {
    const fallbackId =
      controller.selectionImages.Idle ??
      controller.classImages[0]?.resId ??
      controller.backgroundImages[0];
    spriteSrc = fallbackId ? resolveSprite(fallbackId) : undefined;
  }

  const disabledKnobSrc =
    disabled && controller.selectionImages.Disabled
      ? resolveSprite(controller.selectionImages.Disabled)
      : undefined;

  const selOverlayId =
    disabled && controller.selectionImages.Disabled
      ? undefined
      : dragging && controller.selectionImages.Active
        ? controller.selectionImages.Active
        : (hovered || isFocused) && !displayOnly && !disabled && controller.selectionImages.Selected
          ? controller.selectionImages.Selected
          : undefined;
  const selOverlaySrc = selOverlayId ? resolveSprite(selOverlayId) : undefined;

  const tw = controller.textWin;
  const showHoverOk =
    Boolean(isFocused) || dragging || editing || (Boolean(controller.flags.SetOnHover) && hovered);
  const showInternalTextWin = Boolean(
    tw?.rect &&
      !hasExternalTextWin(controller) &&
      (!tw.hidden || editing) &&
      (!tw.showOnHover || showHoverOk),
  );
  const isDisabledBlankValue = Boolean(
    disabled &&
      !editing &&
      (!tw?.type || tw.type.toLowerCase() === 'value') &&
      binding.getDisplay(bindKey) === '',
  );
  const textContent =
    showInternalTextWin && !isDisabledBlankValue
      ? resolveDisplayText(controller, bindKey, binding, param, val)
      : '';
  const eraseSrc =
    showInternalTextWin && tw?.eraseBitmap ? resolveSprite(tw.eraseBitmap) : undefined;
  const canEditText = Boolean(
    showInternalTextWin && controller.flags.ReciveTextEntery && !disabled && !displayOnly,
  );

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || displayOnly || editing) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    if (isAltResetActive(e)) {
      e.preventDefault();
      performControlReset(binding, bindKey, param);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragRef.current = { lastX: e.clientX, lastY: e.clientY, curVal: val };
    binding.beginGesture?.([bindKey]);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled || displayOnly) return;
    const dx = (e.clientX - dragRef.current.lastX) / Math.max(0.25, scale);
    const dy = (dragRef.current.lastY - e.clientY) / Math.max(0.25, scale);
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    const delta = projectDragDelta(dragAxis, dx, dy);
    if (delta === 0) return;
    const sensitivity = e.shiftKey ? 450 : 150;
    const next = clamp01(dragRef.current.curVal + delta / sensitivity);
    dragRef.current.curVal = next;
    binding.setValue(bindKey, next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragging(false);
      binding.endGesture?.([bindKey]);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if not captured
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (disabled || displayOnly || editing) return;
    e.stopPropagation();
    performControlReset(binding, bindKey, param);
  };

  const commitDraft = () => {
    const parsed = parseNumericInputValue(draft);
    setEditing(false);
    if (parsed !== null) {
      const nextNorm = realWorldToNormalized(param, parsed);
      binding.setValue(bindKey, nextNorm);
    }
  };

  const angleDeg = -135 + val * 270;

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !displayOnly, disabled),
        ...(disabledKnobSrc ? { opacity: 1 } : {}),
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      {!disabledKnobSrc &&
        controller.sequenceResId &&
        controller.backgroundImages.map((id, i) => {
          const src = resolveSprite(id);
          if (!src) return null;
          const imgRect = controller.imageRects?.[id];
          return (
            <SpriteImg
              key={`bg_${i}_${id}`}
              src={src}
              style={
                imgRect
                  ? {
                      inset: undefined,
                      left: `${imgRect.l}px`,
                      top: `${imgRect.t}px`,
                      width: `${imgRect.w}px`,
                      height: `${imgRect.h}px`,
                    }
                  : undefined
              }
            />
          );
        })}
      {disabledKnobSrc ? (
        <SpriteImg src={disabledKnobSrc} />
      ) : spriteSrc ? (
        <SpriteImg src={spriteSrc} />
      ) : (
        <svg
          width="100%"
          height="100%"
          viewBox="0 0 40 40"
          style={{ display: 'block', pointerEvents: 'none' }}
        >
          <circle cx="20" cy="20" r="17" fill="#23262b" stroke="#535a66" strokeWidth="2" />
          <g transform={`rotate(${angleDeg} 20 20)`}>
            <line x1="20" y1="20" x2="20" y2="6" stroke="#38c9ff" strokeWidth="2.5" strokeLinecap="round" />
          </g>
        </svg>
      )}
      {controller.foregroundImages.map((id, i) => (
        <SpriteImg key={`fg_${i}_${id}`} src={resolveSprite(id)} />
      ))}
      {controller.glossImages.map((id, i) => (
        <SpriteImg key={`gl_${i}_${id}`} src={resolveSprite(id)} />
      ))}
      {selOverlaySrc && <SpriteImg src={selOverlaySrc} />}
      {showInternalTextWin && tw?.rect && !(disabled && textContent === '' && !editing) && (
        <div
          style={{
            position: 'absolute',
            left: `${tw.rect.l - controller.rect.l}px`,
            top: `${tw.rect.t - controller.rect.t}px`,
            width: `${tw.rect.w}px`,
            height: `${tw.rect.h}px`,
            zIndex: 2,
            ...fontStyleFromTextWin(tw, tw.rect.h),
            pointerEvents: canEditText ? 'auto' : 'none',
            cursor: canEditText ? 'text' : 'inherit',
          }}
          onPointerDown={(e) => {
            if (!canEditText) return;
            e.stopPropagation();
          }}
          onClick={(e) => {
            if (!canEditText || editing) return;
            e.stopPropagation();
            setDraft(textContent.replace(/[^0-9.\-+kK]/g, ''));
            setEditing(true);
          }}
        >
          {eraseSrc && <SpriteImg src={eraseSrc} />}
          {editing ? (
            <input
              type="text"
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitDraft}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitDraft();
                else if (e.key === 'Escape') setEditing(false);
              }}
              style={{
                position: 'relative',
                zIndex: 2,
                width: '100%',
                height: '100%',
                border: '1px solid #38c9ff',
                borderRadius: '2px',
                background: '#0d131a',
                color: '#ffffff',
                textAlign: 'center',
                font: 'inherit',
                padding: 0,
                outline: 'none',
                boxSizing: 'border-box',
              }}
            />
          ) : (
            <span style={{ position: 'relative', zIndex: 1 }}>{textContent}</span>
          )}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 5. TextKnob (numeric value drag + optional inline edit on double-click)
// ---------------------------------------------------------------------------

export const TextKnobWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  disabled,
  isFocused,
  scale,
}) => {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const dragRef = useRef<{ lastX: number; lastY: number; curVal: number } | null>(null);
  const val = clamp01(binding.getValue(bindKey));
  const displayOnly = isDisplayOnlyController(controller);
  const display = resolveDisplayText(controller, bindKey, binding, param, val);

  const sel = controller.selectionImages;
  const bgId =
    disabled && sel.Disabled
      ? sel.Disabled
      : dragging && sel.Active
        ? sel.Active
        : (hovered || isFocused) && !displayOnly && !disabled && sel.Selected
          ? sel.Selected
          : sel.Idle ?? controller.backgroundImages[0];
  const bgSrc = bgId ? resolveSprite(bgId) : undefined;

  const dragAxis = resolveDragAxis(controller);
  const tw = controller.textWin;
  const isExternalTw = hasExternalTextWin(controller);
  const eraseSrc =
    !isExternalTw && tw?.eraseBitmap ? resolveSprite(tw.eraseBitmap) : undefined;
  const textBoxStyle: React.CSSProperties =
    !isExternalTw && tw?.rect && tw.rect.w > 0 && tw.rect.h > 0
      ? {
          position: 'absolute',
          left: `${tw.rect.l - controller.rect.l}px`,
          top: `${tw.rect.t - controller.rect.t}px`,
          width: `${tw.rect.w}px`,
          height: `${tw.rect.h}px`,
        }
      : {
          position: 'absolute',
          inset: 0,
          padding: '0 2px',
        };
  const textBoxH = !isExternalTw && tw?.rect && tw.rect.h > 0 ? tw.rect.h : controller.rect.h;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || displayOnly || editing) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    if (isAltResetActive(e)) {
      e.preventDefault();
      performControlReset(binding, bindKey, param);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragRef.current = { lastX: e.clientX, lastY: e.clientY, curVal: val };
    binding.beginGesture?.([bindKey]);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled || displayOnly) return;
    const dx = (e.clientX - dragRef.current.lastX) / Math.max(0.25, scale);
    const dy = (dragRef.current.lastY - e.clientY) / Math.max(0.25, scale);
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    const delta = projectDragDelta(dragAxis, dx, dy);
    if (delta === 0) return;
    const sensitivity = e.shiftKey ? 450 : 140;
    const next = clamp01(dragRef.current.curVal + delta / sensitivity);
    dragRef.current.curVal = next;
    binding.setValue(bindKey, next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragging(false);
      binding.endGesture?.([bindKey]);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (disabled || displayOnly) return;
    e.stopPropagation();
    if (controller.flags.ReciveTextEntery) {
      setDraft(display.replace(/[^0-9.\-+kK]/g, ''));
      setEditing(true);
    } else {
      performControlReset(binding, bindKey, param);
    }
  };

  const commitDraft = () => {
    setEditing(false);
    const parsed = parseNumericInputValue(draft);
    if (parsed !== null) {
      const norm = realWorldToNormalized(param, parsed);
      binding.setValue(bindKey, norm);
    }
    binding.onAction?.(bindKey, { text: draft });
  };

  const fontStyle = fontStyleFromTextWin(tw, textBoxH);

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !displayOnly, disabled),
        cursor: disabled || displayOnly ? 'default' : dragAxis === 'horizontal' ? 'ew-resize' : 'ns-resize',
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      <SpriteImg src={bgSrc} />
      {((Boolean(tw) && !isExternalTw) || editing) &&
        (!tw?.hidden || editing) &&
        (!tw?.showOnHover ||
          Boolean(isFocused) ||
          dragging ||
          editing ||
          (Boolean(controller.flags.SetOnHover) && hovered)) && (
        <div style={textBoxStyle}>
          {eraseSrc && <SpriteImg src={eraseSrc} />}
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitDraft}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitDraft();
                if (e.key === 'Escape') setEditing(false);
              }}
              style={{
                position: 'relative',
                zIndex: 2,
                width: '100%',
                height: '100%',
                boxSizing: 'border-box',
                background: '#11161d',
                border: '1px solid #38c9ff',
                outline: 'none',
                padding: '0 2px',
                fontFamily: fontStyle.fontFamily,
                fontSize: fontStyle.fontSize,
                fontWeight: fontStyle.fontWeight,
                color: '#ffffff',
                textAlign: 'center',
              }}
            />
          ) : (
            <div
              style={{
                position: 'relative',
                zIndex: 1,
                width: '100%',
                height: '100%',
                ...fontStyle,
              }}
            >
              {display}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 6. Slider (vertical & horizontal with Slit track + thumb sprite)
// ---------------------------------------------------------------------------

export const SliderWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  resolveSpriteScale,
  disabled,
  isFocused,
  scale,
  controllersByName,
}) => {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [thumbDims, setThumbDims] = useState<{ w: number; h: number } | null>(null);
  const dragRef = useRef<{
    startPos: number;
    startVal: number;
    direct: boolean;
    rotated90: boolean;
    effScale: number;
  } | null>(null);

  const val = clamp01(binding.getValue(bindKey));
  const area = controller.thumbMovementArea ?? controller.rect;
  const dragAxis = resolveDragAxis(controller);
  const isHorizontal =
    dragAxis === 'horizontal' ||
    (dragAxis !== 'vertical' &&
      (controller.direction === 'horizontal' || (!controller.direction && area.w > area.h * 1.5)));

  const slitBgSrc = controller.slit?.backgroundResIds[0]
    ? resolveSprite(controller.slit.backgroundResIds[0])
    : controller.backgroundImages[0]
      ? resolveSprite(controller.backgroundImages[0])
      : undefined;
  const slitFgSrc = controller.slit?.foregroundResIds[0]
    ? resolveSprite(controller.slit.foregroundResIds[0])
    : undefined;

  const sel = controller.selectionImages;
  const thumbId =
    dragging && sel.Active
      ? sel.Active
      : (hovered || isFocused) && !disabled && sel.Selected
        ? sel.Selected
        : sel.Idle ?? sel.Selected ?? sel.Automated;
  const thumbSrc = thumbId ? resolveSprite(thumbId) : undefined;
  const thumbSpriteScale = thumbId && resolveSpriteScale ? resolveSpriteScale(thumbId) : 1;

  const areaOffsetX = area.l - controller.rect.l;
  const areaOffsetY = area.t - controller.rect.t;
  const trackW = Math.max(1, area.w);
  const trackH = Math.max(1, area.h);
  const effectiveThumbDims = getSpriteDimsByUrl(thumbSrc) ?? thumbDims;
  const logicalThumbW = effectiveThumbDims ? effectiveThumbDims.w / thumbSpriteScale : undefined;
  const logicalThumbH = effectiveThumbDims ? effectiveThumbDims.h / thumbSpriteScale : undefined;
  const thumbW = logicalThumbW ? Math.min(logicalThumbW, trackW) : isHorizontal ? Math.min(28, trackW * 0.25) : trackW;
  const thumbH = logicalThumbH ? Math.min(logicalThumbH, trackH) : isHorizontal ? trackH : Math.min(48, trackH * 0.25);

  const travel = isHorizontal ? Math.max(1, trackW - thumbW) : Math.max(1, trackH - thumbH);
  // Align the thumb along the travel axis within ThumbMovementArea, while keeping the
  // cross-axis centered on ControlRect (ThumbMovementArea's cross-axis often includes
  // drop-shadow padding such as Sub Align X-Over h=35 vs ControlRect h=28).
  const thumbLeft = isHorizontal
    ? areaOffsetX + val * travel
    : Math.round((controller.rect.w - thumbW) / 2);
  const thumbTop = isHorizontal
    ? Math.round((controller.rect.h - thumbH) / 2)
    : areaOffsetY + (1 - val) * travel;

  const tw = controller.textWin;
  const showHoverOk =
    Boolean(isFocused) || dragging || (Boolean(controller.flags.SetOnHover) && hovered);
  const followKnobText = Boolean(
    controller.flags.SliderTextFollowKnob && tw && !tw.hidden && (!tw.showOnHover || showHoverOk),
  );
  const internalStaticText = Boolean(
    tw &&
      !tw.hidden &&
      !followKnobText &&
      tw.rect &&
      !hasExternalTextWin(controller) &&
      (!tw.showOnHover || showHoverOk),
  );
  const sliderText =
    followKnobText || internalStaticText
      ? resolveDisplayText(controller, bindKey, binding, param, val)
      : '';

  const updateFromClientPos = (el: HTMLDivElement, clientX: number, clientY: number) => {
    const box = el.getBoundingClientRect();
    if (isHorizontal) {
      const localX = (clientX - box.left) / Math.max(0.1, scale) - areaOffsetX;
      const next = clamp01((localX - thumbW / 2) / travel);
      binding.setValue(bindKey, next);
    } else {
      const localY = (clientY - box.top) / Math.max(0.1, scale) - areaOffsetY;
      const next = clamp01(1 - (localY - thumbH / 2) / travel);
      binding.setValue(bindKey, next);
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    if (isAltResetActive(e)) {
      e.preventDefault();
      performControlReset(binding, bindKey, param);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    const direct = Boolean(controller.flags.SliderMouseTrackKnob);
    const box = e.currentTarget.getBoundingClientRect();
    const rotated90 = isHorizontal ? box.height > box.width * 1.4 : box.width > box.height * 1.4;
    const screenSpan = isHorizontal
      ? rotated90
        ? box.height
        : box.width
      : rotated90
        ? box.width
        : box.height;
    const logicalSpan = isHorizontal ? Math.max(1, controller.rect.w) : Math.max(1, controller.rect.h);
    const effScale = screenSpan > 4 ? screenSpan / logicalSpan : Math.max(0.25, scale);
    dragRef.current = {
      startPos: isHorizontal
        ? rotated90
          ? e.clientY
          : e.clientX
        : rotated90
          ? e.clientX
          : e.clientY,
      startVal: val,
      direct,
      rotated90,
      effScale,
    };
    binding.beginGesture?.([bindKey]);
    if (direct) {
      updateFromClientPos(e.currentTarget, e.clientX, e.clientY);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled) return;
    if (dragRef.current.direct) {
      updateFromClientPos(e.currentTarget, e.clientX, e.clientY);
      return;
    }
    const { startPos, startVal, rotated90, effScale } = dragRef.current;
    const delta = isHorizontal
      ? ((rotated90 ? e.clientY : e.clientX) - startPos) / Math.max(0.2, effScale)
      : rotated90
        ? (e.clientX - startPos) / Math.max(0.2, effScale)
        : (startPos - e.clientY) / Math.max(0.2, effScale);
    const denom = Math.max(40, travel * (e.shiftKey ? 3 : 1));
    binding.setValue(bindKey, clamp01(startVal + delta / denom));
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragging(false);
      binding.endGesture?.([bindKey]);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (disabled) return;
    e.stopPropagation();
    performControlReset(binding, bindKey, param);
  };

  const fgClip = isHorizontal
    ? `inset(0 ${((1 - val) * 100).toFixed(2)}% 0 0)`
    : `inset(${((1 - val) * 100).toFixed(2)}% 0 0 0)`;

  const trimBottomShadowHit = !isHorizontal && !slitBgSrc && thumbH >= 48 && controller.rect.h > 200;

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !trimBottomShadowHit, disabled),
      }}
      onPointerEnter={trimBottomShadowHit ? undefined : () => setHovered(true)}
      onPointerLeave={trimBottomShadowHit ? undefined : () => setHovered(false)}
      onPointerDown={trimBottomShadowHit ? undefined : onPointerDown}
      onPointerMove={trimBottomShadowHit ? undefined : onPointerMove}
      onPointerUp={trimBottomShadowHit ? undefined : onPointerUp}
      onPointerCancel={trimBottomShadowHit ? undefined : onPointerUp}
      onDoubleClick={trimBottomShadowHit ? undefined : onDoubleClick}
    >
      {trimBottomShadowHit && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            right: 0,
            bottom: '16px',
            pointerEvents: disabled ? 'none' : 'auto',
            cursor: disabled ? 'default' : 'ns-resize',
            touchAction: 'none',
          }}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={onDoubleClick}
        />
      )}
      {slitBgSrc && <SpriteImg src={slitBgSrc} style={{ objectFit: 'contain' }} />}
      {slitFgSrc && (
        <SpriteImg src={slitFgSrc} style={{ objectFit: 'contain', clipPath: fgClip }} />
      )}
      {thumbSrc ? (
        <img
          src={thumbSrc}
          alt=""
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              rememberSpriteDims(thumbSrc, img.naturalWidth, img.naturalHeight);
              if (!effectiveThumbDims || effectiveThumbDims.w !== img.naturalWidth || effectiveThumbDims.h !== img.naturalHeight) {
                setThumbDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }
          }}
          style={{
            position: 'absolute',
            left: `${thumbLeft}px`,
            top: `${thumbTop}px`,
            width: `${thumbW}px`,
            height: `${thumbH}px`,
            pointerEvents: 'none',
            userSelect: 'none',
          }}
        />
      ) : (
        <div
          style={{
            position: 'absolute',
            left: `${thumbLeft}px`,
            top: `${thumbTop}px`,
            width: `${thumbW}px`,
            height: `${thumbH}px`,
            borderRadius: '3px',
            background: '#c9d1dc',
            border: '1px solid #1b1f26',
            boxSizing: 'border-box',
            pointerEvents: 'none',
          }}
        />
      )}
      {followKnobText && (() => {
        const rel = controller.textWindowRelativeToThumb;
        const boxLeft = rel ? thumbLeft + rel.l : thumbLeft;
        const boxTop = rel ? thumbTop + rel.t : thumbTop;
        const boxW = rel ? rel.w : thumbW;
        const boxH = rel ? rel.h : thumbH;
        return (
          <div
            style={{
              position: 'absolute',
              left: `${boxLeft}px`,
              top: `${boxTop}px`,
              width: `${boxW}px`,
              height: `${boxH}px`,
              zIndex: 2,
              ...fontStyleFromTextWin(tw, boxH),
            }}
          >
            {sliderText}
          </div>
        );
      })()}
      {controller.toggleRect && (() => {
        const tr = controller.toggleRect;
        const depName = controller.dependents?.[0];
        const depCtrl = depName ? controllersByName?.get(depName) : undefined;
        const depKey = depCtrl?.primaryParam || depCtrl?.name;
        if (!depCtrl || !depKey) return null;
        const depVal = binding.getValue(depKey);
        const depOn = depVal >= 0.5;
        const depFrames = depCtrl.bitmapFrames;
        const depFrame =
          depFrames.length > 1
            ? depFrames[depOn ? Math.min(1, depFrames.length - 1) : 0]
            : depFrames[0];
        const depResId =
          depFrame?.kind === 'image'
            ? depFrame.resId
            : depFrame?.kind === 'animation'
              ? depFrame.animation.frames[0]
              : depOn
                ? depCtrl.selectionImages.Active
                : depCtrl.selectionImages.Idle;
        const depSrc = depResId ? resolveSprite(depResId) : undefined;
        return (
          <div
            style={{
              position: 'absolute',
              left: `${thumbLeft + tr.l}px`,
              top: `${thumbTop + tr.t}px`,
              width: `${tr.w}px`,
              height: `${tr.h}px`,
              zIndex: 3,
              cursor: disabled ? 'default' : 'pointer',
              pointerEvents: disabled ? 'none' : 'auto',
            }}
            onPointerDown={(e) => {
              e.stopPropagation();
            }}
            onClick={(e) => {
              if (disabled) return;
              e.stopPropagation();
              binding.setValue(depKey, depOn ? 0 : 1);
            }}
          >
            {depSrc && <SpriteImg src={depSrc} style={{ objectFit: 'contain' }} />}
          </div>
        );
      })()}
      {internalStaticText && tw?.rect && (
        <div
          style={{
            position: 'absolute',
            left: `${tw.rect.l - controller.rect.l}px`,
            top: `${tw.rect.t - controller.rect.t}px`,
            width: `${tw.rect.w}px`,
            height: `${tw.rect.h}px`,
            zIndex: 2,
            ...fontStyleFromTextWin(tw, tw.rect.h),
          }}
        >
          {sliderText}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 7. RadioButton (DivisionList rects & sprites)
// ---------------------------------------------------------------------------

export const RadioButtonWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  binding,
  resolveSprite,
  disabled,
}) => {
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const divisions = controller.divisions ?? [];
  const radioGrid = controller.radioGrid;
  const rawVal = binding.getValue(bindKey);
  const isRawIndex = rawVal > 1;
  const sel = controller.selectionImages;

  // Mode B: Uniform grid divisions (<NumHorizDivisions> x <NumVertDivisions>) with BackGround + ForeGround clip
  if (divisions.length === 0 && radioGrid) {
    const total = radioGrid.cols * radioGrid.rows;
    const activeIdx = Math.max(
      0,
      Math.min(
        total - 1,
        isRawIndex ? Math.round(rawVal) : Math.round(clamp01(rawVal) * Math.max(0, total - 1)),
      ),
    );
    const activeCol = activeIdx % radioGrid.cols;
    const activeRow = Math.floor(activeIdx / radioGrid.cols);

    const bgSrc = controller.backgroundImages[0]
      ? resolveSprite(controller.backgroundImages[0])
      : sel.Idle
        ? resolveSprite(sel.Idle)
        : undefined;
    const fgSrc = controller.foregroundImages[0]
      ? resolveSprite(controller.foregroundImages[0])
      : undefined;

    const topPct = (activeRow / radioGrid.rows) * 100;
    const bottomPct = ((radioGrid.rows - activeRow - 1) / radioGrid.rows) * 100;
    const leftPct = (activeCol / radioGrid.cols) * 100;
    const rightPct = ((radioGrid.cols - activeCol - 1) / radioGrid.cols) * 100;
    const activeClip = `inset(${topPct.toFixed(2)}% ${rightPct.toFixed(2)}% ${bottomPct.toFixed(2)}% ${leftPct.toFixed(2)}%)`;

    const overlayResId =
      disabled && sel.Disabled
        ? sel.Disabled
        : pressed && sel.Active
          ? sel.Active
          : hovered && sel.Selected
            ? sel.Selected
            : undefined;
    const overlaySrc = overlayResId ? resolveSprite(overlayResId) : undefined;

    const cellW = controller.rect.w / radioGrid.cols;
    const cellH = controller.rect.h / radioGrid.rows;

    return (
      <div
        style={baseControlStyle(controller.rect, controller.zIndex, true, disabled)}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => {
          setHovered(false);
          setPressed(false);
        }}
        onPointerDown={() => {
          if (!disabled) setPressed(true);
        }}
        onPointerUp={() => setPressed(false)}
      >
        <SpriteImg src={bgSrc} />
        {fgSrc && <SpriteImg src={fgSrc} style={{ clipPath: activeClip }} />}
        {overlaySrc && <SpriteImg src={overlaySrc} />}
        {Array.from({ length: total }, (_, idx) => {
          const c = idx % radioGrid.cols;
          const r = Math.floor(idx / radioGrid.cols);
          const isActive = idx === activeIdx;
          return (
            <div
              key={idx}
              onClick={(e) => {
                if (disabled) return;
                e.stopPropagation();
                const next = total > 1 ? idx / (total - 1) : 0;
                binding.setValue(bindKey, next);
                binding.onAction?.(bindKey, { index: idx });
              }}
              style={{
                position: 'absolute',
                left: `${c * cellW}px`,
                top: `${r * cellH}px`,
                width: `${cellW}px`,
                height: `${cellH}px`,
                cursor: disabled ? 'default' : 'pointer',
                outline: isActive && !fgSrc ? '1px solid #38c9ff' : undefined,
              }}
            />
          );
        })}
      </div>
    );
  }

  // Mode A: Explicit <DivisionList> where each <Division><Image> is a full ControlRect state sprite
  // and <Division><Rect> defines the hit-test zone inside ControlRect.
  const activePos = isRawIndex
    ? Math.round(rawVal)
    : Math.round(clamp01(rawVal) * Math.max(0, divisions.length - 1));

  const activeDivIndex = divisions.findIndex((div, i) => {
    const divNum = Number.parseInt(div.id, 10);
    const matchVal = Number.isFinite(divNum) ? divNum : i;
    return isRawIndex ? activePos === matchVal : activePos === i;
  });
  const activeDiv = activeDivIndex >= 0 ? divisions[activeDivIndex] : divisions[0];
  const stateResId =
    activeDiv?.resId ??
    (disabled && sel.Disabled ? sel.Disabled : sel.Idle ?? controller.backgroundImages[0]);
  const stateSrc = stateResId ? resolveSprite(stateResId) : undefined;

  const overlayResId =
    disabled && sel.Disabled
      ? sel.Disabled
      : pressed && sel.Active
        ? sel.Active
        : hovered && sel.Selected
          ? sel.Selected
          : undefined;
  const overlaySrc = overlayResId ? resolveSprite(overlayResId) : undefined;

  return (
    <div
      style={baseControlStyle(controller.rect, controller.zIndex, true, disabled)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        setHovered(false);
        setPressed(false);
      }}
      onPointerDown={() => {
        if (!disabled) setPressed(true);
      }}
      onPointerUp={() => setPressed(false)}
    >
      <SpriteImg src={stateSrc} />
      {overlaySrc && <SpriteImg src={overlaySrc} />}
      {divisions.map((div, i) => {
        const isActive = i === activeDivIndex;
        return (
          <div
            key={div.id || i}
            onClick={(e) => {
              if (disabled) return;
              e.stopPropagation();
              const next =
                divisions.length > 1 ? i / (divisions.length - 1) : 0;
              binding.setValue(bindKey, next);
              binding.onAction?.(bindKey, { divisionId: div.id, index: i });
            }}
            style={{
              position: 'absolute',
              left: `${div.rect.l}px`,
              top: `${div.rect.t}px`,
              width: `${div.rect.w}px`,
              height: `${div.rect.h}px`,
              cursor: disabled ? 'default' : 'pointer',
              outline: isActive && !stateSrc ? '1px solid #38c9ff' : undefined,
            }}
          />
        );
      })}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 8. DynamicPopup & Popup (Radix LV1 V17 flat dropdown with auto cascading submenus)
// ---------------------------------------------------------------------------

interface PopupOptionEntry {
  idx: number;
  label: string;
  leafLabel: string;
  imgId?: string;
}

interface PopupOptionGroup {
  prefix: string | null;
  entries: PopupOptionEntry[];
}

function buildPopupOptionGroups(
  items: string[],
  menuItemImages?: ReadonlyArray<string | undefined>,
): PopupOptionGroup[] | null {
  if (items.length <= 16) return null;

  // Detect common hierarchical separator (` / `, `/`, `: `, ` - `) used by SoundGrid I/O & bank menus.
  const separators = [' / ', '/', ': ', ' - '];
  let bestSep: string | null = null;
  let bestGroupCount = 0;
  for (const sep of separators) {
    const groups = new Set<string>();
    let matched = 0;
    for (const label of items) {
      const pos = label.indexOf(sep);
      if (pos > 0 && pos + sep.length < label.length) {
        groups.add(label.slice(0, pos).trim());
        matched++;
      }
    }
    if (matched >= Math.ceil(items.length * 0.5) && groups.size >= 2 && groups.size < items.length) {
      if (groups.size > bestGroupCount) {
        bestGroupCount = groups.size;
        bestSep = sep;
      }
    }
  }
  if (!bestSep) return null;

  const order: Array<string | null> = [];
  const byPrefix = new Map<string | null, PopupOptionEntry[]>();
  for (let idx = 0; idx < items.length; idx++) {
    const label = items[idx];
    const pos = label.indexOf(bestSep);
    const prefix = pos > 0 && pos + bestSep.length < label.length ? label.slice(0, pos).trim() : null;
    const leafLabel = prefix ? label.slice(pos + bestSep.length).trim() : label;
    let list = byPrefix.get(prefix);
    if (!list) {
      list = [];
      byPrefix.set(prefix, list);
      order.push(prefix);
    }
    list.push({ idx, label, leafLabel, imgId: menuItemImages?.[idx] });
  }
  return order.map((prefix) => ({
    prefix,
    entries: byPrefix.get(prefix)!,
  }));
}

export const PopupWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  disabled,
  isFocused,
}) => {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const val = binding.getValue(bindKey);

  const hostOptions = binding.getParamOptions?.(bindKey);
  const staticItems =
    binding.getMenuItems?.(bindKey) ??
    controller.menuItems ??
    (param && Object.keys(param.discreteLabels).length > 0
      ? Object.values(param.discreteLabels)
      : []);

  // Prefer authoritative LV1 `TranslateController` options for DynamicPopup (no static XML items);
  // keep static XML menu items when defined (preserves custom icons / labels like MaxxBass Filter).
  const items: string[] =
    staticItems.length > 0
      ? staticItems
      : hostOptions && hostOptions.length > 0
        ? hostOptions.map((o) => o.label)
        : [];

  const activeIdx =
    items.length > 1
      ? Math.max(
          0,
          Math.min(
            items.length - 1,
            val > 1 ? Math.round(val) : Math.round(clamp01(val) * (items.length - 1)),
          ),
        )
      : 0;

  const tw = controller.textWin;
  // Only render inline text on Popup when GUIXML explicitly declares a TextWin.
  // Icon-only Popups/DynamicPopups (e.g. MaxxBass Highpass Popup, GTRAmp arrow buttons)
  // rely on Released/Pushed or Selection sprites and never stamp text onto their surface.
  const showInlineText = Boolean(
    tw &&
      !tw.hidden &&
      !hasExternalTextWin(controller) &&
      (!tw.showOnHover || Boolean(isFocused) || open || (Boolean(controller.flags.SetOnHover) && hovered)),
  );
  const display = showInlineText ? resolveDisplayText(controller, bindKey, binding, param, val) : '';

  const pushedClassImg = controller.classImages.find((i) => i.type === 'Pushed')?.resId;
  const releasedClassImg = controller.classImages.find((i) => i.type === 'Released')?.resId;
  const classStateImg =
    pushedClassImg || releasedClassImg
      ? open
        ? (pushedClassImg ?? releasedClassImg)
        : (releasedClassImg ?? pushedClassImg)
      : undefined;

  const sel = controller.selectionImages;
  const firstBmpFrame =
    controller.bitmapFrames.length > 0
      ? (controller.bitmapFrames[Math.min(activeIdx, controller.bitmapFrames.length - 1)] ??
        controller.bitmapFrames[0])
      : undefined;
  const bmpFrameId =
    firstBmpFrame?.kind === 'image'
      ? firstBmpFrame.resId
      : firstBmpFrame?.kind === 'animation'
        ? firstBmpFrame.animation.frames[0]
        : undefined;
  const bgId =
    classStateImg ??
    (disabled && sel.Disabled
      ? sel.Disabled
      : open && sel.Active
        ? sel.Active
        : hovered && !disabled && sel.Selected
          ? sel.Selected
          : sel.Idle ?? bmpFrameId ?? controller.backgroundImages[0]);
  const bgSrc = bgId ? resolveSprite(bgId) : undefined;
  const eraseSrc = showInlineText && tw?.eraseBitmap ? resolveSprite(tw.eraseBitmap) : undefined;
  const overlaySrc =
    (classStateImg || bmpFrameId) && hovered && !disabled && sel.Selected
      ? resolveSprite(sel.Selected)
      : undefined;

  const textBoxStyle: React.CSSProperties =
    tw?.rect && tw.rect.w > 0 && tw.rect.h > 0
      ? {
          position: 'absolute',
          left: `${tw.rect.l - controller.rect.l}px`,
          top: `${tw.rect.t - controller.rect.t}px`,
          width: `${tw.rect.w}px`,
          height: `${tw.rect.h}px`,
        }
      : {
          position: 'absolute',
          inset: 0,
          padding: '0 4px',
        };

  const selectIndex = (idx: number, label: string) => {
    setOpen(false);
    const next = items.length > 1 ? idx / (items.length - 1) : 0;
    binding.setValue(bindKey, next);
    binding.onAction?.(bindKey, { index: idx, label });
  };

  const groups = buildPopupOptionGroups(items, controller.menuItemImages);

  const triggerBody = (
    <div
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onClick={(e) => {
        if (disabled) return;
        e.stopPropagation();
        if (items.length === 0) {
          binding.onAction?.(bindKey, { openPopup: true });
        }
      }}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
      }}
    >
      <SpriteImg src={bgSrc ?? eraseSrc} />
      {overlaySrc && <SpriteImg src={overlaySrc} />}
      {showInlineText && (
        <div
          style={{
            ...textBoxStyle,
            ...fontStyleFromTextWin(
              tw,
              tw?.rect?.h ?? controller.rect.h,
              controller.classType.includes('ModSource') ? '#e7e7e7' : '#000000',
            ),
          }}
        >
          {bgSrc && eraseSrc && <SpriteImg src={eraseSrc} />}
          <span style={{ position: 'relative', zIndex: 1 }}>{display}</span>
        </div>
      )}
    </div>
  );

  if (items.length === 0 || disabled) {
    return (
      <div style={baseControlStyle(controller.rect, controller.zIndex, !disabled, disabled)}>
        {triggerBody}
      </div>
    );
  }

  return (
    <div
      style={baseControlStyle(
        controller.rect,
        open ? controller.zIndex + 5000 : controller.zIndex,
        true,
        disabled,
      )}
    >
      <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
        <DropdownMenu.Trigger asChild>{triggerBody}</DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="lv1-menu-content"
            sideOffset={3}
            align="start"
            collisionPadding={8}
            onClick={(e) => e.stopPropagation()}
            style={{
              minWidth: `${Math.max(controller.rect.w, 150)}px`,
              maxHeight: '320px',
              overflowY: 'auto',
              zIndex: 10050,
            }}
          >
            {groups
              ? groups.map((grp, gIdx) => {
                  if (grp.prefix === null || grp.entries.length === 1) {
                    return grp.entries.map((entry) => {
                      const itemImgSrc = entry.imgId ? resolveSprite(entry.imgId) : undefined;
                      const isSelected = entry.idx === activeIdx;
                      return (
                        <DropdownMenu.Item
                          key={`${entry.label}_${entry.idx}`}
                          className={`lv1-menu-item lv1-popup-opt${isSelected ? ' is-current' : ''}`}
                          onSelect={() => selectIndex(entry.idx, entry.label)}
                        >
                          {itemImgSrc && (
                            <img
                              src={itemImgSrc}
                              alt=""
                              draggable={false}
                              style={{ height: '14px', width: 'auto', flexShrink: 0, pointerEvents: 'none' }}
                            />
                          )}
                          <span className="lv1-menu-item-label">{entry.label}</span>
                        </DropdownMenu.Item>
                      );
                    });
                  }
                  const hasActiveChild = grp.entries.some((e) => e.idx === activeIdx);
                  return (
                    <DropdownMenu.Sub key={`grp_${grp.prefix}_${gIdx}`}>
                      <DropdownMenu.SubTrigger
                        className={`lv1-menu-item lv1-menu-subtrigger${hasActiveChild ? ' is-current' : ''}`}
                      >
                        <span className="lv1-menu-item-label">{grp.prefix}</span>
                        <span className="lv1-menu-arrow">▸</span>
                      </DropdownMenu.SubTrigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.SubContent
                          className="lv1-menu-content"
                          sideOffset={2}
                          collisionPadding={8}
                          style={{ maxHeight: '320px', overflowY: 'auto', zIndex: 10060 }}
                        >
                          {grp.entries.map((entry) => {
                            const itemImgSrc = entry.imgId ? resolveSprite(entry.imgId) : undefined;
                            const isSelected = entry.idx === activeIdx;
                            return (
                              <DropdownMenu.Item
                                key={`${entry.label}_${entry.idx}`}
                                className={`lv1-menu-item lv1-popup-opt${isSelected ? ' is-current' : ''}`}
                                onSelect={() => selectIndex(entry.idx, entry.label)}
                              >
                                {itemImgSrc && (
                                  <img
                                    src={itemImgSrc}
                                    alt=""
                                    draggable={false}
                                    style={{ height: '14px', width: 'auto', flexShrink: 0, pointerEvents: 'none' }}
                                  />
                                )}
                                <span className="lv1-menu-item-label">{entry.leafLabel}</span>
                              </DropdownMenu.Item>
                            );
                          })}
                        </DropdownMenu.SubContent>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Sub>
                  );
                })
              : items.map((item, idx) => {
                  const itemImgId = controller.menuItemImages?.[idx];
                  const itemImgSrc = itemImgId ? resolveSprite(itemImgId) : undefined;
                  const isSelected = idx === activeIdx;
                  return (
                    <DropdownMenu.Item
                      key={`${item}_${idx}`}
                      className={`lv1-menu-item lv1-popup-opt${isSelected ? ' is-current' : ''}`}
                      onSelect={() => selectIndex(idx, item)}
                    >
                      {itemImgSrc && (
                        <img
                          src={itemImgSrc}
                          alt=""
                          draggable={false}
                          style={{ height: '14px', width: 'auto', flexShrink: 0, pointerEvents: 'none' }}
                        />
                      )}
                      <span className="lv1-menu-item-label">{item}</span>
                    </DropdownMenu.Item>
                  );
                })}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 9. VU & PolygonVU
// ---------------------------------------------------------------------------

export const VuWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  disabled,
}) => {
  const fillRef = useRef<HTMLDivElement | null>(null);
  const fgImgRef = useRef<HTMLImageElement | null>(null);
  const level = clamp01(
    binding.getMeter ? binding.getMeter(bindKey) : binding.getValue(bindKey),
  );
  const isHorizontal =
    controller.direction === 'horizontal' ||
    (!controller.direction && controller.rect.w > controller.rect.h * 1.5);
  const isGainReduction =
    param?.extensionClass?.toLowerCase() === 'attenuationmeter' ||
    param?.meterOrientation?.toLowerCase() === 'topright' ||
    /attn|atten|gr|reduction|duck/i.test(controller.name) ||
    /attn|atten|gr|reduction/i.test(controller.primaryParam || '');
  const isPolygon = controller.primitive === 'PolygonVU' || Boolean(controller.polygonVu);

  const bgSrc = !isPolygon && controller.backgroundImages[0]
    ? resolveSprite(controller.backgroundImages[0])
    : undefined;
  const fgSrc = !isPolygon && controller.foregroundImages[0]
    ? resolveSprite(controller.foregroundImages[0])
    : undefined;
  const isAttenMask = isGainReduction && Boolean(bgSrc && fgSrc);

  useEffect(() => {
    if (!binding.subscribeMeter) return;
    const applyLevel = (rawNorm: number) => {
      const lv = clamp01(rawNorm);
      const pct = `${(lv * 100).toFixed(2)}%`;
      if (isPolygon) {
        const el = fillRef.current;
        if (!el) return;
        if (isHorizontal) el.style.width = pct;
        else el.style.height = pct;
      } else {
        const clip = isHorizontal
          ? `inset(0 ${((1 - lv) * 100).toFixed(2)}% 0 0)`
          : isAttenMask
            ? `inset(${pct} 0 0 0)`
            : isGainReduction
              ? `inset(0 0 ${((1 - lv) * 100).toFixed(2)}% 0)`
              : `inset(${((1 - lv) * 100).toFixed(2)}% 0 0 0)`;
        if (fgImgRef.current) fgImgRef.current.style.clipPath = clip;
        if (fillRef.current) fillRef.current.style.clipPath = clip;
      }
    };
    return binding.subscribeMeter(bindKey, (norm) => applyLevel(norm));
  }, [binding.subscribeMeter, bindKey, isPolygon, isHorizontal, isGainReduction, isAttenMask]);

  if (isPolygon) {
    const pv = controller.polygonVu;
    const bg = cssColor(pv?.backgroundColor, '#161a20');
    const c1 = cssColor(pv?.meterColors[0], '#2ed573');
    const c2 = cssColor(pv?.meterColors[1], '#ffa502');
    const c3 = cssColor(pv?.meterColors[2], '#ff4757');
    const fillGradient = isHorizontal
      ? `linear-gradient(to right, ${c1} 0%, ${c1} 70%, ${c2} 88%, ${c3} 100%)`
      : isGainReduction
        ? `linear-gradient(to bottom, ${c1} 0%, ${c1} 100%)`
        : `linear-gradient(to top, ${c1} 0%, ${c1} 70%, ${c2} 88%, ${c3} 100%)`;

    const fillStyle: React.CSSProperties = isHorizontal
      ? {
          position: 'absolute',
          left: 0,
          top: 0,
          bottom: 0,
          width: `${(level * 100).toFixed(2)}%`,
          background: fillGradient,
        }
      : isGainReduction
        ? {
            position: 'absolute',
            left: 0,
            right: 0,
            top: 0,
            height: `${(level * 100).toFixed(2)}%`,
            background: fillGradient,
          }
        : {
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: `${(level * 100).toFixed(2)}%`,
            background: fillGradient,
          };

    return (
      <div
        style={{
          ...baseControlStyle(controller.rect, controller.zIndex, false, disabled),
          background: bg,
          overflow: 'hidden',
        }}
      >
        <div ref={fillRef} style={fillStyle} />
      </div>
    );
  }

  // Sprite-based VU:
  // For Waves top-down AttenuationMeter with both BackGround (lit bar) & ForeGround (dark cover),
  // ForeGround masks the unattenuated bottom portion and recedes from the top as level increases.
  const clipPath = isHorizontal
    ? `inset(0 ${((1 - level) * 100).toFixed(2)}% 0 0)`
    : isAttenMask
      ? `inset(${(level * 100).toFixed(2)}% 0 0 0)`
      : isGainReduction
        ? `inset(0 0 ${((1 - level) * 100).toFixed(2)}% 0)`
        : `inset(${((1 - level) * 100).toFixed(2)}% 0 0 0)`;

  return (
    <div style={baseControlStyle(controller.rect, controller.zIndex, false, disabled)}>
      {bgSrc ? (
        <SpriteImg src={bgSrc} />
      ) : (
        <div style={{ position: 'absolute', inset: 0, background: '#161a20' }} />
      )}
      {fgSrc ? (
        <img
          ref={fgImgRef}
          src={fgSrc}
          alt=""
          draggable={false}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'fill',
            pointerEvents: 'none',
            userSelect: 'none',
            clipPath,
          }}
        />
      ) : (
        <div
          ref={fillRef}
          style={{
            position: 'absolute',
            inset: 0,
            background: 'linear-gradient(to top, #2ed573 0%, #ffa502 82%, #ff4757 100%)',
            clipPath,
          }}
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 10. IncDec (step increment / decrement button)
// ---------------------------------------------------------------------------

export const IncDecWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  resolveSpriteScale,
  disabled,
}) => {
  const [pressed, setPressed] = useState(false);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const releasedImg =
    controller.classImages.find((i) => i.type === 'Released')?.resId ??
    controller.selectionImages.Idle;
  const pushedImg =
    controller.classImages.find((i) => i.type === 'Pushed')?.resId ??
    controller.selectionImages.Active ??
    releasedImg;

  const activeResId = pressed ? pushedImg : releasedImg;
  const src = activeResId ? resolveSprite(activeResId) : undefined;
  const spriteScale = activeResId && resolveSpriteScale ? resolveSpriteScale(activeResId) : 1;
  const effectiveImgDims = getSpriteDimsByUrl(src) ?? imgDims;
  const logicalW = effectiveImgDims ? effectiveImgDims.w / spriteScale : undefined;
  const logicalH = effectiveImgDims ? effectiveImgDims.h / spriteScale : undefined;
  const useNaturalSize =
    logicalW !== undefined &&
    logicalH !== undefined &&
    logicalW > 0 &&
    logicalH > 0 &&
    logicalW <= controller.rect.w * 1.4 &&
    logicalH <= controller.rect.h * 1.4;

  const handleStep = (e: React.MouseEvent) => {
    if (disabled) return;
    e.stopPropagation();
    const cur = clamp01(binding.getValue(bindKey));
    const constant = controller.incDecConstant ?? 0.05;
    let nextNorm: number;
    if (param && param.max > param.min) {
      const curRw = normalizedToRealWorld(param, cur);
      const stepRw = controller.hasExplicitIncDecConstant
        ? constant
        : Math.sign(constant || 1) *
          (param.scaleType.toLowerCase() === 'toggle'
            ? 1
            : param.resolution > 0
              ? param.resolution
              : (param.max - param.min) / 100);
      nextNorm = realWorldToNormalized(param, curRw + stepRw);
      if (Math.abs(nextNorm - cur) < 1e-6 && stepRw !== 0) {
        nextNorm = clamp01(cur + Math.sign(stepRw) * 0.01);
      }
    } else {
      const delta = Math.abs(constant) >= 1 ? Math.sign(constant) * 0.05 : constant;
      nextNorm = clamp01(cur + delta);
    }
    binding.setValue(bindKey, nextNorm);
    binding.onAction?.(bindKey, { step: constant });
  };

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, true, disabled),
        overflow: useNaturalSize ? 'visible' : undefined,
      }}
      onPointerDown={() => {
        if (!disabled) setPressed(true);
      }}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onClick={handleStep}
    >
      {src && (
        <img
          src={src}
          alt=""
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              rememberSpriteDims(src, img.naturalWidth, img.naturalHeight);
              if (!effectiveImgDims || effectiveImgDims.w !== img.naturalWidth || effectiveImgDims.h !== img.naturalHeight) {
                setImgDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }
          }}
          style={
            useNaturalSize
              ? {
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  width: `${logicalW}px`,
                  height: `${logicalH}px`,
                  pointerEvents: 'none',
                  userSelect: 'none',
                }
              : {
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                  pointerEvents: 'none',
                  userSelect: 'none',
                }
          }
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 11. Arc, ArcMarker, and Marker
// ---------------------------------------------------------------------------

function describeArcPath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number,
): string {
  const toRad = (deg: number) => ((deg - 90) * Math.PI) / 180;
  const x1 = cx + r * Math.cos(toRad(startDeg));
  const y1 = cy + r * Math.sin(toRad(startDeg));
  const x2 = cx + r * Math.cos(toRad(endDeg));
  const y2 = cy + r * Math.sin(toRad(endDeg));
  const largeArc = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  const sweep = endDeg >= startDeg ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} ${sweep} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

export const ArcWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  disabled,
  scale,
}) => {
  const dragRef = useRef<{ lastX: number; lastY: number; curVal: number } | null>(null);
  const dragAxis = resolveDragAxis(controller);
  const val = clamp01(binding.getValue(bindKey));
  const displayOnly = isDisplayOnlyController(controller);
  const arc = controller.arc;
  const w = Math.max(8, controller.rect.w);
  const h = Math.max(8, controller.rect.h);
  const thickness = Math.max(2, arc?.thickness && arc.thickness > 0 ? arc.thickness : 5);
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.max(2, Math.min(w, h) / 2 - thickness / 2 - 1);

  const startDeg = arc?.startDeg ?? 225;
  const endDeg = arc?.endDeg ?? 495;
  const span = endDeg - startDeg === 360 ? 270 : Math.max(1, endDeg - startDeg);
  const baseStart = endDeg - startDeg === 360 ? -135 : startDeg;
  const isBipolar = /pan/i.test(controller.name) || (param ? param.min < 0 && param.max > 0 : false);

  const sweepStart = isBipolar ? baseStart + span * 0.5 : baseStart;
  const sweepEnd = baseStart + span * val;
  const activeColor = cssColor(arc?.colors[0] ?? arc?.highlightColors[0], '#38c9ff');

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || displayOnly) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    if (isAltResetActive(e)) {
      e.preventDefault();
      performControlReset(binding, bindKey, param);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { lastX: e.clientX, lastY: e.clientY, curVal: val };
    binding.beginGesture?.([bindKey]);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled || displayOnly) return;
    const dx = (e.clientX - dragRef.current.lastX) / Math.max(0.25, scale);
    const dy = (dragRef.current.lastY - e.clientY) / Math.max(0.25, scale);
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    const delta = projectDragDelta(dragAxis, dx, dy);
    if (delta === 0) return;
    const sensitivity = e.shiftKey ? 420 : 140;
    const next = clamp01(dragRef.current.curVal + delta / sensitivity);
    dragRef.current.curVal = next;
    binding.setValue(bindKey, next);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      binding.endGesture?.([bindKey]);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  const showInlineText = Boolean(
    controller.textWin && !controller.textWin.hidden && !hasExternalTextWin(controller),
  );

  return (
    <div
      style={baseControlStyle(controller.rect, controller.zIndex, !displayOnly, disabled)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={(e) => {
        if (!disabled && !displayOnly) {
          e.stopPropagation();
          performControlReset(binding, bindKey, param);
        }
      }}
    >
      <svg width={w} height={h} style={{ display: 'block', pointerEvents: 'none' }}>
        <path
          d={describeArcPath(cx, cy, radius, baseStart, baseStart + span)}
          fill="none"
          stroke="rgba(255,255,255,0.14)"
          strokeWidth={thickness}
          strokeLinecap="round"
        />
        {Math.abs(sweepEnd - sweepStart) > 0.5 && (
          <path
            d={describeArcPath(
              cx,
              cy,
              radius,
              Math.min(sweepStart, sweepEnd),
              Math.max(sweepStart, sweepEnd),
            )}
            fill="none"
            stroke={activeColor}
            strokeWidth={thickness}
            strokeLinecap="round"
          />
        )}
      </svg>
      {showInlineText && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            ...fontStyleFromTextWin(controller.textWin, controller.rect.h),
          }}
        >
          {resolveDisplayText(controller, bindKey, binding, param, val)}
        </div>
      )}
    </div>
  );
};

function hasRegisterModifier(modifiers: string | undefined, target: string): boolean {
  if (!modifiers) return false;
  const want = target.toLowerCase();
  return modifiers
    .split(/[\s,|+/]+/)
    .some((tok) => tok.trim().toLowerCase() === want);
}

function hasNoRegisterModifiers(modifiers: string | undefined): boolean {
  return !modifiers || modifiers.trim() === '';
}

function findMarkerParam(
  controller: GuiController,
  binding: GuiTreeBinding,
  predicate: (p: GuiController['params'][number]) => boolean,
): GuiController['params'][number] | undefined {
  const matches = controller.params.filter(predicate);
  if (matches.length === 0) return undefined;
  if (binding.hasParam) {
    const bound = matches.find((p) => binding.hasParam!(p.name));
    if (bound) return bound;
  }
  return matches[0];
}

function resolveMarkerDiscreteSteps(
  key: string,
  binding: GuiTreeBinding,
  paramDef: ParsedParam | undefined,
): number {
  const hostOptions = binding.getParamOptions?.(key);
  if (hostOptions && hostOptions.length > 1) return hostOptions.length;
  const hostSteps = binding.getStepCount?.(key) ?? 0;
  if (hostSteps > 1) return hostSteps;
  if (paramDef) {
    if (paramDef.max > paramDef.min) {
      const spanSteps = Math.round(paramDef.max - paramDef.min) + 1;
      if (paramDef.scaleType.toLowerCase() === 'toggle' && spanSteps > 1) {
        return spanSteps;
      }
      if (paramDef.resolution >= 2 && Number.isInteger(paramDef.resolution)) {
        return Math.round(paramDef.resolution);
      }
      if (spanSteps > 1) return spanSteps;
    }
    const labelCount = Object.keys(paramDef.discreteLabels).length;
    if (labelCount > 1) return labelCount;
  }
  return 2;
}

type MarkerDragMode = 'primary' | 'alt' | 'alt-reset';

interface MarkerDragState {
  mode: MarkerDragMode;
  startX: number;
  startY: number;
  startXVal: number;
  startYVal: number;
  startAltXVal: number;
  startAltYVal: number;
  moved: boolean;
  gestureActive: boolean;
  gestureKeys: string[];
}

export const MarkerWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  paramTable,
  binding,
  resolveSprite,
  resolveSpriteScale,
  disabled,
  isFocused,
  scale,
}) => {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const dragRef = useRef<MarkerDragState | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const bindingRef = useRef(binding);
  bindingRef.current = binding;

  const isHorizType = (t: string) =>
    t === 'mousehorizontal' || t === 'mousehorizontalnomousewheel';
  const isVertType = (t: string) =>
    t === 'mousevertical' || t === 'mouseverticalnomousewheel';

  // Primary axes (unmodified MouseHorizontal / MouseVertical, with AbsMouse* fallback)
  const horizParam =
    findMarkerParam(controller, binding, (p) =>
      p.registerTypes.some(
        (r) => isHorizType(r.type.toLowerCase()) && hasNoRegisterModifiers(r.modifiers),
      ),
    ) ??
    findMarkerParam(controller, binding, (p) =>
      p.registerTypes.some((r) => {
        const t = r.type.toLowerCase();
        return (
          (t === 'absmousemovehorizontal' || t === 'absmousedownhorizontal') &&
          hasNoRegisterModifiers(r.modifiers)
        );
      }),
    );

  const vertParam =
    findMarkerParam(controller, binding, (p) =>
      p.registerTypes.some(
        (r) => isVertType(r.type.toLowerCase()) && hasNoRegisterModifiers(r.modifiers),
      ),
    ) ??
    findMarkerParam(controller, binding, (p) =>
      p.registerTypes.some((r) => {
        const t = r.type.toLowerCase();
        return (
          (t === 'absmousemovevertical' || t === 'absmousedownvertical') &&
          hasNoRegisterModifiers(r.modifiers)
        );
      }),
    );

  // Modifier secondary axes (Alt + drag, e.g. EQ Q, Comp Ratio, Gate Floor, C6 Range)
  const altHorizParam = findMarkerParam(controller, binding, (p) =>
    p.registerTypes.some(
      (r) => isHorizType(r.type.toLowerCase()) && hasRegisterModifier(r.modifiers, 'alt'),
    ),
  );
  const altVertParam = findMarkerParam(controller, binding, (p) =>
    p.registerTypes.some(
      (r) => isVertType(r.type.toLowerCase()) && hasRegisterModifier(r.modifiers, 'alt'),
    ),
  );

  // Secondary click (right-click) discrete cycle parameter (e.g. EQ Filter Type, Comp Knee)
  const secondaryParam = findMarkerParam(controller, binding, (p) =>
    p.registerTypes.some((r) => {
      const t = r.type.toLowerCase();
      return (t === 'mousedown' || t === 'mouseup') && hasRegisterModifier(r.modifiers, 'secondary');
    }),
  );

  const onOffParam = findMarkerParam(controller, binding, (p) =>
    p.registerTypes.some((r) => r.type.toLowerCase() === 'onoff'),
  );

  const wheelFallbackParam = findMarkerParam(controller, binding, (p) =>
    p.registerTypes.some((r) => {
      const t = r.type.toLowerCase();
      return t === 'mousewheelvertical' || t === 'mousewheelhorizontal';
    }),
  );
  const wheelParam = altHorizParam ?? altVertParam ?? wheelFallbackParam;

  const rawOptionResetParams = controller.params.filter((p) =>
    p.registerTypes.some((r) => r.type.toLowerCase() === 'optionreset'),
  );
  const uniqueResetParams: Array<GuiController['params'][number]> = [];
  const seenResetNames = new Set<string>();
  for (const p of rawOptionResetParams) {
    if (!p.name || seenResetNames.has(p.name)) continue;
    seenResetNames.add(p.name);
    uniqueResetParams.push(p);
  }
  const activeOptionResetParams =
    binding.hasParam && uniqueResetParams.some((p) => binding.hasParam!(p.name))
      ? uniqueResetParams.filter((p) => binding.hasParam!(p.name))
      : uniqueResetParams;

  const isHidden =
    (disabled && controller.flags.HideWhenDisabled === true) ||
    controller.flags.Hidden === true;

  // Release any active gesture lock if the marker disables, hides, or unmounts mid-drag
  useEffect(() => {
    if (!disabled && !isHidden) return;
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    if (drag.gestureActive && drag.gestureKeys.length > 0) {
      bindingRef.current.endGesture?.(drag.gestureKeys);
    }
  }, [disabled, isHidden]);

  useEffect(() => {
    return () => {
      const drag = dragRef.current;
      if (drag?.gestureActive && drag.gestureKeys.length > 0) {
        bindingRef.current.endGesture?.(drag.gestureKeys);
      }
      dragRef.current = null;
    };
  }, []);

  // Non-passive wheel listener on the marker handle to fine-tune Alt secondary param without page scroll
  const wheelStateRef = useRef({
    disabled,
    wheelKey: wheelParam?.name,
    binding,
  });
  wheelStateRef.current = {
    disabled,
    wheelKey: wheelParam?.name,
    binding,
  };

  useEffect(() => {
    if (isHidden) return;
    const el = handleRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const st = wheelStateRef.current;
      if (st.disabled || !st.wheelKey) return;
      const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? -e.deltaY : e.deltaX;
      if (rawDelta === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = rawDelta > 0 ? 1 : -1;
      const step = e.shiftKey ? 0.01 : 0.03;
      const cur = clamp01(st.binding.getValue(st.wheelKey));
      st.binding.setValue(st.wheelKey, clamp01(cur + dir * step));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isHidden]);

  if (isHidden) {
    return null;
  }

  // Exact single-axis vs dual-axis & 45-degree diagonal threshold binding
  const xKey = horizParam?.name;
  const yKey = vertParam?.name;
  const isDiagonalThreshold = Boolean(
    !xKey &&
      yKey &&
      (/thresh/i.test(yKey) || /thresh/i.test(controller.name)),
  );

  const rawYVal = yKey ? clamp01(binding.getValue(yKey)) : 0.5;
  const xVal = xKey
    ? clamp01(binding.getValue(xKey))
    : isDiagonalThreshold
      ? rawYVal
      : 0.5;
  const yVal = yKey ? rawYVal : 0.5;
  const isOn = onOffParam ? binding.getValue(onOffParam.name) >= 0.5 : true;

  const onImg = controller.classImages.find((i) => i.type === 'On')?.resId;
  const offImg = controller.classImages.find((i) => i.type === 'Off')?.resId;
  const classResId = isOn ? (onImg ?? offImg) : (offImg ?? onImg);

  // Support multi-<Param> <BitmapWin> layering on Markers (e.g. TRACT Band 1..8 Marker, F6, Q10, REQ)
  const markerBitmapParams = controller.params.filter((p) => p.bitmapFrames.length > 0);
  const markerExtraLayerResIds: string[] = [];
  let bitmapResId: string | undefined;
  if (!classResId && markerBitmapParams.length >= 2) {
    const ordered = [...markerBitmapParams].sort((a, b) => {
      const aSel = /select/i.test(a.name) ? 1 : 0;
      const bSel = /select/i.test(b.name) ? 1 : 0;
      return aSel - bSel;
    });
    const resolvedLayers: string[] = [];
    for (const pRef of ordered) {
      const pFrames = pRef.bitmapFrames;
      const pHasHost = binding.hasParam ? binding.hasParam(pRef.name) : false;
      let pIdx = 0;
      const pLiveImgIdx = binding.getParamImageIdx?.(pRef.name);
      if (pFrames.length > 1 && pLiveImgIdx !== undefined && pLiveImgIdx >= 0) {
        pIdx = Math.max(0, Math.min(pFrames.length - 1, pLiveImgIdx));
      } else if (pHasHost) {
        const pVal = binding.getValue(pRef.name);
        pIdx =
          pFrames.length > 1
            ? Math.max(
                0,
                Math.min(
                  pFrames.length - 1,
                  pVal > 1 ? Math.round(pVal) : Math.round(clamp01(pVal) * (pFrames.length - 1)),
                ),
              )
            : 0;
      } else if (/select/i.test(pRef.name)) {
        pIdx = isFocused || dragging ? Math.min(1, pFrames.length - 1) : 0;
      } else {
        pIdx = pFrames.length > 1 ? (isOn ? 1 : 0) : 0;
      }
      const bf = pFrames[pIdx];
      const rid = bf?.kind === 'image' ? bf.resId : bf?.kind === 'animation' ? bf.animation.frames[0] : undefined;
      if (rid) resolvedLayers.push(rid);
    }
    bitmapResId = resolvedLayers[0];
    for (let i = 1; i < resolvedLayers.length; i++) {
      markerExtraLayerResIds.push(resolvedLayers[i]);
    }
  } else if (!classResId && controller.bitmapFrames.length > 0) {
    const singleMarkerBmpParam = markerBitmapParams.length === 1 ? markerBitmapParams[0] : undefined;
    const liveMarkerImgIdx = singleMarkerBmpParam
      ? binding.getParamImageIdx?.(singleMarkerBmpParam.name)
      : undefined;
    let bfIdx = 0;
    if (controller.bitmapFrames.length > 1 && liveMarkerImgIdx !== undefined && liveMarkerImgIdx >= 0) {
      bfIdx = Math.max(0, Math.min(controller.bitmapFrames.length - 1, liveMarkerImgIdx));
    } else if (
      singleMarkerBmpParam &&
      /^PARAM_IMAGE_d+_STATE$/i.test(singleMarkerBmpParam.name) &&
      controller.bitmapFrames.length >= 2
    ) {
      // F6 marker bitmap order: frame 0 = Stereo On (solid), frame 1 = Stereo Off (dim).
      bfIdx = isOn ? 0 : 1;
    } else if (controller.bitmapFrames.length > 1) {
      bfIdx = isOn ? 1 : 0;
    }
    const bf = controller.bitmapFrames[Math.min(bfIdx, controller.bitmapFrames.length - 1)];
    if (bf?.kind === 'image') bitmapResId = bf.resId;
    else if (bf?.kind === 'animation') bitmapResId = bf.animation.frames[0];
  }

  const sel = controller.selectionImages;
  const usesSelAsBase =
    !classResId &&
    !bitmapResId &&
    Boolean(sel.Idle || sel.Active || sel.Selected || sel.Disabled);
  const baseResId = usesSelAsBase
    ? (disabled && sel.Disabled) ||
      (dragging && !disabled && (sel.Active || sel.Selected)) ||
      ((hovered || isFocused) && !disabled && sel.Selected) ||
      sel.Idle ||
      sel.Active ||
      sel.Selected ||
      sel.Disabled
    : classResId ?? bitmapResId ?? controller.backgroundImages[0];
  const src = baseResId ? resolveSprite(baseResId) : undefined;
  const spriteScale = baseResId && resolveSpriteScale ? resolveSpriteScale(baseResId) : 1;

  const fixedBandEntry = controller.params
    .flatMap((p) => p.registerTypes.map((r) => ({ p, r })))
    .find((x) => x.r.type.toLowerCase() === 'fixedstate' && x.r.state !== undefined);
  const isBandSelected = (() => {
    if (!fixedBandEntry) return false;
    const pName = fixedBandEntry.p.name;
    const pDef = paramTable?.byName.get(pName);
    const rawNorm = binding.getValue(pName);
    const curRw = pDef
      ? Math.round(normalizedToRealWorld(pDef, clamp01(rawNorm)))
      : Math.round(rawNorm);
    return curRw === fixedBandEntry.r.state;
  })();

  const selOverlayResId = usesSelAsBase
    ? undefined
    : disabled && sel.Disabled
      ? sel.Disabled
      : (dragging || isBandSelected) && !disabled
        ? (sel.Active ?? sel.Selected)
        : (hovered || isFocused) && !disabled
          ? sel.Selected
          : undefined;
  const selOverlaySrc = selOverlayResId ? resolveSprite(selOverlayResId) : undefined;

  const cx = xVal * controller.rect.w;
  const cy = (1 - yVal) * controller.rect.h;

  const primaryDragKeys: string[] = [];
  if (xKey) primaryDragKeys.push(xKey);
  if (yKey && yKey !== xKey) primaryDragKeys.push(yKey);

  const altXKey = altHorizParam?.name;
  const altYKey = altVertParam?.name;
  const altDragKeys: string[] = [];
  if (altXKey) altDragKeys.push(altXKey);
  if (altYKey && altYKey !== altXKey) altDragKeys.push(altYKey);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (fixedBandEntry && !isBandSelected) {
      const pName = fixedBandEntry.p.name;
      const targetRw = fixedBandEntry.r.state!;
      const pDef = paramTable?.byName.get(pName);
      const nextNorm = pDef ? realWorldToNormalized(pDef, targetRw) : clamp01(targetRw / 7);
      if (binding.setAlgParam) {
        binding.setAlgParam(pName, targetRw, nextNorm);
      } else {
        binding.setValue(pName, nextNorm);
      }
    }

    const isAlt = isAltResetActive(e);
    const hasAltDrag = altDragKeys.length > 0;
    const hasOptionReset = activeOptionResetParams.length > 0;

    let mode: MarkerDragMode | null = null;
    let gestureKeys: string[] = [];
    if (isAlt && hasAltDrag) {
      mode = 'alt';
      gestureKeys = altDragKeys;
    } else if (isAlt && hasOptionReset) {
      mode = 'alt-reset';
      gestureKeys = [];
    } else if (
      !isAlt &&
      (primaryDragKeys.length > 0 || Boolean(onOffParam && controller.flags.MarkerSwitchOnClick))
    ) {
      mode = 'primary';
      gestureKeys = primaryDragKeys;
    }

    if (!mode) return;

    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }
    setDragging(true);

    const startAltXVal = altXKey ? clamp01(binding.getValue(altXKey)) : 0;
    const startAltYVal = altYKey ? clamp01(binding.getValue(altYKey)) : 0;

    // Defer Alt-drag gesture start until pointer moves > 3px when OptionReset is also present,
    // so an Alt+click resets cleanly without opening an empty gesture on the Alt secondary param.
    const deferGesture = mode === 'alt' && hasOptionReset;
    const shouldStartGesture = gestureKeys.length > 0 && !deferGesture;
    if (shouldStartGesture) {
      binding.beginGesture?.(gestureKeys);
    }

    dragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startXVal: xVal,
      startYVal: yVal,
      startAltXVal,
      startAltYVal,
      moved: false,
      gestureActive: shouldStartGesture,
      gestureKeys,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || disabled) return;

    const rawDx = e.clientX - drag.startX;
    const rawDy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(rawDx, rawDy) > 3) {
      drag.moved = true;
    }

    const dx = rawDx / Math.max(0.25, scale);
    const dy = (drag.startY - e.clientY) / Math.max(0.25, scale);
    const fine = e.shiftKey ? 0.25 : 1;

    if (drag.mode === 'alt') {
      if (activeOptionResetParams.length > 0 && !drag.moved) return;
      if (!drag.gestureActive && drag.gestureKeys.length > 0) {
        binding.beginGesture?.(drag.gestureKeys);
        drag.gestureActive = true;
      }
      const altDenom = e.shiftKey ? 450 : 150;
      if (altXKey) {
        binding.setValue(altXKey, clamp01(drag.startAltXVal + dx / altDenom));
      }
      if (altYKey) {
        binding.setValue(altYKey, clamp01(drag.startAltYVal + dy / altDenom));
      }
      return;
    }

    if (drag.mode === 'alt-reset') {
      return;
    }

    if (controller.flags.MarkerSwitchOnClick && !drag.moved) {
      return;
    }

    if (xKey && yKey) {
      if (controller.rect.w > 0) {
        binding.setValue(xKey, clamp01(drag.startXVal + (dx * fine) / controller.rect.w));
      }
      if (controller.rect.h > 0) {
        binding.setValue(yKey, clamp01(drag.startYVal + (dy * fine) / controller.rect.h));
      }
    } else if (xKey) {
      if (controller.rect.w > 0) {
        binding.setValue(xKey, clamp01(drag.startXVal + (dx * fine) / controller.rect.w));
      }
    } else if (yKey) {
      if (isDiagonalThreshold) {
        const diagSpan = Math.hypot(controller.rect.w, controller.rect.h);
        if (diagSpan > 0) {
          const diagDelta = (dx + dy) * Math.SQRT1_2;
          binding.setValue(yKey, clamp01(drag.startYVal + (diagDelta * fine) / diagSpan));
        }
      } else if (controller.rect.h > 0) {
        binding.setValue(yKey, clamp01(drag.startYVal + (dy * fine) / controller.rect.h));
      }
    }
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);

    if (drag.gestureActive && drag.gestureKeys.length > 0) {
      binding.endGesture?.(drag.gestureKeys);
    }

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if not captured
    }

    if (cancelled || disabled) return;

    if (
      (drag.mode === 'alt' || drag.mode === 'alt-reset') &&
      !drag.moved &&
      activeOptionResetParams.length > 0
    ) {
      for (const rp of activeOptionResetParams) {
        const rpDef =
          paramTable?.byName.get(rp.name) ??
          (rp.name === controller.primaryParam ? param : undefined);
        const bindingDef = binding.getDefaultValue?.(rp.name);
        const paramDef = rpDef ? getNormalizedParamDefault(rpDef) : undefined;
        binding.setValue(rp.name, resolveAltResetValue(rp.name, bindingDef, paramDef));
      }
      binding.onAction?.(bindKey, { reset: true });
      return;
    }

    if (
      drag.mode === 'primary' &&
      !drag.moved &&
      onOffParam &&
      controller.flags.MarkerSwitchOnClick
    ) {
      binding.setValue(onOffParam.name, isOn ? 0 : 1);
      binding.onAction?.(onOffParam.name, { clickToggle: true });
    }
  };

  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!secondaryParam) return;
    e.preventDefault();
    e.stopPropagation();
    if (disabled) return;
    const secKey = secondaryParam.name;
    const secParamDef =
      paramTable?.byName.get(secKey) ??
      (secKey === controller.primaryParam ? param : undefined);
    const steps = resolveMarkerDiscreteSteps(secKey, binding, secParamDef);
    if (steps <= 1) return;
    const curVal = binding.getValue(secKey);
    const curIdx = Math.max(
      0,
      Math.min(
        steps - 1,
        curVal > 1 ? Math.round(curVal) : Math.round(clamp01(curVal) * (steps - 1)),
      ),
    );
    const nextIdx = (curIdx + 1) % steps;
    binding.setValue(secKey, nextIdx / (steps - 1));
    binding.onAction?.(secKey, { secondaryClick: true, index: nextIdx });
  };

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, false, disabled),
        pointerEvents: 'none',
        overflow: 'visible',
      }}
    >
      <div
        ref={handleRef}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishPointer(e, false)}
        onPointerCancel={(e) => finishPointer(e, true)}
        onContextMenu={onContextMenu}
        onDoubleClick={(e) => {
          if (disabled || isAltResetActive(e)) return;
          e.stopPropagation();
          if (onOffParam && controller.flags.MarkerSwitchOnDoubleClick) {
            binding.setValue(onOffParam.name, isOn ? 0 : 1);
          }
          binding.onAction?.(bindKey, { doubleClick: true });
        }}
        style={{
          position: 'absolute',
          left: `${cx}px`,
          top: `${cy}px`,
          transform: 'translate(-50%, -50%)',
          pointerEvents: 'auto',
          touchAction: 'none',
          cursor: disabled ? 'default' : dragging ? 'grabbing' : 'grab',
        }}
      >
        {src ? (
          <div style={{ position: 'relative', display: 'inline-block', lineHeight: 0 }}>
            <img
              src={src}
              alt=""
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  rememberSpriteDims(src, img.naturalWidth, img.naturalHeight);
                  const cur = getSpriteDimsByUrl(src) ?? imgDims;
                  if (!cur || cur.w !== img.naturalWidth || cur.h !== img.naturalHeight) {
                    setImgDims({ w: img.naturalWidth, h: img.naturalHeight });
                  }
                }
              }}
              style={{
                display: 'block',
                width: (getSpriteDimsByUrl(src) ?? imgDims) ? `${(getSpriteDimsByUrl(src) ?? imgDims)!.w / spriteScale}px` : undefined,
                height: (getSpriteDimsByUrl(src) ?? imgDims) ? `${(getSpriteDimsByUrl(src) ?? imgDims)!.h / spriteScale}px` : undefined,
                pointerEvents: 'none',
                userSelect: 'none',
              }}
            />
            {markerExtraLayerResIds.map((rid, idx) => {
              const extraSrc = resolveSprite(rid);
              return extraSrc ? (
                <SpriteImg key={idx} src={extraSrc} style={{ objectFit: 'contain' }} />
              ) : null;
            })}
            {selOverlaySrc && <SpriteImg src={selOverlaySrc} style={{ objectFit: 'contain' }} />}
          </div>
        ) : (
          <div
            style={{
              width: '18px',
              height: '18px',
              borderRadius: '50%',
              background: isOn ? '#38c9ff' : '#5b6573',
              border: '2px solid #ffffff',
              boxSizing: 'border-box',
            }}
          />
        )}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 12. TextEntry
// ---------------------------------------------------------------------------

export const TextEntryWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  disabled,
}) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const val = binding.getValue(bindKey);
  const display = resolveDisplayText(controller, bindKey, binding, param, val);

  const firstFrame = controller.bitmapFrames[0];
  const bgId =
    (firstFrame?.kind === 'image' ? firstFrame.resId : undefined) ??
    controller.selectionImages.Idle ??
    controller.backgroundImages[0];
  const bgSrc = bgId ? resolveSprite(bgId) : undefined;
  const fontStyle = fontStyleFromTextWin(controller.textWin, controller.rect.h);

  const commit = () => {
    setEditing(false);
    binding.onAction?.(bindKey, { text: draft });
  };

  const displayOnly = isDisplayOnlyController(controller);
  // Only apply dynamic `<ControlColor>` override on controllers that actually declare `<ControlColor>` in XML
  const dynamicBgColor = controller.controlColor ? binding.getControlColor?.(bindKey) : undefined;
  const dynamicTextColor = binding.getControlTextColor?.(bindKey);
  const editOnDoubleClick = Boolean(controller.flags.AlwaysUpdateTextEntry);

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !displayOnly, disabled),
        backgroundColor:
          dynamicBgColor ?? (controller.controlColor ? cssColor(controller.controlColor) : undefined),
      }}
      onClick={(e) => {
        if (disabled || editing || displayOnly) return;
        e.stopPropagation();
        if (editOnDoubleClick) {
          binding.onAction?.(bindKey, { click: true });
          return;
        }
        setDraft(display);
        setEditing(true);
      }}
      onDoubleClick={(e) => {
        if (disabled || editing || displayOnly) return;
        if (!controller.flags.ReciveTextEntery) return;
        e.stopPropagation();
        setDraft(display);
        setEditing(true);
      }}
    >
      <SpriteImg src={bgSrc} />
      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') setEditing(false);
          }}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            boxSizing: 'border-box',
            background: '#11161d',
            border: '1px solid #38c9ff',
            outline: 'none',
            padding: '0 3px',
            fontFamily: fontStyle.fontFamily,
            fontSize: fontStyle.fontSize,
            fontWeight: fontStyle.fontWeight,
            color: '#f2f5f9',
            textAlign: fontStyle.textAlign,
          }}
        />
      ) : (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            padding: '0 2px',
            ...fontStyle,
            ...(dynamicTextColor ? { color: dynamicTextColor } : {}),
          }}
        >
          {display}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 13. Tab
// ---------------------------------------------------------------------------

export const TabWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  disabled,
}) => {
  const fixedReg = controller.params
    .flatMap((p) => p.registerTypes)
    .find((r) => r.type.toLowerCase() === 'fixedstate' && r.state !== undefined);
  const fixedState = fixedReg?.state;
  const isFixedState = fixedState !== undefined;
  const rawVal = binding.getValue(bindKey);
  const curDiscrete = param
    ? Math.round(normalizedToRealWorld(param, clamp01(rawVal)))
    : rawVal > 1
      ? Math.round(rawVal)
      : Math.round(clamp01(rawVal));
  const active = isFixedState ? curDiscrete === fixedState : rawVal >= 0.5;

  const pushed =
    controller.classImages.find((i) => i.type === 'Pushed')?.resId ??
    controller.selectionImages.Active;
  const released =
    controller.classImages.find((i) => i.type === 'Released')?.resId ??
    controller.selectionImages.Idle;
  const hasAlphaMask = Boolean(controller.selectionImages.AlphaSelection);
  const resId = active ? pushed ?? released : released ?? pushed;
  const src = resId ? resolveSprite(resId) : undefined;

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !hasAlphaMask, disabled),
        pointerEvents: hasAlphaMask ? 'none' : 'auto',
      }}
      onClick={(e) => {
        if (disabled || hasAlphaMask) return;
        e.stopPropagation();
        const nextNorm = isFixedState
          ? param
            ? realWorldToNormalized(param, fixedState!)
            : fixedState!
          : active
            ? 0
            : 1;
        binding.setValue(bindKey, nextNorm);
        binding.onAction?.(bindKey, { tabGroup: controller.tabGroup, state: fixedState });
      }}
    >
      <SpriteImg src={src} />
    </div>
  );
};

// ---------------------------------------------------------------------------
// 14. DigitDisplay
// ---------------------------------------------------------------------------

const digitGlyphDimsCache = new Map<string, { w: number; h: number }>();

export const DigitDisplayWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  param,
  binding,
  resolveSprite,
  resolveSpriteScale,
  disabled,
  scale,
}) => {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [, setDimTick] = useState(0);
  const dragRef = useRef<{ lastX: number; lastY: number; curVal: number } | null>(null);

  const val = clamp01(binding.getValue(bindKey));
  const rawText = resolveDisplayText(controller, bindKey, binding, param, val);
  const digits = controller.digits ?? [];
  const cfg = controller.digitConfig;
  const displayOnly = isDisplayOnlyController(controller);

  const dragAxis = resolveDragAxis(controller);

  // Strip trailing non-supported unit text (e.g. "4.21 s" -> "4.21") when DigitList only has numeric glyphs
  let displayText = rawText.trim();
  const hasLetterGlyphs = digits.some((d) => /^[a-zA-Z]$/.test(d.char));
  if (digits.length > 0 && !hasLetterGlyphs) {
    displayText = displayText.replace(/\s*[a-zA-Z%/°]+$/, '').trim();
  }

  // Exact CDigitDisplay_X::GetDrawInstructions string pipeline (WavesLib):
  // 1) AlwaysShowSign
  if (cfg?.alwaysShowSign && displayText.length > 0) {
    let prefix = '+';
    let body = displayText;
    if (displayText[0] === '0') {
      prefix = ' ';
    } else if (displayText[0] === '-') {
      prefix = '-';
      body = displayText.slice(1);
    }
    if (cfg.alwaysMaxDigits && cfg.maxDigits && cfg.maxDigits > 0) {
      const zeroPad = cfg.maxDigits - prefix.length - body.length;
      if (zeroPad > 0) {
        prefix += '0'.repeat(zeroPad);
      }
    }
    displayText = prefix + body;
  }

  // 2) UseFirstDigitAsStatusIndication
  let statusColor = '0';
  if (cfg?.useFirstDigitAsStatus && displayText.length > 0) {
    const first = displayText[0];
    if (first >= '0' && first <= '9') {
      statusColor = first;
      displayText = displayText.slice(1);
    }
  }

  // When a status-coded loudness DigitDisplay (WLM / WLM Plus) sits at its uninitialized DSP floor
  // (e.g. "-120" when Minimum=-120 before audio playback), display its idle defaultValue (-80 / 0)
  // rather than showing "-120" or truncating integer digits into "-12" / "-1".
  if (
    cfg?.useFirstDigitAsStatus &&
    param &&
    param.min <= -100 &&
    Number.isFinite(param.defaultValue) &&
    param.defaultValue > param.min &&
    displayText === String(Math.round(param.min))
  ) {
    displayText = String(Math.trunc(param.defaultValue));
  }

  // 3) AlwaysDisplayMaximumDigits (prepends spaces up to MaximumDisplayDigits)
  if (
    cfg?.alwaysMaxDigits &&
    cfg.maxDigits &&
    cfg.maxDigits > 0 &&
    displayText.length > 0 &&
    displayText.length < cfg.maxDigits
  ) {
    displayText = ' '.repeat(cfg.maxDigits - displayText.length) + displayText;
  }

  let chars = Array.from(displayText);
  // Only right-truncate fractional precision when a decimal point is present; never chop trailing
  // integer digits off a whole number (which would divide "-120" by 10 into "-12").
  if (
    cfg?.maxDigits &&
    cfg.maxDigits > 0 &&
    chars.length > cfg.maxDigits &&
    displayText.includes('.')
  ) {
    chars = chars.slice(0, cfg.maxDigits);
    if (chars[chars.length - 1] === '.') {
      chars = chars.slice(0, -1);
    }
  }

  const glyphForChar = (ch: string): { src: string; resId: string } | undefined => {
    const entry =
      digits.find((d) => d.char === ch && (d.color ?? '0') === statusColor) ??
      digits.find((d) => d.char === ch && d.color === '0') ??
      digits.find((d) => d.char === ch);
    if (!entry) return undefined;
    const src = resolveSprite(entry.resId);
    return src ? { src, resId: entry.resId } : undefined;
  };

  const hasAnySprite = chars.some((ch) => Boolean(glyphForChar(ch)));

  const area = cfg?.drawArea;
  const areaLeft = area ? area.l - controller.rect.l : 0;
  const areaTop = area ? area.t - controller.rect.t : 0;
  const areaW = area && area.w > 0 ? area.w : controller.rect.w;
  const areaH = area && area.h > 0 ? area.h : controller.rect.h;
  // WavesLib CDigitDisplay_X constructor defaults DigitsAlignment = 1 (Center) and DigitsOverlap = 0
  const align = cfg?.alignment ?? 'center';
  const overlapPx =
    cfg?.digitsOverlap !== undefined && Number.isFinite(cfg.digitsOverlap)
      ? Math.trunc(cfg.digitsOverlap)
      : cfg?.spaceBetweenDigits !== undefined && Number.isFinite(cfg.spaceBetweenDigits)
        ? -Math.trunc(cfg.spaceBetweenDigits)
        : 0;

  // Compute exact integer glyph boxes following CDigitDisplay_X::GetDrawInstructions
  const fallbackCharW = Math.max(6, Math.trunc(areaH * 0.55));
  const glyphItems = chars.map((ch) => {
    const glyph = glyphForChar(ch);
    const spriteScale = glyph && resolveSpriteScale ? resolveSpriteScale(glyph.resId) : 1;
    const dims = glyph ? (getSpriteDimsByUrl(glyph.src) ?? digitGlyphDimsCache.get(glyph.src)) : undefined;
    const w = dims ? Math.trunc(dims.w / spriteScale) : fallbackCharW;
    const h = dims ? Math.trunc(dims.h / spriteScale) : areaH;
    return { ch, glyph, spriteScale, w, h, hasDims: Boolean(dims) };
  });

  let totalW = 0;
  for (const item of glyphItems) totalW += item.w;
  if (glyphItems.length > 1) {
    totalW -= (glyphItems.length - 1) * overlapPx;
  }

  let curX =
    align === 'center'
      ? areaLeft + Math.trunc((areaW - totalW) / 2)
      : align === 'right'
        ? areaLeft + areaW - totalW
        : areaLeft;

  const placedGlyphs = glyphItems.map((item) => {
    const x = curX;
    curX += item.w - overlapPx;
    return { ...item, x };
  });

  const sel = controller.selectionImages;
  const selResId = dragging
    ? sel.Active ?? sel.Selected ?? sel.Idle
    : hovered
      ? sel.Selected ?? sel.Idle
      : sel.Idle;
  const selSrc = selResId ? resolveSprite(selResId) : undefined;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || displayOnly) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    if (isAltResetActive(e)) {
      e.preventDefault();
      performControlReset(binding, bindKey, param);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragRef.current = {
      lastX: e.clientX,
      lastY: e.clientY,
      curVal: val,
    };
    binding.beginGesture?.([bindKey]);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled || displayOnly) return;
    const dx = (e.clientX - dragRef.current.lastX) / Math.max(0.25, scale);
    const dy = (dragRef.current.lastY - e.clientY) / Math.max(0.25, scale);
    dragRef.current.lastX = e.clientX;
    dragRef.current.lastY = e.clientY;
    const delta = projectDragDelta(dragAxis, dx, dy);
    if (delta === 0) return;
    const denom = e.shiftKey ? 520 : 180;
    const next = clamp01(dragRef.current.curVal + delta / denom);
    dragRef.current.curVal = next;
    binding.setValue(bindKey, next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragging(false);
      binding.endGesture?.([bindKey]);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (disabled || displayOnly) return;
    e.stopPropagation();
    performControlReset(binding, bindKey, param);
  };

  const handleGlyphLoad = (src: string, img: HTMLImageElement) => {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w <= 0 || h <= 0) return;
    const prev = getSpriteDimsByUrl(src) ?? digitGlyphDimsCache.get(src);
    rememberSpriteDims(src, w, h);
    if (!prev || prev.w !== w || prev.h !== h) {
      digitGlyphDimsCache.set(src, { w, h });
      setDimTick((t) => t + 1);
    }
  };

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, !displayOnly, disabled),
        cursor: disabled || displayOnly ? 'default' : dragAxis === 'horizontal' ? 'ew-resize' : 'ns-resize',
        overflow: 'visible',
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      {selSrc && <SpriteImg src={selSrc} />}
      {hasAnySprite ? (
        placedGlyphs.map((item, idx) =>
          item.glyph ? (
            <img
              key={`${idx}_${item.glyph.resId}`}
              src={item.glyph.src}
              alt=""
              draggable={false}
              onLoad={(e) => handleGlyphLoad(item.glyph!.src, e.currentTarget)}
              style={{
                position: 'absolute',
                left: `${item.x}px`,
                top: `${areaTop}px`,
                width: `${item.w}px`,
                height: `${item.h}px`,
                pointerEvents: 'none',
                userSelect: 'none',
              }}
            />
          ) : (
            <span
              key={idx}
              style={{
                position: 'absolute',
                left: `${item.x}px`,
                top: `${areaTop}px`,
                width: `${item.w}px`,
                height: `${item.h}px`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontFamily: "'Montserrat', monospace",
                fontSize: `${Math.max(10, Math.floor(areaH * 0.72))}px`,
                fontWeight: 700,
                color: '#38c9ff',
                pointerEvents: 'none',
                userSelect: 'none',
              }}
            >
              {item.ch}
            </span>
          ),
        )
      ) : (
        <div
          style={{
            position: 'absolute',
            left: `${areaLeft}px`,
            top: `${areaTop}px`,
            width: `${areaW}px`,
            height: `${areaH}px`,
            display: 'flex',
            alignItems: 'center',
            justifyContent:
              align === 'left' ? 'flex-start' : align === 'center' ? 'center' : 'flex-end',
            pointerEvents: 'none',
          }}
        >
          <span
            style={{
              fontFamily: "'Montserrat', monospace",
              fontSize: `${Math.max(10, Math.floor(areaH * 0.72))}px`,
              fontWeight: 700,
              color: '#38c9ff',
            }}
          >
            {displayText}
          </span>
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 15. Scrollbar
// ---------------------------------------------------------------------------

export const ScrollbarWidget: GuiWidgetComponent = ({
  controller,
  bindKey,
  binding,
  disabled,
  scale,
}) => {
  const dragRef = useRef<{ startPos: number; startVal: number } | null>(null);
  const val = clamp01(binding.getValue(bindKey));
  const isHorizontal = controller.direction === 'horizontal';
  const thumbFraction = 0.25;
  const trackLen = isHorizontal ? controller.rect.w : controller.rect.h;
  const thumbLen = Math.max(16, Math.round(trackLen * thumbFraction));
  const travel = Math.max(1, trackLen - thumbLen);
  const offset = val * travel;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startPos: isHorizontal ? e.clientX : e.clientY, startVal: val };
    binding.beginGesture?.([bindKey]);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || disabled) return;
    const delta =
      ((isHorizontal ? e.clientX : e.clientY) - dragRef.current.startPos) /
      Math.max(0.25, scale);
    binding.setValue(bindKey, clamp01(dragRef.current.startVal + delta / travel));
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      binding.endGesture?.([bindKey]);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, true, disabled),
        background: 'rgba(255,255,255,0.08)',
        borderRadius: '4px',
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <div
        style={{
          position: 'absolute',
          left: isHorizontal ? `${offset}px` : '1px',
          top: isHorizontal ? '1px' : `${offset}px`,
          width: isHorizontal ? `${thumbLen}px` : `${Math.max(2, controller.rect.w - 2)}px`,
          height: isHorizontal ? `${Math.max(2, controller.rect.h - 2)}px` : `${thumbLen}px`,
          background: 'rgba(200, 212, 226, 0.45)',
          borderRadius: '3px',
          pointerEvents: 'none',
        }}
      />
    </div>
  );
};

// ---------------------------------------------------------------------------
// 16. Fallback for Graph / ScrollFrame / Unregistered Custom Widgets
// ---------------------------------------------------------------------------

export const CustomFallbackWidget: GuiWidgetComponent = ({
  controller,
  paramTable,
  binding,
  resolveSprite,
  disabled,
}) => {
  // Only draw explicit BackGround / StaticPicture / positioned Idle bitmaps — never stretch
  // custom interactive Selection/Idle assets (like Crossover vertical divider handles `17000`)
  // across an entire Graph control rect.
  const idleResId = controller.selectionImages.Idle;
  const allowIdle =
    Boolean(idleResId) &&
    (controller.primitive === 'StaticPicture' ||
      Boolean(idleResId && controller.imageRects?.[idleResId]));
  const bgResId = controller.backgroundImages[0] ?? (allowIdle ? idleResId : undefined);
  const glossResId = controller.glossImages[0];
  const bgSrc = bgResId ? resolveSprite(bgResId) : undefined;
  const glossSrc = glossResId ? resolveSprite(glossResId) : undefined;

  // Render any <Param><BitmapWin> layers declared on Custom controls (e.g. Curves Resolve
  // PARAM_MSG_ON_START sidechain routing banner `16526` positioned at l=0,t=71,w=650,h=38).
  const paramBitmaps: Array<{ key: string; src: string; style?: React.CSSProperties }> = [];
  for (let i = 0; i < controller.params.length; i++) {
    const pRef = controller.params[i];
    if (pRef.bitmapFrames.length === 0) continue;
    const pDef = paramTable?.byName.get(pRef.name);
    const rawVal = binding.getValue(pRef.name);
    const pSteps =
      pDef && pDef.scaleType.toLowerCase() === 'toggle' && pDef.max > pDef.min
        ? Math.round(pDef.max - pDef.min) + 1
        : pRef.bitmapFrames.length;
    const frameIdx =
      pRef.bitmapFrames.length > 1
        ? Math.max(
            0,
            Math.min(
              pRef.bitmapFrames.length - 1,
              rawVal > 1
                ? Math.round(rawVal)
                : Math.round(clamp01(rawVal) * Math.max(1, pSteps - 1)),
            ),
          )
        : 0;
    const bf = pRef.bitmapFrames[frameIdx];
    const rid =
      bf?.kind === 'image' ? bf.resId : bf?.kind === 'animation' ? bf.animation.frames[0] : undefined;
    const src = rid ? resolveSprite(rid) : undefined;
    if (!src) continue;
    const br = pRef.bitmapRect;
    const style: React.CSSProperties | undefined =
      br && br.w > 0 && br.h > 0
        ? {
            inset: 'auto',
            left: `${br.l - controller.rect.l}px`,
            top: `${br.t - controller.rect.t}px`,
            width: `${br.w}px`,
            height: `${br.h}px`,
          }
        : undefined;
    paramBitmaps.push({ key: `${pRef.name}_${i}`, src, style });
  }

  if (!bgSrc && !glossSrc && !controller.controlColor && paramBitmaps.length === 0) {
    return null;
  }

  const rectStyle = (resId: string | undefined): React.CSSProperties | undefined => {
    const r = resId ? controller.imageRects?.[resId] : undefined;
    if (!r || r.w <= 0 || r.h <= 0) return undefined;
    return {
      inset: 'auto',
      left: `${r.l}px`,
      top: `${r.t}px`,
      width: `${r.w}px`,
      height: `${r.h}px`,
    };
  };

  const bgRectStyle = rectStyle(bgResId);
  const glossRectStyle = rectStyle(glossResId);
  const hasOverflowChild = Boolean(
    bgRectStyle || glossRectStyle || paramBitmaps.some((b) => Boolean(b.style)),
  );

  return (
    <div
      style={{
        ...baseControlStyle(controller.rect, controller.zIndex, false, disabled),
        backgroundColor: controller.controlColor ? cssColor(controller.controlColor) : undefined,
        pointerEvents: 'none',
        overflow: hasOverflowChild ? 'visible' : undefined,
      }}
    >
      <SpriteImg src={bgSrc} style={bgRectStyle} />
      <SpriteImg src={glossSrc} style={glossRectStyle} />
      {paramBitmaps.map((pb) => (
        <SpriteImg key={pb.key} src={pb.src} style={pb.style} />
      ))}
    </div>
  );
};

// ---------------------------------------------------------------------------
// External TextWin Overlay (view-coordinate PositionRect outside ControlRect)
// ---------------------------------------------------------------------------

export const ExternalTextWinOverlay: React.FC<{
  controller: GuiController;
  textWin?: GuiTextWin;
  bindKey: string;
  param?: ParsedParam;
  binding: GuiTreeBinding;
  resolveSprite?: (resId: string) => string | undefined;
}> = ({ controller, textWin, bindKey, param, binding, resolveSprite }) => {
  const tw = textWin ?? controller.textWin;
  if (!tw || !tw.rect || tw.hidden) return null;
  const val = binding.getValue(bindKey);
  const text = resolveDisplayText(controller, bindKey, binding, param, val, tw, false);
  const eraseSrc = tw.eraseBitmap && resolveSprite ? resolveSprite(tw.eraseBitmap) : undefined;

  return (
    <div
      style={{
        position: 'absolute',
        left: `${tw.rect.l}px`,
        top: `${tw.rect.t}px`,
        width: `${tw.rect.w}px`,
        height: `${tw.rect.h}px`,
        zIndex: controller.zIndex + 1,
        ...fontStyleFromTextWin(
          tw,
          tw.rect.h,
          controller.classType.includes('ModSource') ? '#e7e7e7' : '#000000',
        ),
      }}
    >
      {eraseSrc && <SpriteImg src={eraseSrc} />}
      <span style={{ position: 'relative', zIndex: 1 }}>{text}</span>
    </div>
  );
};

// ---------------------------------------------------------------------------
// External BitmapWin Overlay (view-coordinate PositionRect outside ControlRect)
// ---------------------------------------------------------------------------

export const ExternalBitmapWinOverlay: React.FC<{
  controller: GuiController;
  entry: ExternalBitmapWinEntry;
  paramTable?: ParsedParamTable | null;
  binding: GuiTreeBinding;
  resolveSprite: (resId: string) => string | undefined;
  resolveSpriteScale?: (resId: string) => number;
}> = ({ controller, entry, paramTable, binding, resolveSprite, resolveSpriteScale }) => {
  const { paramRef, rect } = entry;
  const pKey = paramRef.name || controller.primaryParam || controller.name;
  const pDef = paramTable?.byName.get(pKey);
  const rawVal = binding.getValue(pKey);
  const frames = paramRef.bitmapFrames;

  const fixedReg = paramRef.registerTypes.find(
    (r) => r.type.toLowerCase() === 'fixedstate' && r.state !== undefined,
  );
  const hostOpts = binding.getParamOptions?.(pKey);
  const hostSteps =
    hostOpts && hostOpts.length > 0 ? hostOpts.length : (binding.getStepCount?.(pKey) ?? 0);
  const paramSteps =
    pDef && pDef.scaleType.toLowerCase() === 'toggle' && pDef.max > pDef.min
      ? Math.round(pDef.max - pDef.min) + 1
      : 0;
  const discreteSteps =
    hostSteps > 1 ? hostSteps : paramSteps > 1 ? paramSteps : frames.length;

  let frameIdx = 0;
  if (frames.length > 1) {
    if (fixedReg?.state !== undefined && frames.length === 2) {
      const rw = pDef
        ? Math.round(normalizedToRealWorld(pDef, clamp01(rawVal)))
        : Math.round(rawVal);
      frameIdx = rw === fixedReg.state ? 1 : 0;
    } else if (controller.primitive === 'VU' || controller.primitive === 'PolygonVU') {
      // VU Clip LEDs (e.g. C6 / MetaFlanger / Enigma) are driven by live meter level (not static
      // ParamXML InitialValue=0 dB which normalizes to 1.0): frame 0 = unclipped, last = clipped.
      const meterLevel = binding.getMeter ? binding.getMeter(pKey) : rawVal;
      frameIdx = meterLevel >= 0.98 ? frames.length - 1 : 0;
    } else {
      const idx =
        rawVal > 1
          ? Math.round(rawVal)
          : Math.round(clamp01(rawVal) * Math.max(1, discreteSteps - 1));
      frameIdx = Math.max(0, Math.min(frames.length - 1, idx));
    }
  }

  const resId = useAnimatedFrame(frames[Math.min(frameIdx, Math.max(0, frames.length - 1))]);
  const src = resId ? resolveSprite(resId) : undefined;
  if (!src) return null;

  return (
    <div
      style={{
        position: 'absolute',
        left: `${rect.l}px`,
        top: `${rect.t}px`,
        width: `${rect.w}px`,
        height: `${rect.h}px`,
        zIndex: controller.zIndex + 1,
        pointerEvents: 'none',
      }}
    >
      <NativeOverflowSpriteImg
        resId={resId}
        src={src}
        rect={rect}
        resolveSpriteScale={resolveSpriteScale}
      />
    </div>
  );
};

// ---------------------------------------------------------------------------
// Standard Primitive Dispatch Map
// ---------------------------------------------------------------------------

export const STANDARD_WIDGETS: Record<GuiController['primitive'], GuiWidgetComponent> = {
  Toggle: ToggleWidget,
  RotationKnob: RotationKnobWidget,
  TextKnob: TextKnobWidget,
  Slider: SliderWidget,
  RadioButton: RadioButtonWidget,
  DynamicPopup: PopupWidget,
  Popup: PopupWidget,
  PolygonVU: VuWidget,
  VU: VuWidget,
  IncDec: IncDecWidget,
  Arc: ArcWidget,
  ArcMarker: ArcWidget,
  Marker: MarkerWidget,
  TextEntry: TextEntryWidget,
  Tab: TabWidget,
  DigitDisplay: DigitDisplayWidget,
  Scrollbar: ScrollbarWidget,
  StaticPicture: CustomFallbackWidget,
  NoGUI: NoGuiWidget,
  Custom: CustomFallbackWidget,
};
