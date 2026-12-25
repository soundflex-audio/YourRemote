import React, { useEffect, useMemo, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import type { AvailablePluginItem, TrackId } from '../types';
import type { WmsdClientStore } from '../wmsdClient';

export interface PluginPickerMenuProps {
  store: WmsdClientStore | null;
  track: TrackId;
  trackChannels: number;
  slot: number;
  populated: boolean;
  currentPluginName?: string;
  onPluginLoaded?: (slot: number) => void;
  onPluginRemoved?: (slot: number) => void;
  children: React.ReactNode;
}

const catalogCache = new Map<string, AvailablePluginItem[]>();

const CATEGORY_ORDER = [
  'EQ',
  'Dynamics',
  'Channel Strips',
  'Reverb',
  'Delay',
  'Modulation',
  'Pitch & Time',
  'Harmonics',
  'Distortion',
  'Vocals',
  'Guitars',
  'Bass',
  'Drums',
  'Live',
  'Mastering',
  'Meters',
  'Restoration',
  'Spatial',
  'Post Production',
  'Signature Series',
  'Instruments',
  'Other',
];

/**
 * LV1 V17 flat cascading Radix plugin picker for empty and populated rack slots.
 * Supports instant search, native LV1 category submenus, plugin replacement, and removal.
 */
export const PluginPickerMenu: React.FC<PluginPickerMenuProps> = ({
  store,
  track,
  trackChannels,
  slot,
  populated,
  currentPluginName,
  onPluginLoaded,
  onPluginRemoved,
  children,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cacheKey = `${track.track_type}_${trackChannels}`;
  const [plugins, setPlugins] = useState<AvailablePluginItem[]>(
    () => catalogCache.get(cacheKey) ?? [],
  );

  useEffect(() => {
    if (!open || !store) return;
    setQuery('');
    setError(null);
    const cached = catalogCache.get(cacheKey);
    if (cached && cached.length > 0) {
      setPlugins(cached);
      return;
    }
    let cancelled = false;
    setLoading(true);
    store
      .listAvailablePlugins(track, slot)
      .then((list) => {
        if (cancelled) return;
        const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
        catalogCache.set(cacheKey, sorted);
        setPlugins(sorted);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load plugin list');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, store, track.track_type, track.index, slot, cacheKey]);

  const grouped = useMemo(() => {
    const map = new Map<string, AvailablePluginItem[]>();
    for (const p of plugins) {
      const cat = p.category || 'Other';
      let arr = map.get(cat);
      if (!arr) {
        arr = [];
        map.set(cat, arr);
      }
      arr.push(p);
    }
    const cats = Array.from(map.keys()).sort((a, b) => {
      const ia = CATEGORY_ORDER.indexOf(a);
      const ib = CATEGORY_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
    return cats.map((cat) => ({ category: cat, items: map.get(cat)! }));
  }, [plugins]);

  const trimmedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!trimmedQuery) return [];
    return plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(trimmedQuery) ||
        p.category.toLowerCase().includes(trimmedQuery),
    );
  }, [plugins, trimmedQuery]);

  const handleLoad = (item: AvailablePluginItem) => {
    if (!store || busy) return;
    setBusy(true);
    setOpen(false);
    void store
      .loadPlugin(track, slot, item.index, item.name)
      .then(() => {
        onPluginLoaded?.(slot);
      })
      .catch(() => {})
      .finally(() => setBusy(false));
  };

  const handleRemove = () => {
    if (!store || busy) return;
    setBusy(true);
    setOpen(false);
    void store
      .removePlugin(track, slot)
      .then(() => {
        onPluginRemoved?.(slot);
      })
      .catch(() => {})
      .finally(() => setBusy(false));
  };

  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>{children}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="lv1-menu-content"
          side="right"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onClick={(e) => e.stopPropagation()}
          style={{
            minWidth: '196px',
            maxWidth: '280px',
            maxHeight: '420px',
            overflowY: 'auto',
            zIndex: 10050,
          }}
        >
          <div
            style={{
              padding: '4px 6px',
              borderBottom: '1px solid #4a4a4a',
              position: 'sticky',
              top: 0,
              background: '#2b2b2b',
              zIndex: 2,
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search plugin..."
              autoFocus
              style={{
                width: '100%',
                boxSizing: 'border-box',
                background: '#191919',
                color: '#f0f0f0',
                border: '1px solid #666',
                padding: '3px 6px',
                fontSize: '12px',
                outline: 'none',
              }}
            />
          </div>

          {populated && (
            <>
              <DropdownMenu.Item
                className="lv1-menu-item"
                onSelect={handleRemove}
                style={{ color: '#ff8a8a' }}
              >
                <span className="lv1-menu-item-label">No Plugin (Remove)</span>
              </DropdownMenu.Item>
              <div style={{ height: '1px', background: '#4a4a4a', margin: '2px 0' }} />
            </>
          )}

          {loading ? (
            <div style={{ padding: '8px 10px', fontSize: '12px', color: '#9ca3af' }}>
              Loading plugins...
            </div>
          ) : error ? (
            <div style={{ padding: '8px 10px', fontSize: '12px', color: '#f87171' }}>{error}</div>
          ) : trimmedQuery ? (
            filtered.length === 0 ? (
              <div style={{ padding: '8px 10px', fontSize: '12px', color: '#9ca3af' }}>
                No matching plugins
              </div>
            ) : (
              filtered.slice(0, 60).map((item) => {
                const isCur = Boolean(currentPluginName && item.name === currentPluginName);
                return (
                  <DropdownMenu.Item
                    key={`${item.index}_${item.name}`}
                    className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
                    onSelect={() => handleLoad(item)}
                  >
                    <span className="lv1-menu-item-label">{item.name}</span>
                  </DropdownMenu.Item>
                );
              })
            )
          ) : grouped.length === 0 ? (
            <div style={{ padding: '8px 10px', fontSize: '12px', color: '#9ca3af' }}>
              No Plugins Available
            </div>
          ) : (
            grouped.map((grp) => (
              <DropdownMenu.Sub key={grp.category}>
                <DropdownMenu.SubTrigger className="lv1-menu-item lv1-menu-subtrigger">
                  <span className="lv1-menu-item-label">{grp.category}</span>
                  <span className="lv1-menu-arrow">▸</span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent
                    className="lv1-menu-content"
                    sideOffset={2}
                    collisionPadding={8}
                    style={{ maxHeight: '380px', overflowY: 'auto', zIndex: 10060 }}
                  >
                    {grp.items.map((item) => {
                      const isCur = Boolean(currentPluginName && item.name === currentPluginName);
                      return (
                        <DropdownMenu.Item
                          key={`${item.index}_${item.name}`}
                          className={`lv1-menu-item${isCur ? ' is-current' : ''}`}
                          onSelect={() => handleLoad(item)}
                        >
                          <span className="lv1-menu-item-label">{item.name}</span>
                        </DropdownMenu.Item>
                      );
                    })}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            ))
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};
