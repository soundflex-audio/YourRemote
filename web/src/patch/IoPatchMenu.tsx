import React, { useMemo, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  stripShortNumber,
  trackKey,
  type PatchChannelInfo,
  type PatchDeviceInfo,
  type PatchSnapshot,
  type StripState,
  type TrackId,
} from '../types';
import { useUiStore } from '../stores/uiStore';
import type { PatchChangeRequest, PatchTabId, PatchTapPoint } from './contract';
import {
  PATCH_TAP_META,
  PATCH_TAP_POINTS,
  PATCH_TRACK_TYPE,
  buildPatchChangeWithConflicts,
  findInputSourceForTrack,
  findOutputOccupant,
  findSideChainSource,
  formatCompactEndpointLabel,
  makeChannelInputEndpoint,
  makeIoInputEndpoint,
  makeIoOutputEndpoint,
  makePatchAssignment,
  makeSideChainDstEndpoint,
  makeSideChainSrcEndpoint,
  makeTrackOutputSrcEndpoint,
} from './patchModel';
import './patchShared.css';

interface IoPatchMenuBaseProps {
  snapshot: PatchSnapshot;
  strips: ReadonlyArray<StripState>;
  track: TrackId;
  onRequestPatchChange?: (req: PatchChangeRequest) => void;
  onOpenPatchTab?: (tab: PatchTabId) => void;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  disabled?: boolean;
  extraMenuContent?: React.ReactNode;
  children: React.ReactNode;
}

export interface InputIoPatchMenuProps extends IoPatchMenuBaseProps {
  mode: 'input';
  trackChannels: number;
  bank: 0 | 1;
  leg: 0 | 1;
}

export interface OutputIoPatchMenuProps extends IoPatchMenuBaseProps {
  mode: 'output';
  trackChannels: number;
  defaultTap?: PatchTapPoint;
}

export interface SideChainIoPatchMenuProps extends IoPatchMenuBaseProps {
  mode: 'sidechain';
  slot: number;
}

export type IoPatchMenuProps =
  | InputIoPatchMenuProps
  | OutputIoPatchMenuProps
  | SideChainIoPatchMenuProps;

type LegScope = 'pair' | 0 | 1;

/** LV1 submenu chunk size (16 items per chunk). */
const LV1_MENU_CHUNK_SIZE = 16;

function getDeviceBaseName(dev: PatchDeviceInfo): string {
  return dev.name.trim() || dev.model.trim() || `Device ${dev.assign_idx + 1}`;
}

function getDeviceMenuLabel(dev: PatchDeviceInfo): string {
  const base = getDeviceBaseName(dev);
  return dev.online ? base : `${base} [down]`;
}

function formatNativeSingleChannelLabel(ch: PatchChannelInfo): string {
  const domain = (ch.domain ?? '').trim();
  const connector = (ch.connector ?? '').trim();
  const label = (ch.label ?? '').trim();
  const parts = [domain, connector, label].filter((p) => p.length > 0);
  if (parts.length > 0) return parts.join(' ');
  const s = ch.short_name.trim();
  const f = ch.friendly_name.trim();
  return f || s || `Ch ${ch.index + 1}`;
}

function formatNativePairChannelLabel(cL: PatchChannelInfo, cR: PatchChannelInfo): string {
  const domL = (cL.domain ?? '').trim();
  const connL = (cL.connector ?? '').trim();
  const lblL = (cL.label ?? '').trim() || String(cL.index + 1);
  const domR = (cR.domain ?? '').trim();
  const connR = (cR.connector ?? '').trim();
  const lblR = (cR.label ?? '').trim() || String(cR.index + 1);

  if (domL === domR && connL === connR) {
    const prefix = [domL, connL].filter((p) => p.length > 0).join(' ');
    return prefix ? `${prefix} ${lblL}+${lblR}` : `${lblL}+${lblR}`;
  }
  return `${formatNativeSingleChannelLabel(cL)} + ${formatNativeSingleChannelLabel(cR)}`;
}

interface ChannelMenuEntry {
  key: string;
  startIdx: number;
  endIdx: number;
  label: string;
  isCurrent: boolean;
  occupiedText?: string | null;
  onSelect: () => void;
}

interface ChannelMenuChunk {
  label: string;
  hasCurrent: boolean;
  items: ChannelMenuEntry[];
}

function chunkChannelEntries(entries: ChannelMenuEntry[]): ChannelMenuChunk[] {
  const chunks: ChannelMenuChunk[] = [];
  for (let i = 0; i < entries.length; i += LV1_MENU_CHUNK_SIZE) {
    const slice = entries.slice(i, i + LV1_MENU_CHUNK_SIZE);
    const firstNum = slice[0].startIdx + 1;
    const lastNum = slice[slice.length - 1].endIdx + 1;
    chunks.push({
      label: `Ch ${firstNum}-${lastNum}`,
      hasCurrent: slice.some((item) => item.isCurrent),
      items: slice,
    });
  }
  return chunks;
}

/**
 * Reusable LV1 V17 flat cascading Radix menu for patching:
 * - Hardware Input (`mode="input"`): Stereo tracks default to LV1-native L+R stereo pairs
 *   (`Analog Mic/Line 1+2`, chunked by 16 as `Ch 1-32` / `Ch 33-40`), with `Ctrl+Click` or
 *   in-menu toggle to switch to single-leg `L Only` / `R Only`;
 * - Hardware Output / Direct Out (`mode="output"`): Stereo tracks default to L+R stereo pairs
 *   with `INP/PRE/PST/PSP` tap selector, single-leg toggle, and occupancy badges;
 * - SideChain Key (`mode="sidechain"`): `Not Connected` + grouped track categories (`dst_extra=1`).
 */
export const IoPatchMenu: React.FC<IoPatchMenuProps> = (props) => {
  const {
    snapshot,
    strips,
    track,
    onRequestPatchChange,
    onOpenPatchTab,
    side = 'bottom',
    align = 'start',
    disabled = false,
    children,
  } = props;

  const [open, setOpen] = useState(false);
  const [selectedTap, setSelectedTap] = useState<PatchTapPoint>(
    props.mode === 'output' ? (props.defaultTap ?? 'PST') : 'PST',
  );
  const [legScope, setLegScope] = useState<LegScope>('pair');
  const nextOpenSingleLegRef = useRef(false);

  const trackStrip = useMemo(
    () =>
      strips.find(
        (s) => s.id.track_type === track.track_type && s.id.index === track.index,
      ),
    [strips, track.track_type, track.index],
  );
  const trackLabel = trackStrip
    ? `${stripShortNumber(trackStrip.id)} ${trackStrip.name}`
    : `${stripShortNumber(track)}`;

  const inputDevices = useMemo(
    () => snapshot.devices.filter((d) => d.in_channels.length > 0),
    [snapshot.devices],
  );
  const outputDevices = useMemo(
    () => snapshot.devices.filter((d) => d.out_channels.length > 0),
    [snapshot.devices],
  );

  // SideChain candidate groups (Channels, Groups, FX, Monitors, Matrix, Main)
  const sideChainGroups = useMemo(() => {
    if (props.mode !== 'sidechain') return [];
    const selfKey = trackKey(track);
    const defs: Array<{ id: string; label: string; types: number[] }> = [
      { id: 'ch', label: 'Channels', types: [PATCH_TRACK_TYPE.CH] },
      { id: 'gp', label: 'Groups', types: [PATCH_TRACK_TYPE.GP] },
      { id: 'fx', label: 'FX', types: [PATCH_TRACK_TYPE.FX] },
      { id: 'mon', label: 'Monitors', types: [PATCH_TRACK_TYPE.MON] },
      { id: 'mtx', label: 'Matrix', types: [PATCH_TRACK_TYPE.MTX] },
      {
        id: 'main',
        label: 'Main',
        types: [PATCH_TRACK_TYPE.MAIN, PATCH_TRACK_TYPE.CENTER, PATCH_TRACK_TYPE.MONO],
      },
    ];
    return defs
      .map((def) => ({
        id: def.id,
        label: def.label,
        items: strips
          .filter(
            (s) => def.types.includes(s.id.track_type) && trackKey(s.id) !== selfKey,
          )
          .sort((a, b) =>
            a.id.track_type !== b.id.track_type
              ? a.id.track_type - b.id.track_type
              : a.id.index - b.id.index,
          ),
      }))
      .filter((g) => g.items.length > 0);
  }, [props.mode, strips, track.track_type, track.index]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      if (props.mode === 'input') {
        const isStereo = props.trackChannels >= 2;
        if (!isStereo) {
          setLegScope(0);
        } else if (nextOpenSingleLegRef.current) {
          setLegScope(props.leg);
        } else {
          setLegScope('pair');
        }
      } else if (props.mode === 'output') {
        setLegScope(props.trackChannels >= 2 ? 'pair' : 0);
      }
      nextOpenSingleLegRef.current = false;
    }
    setOpen(nextOpen);
  };

  const emitChange = (req: PatchChangeRequest) => {
    setOpen(false);
    onRequestPatchChange?.(req);
  };

  const renderDeviceEntries = (dev: PatchDeviceInfo, entries: ChannelMenuEntry[]) => {
    const itemClass = (entry: ChannelMenuEntry) =>
      `lv1-menu-item${entry.isCurrent ? ' is-current' : ''}${!dev.online ? ' yr-io-menu-item-muted' : ''}`;

    if (entries.length > LV1_MENU_CHUNK_SIZE) {
      const chunks = chunkChannelEntries(entries);
      return chunks.map((chunk) => (
        <DropdownMenu.Sub key={`${dev.assign_idx}_${chunk.label}`}>
          <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
            <span className="yr-io-menu-check">{chunk.hasCurrent ? '✓' : ''}</span>
            <span className="lv1-menu-item-label">{chunk.label}</span>
            <span className="lv1-menu-arrow">▸</span>
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent
              className="lv1-menu-content yr-io-menu-subcontent"
              sideOffset={2}
              collisionPadding={8}
              onClick={(e) => e.stopPropagation()}
            >
              {chunk.items.map((entry) => (
                <DropdownMenu.Item
                  key={entry.key}
                  className={itemClass(entry)}
                  onSelect={entry.onSelect}
                >
                  <span className="yr-io-menu-check">{entry.isCurrent ? '✓' : ''}</span>
                  <span className="lv1-menu-item-label">{entry.label}</span>
                  {entry.occupiedText && (
                    <span className="yr-io-menu-tag is-occupied">{entry.occupiedText}</span>
                  )}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
      ));
    }

    return entries.map((entry) => (
      <DropdownMenu.Item
        key={entry.key}
        className={itemClass(entry)}
        onSelect={entry.onSelect}
      >
        <span className="yr-io-menu-check">{entry.isCurrent ? '✓' : ''}</span>
        <span className="lv1-menu-item-label">{entry.label}</span>
        {entry.occupiedText && (
          <span className="yr-io-menu-tag is-occupied">{entry.occupiedText}</span>
        )}
      </DropdownMenu.Item>
    ));
  };

  // --- Mode 1: Hardware Input ---
  const renderInputMenu = (p: InputIoPatchMenuProps) => {
    const isStereo = p.trackChannels >= 2;
    const effectiveScope: LegScope = isStereo ? legScope : 0;
    const isPairMode = effectiveScope === 'pair';
    const singleLeg: 0 | 1 = effectiveScope === 1 ? 1 : 0;

    const bankLabel = p.bank === 1 ? 'Input B' : 'Input A';
    const curLeftAsgn = findInputSourceForTrack(snapshot, track, p.bank, 0);
    const curRightAsgn = isStereo
      ? findInputSourceForTrack(snapshot, track, p.bank, 1)
      : null;
    const curLegAsgn = singleLeg === 1 ? curRightAsgn : curLeftAsgn;
    const hasAnyCur = isPairMode ? Boolean(curLeftAsgn || curRightAsgn) : Boolean(curLegAsgn);

    const handleDisconnect = () => {
      if (isPairMode) {
        const toRemove = [curLeftAsgn, curRightAsgn].filter(
          (a): a is NonNullable<typeof a> => a !== null,
        );
        if (toRemove.length === 0) return;
        emitChange({
          title: `Disconnect ${trackLabel} ${bankLabel} (L+R)`,
          unassign: toRemove,
          assign: [],
          conflicts: [],
        });
        return;
      }
      if (!curLegAsgn) return;
      const legText = isStereo ? (singleLeg === 1 ? ' (R)' : ' (L)') : '';
      emitChange({
        title: `Disconnect ${trackLabel} ${bankLabel}${legText}`,
        unassign: [curLegAsgn],
        assign: [],
        conflicts: [],
      });
    };

    const handlePickSingle = (dev: PatchDeviceInfo, chIdx: number) => {
      const legText = isStereo ? (singleLeg === 1 ? ' (R)' : ' (L)') : '';
      const next = makePatchAssignment(
        makeIoInputEndpoint(dev.assign_idx, chIdx),
        makeChannelInputEndpoint(track, p.bank, singleLeg),
      );
      emitChange(
        buildPatchChangeWithConflicts(
          snapshot,
          strips,
          [],
          [next],
          `Reassign ${trackLabel} ${bankLabel}${legText}`,
        ),
      );
    };

    const handlePickPair = (dev: PatchDeviceInfo, leftIdx: number, rightIdx: number) => {
      const nextL = makePatchAssignment(
        makeIoInputEndpoint(dev.assign_idx, leftIdx),
        makeChannelInputEndpoint(track, p.bank, 0),
      );
      const nextR = makePatchAssignment(
        makeIoInputEndpoint(dev.assign_idx, rightIdx),
        makeChannelInputEndpoint(track, p.bank, 1),
      );
      emitChange(
        buildPatchChangeWithConflicts(
          snapshot,
          strips,
          [],
          [nextL, nextR],
          `Reassign ${trackLabel} ${bankLabel} (L+R)`,
        ),
      );
    };

    return (
      <>
        <DropdownMenu.Item
          className={`lv1-menu-item${!hasAnyCur ? ' is-current' : ''}`}
          disabled={!hasAnyCur}
          onSelect={handleDisconnect}
        >
          <span className="yr-io-menu-check">{!hasAnyCur ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">None</span>
        </DropdownMenu.Item>

        {isStereo && (
          <div
            className="yr-io-menu-mode-row"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={`yr-io-menu-mode-btn${effectiveScope === 'pair' ? ' is-active' : ''}`}
              onClick={() => setLegScope('pair')}
            >
              L+R Pair
            </button>
            <button
              type="button"
              className={`yr-io-menu-mode-btn${effectiveScope === 0 ? ' is-active' : ''}`}
              onClick={() => setLegScope(0)}
            >
              L Only
            </button>
            <button
              type="button"
              className={`yr-io-menu-mode-btn${effectiveScope === 1 ? ' is-active' : ''}`}
              onClick={() => setLegScope(1)}
            >
              R Only
            </button>
          </div>
        )}

        <div className="yr-io-menu-sep" />

        {inputDevices.length === 0 ? (
          <div className="yr-io-menu-empty">No input devices</div>
        ) : (
          inputDevices.map((dev) => {
            const entries: ChannelMenuEntry[] = [];
            if (isPairMode) {
              for (let i = 0; i + 1 < dev.in_channels.length; i += 2) {
                const cL = dev.in_channels[i];
                const cR = dev.in_channels[i + 1];
                const isCurPair =
                  curLeftAsgn?.src.track_idx === dev.assign_idx &&
                  curLeftAsgn?.src.sec_idx === cL.index &&
                  curRightAsgn?.src.track_idx === dev.assign_idx &&
                  curRightAsgn?.src.sec_idx === cR.index;
                entries.push({
                  key: `in_pair_${dev.assign_idx}_${cL.index}_${cR.index}`,
                  startIdx: cL.index,
                  endIdx: cR.index,
                  label: formatNativePairChannelLabel(cL, cR),
                  isCurrent: isCurPair,
                  onSelect: () => handlePickPair(dev, cL.index, cR.index),
                });
              }
            } else {
              for (const ch of dev.in_channels) {
                const isCur =
                  curLegAsgn?.src.track_idx === dev.assign_idx &&
                  curLegAsgn?.src.sec_idx === ch.index;
                entries.push({
                  key: `in_single_${dev.assign_idx}_${ch.index}`,
                  startIdx: ch.index,
                  endIdx: ch.index,
                  label: formatNativeSingleChannelLabel(ch),
                  isCurrent: isCur,
                  onSelect: () => handlePickSingle(dev, ch.index),
                });
              }
            }

            if (entries.length === 0) return null;

            const deviceHasCurrent = isPairMode
              ? curLeftAsgn?.src.track_idx === dev.assign_idx ||
                curRightAsgn?.src.track_idx === dev.assign_idx
              : curLegAsgn?.src.track_idx === dev.assign_idx;

            return (
              <DropdownMenu.Sub key={`${dev.gender}_${dev.assign_idx}_${dev.mac}`}>
                <DropdownMenu.SubTrigger
                  className={`lv1-menu-item lv1-menu-subtrigger${!dev.online ? ' yr-io-menu-item-down' : ''}`}
                >
                  <span className="yr-io-menu-check">{deviceHasCurrent ? '✓' : ''}</span>
                  <span className="lv1-menu-item-label">{getDeviceMenuLabel(dev)}</span>
                  <span className="lv1-menu-arrow">▸</span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent
                    className="lv1-menu-content yr-io-menu-subcontent"
                    sideOffset={2}
                    collisionPadding={8}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {renderDeviceEntries(dev, entries)}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            );
          })
        )}

        {onOpenPatchTab && (
          <>
            <div className="yr-io-menu-sep" />
            <DropdownMenu.Item
              className="lv1-menu-item yr-io-menu-item-action"
              onSelect={() => {
                setOpen(false);
                onOpenPatchTab(p.bank === 1 ? 'inputB' : 'inputA');
              }}
            >
              <span className="yr-io-menu-check" />
              <span className="lv1-menu-item-label">Open in Patch</span>
            </DropdownMenu.Item>
          </>
        )}
        {props.extraMenuContent && (
          <>
            <div className="yr-io-menu-sep" />
            {props.extraMenuContent}
          </>
        )}
      </>
    );
  };

  // --- Mode 2: Hardware Output / Direct Out ---
  const renderOutputMenu = (p: OutputIoPatchMenuProps) => {
    const isStereo = p.trackChannels >= 2;
    const effectiveScope: LegScope = isStereo ? legScope : 0;
    const isPairMode = effectiveScope === 'pair';
    const singleLeg: 0 | 1 = effectiveScope === 1 ? 1 : 0;
    const isChannelDirectOut = track.track_type === PATCH_TRACK_TYPE.CH;
    const activeTap: PatchTapPoint = isChannelDirectOut ? selectedTap : 'PST';

    const handlePickSingleOut = (dev: PatchDeviceInfo, chIdx: number, leg: 0 | 1) => {
      const occ = findOutputOccupant(snapshot, dev.assign_idx, chIdx);
      const isSelfSameLeg =
        occ &&
        occ.src.track_type === track.track_type &&
        occ.src.track_idx === track.index &&
        (occ.src.sec_idx >= 0 ? occ.src.sec_idx : 0) === leg;

      if (isSelfSameLeg && occ) {
        emitChange({
          title: `Disconnect ${trackLabel} Output`,
          unassign: [occ],
          assign: [],
          conflicts: [],
        });
        return;
      }

      const next = makePatchAssignment(
        makeTrackOutputSrcEndpoint(track, activeTap, leg),
        makeIoOutputEndpoint(dev.assign_idx, chIdx),
      );
      emitChange(
        buildPatchChangeWithConflicts(
          snapshot,
          strips,
          [],
          [next],
          `Assign ${trackLabel} Output`,
        ),
      );
    };

    const handlePickPairOut = (dev: PatchDeviceInfo, leftIdx: number, rightIdx: number) => {
      const occL = findOutputOccupant(snapshot, dev.assign_idx, leftIdx);
      const occR = findOutputOccupant(snapshot, dev.assign_idx, rightIdx);
      const isSelfPair =
        occL &&
        occR &&
        occL.src.track_type === track.track_type &&
        occL.src.track_idx === track.index &&
        (occL.src.sec_idx >= 0 ? occL.src.sec_idx : 0) === 0 &&
        occR.src.track_type === track.track_type &&
        occR.src.track_idx === track.index &&
        (occR.src.sec_idx >= 0 ? occR.src.sec_idx : 0) === 1;

      if (isSelfPair) {
        emitChange({
          title: `Disconnect ${trackLabel} Stereo Output (L+R)`,
          unassign: [occL, occR],
          assign: [],
          conflicts: [],
        });
        return;
      }

      const nextL = makePatchAssignment(
        makeTrackOutputSrcEndpoint(track, activeTap, 0),
        makeIoOutputEndpoint(dev.assign_idx, leftIdx),
      );
      const nextR = makePatchAssignment(
        makeTrackOutputSrcEndpoint(track, activeTap, 1),
        makeIoOutputEndpoint(dev.assign_idx, rightIdx),
      );
      emitChange(
        buildPatchChangeWithConflicts(
          snapshot,
          strips,
          [],
          [nextL, nextR],
          `Assign ${trackLabel} Stereo Output (L+R)`,
        ),
      );
    };

    return (
      <>
        <div className="yr-io-menu-header">
          {trackLabel} {isChannelDirectOut ? 'Direct Out' : 'Hardware Output'}
        </div>

        {isChannelDirectOut && (
          <div
            className="yr-io-menu-tap-row"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <span className="yr-io-menu-tap-label">Tap</span>
            {PATCH_TAP_POINTS.map((tap) => {
              const meta = PATCH_TAP_META[tap];
              const active = selectedTap === tap;
              return (
                <button
                  key={tap}
                  type="button"
                  className={`yr-io-menu-tap-btn${active ? ' is-active' : ''}`}
                  style={
                    active
                      ? { background: meta.color, borderColor: meta.color }
                      : { color: meta.color }
                  }
                  onClick={() => setSelectedTap(tap)}
                >
                  {meta.label}
                </button>
              );
            })}
          </div>
        )}

        {isStereo && (
          <div
            className="yr-io-menu-mode-row"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={`yr-io-menu-mode-btn${effectiveScope === 'pair' ? ' is-active' : ''}`}
              onClick={() => setLegScope('pair')}
            >
              L+R Pair
            </button>
            <button
              type="button"
              className={`yr-io-menu-mode-btn${effectiveScope === 0 ? ' is-active' : ''}`}
              onClick={() => setLegScope(0)}
            >
              L Only
            </button>
            <button
              type="button"
              className={`yr-io-menu-mode-btn${effectiveScope === 1 ? ' is-active' : ''}`}
              onClick={() => setLegScope(1)}
            >
              R Only
            </button>
          </div>
        )}

        {outputDevices.length === 0 ? (
          <div className="yr-io-menu-empty">No output devices</div>
        ) : (
          outputDevices.map((dev) => {
            const entries: ChannelMenuEntry[] = [];
            if (isPairMode) {
              for (let i = 0; i + 1 < dev.out_channels.length; i += 2) {
                const cL = dev.out_channels[i];
                const cR = dev.out_channels[i + 1];
                const occL = findOutputOccupant(snapshot, dev.assign_idx, cL.index);
                const occR = findOutputOccupant(snapshot, dev.assign_idx, cR.index);
                const isSelfPair = Boolean(
                  occL &&
                    occR &&
                    occL.src.track_type === track.track_type &&
                    occL.src.track_idx === track.index &&
                    (occL.src.sec_idx >= 0 ? occL.src.sec_idx : 0) === 0 &&
                    occR.src.track_type === track.track_type &&
                    occR.src.track_idx === track.index &&
                    (occR.src.sec_idx >= 0 ? occR.src.sec_idx : 0) === 1,
                );
                const firstOcc = occL ?? occR;
                const occText =
                  !isSelfPair && firstOcc
                    ? formatCompactEndpointLabel(firstOcc.src, snapshot, strips)
                    : null;
                entries.push({
                  key: `out_pair_${dev.assign_idx}_${cL.index}_${cR.index}`,
                  startIdx: cL.index,
                  endIdx: cR.index,
                  label: formatNativePairChannelLabel(cL, cR),
                  isCurrent: isSelfPair,
                  occupiedText: occText,
                  onSelect: () => handlePickPairOut(dev, cL.index, cR.index),
                });
              }
            } else {
              for (const ch of dev.out_channels) {
                const occ = findOutputOccupant(snapshot, dev.assign_idx, ch.index);
                const isSelf = Boolean(
                  occ &&
                    occ.src.track_type === track.track_type &&
                    occ.src.track_idx === track.index &&
                    (occ.src.sec_idx >= 0 ? occ.src.sec_idx : 0) === singleLeg,
                );
                const occText =
                  !isSelf && occ
                    ? formatCompactEndpointLabel(occ.src, snapshot, strips)
                    : null;
                entries.push({
                  key: `out_single_${dev.assign_idx}_${ch.index}`,
                  startIdx: ch.index,
                  endIdx: ch.index,
                  label: formatNativeSingleChannelLabel(ch),
                  isCurrent: isSelf,
                  occupiedText: occText,
                  onSelect: () => handlePickSingleOut(dev, ch.index, singleLeg),
                });
              }
            }

            if (entries.length === 0) return null;
            const deviceHasCurrent = entries.some((e) => e.isCurrent);

            return (
              <DropdownMenu.Sub key={`${dev.gender}_${dev.assign_idx}_${dev.mac}`}>
                <DropdownMenu.SubTrigger
                  className={`lv1-menu-item lv1-menu-subtrigger${!dev.online ? ' yr-io-menu-item-down' : ''}`}
                >
                  <span className="yr-io-menu-check">{deviceHasCurrent ? '✓' : ''}</span>
                  <span className="lv1-menu-item-label">{getDeviceMenuLabel(dev)}</span>
                  <span className="lv1-menu-arrow">▸</span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent
                    className="lv1-menu-content yr-io-menu-subcontent"
                    sideOffset={2}
                    collisionPadding={8}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {renderDeviceEntries(dev, entries)}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            );
          })
        )}

        {onOpenPatchTab && (
          <>
            <div className="yr-io-menu-sep" />
            <DropdownMenu.Item
              className="lv1-menu-item yr-io-menu-item-action"
              onSelect={() => {
                setOpen(false);
                onOpenPatchTab('output');
              }}
            >
              <span className="yr-io-menu-check" />
              <span className="lv1-menu-item-label">Open in Patch</span>
            </DropdownMenu.Item>
          </>
        )}
      </>
    );
  };

  // --- Mode 3: SideChain Key ---
  const renderSideChainMenu = (p: SideChainIoPatchMenuProps) => {
    const curAsgn = findSideChainSource(snapshot, track, p.slot);

    const handleDisconnect = () => {
      if (!curAsgn) return;
      emitChange({
        title: `Disconnect ${trackLabel} SideChain Key`,
        unassign: [curAsgn],
        assign: [],
        conflicts: [],
      });
    };

    const handlePickSource = (srcStrip: StripState) => {
      const next = makePatchAssignment(
        makeSideChainSrcEndpoint(srcStrip.id),
        makeSideChainDstEndpoint(track, p.slot),
      );
      emitChange(
        buildPatchChangeWithConflicts(
          snapshot,
          strips,
          curAsgn ? [curAsgn] : [],
          [next],
          `Assign ${trackLabel} SideChain Key`,
        ),
      );
    };

    return (
      <>
        <div className="yr-io-menu-header">
          {trackLabel} Slot {p.slot + 1} SideChain Key
        </div>

        <DropdownMenu.Item
          className={`lv1-menu-item${curAsgn ? ' yr-io-menu-item-danger' : ' is-current'}`}
          disabled={!curAsgn}
          onSelect={handleDisconnect}
        >
          <span className="yr-io-menu-check">{!curAsgn ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">Not Connected</span>
        </DropdownMenu.Item>

        <div className="yr-io-menu-sep" />

        {sideChainGroups.length === 0 ? (
          <div className="yr-io-menu-empty">No key sources</div>
        ) : (
          sideChainGroups.map((group) => (
            <DropdownMenu.Sub key={group.id}>
              <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
                <span className="yr-io-menu-check" />
                <span className="lv1-menu-item-label">{group.label}</span>
                <span className="lv1-menu-arrow">▸</span>
              </DropdownMenu.SubTrigger>
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent
                  className="lv1-menu-content yr-io-menu-subcontent"
                  sideOffset={2}
                  collisionPadding={8}
                  onClick={(e) => e.stopPropagation()}
                >
                  {group.items.map((st) => {
                    const isCur =
                      curAsgn?.src.track_type === st.id.track_type &&
                      curAsgn?.src.track_idx === st.id.index;
                    const num = stripShortNumber(st.id);
                    const display =
                      st.name && st.name !== num ? `${num} ${st.name}` : num;
                    return (
                      <DropdownMenu.Item
                        key={trackKey(st.id)}
                        className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
                        onSelect={() => handlePickSource(st)}
                      >
                        <span className="yr-io-menu-check">{isCur ? '✓' : ''}</span>
                        <span className="lv1-menu-item-label">{display}</span>
                      </DropdownMenu.Item>
                    );
                  })}
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            </DropdownMenu.Sub>
          ))
        )}

        {onOpenPatchTab && (
          <>
            <div className="yr-io-menu-sep" />
            <DropdownMenu.Item
              className="lv1-menu-item yr-io-menu-item-action"
              onSelect={() => {
                setOpen(false);
                onOpenPatchTab('internal');
              }}
            >
              <span className="yr-io-menu-check" />
              <span className="lv1-menu-item-label">Open in Patch</span>
            </DropdownMenu.Item>
          </>
        )}
      </>
    );
  };

  if (disabled) {
    return <>{children}</>;
  }

  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={handleOpenChange}>
      <DropdownMenu.Trigger
        asChild
        onPointerDown={(e) => {
          nextOpenSingleLegRef.current = Boolean(
            e.ctrlKey || e.metaKey || useUiStore.getState().ctrlHeld,
          );
        }}
      >
        {children}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="lv1-menu-content yr-io-menu-content"
          side={side}
          align={align}
          sideOffset={4}
          collisionPadding={8}
          onClick={(e) => e.stopPropagation()}
        >
          {props.mode === 'input'
            ? renderInputMenu(props)
            : props.mode === 'output'
              ? renderOutputMenu(props)
              : renderSideChainMenu(props)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};
