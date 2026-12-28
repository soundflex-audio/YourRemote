import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  trackKey,
  type CustomLayoutsState,
  type MixerOp,
  type MixerViewId,
  type StripState,
  type TrackId,
} from '../types';

export interface FactoryLayerRef {
  id: string;
  label: string;
  strips: ReadonlyArray<StripState | null>;
}

export interface CustomSlotContext {
  view: MixerViewId;
  page: number;
  slot: number;
  currentSlots: ReadonlyArray<TrackId | null>;
  allStrips: ReadonlyArray<StripState>;
  factoryLayers: ReadonlyArray<FactoryLayerRef>;
  customLayouts: CustomLayoutsState;
  onOp: (op: MixerOp) => void;
}

const CHUNK_SIZE = 16;

function sortByIndex(strips: StripState[]): StripState[] {
  return strips.slice().sort((a, b) => a.id.index - b.id.index);
}

function renderChunkedTracks(
  labelPrefix: string,
  items: ReadonlyArray<StripState>,
  currentKey: string | null,
  onPick: (track: TrackId) => void,
): React.ReactNode {
  if (items.length <= CHUNK_SIZE) {
    return items.map((st) => {
      const k = trackKey(st.id);
      const isCur = k === currentKey;
      return (
        <DropdownMenu.Item
          key={k}
          className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
          onSelect={() => onPick(st.id)}
        >
          <span className="yr-io-menu-check">{isCur ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{st.name}</span>
        </DropdownMenu.Item>
      );
    });
  }
  const chunks: Array<{ label: string; rows: StripState[] }> = [];
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const slice = items.slice(i, i + CHUNK_SIZE);
    chunks.push({
      label: `${labelPrefix} ${i + 1}-${i + slice.length}`,
      rows: slice,
    });
  }
  return chunks.map((chunk) => (
    <DropdownMenu.Sub key={chunk.label}>
      <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
        <span className="yr-io-menu-check" />
        <span className="lv1-menu-item-label">{chunk.label}</span>
        <span className="lv1-menu-arrow">▸</span>
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.SubContent
          className="lv1-menu-content yr-io-menu-subcontent"
          sideOffset={2}
          collisionPadding={8}
        >
          {chunk.rows.map((st) => {
            const k = trackKey(st.id);
            const isCur = k === currentKey;
            return (
              <DropdownMenu.Item
                key={k}
                className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
                onSelect={() => onPick(st.id)}
              >
                <span className="yr-io-menu-check">{isCur ? '✓' : ''}</span>
                <span className="lv1-menu-item-label">{st.name}</span>
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  ));
}

/**
 * Shared LV1 v17 Custom Layout menu items (None, Clear Page, Copy from Factory /
 * Mixer 1 / Mixer 2 Custom Layers, Insert empty strip, Channels, Groups, Fx,
 * Mon, Matrix, LR/C/M, Cue, Talk Back, Link).
 */
export const CustomLayoutMenuItems: React.FC<{
  ctx: CustomSlotContext;
  currentTrack: TrackId | null;
}> = ({ ctx, currentTrack }) => {
  const { view, page, slot, currentSlots, allStrips, factoryLayers, customLayouts, onOp } = ctx;
  const currentKey = currentTrack ? trackKey(currentTrack) : null;

  const setSlot = (track: TrackId | null) => {
    onOp({ op: 'set_custom_layer_slot', view, page, slot, track });
  };

  const copySlots = (srcSlots: ReadonlyArray<TrackId | null>) => {
    for (let i = 0; i < 16; i += 1) {
      onOp({
        op: 'set_custom_layer_slot',
        view,
        page,
        slot: i,
        track: srcSlots[i] ?? null,
      });
    }
  };

  const handleInsertEmptyStrip = () => {
    const next: Array<TrackId | null> = Array.from({ length: 16 }, (_, i) => currentSlots[i] ?? null);
    for (let i = 15; i > slot; i -= 1) {
      next[i] = next[i - 1] ?? null;
    }
    next[slot] = null;
    copySlots(next);
  };

  const channels = sortByIndex(allStrips.filter((s) => s.id.track_type === 0));
  const groups = sortByIndex(allStrips.filter((s) => s.id.track_type === 1));
  const fx = sortByIndex(allStrips.filter((s) => s.id.track_type === 2));
  const mon = sortByIndex(allStrips.filter((s) => s.id.track_type === 25));
  const matrix = sortByIndex(allStrips.filter((s) => s.id.track_type === 6));
  const lr = allStrips.find((s) => s.id.track_type === 3) ?? null;
  const center = allStrips.find((s) => s.id.track_type === 4) ?? null;
  const mono = allStrips.find((s) => s.id.track_type === 5) ?? null;
  const cue = allStrips.find((s) => s.id.track_type === 7) ?? null;
  const talkback = allStrips.find((s) => s.id.track_type === 8) ?? null;
  const links = sortByIndex(allStrips.filter((s) => s.id.track_type === 12));

  const renderTrackCategorySub = (
    label: string,
    items: ReadonlyArray<StripState>,
    prefix: string,
  ) => {
    if (items.length === 0) return null;
    const hasCur = currentKey !== null && items.some((s) => trackKey(s.id) === currentKey);
    return (
      <DropdownMenu.Sub key={label}>
        <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
          <span className="yr-io-menu-check">{hasCur ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{label}</span>
          <span className="lv1-menu-arrow">▸</span>
        </DropdownMenu.SubTrigger>
        <DropdownMenu.Portal>
          <DropdownMenu.SubContent
            className="lv1-menu-content yr-io-menu-subcontent"
            sideOffset={2}
            collisionPadding={8}
          >
            {renderChunkedTracks(prefix, items, currentKey, setSlot)}
          </DropdownMenu.SubContent>
        </DropdownMenu.Portal>
      </DropdownMenu.Sub>
    );
  };

  return (
    <>
      <DropdownMenu.Item
        className={`lv1-menu-item${currentTrack === null ? ' is-current' : ''}`}
        disabled={currentTrack === null}
        onSelect={() => setSlot(null)}
      >
        <span className="yr-io-menu-check">{currentTrack === null ? '✓' : ''}</span>
        <span className="lv1-menu-item-label">None</span>
      </DropdownMenu.Item>

      <DropdownMenu.Item
        className="lv1-menu-item"
        onSelect={() => onOp({ op: 'clear_custom_layer', view, page })}
      >
        <span className="yr-io-menu-check" />
        <span className="lv1-menu-item-label">Clear Page</span>
      </DropdownMenu.Item>

      {factoryLayers.length > 0 && (
        <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
            <span className="yr-io-menu-check" />
            <span className="lv1-menu-item-label">Copy from Factory layer</span>
            <span className="lv1-menu-arrow">▸</span>
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent
              className="lv1-menu-content yr-io-menu-subcontent"
              sideOffset={2}
              collisionPadding={8}
            >
              {factoryLayers.map((layer) => (
                <DropdownMenu.Item
                  key={layer.id}
                  className="lv1-menu-item"
                  onSelect={() => copySlots(layer.strips.map((s) => (s ? s.id : null)))}
                >
                  <span className="yr-io-menu-check" />
                  <span className="lv1-menu-item-label">{layer.label}</span>
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
      )}

      {customLayouts.mixer1.length > 0 && (
        <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
            <span className="yr-io-menu-check" />
            <span className="lv1-menu-item-label">Copy from Mixer 1 Custom Layers</span>
            <span className="lv1-menu-arrow">▸</span>
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent
              className="lv1-menu-content yr-io-menu-subcontent"
              sideOffset={2}
              collisionPadding={8}
            >
              {customLayouts.mixer1.map((def, idx) => (
                <DropdownMenu.Item
                  key={`m1-${idx}`}
                  className="lv1-menu-item"
                  onSelect={() => copySlots(def.slots)}
                >
                  <span className="yr-io-menu-check" />
                  <span className="lv1-menu-item-label">{def.name || `Page-${idx + 1}`}</span>
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
      )}

      {customLayouts.mixer2.length > 0 && (
        <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
            <span className="yr-io-menu-check" />
            <span className="lv1-menu-item-label">Copy from Mixer 2 Custom Layers</span>
            <span className="lv1-menu-arrow">▸</span>
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent
              className="lv1-menu-content yr-io-menu-subcontent"
              sideOffset={2}
              collisionPadding={8}
            >
              {customLayouts.mixer2.map((def, idx) => (
                <DropdownMenu.Item
                  key={`m2-${idx}`}
                  className="lv1-menu-item"
                  onSelect={() => copySlots(def.slots)}
                >
                  <span className="yr-io-menu-check" />
                  <span className="lv1-menu-item-label">{def.name || `Page-${idx + 1}`}</span>
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
      )}

      <DropdownMenu.Item
        className="lv1-menu-item"
        disabled={currentTrack === null}
        onSelect={handleInsertEmptyStrip}
      >
        <span className="yr-io-menu-check" />
        <span className="lv1-menu-item-label">Insert empty strip</span>
      </DropdownMenu.Item>

      <div className="yr-io-menu-sep" />

      {renderTrackCategorySub('Channels', channels, 'Ch')}
      {renderTrackCategorySub('Groups', groups, 'Group')}
      {renderTrackCategorySub('Fx', fx, 'Fx')}
      {renderTrackCategorySub('Mon', mon, 'Mon')}
      {renderTrackCategorySub('Matrix', matrix, 'Matrix')}

      {lr && (
        <DropdownMenu.Item
          className={`lv1-menu-item${currentKey === trackKey(lr.id) ? ' is-current' : ''}`}
          onSelect={() => setSlot(lr.id)}
        >
          <span className="yr-io-menu-check">{currentKey === trackKey(lr.id) ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{lr.name || 'LR'}</span>
        </DropdownMenu.Item>
      )}
      {center && (
        <DropdownMenu.Item
          className={`lv1-menu-item${currentKey === trackKey(center.id) ? ' is-current' : ''}`}
          onSelect={() => setSlot(center.id)}
        >
          <span className="yr-io-menu-check">{currentKey === trackKey(center.id) ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{center.name || 'Center'}</span>
        </DropdownMenu.Item>
      )}
      {mono && (
        <DropdownMenu.Item
          className={`lv1-menu-item${currentKey === trackKey(mono.id) ? ' is-current' : ''}`}
          onSelect={() => setSlot(mono.id)}
        >
          <span className="yr-io-menu-check">{currentKey === trackKey(mono.id) ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{mono.name || 'Mono'}</span>
        </DropdownMenu.Item>
      )}
      {cue && (
        <DropdownMenu.Item
          className={`lv1-menu-item${currentKey === trackKey(cue.id) ? ' is-current' : ''}`}
          onSelect={() => setSlot(cue.id)}
        >
          <span className="yr-io-menu-check">{currentKey === trackKey(cue.id) ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{cue.name || 'Cue'}</span>
        </DropdownMenu.Item>
      )}
      {talkback && (
        <DropdownMenu.Item
          className={`lv1-menu-item${currentKey === trackKey(talkback.id) ? ' is-current' : ''}`}
          onSelect={() => setSlot(talkback.id)}
        >
          <span className="yr-io-menu-check">{currentKey === trackKey(talkback.id) ? '✓' : ''}</span>
          <span className="lv1-menu-item-label">{talkback.name || 'Talk Back'}</span>
        </DropdownMenu.Item>
      )}
      {renderTrackCategorySub('Link', links, 'Link')}
    </>
  );
};

/** Submenu appended at the bottom of IoPatchMenu on occupied Custom Layer strips (v17 style). */
export const CustomLayoutSubmenu: React.FC<{
  ctx: CustomSlotContext;
  currentTrack: TrackId;
}> = ({ ctx, currentTrack }) => (
  <DropdownMenu.Sub>
    <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger yr-custom-layout-trigger">
      <span className="yr-io-menu-check" />
      <span className="lv1-menu-item-label">Custom Layout</span>
      <span className="lv1-menu-arrow">▸</span>
    </DropdownMenu.SubTrigger>
    <DropdownMenu.Portal>
      <DropdownMenu.SubContent
        className="lv1-menu-content yr-io-menu-subcontent"
        sideOffset={2}
        collisionPadding={8}
        onClick={(e) => e.stopPropagation()}
      >
        <CustomLayoutMenuItems ctx={ctx} currentTrack={currentTrack} />
      </DropdownMenu.SubContent>
    </DropdownMenu.Portal>
  </DropdownMenu.Sub>
);

/** Standalone Custom Layout dropdown attached to EmptyChannelSlot and non-input strips in Custom mode. */
export const CustomLayoutDropdown: React.FC<{
  ctx: CustomSlotContext;
  currentTrack: TrackId | null;
  children: React.ReactNode;
}> = ({ ctx, currentTrack, children }) => (
  <DropdownMenu.Root modal={false}>
    <DropdownMenu.Trigger asChild>{children}</DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        className="lv1-menu-content yr-io-menu-content"
        side="bottom"
        align="start"
        sideOffset={2}
        collisionPadding={8}
        onClick={(e) => e.stopPropagation()}
      >
        <CustomLayoutMenuItems ctx={ctx} currentTrack={currentTrack} />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
);
