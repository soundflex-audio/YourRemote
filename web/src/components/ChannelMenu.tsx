import React, { useMemo } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { trackKey, type StripState } from '../types';

export interface ChannelMenuProps {
  strips: ReadonlyArray<StripState>;
  selectedKey: string;
  selectedLabel: string;
  selectedFg: string;
  portalContainer?: HTMLElement | null;
  onSelectTrackKey: (key: string) => void;
}

interface MenuGroupDef {
  id: string;
  label: string;
  items: StripState[];
  directSingle?: boolean;
  chunkPrefix?: string;
}

const CHUNK_SIZE = 16;

function buildChannelMenuGroups(strips: ReadonlyArray<StripState>): MenuGroupDef[] {
  const byType = new Map<number, StripState[]>();
  for (const s of strips) {
    const list = byType.get(s.id.track_type);
    if (list) list.push(s);
    else byType.set(s.id.track_type, [s]);
  }
  for (const list of byType.values()) {
    list.sort((a, b) => a.id.index - b.id.index);
  }

  const order: Array<{
    tt: number;
    id: string;
    label: string;
    directSingle?: boolean;
    chunkPrefix?: string;
  }> = [
    { tt: 0, id: 'channels', label: 'Channels', chunkPrefix: 'Channels' },
    { tt: 1, id: 'groups', label: 'Groups', chunkPrefix: 'Groups' },
    { tt: 2, id: 'fx', label: 'Fx', chunkPrefix: 'Fx' },
    { tt: 25, id: 'monitors', label: 'Monitors', chunkPrefix: 'Monitors' },
    { tt: 6, id: 'matrix', label: 'Matrix', chunkPrefix: 'Matrix' },
    { tt: 3, id: 'lr', label: 'LR', directSingle: true },
    { tt: 4, id: 'center', label: 'Center', directSingle: true },
    { tt: 5, id: 'mono', label: 'Mono', directSingle: true },
    { tt: 7, id: 'cue', label: 'Cue', directSingle: true },
    { tt: 8, id: 'talkback', label: 'Talk Back', directSingle: true },
    { tt: 12, id: 'link', label: 'Link', chunkPrefix: 'Link' },
  ];

  const groups: MenuGroupDef[] = [];
  for (const def of order) {
    const items = byType.get(def.tt);
    if (!items || items.length === 0) continue;
    groups.push({
      id: def.id,
      label: def.label,
      items,
      directSingle: def.directSingle,
      chunkPrefix: def.chunkPrefix,
    });
  }
  return groups;
}

function chunkItems(
  items: StripState[],
  prefix: string,
): Array<{ id: string; label: string; items: StripState[] }> {
  const chunks: Array<{ id: string; label: string; items: StripState[] }> = [];
  for (let start = 0; start < items.length; start += CHUNK_SIZE) {
    const slice = items.slice(start, start + CHUNK_SIZE);
    const from = start + 1;
    const to = start + slice.length;
    chunks.push({
      id: `${prefix}-${from}-${to}`,
      label: `${prefix} ${from}-${to}`,
      items: slice,
    });
  }
  return chunks;
}

export const ChannelMenu: React.FC<ChannelMenuProps> = ({
  strips,
  selectedKey,
  selectedLabel,
  selectedFg,
  portalContainer,
  onSelectTrackKey,
}) => {
  const groups = useMemo(() => buildChannelMenuGroups(strips), [strips]);

  const renderLeafItems = (items: StripState[]) =>
    items.map((s) => {
      const k = trackKey(s.id);
      const isCur = k === selectedKey;
      return (
        <DropdownMenu.Item
          key={k}
          className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
          onSelect={() => onSelectTrackKey(k)}
        >
          <span className="lv1-menu-item-label">{s.name}</span>
        </DropdownMenu.Item>
      );
    });

  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild disabled={strips.length === 0}>
        <button
          type="button"
          className="lv1-selected-name-btn"
          style={{ color: selectedFg }}
        >
          <span className="lv1-selected-name">{selectedLabel}</span>
          <span className="lv1-pill-caret" aria-hidden="true">⌄</span>
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal container={portalContainer ?? undefined}>
        <DropdownMenu.Content
          className="lv1-menu-content"
          align="start"
          sideOffset={2}
          collisionPadding={8}
        >
          {groups.map((grp) => {
            if (grp.directSingle && grp.items.length === 1) {
              const s = grp.items[0];
              const k = trackKey(s.id);
              const isCur = k === selectedKey;
              return (
                <DropdownMenu.Item
                  key={grp.id}
                  className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
                  onSelect={() => onSelectTrackKey(k)}
                >
                  <span className="lv1-menu-item-label">{grp.label}</span>
                </DropdownMenu.Item>
              );
            }

            const hasSelectedChild = grp.items.some((s) => trackKey(s.id) === selectedKey);
            const useChunks = grp.items.length > CHUNK_SIZE && Boolean(grp.chunkPrefix);

            return (
              <DropdownMenu.Sub key={grp.id}>
                <DropdownMenu.SubTrigger
                  className={`lv1-menu-item lv1-menu-subtrigger${hasSelectedChild ? ' is-current' : ''}`}
                >
                  <span className="lv1-menu-item-label">{grp.label}</span>
                  <span className="lv1-menu-arrow" aria-hidden="true">▶</span>
                </DropdownMenu.SubTrigger>

                <DropdownMenu.Portal container={portalContainer ?? undefined}>
                  <DropdownMenu.SubContent
                    className="lv1-menu-content lv1-menu-subcontent"
                    sideOffset={-1}
                    alignOffset={-2}
                    collisionPadding={8}
                  >
                    {useChunks
                      ? chunkItems(grp.items, grp.chunkPrefix!).map((chunk) => {
                          const chunkHasSelected = chunk.items.some(
                            (s) => trackKey(s.id) === selectedKey,
                          );
                          return (
                            <DropdownMenu.Sub key={chunk.id}>
                              <DropdownMenu.SubTrigger
                                className={`lv1-menu-item lv1-menu-subtrigger${chunkHasSelected ? ' is-current' : ''}`}
                              >
                                <span className="lv1-menu-item-label">{chunk.label}</span>
                                <span className="lv1-menu-arrow" aria-hidden="true">▶</span>
                              </DropdownMenu.SubTrigger>
                              <DropdownMenu.Portal container={portalContainer ?? undefined}>
                                <DropdownMenu.SubContent
                                  className="lv1-menu-content lv1-menu-subcontent"
                                  sideOffset={-1}
                                  alignOffset={-2}
                                  collisionPadding={8}
                                >
                                  {renderLeafItems(chunk.items)}
                                </DropdownMenu.SubContent>
                              </DropdownMenu.Portal>
                            </DropdownMenu.Sub>
                          );
                        })
                      : renderLeafItems(grp.items)}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};
