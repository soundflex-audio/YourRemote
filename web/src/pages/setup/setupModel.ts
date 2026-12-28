import type {
  PatchDeviceInfo,
  PatchSnapshot,
  ServerHealthInfo,
  StripState,
  SystemHealthState,
} from '../../types.ts';

export type SetupSubTabId = 'inventory' | 'mixer' | 'ui';
export type HealthSeverity = 'ok' | 'warn' | 'error';

export interface ServerSlotDisplay {
  slot: number;
  letter: 'A' | 'B' | 'C' | 'D';
  status: 'ok' | 'warn' | 'error' | 'offline';
  info: ServerHealthInfo | null;
}

export interface RoutingSummaryRow {
  source: string;
  destination: string;
  channels: number;
}

const SERVER_LETTERS: readonly ('A' | 'B' | 'C' | 'D')[] = ['A', 'B', 'C', 'D'];

export function formatSampleRateShort(hz: number): string {
  if (!hz || hz <= 0) return '—';
  const khz = hz / 1000;
  return Number.isInteger(khz) ? `${khz}kHz` : `${khz.toFixed(1)}kHz`;
}

export function formatSampleRateFull(hz: number): string {
  if (!hz || hz <= 0) return '—';
  return `${hz} Hz`;
}

export function celsiusToFahrenheit(c: number): number {
  return Math.round((c * 9) / 5 + 32);
}

export function getOfflineRackDevices(patch: PatchSnapshot): PatchDeviceInfo[] {
  return patch.devices.filter((d) => !d.online);
}

/**
 * Place assigned SoundGrid I/O and Driver devices into their exact LV1 Rack A (1..8)
 * and Rack B (9..16) slots using 0-based `assign_idx`, preserving empty gaps.
 */
export function placeDevicesInRackSlots(devices: ReadonlyArray<PatchDeviceInfo>): {
  rackA: Array<PatchDeviceInfo | null>;
  rackB: Array<PatchDeviceInfo | null>;
} {
  const rackA: Array<PatchDeviceInfo | null> = Array.from({ length: 8 }, () => null);
  const rackB: Array<PatchDeviceInfo | null> = Array.from({ length: 8 }, () => null);
  for (const dev of devices) {
    const idx = dev.assign_idx;
    if (idx >= 0 && idx < 8 && rackA[idx] === null) {
      rackA[idx] = dev;
    } else if (idx >= 8 && idx < 16 && rackB[idx - 8] === null) {
      rackB[idx - 8] = dev;
    }
  }
  return { rackA, rackB };
}

export function getServerSlots(health: SystemHealthState): ServerSlotDisplay[] {
  return SERVER_LETTERS.map((letter, slot) => {
    const info = health.servers.find((s) => s.slot === slot) ?? null;
    if (!info || !info.online) {
      return { slot, letter, status: 'offline', info };
    }
    if (
      info.cpu_pct >= 85 ||
      (info.drop_count ?? 0) > 0 ||
      (info.temp_c !== null && info.temp_c !== undefined && info.temp_c >= 80)
    ) {
      return { slot, letter, status: 'error', info };
    }
    if (
      info.cpu_pct >= 65 ||
      (info.temp_c !== null && info.temp_c !== undefined && info.temp_c >= 68)
    ) {
      return { slot, letter, status: 'warn', info };
    }
    return { slot, letter, status: 'ok', info };
  });
}

export function getHealthSeverity(
  health: SystemHealthState,
  patch: PatchSnapshot,
): HealthSeverity {
  const slots = getServerSlots(health);
  if (slots.some((s) => s.status === 'error')) return 'error';
  if (slots.some((s) => s.status === 'warn')) return 'warn';
  if (getOfflineRackDevices(patch).length > 0) return 'warn';
  return 'ok';
}

export function inferMixerConfigIndex(strips: ReadonlyArray<StripState>): number {
  const chCount = strips.filter((s) => s.id.track_type === 0).length;
  const grpCount = strips.filter((s) => s.id.track_type === 1).length;
  if (chCount <= 16) return 0;
  if (chCount <= 32) return 1;
  if (chCount <= 64) return 2;
  return grpCount >= 12 ? 3 : 4;
}

export function summarizeRoutingView(patch: PatchSnapshot): RoutingSummaryRow[] {
  const devNameByIdx = new Map<number, string>();
  for (const d of patch.devices) {
    devNameByIdx.set(d.assign_idx, d.name || d.model || `Device ${d.assign_idx + 1}`);
  }
  const counts = new Map<string, RoutingSummaryRow>();
  for (const a of patch.assignments) {
    // Only audio routes (dst.extra === 0 or -1); skip control/mute-group/sidechain bindings
    if (a.dst.extra > 0) continue;
    const isSrcIo = a.src.track_type === 10 || a.src.track_type === 11;
    const isDstIo = a.dst.track_type === 10 || a.dst.track_type === 11;
    if (!isSrcIo && !isDstIo) continue;
    const srcDev = isSrcIo
      ? devNameByIdx.get(a.src.track_idx) ?? `IO ${a.src.track_idx + 1}`
      : 'LV1 Mixer';
    const dstDev = isDstIo
      ? devNameByIdx.get(a.dst.track_idx) ?? `IO ${a.dst.track_idx + 1}`
      : 'LV1 Mixer';
    if (srcDev === dstDev) continue;
    const key = `${srcDev}->${dstDev}`;
    const cur = counts.get(key);
    if (cur) {
      cur.channels += 1;
    } else {
      counts.set(key, { source: srcDev, destination: dstDev, channels: 1 });
    }
  }
  return Array.from(counts.values());
}
