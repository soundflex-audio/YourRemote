import { trackKey, type MixerOp, type ServerReliableMsg, type StripState } from './types.ts';

type AckMsg = Extract<ServerReliableMsg, { type: 'ack' }>;

export type ContinuousMixerOp = Extract<
  MixerOp,
  | { op: 'set_fader' }
  | { op: 'set_input_fader' }
  | { op: 'set_pan' }
  | { op: 'set_pan_width' }
  | { op: 'set_pan_rotate' }
  | { op: 'set_preamp_gain' }
  | { op: 'set_trim' }
  | { op: 'set_send_level' }
  | { op: 'set_send_pan' }
  | { op: 'set_matrix_input_gain' }
>;

// A failed command can already have changed part of a patch. Ask for the
// authoritative snapshot instead of restoring a stale optimistic value.
export function finishCommand(
  pending: Map<number, string>,
  ack: AckMsg,
  report: (message: string) => void,
  sync: () => void,
): Set<string> {
  pending.delete(ack.cmd_id);
  if (!ack.ok) {
    report(ack.error || 'Command failed. Resyncing...');
    sync();
  }
  return new Set([...pending.values()].filter(Boolean));
}

export function continuousOpKey(op: MixerOp): string | null {
  switch (op.op) {
    case 'set_fader':
      return `fader:${trackKey(op.track)}`;
    case 'set_input_fader':
      return `input_fader:${trackKey(op.track)}`;
    case 'set_pan':
      return `pan:${trackKey(op.track)}`;
    case 'set_pan_width':
      return `pan_width:${trackKey(op.track)}`;
    case 'set_pan_rotate':
      return `pan_rotate:${trackKey(op.track)}`;
    case 'set_preamp_gain':
      return `preamp:${trackKey(op.track)}:${op.leg}`;
    case 'set_trim':
      return `trim:${trackKey(op.track)}:${op.leg}`;
    case 'set_send_level':
      return `send_level:${trackKey(op.track)}:${op.aux_index}`;
    case 'set_send_pan':
      return `send_pan:${trackKey(op.track)}:${op.aux_index}`;
    case 'set_matrix_input_gain':
      return `mtx_gain:${trackKey(op.track)}:${op.slot}`;
    default:
      return null;
  }
}

export function applyContinuousOpToStrip(strip: StripState, op: ContinuousMixerOp): StripState {
  const updated: StripState = { ...strip, input: strip.input ? { ...strip.input } : undefined };
  switch (op.op) {
    case 'set_fader':
      updated.fader_db = op.db;
      return updated;
    case 'set_input_fader':
      updated.input_fader_db = op.db;
      return updated;
    case 'set_pan':
      updated.pan = op.pan;
      return updated;
    case 'set_pan_width':
      updated.pan_width = op.width;
      return updated;
    case 'set_pan_rotate':
      updated.pan_rotate = op.rotate;
      return updated;
    case 'set_preamp_gain':
      updated.input = {
        ...(updated.input ?? {}),
        ...(op.leg === 0 ? { preamp_gain_l: op.db } : { preamp_gain_r: op.db }),
      };
      return updated;
    case 'set_trim':
      updated.input = {
        ...(updated.input ?? {}),
        ...(op.leg === 0 ? { trim_l: op.db } : { trim_r: op.db }),
      };
      return updated;
    case 'set_send_level':
    case 'set_send_pan': {
      const list = [...(strip.sends ?? [])];
      const idx = list.findIndex((s) => s.aux_index === op.aux_index);
      const base =
        idx >= 0
          ? { ...list[idx] }
          : { aux_index: op.aux_index, on: false, level_db: -144.0, pan: 0.0 };
      if (op.op === 'set_send_level') base.level_db = op.db;
      else base.pan = op.pan;
      if (idx >= 0) list[idx] = base;
      else list.push(base);
      updated.sends = list;
      return updated;
    }
    case 'set_matrix_input_gain': {
      const list = [...(strip.matrix_inputs ?? [])];
      const idx = list.findIndex((m) => m.slot === op.slot);
      const base =
        idx >= 0 ? { ...list[idx] } : { slot: op.slot, bypass: false, gain_db: -144.0 };
      base.gain_db = op.db;
      if (idx >= 0) list[idx] = base;
      else list.push(base);
      updated.matrix_inputs = list;
      return updated;
    }
  }
}

interface ActiveOverlay {
  trackKey: string;
  op: ContinuousMixerOp;
  /** null while in-flight/queued; non-null after final Ack with authoritative server rev. */
  settledRev: number | null;
  expiresAt: number;
}

const DEFAULT_SETTLE_MS = 160;

/**
 * Single-flight coalescer and per-field echo shield for continuous mixer controls.
 * Prevents 60Hz pointermove drags from piling up behind LV1's ~43ms driver tick and
 * prevents stale intermediate StripUpdated deltas from snapping faders/knobs backward.
 */
export class CommandCoalescer {
  private readonly pendingTrackByCmd = new Map<number, string>();
  private readonly inFlightByKey = new Map<string, number>();
  private readonly keyByCmd = new Map<number, string>();
  private readonly queuedByKey = new Map<string, ContinuousMixerOp>();
  private readonly overlaysByKey = new Map<string, ActiveOverlay>();
  private readonly now: () => number;
  private readonly settleMs: number;

  constructor(opts?: { now?: () => number; settleMs?: number }) {
    this.now = opts?.now ?? (() => Date.now());
    this.settleMs = opts?.settleMs ?? DEFAULT_SETTLE_MS;
  }

  hasPending(): boolean {
    return this.pendingTrackByCmd.size > 0 || this.queuedByKey.size > 0;
  }

  getPendingTracks(): Set<string> {
    const out = new Set<string>();
    for (const tk of this.pendingTrackByCmd.values()) {
      if (tk) out.add(tk);
    }
    for (const op of this.queuedByKey.values()) {
      out.add(trackKey(op.track));
    }
    return out;
  }

  submit(
    op: MixerOp,
    sendCommand: (op: MixerOp) => number | null,
  ): { ok: boolean; sent: boolean; pendingTracks: Set<string> } {
    const ck = continuousOpKey(op);
    if (ck === null) {
      const cmdId = sendCommand(op);
      if (cmdId === null) {
        return { ok: false, sent: false, pendingTracks: this.getPendingTracks() };
      }
      const tk = 'track' in op && op.track ? trackKey(op.track) : '';
      this.pendingTrackByCmd.set(cmdId, tk);
      return { ok: true, sent: true, pendingTracks: this.getPendingTracks() };
    }

    const contOp = op as ContinuousMixerOp;
    const tk = trackKey(contOp.track);

    if (this.inFlightByKey.has(ck)) {
      this.queuedByKey.set(ck, contOp);
      this.overlaysByKey.set(ck, {
        trackKey: tk,
        op: contOp,
        settledRev: null,
        expiresAt: Number.POSITIVE_INFINITY,
      });
      return { ok: true, sent: false, pendingTracks: this.getPendingTracks() };
    }

    const cmdId = sendCommand(contOp);
    if (cmdId === null) {
      this.overlaysByKey.delete(ck);
      return { ok: false, sent: false, pendingTracks: this.getPendingTracks() };
    }

    this.inFlightByKey.set(ck, cmdId);
    this.keyByCmd.set(cmdId, ck);
    this.pendingTrackByCmd.set(cmdId, tk);
    this.overlaysByKey.set(ck, {
      trackKey: tk,
      op: contOp,
      settledRev: null,
      expiresAt: Number.POSITIVE_INFINITY,
    });
    return { ok: true, sent: true, pendingTracks: this.getPendingTracks() };
  }

  onAck(
    ack: AckMsg,
    sendCommand: (op: MixerOp) => number | null,
    report: (message: string) => void,
    sync: () => void,
  ): Set<string> {
    this.pendingTrackByCmd.delete(ack.cmd_id);
    const ck = this.keyByCmd.get(ack.cmd_id);
    if (ck !== undefined) {
      this.keyByCmd.delete(ack.cmd_id);
      if (this.inFlightByKey.get(ck) === ack.cmd_id) {
        const queued = this.queuedByKey.get(ck);
        if (queued) {
          this.queuedByKey.delete(ck);
          const nextCmdId = sendCommand(queued);
          if (nextCmdId !== null) {
            this.inFlightByKey.set(ck, nextCmdId);
            this.keyByCmd.set(nextCmdId, ck);
            this.pendingTrackByCmd.set(nextCmdId, trackKey(queued.track));
            this.overlaysByKey.set(ck, {
              trackKey: trackKey(queued.track),
              op: queued,
              settledRev: null,
              expiresAt: Number.POSITIVE_INFINITY,
            });
            return this.getPendingTracks();
          }
          this.inFlightByKey.delete(ck);
          this.overlaysByKey.delete(ck);
          report('Not connected.');
          return this.getPendingTracks();
        }

        this.inFlightByKey.delete(ck);
        if (!ack.ok) {
          this.overlaysByKey.delete(ck);
          report(ack.error || 'Command failed. Resyncing...');
          sync();
          return this.getPendingTracks();
        }

        const existing = this.overlaysByKey.get(ck);
        if (existing) {
          existing.settledRev = ack.rev;
          existing.expiresAt = this.now() + this.settleMs;
        }
        return this.getPendingTracks();
      }
      return this.getPendingTracks();
    }

    if (!ack.ok) {
      report(ack.error || 'Command failed. Resyncing...');
      sync();
    }
    return this.getPendingTracks();
  }

  filterIncomingStrip(strip: StripState, msgRev?: number): StripState {
    if (this.overlaysByKey.size === 0) return strip;
    const tk = trackKey(strip.id);
    const nowMs = this.now();
    let result = strip;

    for (const [ck, ov] of this.overlaysByKey.entries()) {
      if (ov.settledRev !== null && nowMs >= ov.expiresAt) {
        this.overlaysByKey.delete(ck);
        continue;
      }
      if (ov.trackKey !== tk) continue;

      if (ov.settledRev !== null && msgRev !== undefined && msgRev >= ov.settledRev) {
        // Server rev has reached or passed the final Ack; accept LV1's authoritative value.
        this.overlaysByKey.delete(ck);
        continue;
      }

      result = applyContinuousOpToStrip(result, ov.op);
    }

    return result;
  }

  resetOnDisconnect(): Set<string> {
    this.pendingTrackByCmd.clear();
    this.inFlightByKey.clear();
    this.keyByCmd.clear();
    this.queuedByKey.clear();
    this.overlaysByKey.clear();
    return new Set();
  }
}
