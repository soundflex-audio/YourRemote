import type { GuiController, ParsedGuiTree } from '../../guitree';
import type { TrackId } from '../../types';

/** Exact `<PluginViewerRectOffset>` from `EMO-Track.bundle/Contents/Resources/GUIXML/1000.xml`. */
export const PLUGIN_VIEWER_RECT = {
  l: 403,
  t: 43,
  w: 1244,
  h: 926,
} as const;

export const EMO_TRACK_VIEW_W = 1920;
export const EMO_TRACK_VIEW_H = 984;

export const AUX_SUBVIEW_NAMES = [
  'Aux View 01-08',
  'Aux View 09-16',
  'Aux View 17-24',
  'Aux View 25-32',
] as const;

export type AuxSubViewName = (typeof AUX_SUBVIEW_NAMES)[number];

/**
 * Map a YourRemote `TrackId` onto the matching `EMO-Track.bundle` GUIXML `SubComp`.
 * Verified against `EMO-Track.bundle/Contents/Resources/GUIXML/1000.xml` `<Pict_List>` & `<ViewRect_List>`.
 */
export function trackToEmoTrackSubComp(track: TrackId): string {
  switch (track.track_type) {
    case 0:
      return 'MCCH'; // Input Channel
    case 1:
      return 'MCGR'; // Group
    case 2:
      return 'MCAU'; // FX Aux
    case 3:
      return 'MCLR'; // Master LR
    case 4:
      return 'MCCN'; // Master Center
    case 5:
      return 'MCMN'; // Master Mono
    case 6:
      return 'MCMT'; // Matrix
    case 7:
      return 'MCCU'; // Cue
    case 8:
      return 'MCTB'; // Talkback
    case 12:
      return 'MCDC'; // Link / DCA
    case 25:
      return 'MCMO'; // Monitor Aux
    default:
      return 'MCCH';
  }
}

export interface EmoTrackTransformOptions {
  subComp: string;
  auxPage: number; // 0..3
  isStereo: boolean;
  inputBank: number; // 0=A, 1=B
  mixBussActive: boolean;
  outputListOpen: boolean;
  inputListOpen: boolean;
  pluginViewOpen: boolean;
  isGeqPluginActive: boolean;
}

const BANK_A_CTRLS = new Set([
  'A Gain L',
  'A Gain R',
  'A Phantom 48V L',
  'A Phantom 48V R',
  'A Local L',
  'A Local R',
  'Input Gain Graph L A',
  'Input Gain Graph R A',
]);

const BANK_B_CTRLS = new Set([
  'B Gain L',
  'B Gain R',
  'B Phantom 48V L',
  'B Phantom 48V R',
  'B Local L',
  'B Local R',
  'Input Gain Graph L B',
  'Input Gain Graph R B',
]);

const STEREO_ONLY_CTRLS = new Set([
  'Stereo Link',
  'Input Local Right',
  'Polarity R',
  'A Phantom 48V R',
  'B Phantom 48V R',
  'A Gain R',
  'B Gain R',
  'Input Gain Graph R A',
  'Input Gain Graph R B',
  'A Local R',
  'B Local R',
  'Trim R',
  'IN Delay R',
  'IN Delay Time R',
  'Input VU Left',
  'Input VU Right',
  'Output Main VU Left',
  'Output Main VU Right',
  'EQ Link Mode',
  'EQ L/R Display',
]);

const MONO_ONLY_CTRLS = new Set([
  'Input VU Mono',
  'Output Main VU Mono',
]);

const OUTPUT_LIST_DRAWER_CTRLS = new Set([
  'Output Show List bg',
  'Output List Expanded',
  'Output List Scroll Expanded',
  'Output List Add',
  'Output List Remove',
  'Output Source',
  'Output Gain',
  'Output Delay',
  'Output Delay Group',
  'Output Delay Time',
  'Output Total Delay Time',
]);

const INPUT_LIST_DRAWER_CTRLS = new Set([
  'Input Show List bg',
  'Input List Expanded',
  'Input List Scroll Expanded',
]);

const ALWAYS_HIDDEN_CTRLS = new Set([
  // Superseded or unimplemented LV1 C++ overlays that would occlude live controls
  'Output Main Out Gain Ghost',
  'Output Main Cue GUI',
  'Pan Others',
  'Pan L',
  'Pan R',
  'UndockPlaceholder',
  'TouchAndClick',
  'TouchAndSlide bg',
  'TouchAndSlide',
  'Slots Delay Comp Exceeded',
  'Input Delay Comp Exceeded Aux',
  'Processing Group',
  'Input Textbox Mic line',
  'Input List Add',
  'Dugan Speech',
  'Output Record',
  'Pan Menu',
]);

function normalizeAuxStripBaseName(rawName: string): string {
  // Collapse "Aux Send Gain GUI 2" / "Aux Send Gain GUI 3" -> "Aux Send Gain GUI"
  return rawName.replace(/\s+[23]$/, '').trim();
}

function isHiddenAuxTemplateCtrl(baseName: string): boolean {
  return (
    baseName === 'Aux Send Pan Others' ||
    baseName === 'Aux Send PanNx Knob' ||
    baseName === 'Aux Send PanMenu' ||
    baseName === 'Aux Send PanMnNx' ||
    baseName === 'Aux Send Pan L' ||
    baseName === 'Aux Send Pan R'
  );
}

/**
 * Transform a raw parsed `EMO-Track` `ParsedGuiTree` into a view-ready tree for `WavesGUITreeRenderer`:
 * 1) Filters stacked `SubViewRect`s (`Aux View 01-08 / 09-16 / 17-24 / 25-32`) to the active Aux page
 *    (except `MCTB` where all 4 sit side-by-side) and disambiguates batch controller names with `#<idx>`.
 * 2) Disambiguates `MTX 1-12` batch controllers with `#0..#11`.
 * 3) Resolves mutually exclusive LV1 C++ ShowHide layers (Bank A/B, Mono/Stereo VUs & right leg,
 *    Mix Buss Input Fader vs Trim, Output/Input List drawers, PluginView top buttons, GEQ Assign).
 */
export function transformEmoTrackTree(
  baseTree: ParsedGuiTree,
  opts: EmoTrackTransformOptions,
): ParsedGuiTree {
  const activeAuxPage = Math.max(0, Math.min(3, Math.round(opts.auxPage)));
  const activeAuxSubView = AUX_SUBVIEW_NAMES[activeAuxPage];
  const isTalkback = opts.subComp === 'MCTB';
  const isMixBussCapable = opts.subComp === 'MCAU' || opts.subComp === 'MCMO';
  const inputListAlwaysVisible = opts.subComp === 'MCDC' || opts.subComp === 'MCMT';

  const filtered: GuiController[] = [];

  for (const ctrl of baseTree.controllers) {
    if (ctrl.primitive === 'NoGUI') continue;

    // 1. SubViewRect batch controllers (Aux Sends & MTX 1-12)
    if (ctrl.subViewName) {
      const auxPageIdx = AUX_SUBVIEW_NAMES.indexOf(ctrl.subViewName as AuxSubViewName);
      if (auxPageIdx >= 0) {
        if (!isTalkback && ctrl.subViewName !== activeAuxSubView) {
          continue;
        }
        const baseName = normalizeAuxStripBaseName(ctrl.name);
        if (isHiddenAuxTemplateCtrl(baseName)) {
          continue;
        }
        const localIdx = ctrl.batchIndex ?? 0;
        const globalAuxIdx = auxPageIdx * 8 + localIdx;
        filtered.push({
          ...ctrl,
          name: `${baseName}#${globalAuxIdx}`,
        });
        continue;
      }

      if (ctrl.subViewName === 'MTX 1-12') {
        if (opts.isStereo && ctrl.name === 'MTX VU Mono') continue;
        if (!opts.isStereo && (ctrl.name === 'MTX VU Left' || ctrl.name === 'MTX VU Right')) {
          continue;
        }
        const slotIdx = ctrl.batchIndex ?? 0;
        filtered.push({
          ...ctrl,
          name: `${ctrl.name}#${slotIdx}`,
        });
        continue;
      }
    }

    // 2. Always-hidden or mutually-exclusive static C++ controls
    if (ALWAYS_HIDDEN_CTRLS.has(ctrl.name)) continue;

    // Input Bank A / B
    if (opts.inputBank === 0 && BANK_B_CTRLS.has(ctrl.name)) continue;
    if (opts.inputBank === 1 && BANK_A_CTRLS.has(ctrl.name)) continue;

    // Mono / Stereo visibility
    if (!opts.isStereo && STEREO_ONLY_CTRLS.has(ctrl.name)) continue;
    if (opts.isStereo && MONO_ONLY_CTRLS.has(ctrl.name)) continue;

    // Mix Buss (MCAU / MCMO): Input Fader vs Digital Trim
    if (isMixBussCapable) {
      if (opts.mixBussActive && (ctrl.name === 'Trim L' || ctrl.name === 'Trim R')) {
        continue;
      }
      if (!opts.mixBussActive && ctrl.name === 'Input Fader') {
        continue;
      }
    }

    // Output Show List drawer
    if (!opts.outputListOpen && OUTPUT_LIST_DRAWER_CTRLS.has(ctrl.name)) {
      continue;
    }

    // Input Show List drawer (on buses where Input List is toggled, not MCDC/MCMT)
    if (!inputListAlwaysVisible && !opts.inputListOpen && INPUT_LIST_DRAWER_CTRLS.has(ctrl.name)) {
      continue;
    }

    // Top bar plugin controls: HidePluginView ("Main"), SideChainPopup, GEQ Assign ("Faders");
    // UndockButton is hidden because all plugins render inline inside Channel (no floating modal).
    if (ctrl.name === 'UndockButton') continue;
    if (ctrl.name === 'HidePluginView' && !opts.pluginViewOpen) continue;
    if (ctrl.name === 'SideChainPopup' && !opts.pluginViewOpen) continue;
    if (ctrl.name === 'GEQ Assign' && !(opts.pluginViewOpen && opts.isGeqPluginActive)) {
      continue;
    }

    // When Plugin View is active, hide all middle Main-view controls (Dynamics, Equalizer,
    // EQ L/R Display, Filters, Aux Sends, MTX) while keeping Channel Input, Rack, Output,
    // and top-bar plugin buttons (Main / SideChain / Faders).
    if (
      opts.pluginViewOpen &&
      ctrl.name !== 'HidePluginView' &&
      ctrl.name !== 'SideChainPopup' &&
      ctrl.name !== 'GEQ Assign' &&
      ctrl.rect.l >= 398 &&
      ctrl.rect.l < 1648
    ) {
      continue;
    }

    // Ensure Output Show List drawer sits above Output Fader/Routing when open
    if (opts.outputListOpen && OUTPUT_LIST_DRAWER_CTRLS.has(ctrl.name)) {
      filtered.push({
        ...ctrl,
        zIndex: ctrl.zIndex + 2000,
      });
      continue;
    }
    if (opts.inputListOpen && !inputListAlwaysVisible && INPUT_LIST_DRAWER_CTRLS.has(ctrl.name)) {
      filtered.push({
        ...ctrl,
        zIndex: ctrl.zIndex + 2000,
      });
      continue;
    }

    filtered.push(ctrl);
  }

  const controllersByName = new Map<string, GuiController>();
  for (const c of filtered) {
    if (c.name) controllersByName.set(c.name, c);
  }

  // Official LV1 EMO-Track GUIXML puts the Plugin View blank-middle base picture
  // (15001 / 15009 / 15014 / 15015) in <Pict_List><AdditionalImageList>.
  const activePicts =
    opts.pluginViewOpen && baseTree.additionalPicts.length > 0
      ? [baseTree.additionalPicts[0]]
      : baseTree.picts;

  return {
    ...baseTree,
    picts: activePicts,
    controllers: filtered,
    controllersByName,
  };
}

export type MobileChannelZoneId = 'input' | 'dyn' | 'eq' | 'aux' | 'output';

export interface MobileChannelZoneDef {
  id: MobileChannelZoneId;
  label: string;
  l: number;
  w: number;
}

/**
 * Natural 5-column vertical slices of official LV1 `EMO-Track` (1920x984),
 * each matching mobile portrait aspect ratio (0.28..0.55) with 1:1 native sprites.
 */
export const MOBILE_CHANNEL_ZONES: ReadonlyArray<MobileChannelZoneDef> = [
  { id: 'input', label: 'Input & Rack', l: 0, w: 396 },
  { id: 'dyn', label: 'Dyn', l: 396, w: 374 },
  { id: 'eq', label: 'EQ', l: 770, w: 540 },
  { id: 'aux', label: 'Aux', l: 1310, w: 336 },
  { id: 'output', label: 'Output', l: 1646, w: 274 },
];

function shiftRectX(rect: { l: number; t: number; w: number; h: number } | undefined, dx: number) {
  if (!rect) return rect;
  return { ...rect, l: rect.l - dx };
}

/**
 * Slice a transformed `EMO-Track` `ParsedGuiTree` horizontally to a single mobile column zone
 * by shifting base pictures, controller rects, text windows, and marker bounds by `-zone.l`.
 */
export function sliceEmoTrackZone(
  tree: ParsedGuiTree,
  zone: MobileChannelZoneDef,
): ParsedGuiTree {
  const x0 = zone.l;
  const x1 = zone.l + zone.w;
  const slicedCtrls: GuiController[] = [];

  for (const ctrl of tree.controllers) {
    const cx = ctrl.rect.l + ctrl.rect.w * 0.5;
    const overlaps = ctrl.rect.l < x1 + 4 && ctrl.rect.l + ctrl.rect.w > x0 - 4;
    if (!overlaps || cx < x0 - 24 || cx > x1 + 24) continue;

    slicedCtrls.push({
      ...ctrl,
      rect: { ...ctrl.rect, l: ctrl.rect.l - x0 },
      drawArea: shiftRectX(ctrl.drawArea, x0),
      backgroundPictRect: shiftRectX(ctrl.backgroundPictRect, x0),
      thumbMovementArea: shiftRectX(ctrl.thumbMovementArea, x0),
      textWin: ctrl.textWin
        ? { ...ctrl.textWin, rect: shiftRectX(ctrl.textWin.rect, x0) }
        : undefined,
      directTextWins: ctrl.directTextWins?.map((tw) => ({
        ...tw,
        rect: shiftRectX(tw.rect, x0),
      })),
      params: ctrl.params.map((p) =>
        p.bitmapRect ? { ...p, bitmapRect: shiftRectX(p.bitmapRect, x0) } : p,
      ),
    });
  }

  const controllersByName = new Map<string, GuiController>();
  for (const c of slicedCtrls) {
    if (c.name) controllersByName.set(c.name, c);
  }

  const slicedPicts = tree.picts.map((p) => ({
    ...p,
    rect: p.rect
      ? { ...p.rect, l: p.rect.l - x0 }
      : { l: -x0, t: 0, w: tree.viewRect.w, h: tree.viewRect.h },
  }));

  return {
    ...tree,
    viewRect: { l: 0, t: 0, w: zone.w, h: tree.viewRect.h },
    picts: slicedPicts,
    controllers: slicedCtrls,
    controllersByName,
  };
}
