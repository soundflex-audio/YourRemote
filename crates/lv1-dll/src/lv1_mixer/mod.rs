//! Real eMotion LV1 WMSD v6 host control bridge (`WSMixerControl` read/write + `0x1b7a` meters).
//!
//! Architecture split:
//! - [`protocol`]: official LV1 host API (`api[0..7]`) controls, meters, routes, scenes, custom layers.
//! - [`native_abi`]: direct host memory/vtable interop for capabilities not exposed by the protocol
//!   (live discrete param translation, `cALGORITHM` disabled/sub-seq state, native presets & Setup A/B).
//! - `mod.rs` (`Lv1Bridge`): driver-thread request serialization, delta publishing, and `MixerBackend` impl.
//!
//! All calls into LV1's `WCMixerCore` host APIs are serialized onto LV1's own
//! `WMSD_MixerParamWasChanged` callback thread so we never race with LV1's internal mixer state
//! from Tokio networking threads.

mod dialog_hook;
mod native_abi;
mod protocol;

use std::collections::{BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use yourremote_core::{
    is_wmsd_write_allowed, parse_display_db, AvailablePluginItem, MatrixInputState, MeterExtSample,
    MixerBackend, MixerOp, MixerStore, PatchSnapshot, PluginAlgStateSnapshot, PluginGraphFrame,
    PluginNativeGraphData, PluginParamEntry, PluginPresetAction, PluginPresetState, ScenesState,
    SendState, SessionPluginInfo, StatePatch, TrackGroupInfo, TrackId, WmsdAddr,
    WmsdPluginParamsSnapshot, WmsdPropsEntry, WmsdQueryItem, WmsdSubscription, WmsdValueEntry,
    MAX_WMSD_BATCH, MUTE_GROUP_COUNT,
};
use yourremote_server::StatePublisher;

use crate::win_safe;
use native_abi::{
    enumerate_plugin_param_options, exec_read_plugin_graph, exec_wmsd_get_plugin_presets,
    exec_wmsd_list_available_plugins, exec_wmsd_load_plugin, exec_wmsd_plugin_preset_action,
    exec_wmsd_remove_plugin, read_plugin_disabled_params, read_plugin_native_graph_data,
    resolve_plugin_instance, set_plugin_alg_param, translate_plugin_param_value,
};
use protocol::{
    call_ctl_get, call_ctl_get_ex, call_ctl_get_name_debug, call_ctl_get_props_entry,
    call_ctl_get_props_range, call_ctl_get_value_entry, call_ctl_set_ex, call_ctl_set_text,
    call_meters_register, call_patch_assignments_batch, call_query_channels, call_route_set,
    detect_aux_buses, exec_wmsd_set, extract_ctl_text, find_meter_entry, is_scene_locked,
    is_valid_plugin_param, parse_ws_layers_block, parse_ws_user_key, read_all_patch_assignments,
    read_all_routes, read_cur_scene_index, read_full_strip, read_gr_meter_slot, read_meter_slot,
    read_patch_devices, read_scene_list, read_single_send, read_strip_sends,
    send_ask_custom_layers, send_ask_user_keys, send_push_custom_layers, send_recall_scene,
    send_store_snapshot, send_trigger_user_key, strip_supports_sends, CTL_SIZE, CUE_TRACK,
    CUSTOM_LAYERS_IM_SIZE, CUSTOM_LAYER_COUNT, LAYOUT_REC_BYTES, METER_EXT_MASK,
    METER_TABLE_INDEX_OFFSET, MUTE_ALL_TRACK, MUTE_GROUP_TT, TALK_TRACK, USER_KEY_COUNT,
    USER_KEY_IM_SIZE, USER_KEY_REC_BYTES,
};

const METER_SEND_INTERVAL: Duration = Duration::from_millis(30); // ~33 Hz
const RESYNC_RETRY_INTERVAL: Duration = Duration::from_secs(2);
const MAX_STARTUP_RESCAN_ATTEMPTS: u8 = 6;
const CUSTOM_LAYERS_REQ_INTERVAL: Duration = Duration::from_millis(1500);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Track types that represent real mixer strips in eMotion LV1 (including Cue=7 and Talkback=8).
const STRIP_TRACK_TYPES: &[u8] = &[0, 1, 2, 25, 6, 12, 3, 4, 5, 7, 8];

type WmsdChangeSink = Arc<dyn Fn(Vec<WmsdValueEntry>) + Send + Sync>;

struct HostContext {
    core: usize,
    api: [usize; 7],
    attached: bool,
    initialized: bool,
    all_candidates: Vec<TrackId>,
}

// A request starts at most once. Timeout and the driver compete for
// the same claim, including when the request is already in a local batch.
struct Queued<T> {
    payload: T,
    deadline: Instant,
    claimed: Arc<AtomicBool>,
}

impl<T> Queued<T> {
    fn start(self) -> Option<T> {
        if Instant::now() >= self.deadline || self.claimed.swap(true, Ordering::AcqRel) {
            return None;
        }
        Some(self.payload)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ContinuousOpKey {
    Fader(TrackId),
    InputFader(TrackId),
    Pan(TrackId),
    PanWidth(TrackId),
    PanRotate(TrackId),
    PreampGain(TrackId, u8),
    Trim(TrackId, u8),
    SendLevel(TrackId, u16),
    SendPan(TrackId, u16),
    MatrixInputGain(TrackId, u8),
}

fn continuous_op_key(op: &MixerOp) -> Option<ContinuousOpKey> {
    match op {
        MixerOp::SetFader { track, .. } => Some(ContinuousOpKey::Fader(*track)),
        MixerOp::SetInputFader { track, .. } => Some(ContinuousOpKey::InputFader(*track)),
        MixerOp::SetPan { track, .. } => Some(ContinuousOpKey::Pan(*track)),
        MixerOp::SetPanWidth { track, .. } => Some(ContinuousOpKey::PanWidth(*track)),
        MixerOp::SetPanRotate { track, .. } => Some(ContinuousOpKey::PanRotate(*track)),
        MixerOp::SetPreampGain { track, leg, .. } => Some(ContinuousOpKey::PreampGain(*track, *leg)),
        MixerOp::SetTrim { track, leg, .. } => Some(ContinuousOpKey::Trim(*track, *leg)),
        MixerOp::SetSendLevel {
            track, aux_index, ..
        } => Some(ContinuousOpKey::SendLevel(*track, *aux_index)),
        MixerOp::SetSendPan {
            track, aux_index, ..
        } => Some(ContinuousOpKey::SendPan(*track, *aux_index)),
        MixerOp::SetMatrixInputGain { track, slot, .. } => {
            Some(ContinuousOpKey::MatrixInputGain(*track, *slot))
        }
        _ => None,
    }
}

struct PendingOp {
    op: MixerOp,
    replies: Vec<mpsc::SyncSender<Result<Vec<StatePatch>, String>>>,
}

enum PendingWmsdReq {
    BatchGet {
        items: Vec<WmsdQueryItem>,
        reply: mpsc::SyncSender<Result<Vec<WmsdValueEntry>, String>>,
    },
    BatchGetProps {
        addrs: Vec<WmsdAddr>,
        reply: mpsc::SyncSender<Result<Vec<WmsdPropsEntry>, String>>,
    },
    EnumPluginParams {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Result<WmsdPluginParamsSnapshot, String>>,
    },
    GetPluginPresets {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Result<PluginPresetState, String>>,
    },
    GetPluginDisabledParams {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Result<PluginAlgStateSnapshot, String>>,
    },
    SetPluginAlgParam {
        track: TrackId,
        slot: u8,
        param_name: String,
        real_world: f64,
        reply: mpsc::SyncSender<Result<PluginAlgStateSnapshot, String>>,
    },
    GetPluginGraphData {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Result<PluginNativeGraphData, String>>,
    },
    PluginPresetAction {
        track: TrackId,
        slot: u8,
        action: PluginPresetAction,
        reply: mpsc::SyncSender<Result<PluginPresetState, String>>,
    },
    ListAvailablePlugins {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Result<Vec<AvailablePluginItem>, String>>,
    },
    LoadPlugin {
        track: TrackId,
        slot: u8,
        plugin_index: u32,
        plugin_name: String,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    RemovePlugin {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Result<(), String>>,
    },
    ReadPluginGraph {
        track: TrackId,
        slot: u8,
        reply: mpsc::SyncSender<Option<PluginGraphFrame>>,
    },
    Set {
        addr: WmsdAddr,
        mode: i32,
        value: Option<f64>,
        text: Option<String>,
        reply: mpsc::SyncSender<Result<WmsdValueEntry, String>>,
    },
}

struct BridgeQueues {
    pending_ops: VecDeque<Queued<PendingOp>>,
    pending_wmsd: VecDeque<Queued<PendingWmsdReq>>,
    sync_queue: VecDeque<TrackId>,
    sync_seen: BTreeSet<TrackId>,
    sync_in_progress: bool,
    resync_pending: bool,
    sync_found: usize,
    last_sync_count: usize,
    settled_passes: u8,
    auto_retry_count: u8,
    sync_logged_probe: bool,
    last_sync_attempt: Instant,
    refresh_pan: VecDeque<TrackId>,
    refresh_strip: VecDeque<TrackId>,
    refresh_send: VecDeque<(TrackId, u16)>,
    sends_sync_queue: VecDeque<TrackId>,
    plugin_scan_queue: VecDeque<TrackId>,
    plugin_scan_acc: BTreeSet<SessionPluginInfo>,
    plugin_scan_dirty: bool,
    plugin_scan_due: Instant,
    delayed_resync_due: Option<Instant>,
    pending_scene_recall: Option<u16>,
    scenes_dirty: bool,
    show_filters_dirty: bool,
    scope_scene_target: Option<u16>,
    session_dirty: bool,
    mixer_settings_dirty: bool,
    health_dirty: bool,
    last_health_poll: Instant,
    spill_dirty: bool,
    spill_dirty_delay: u8,
    patch_dirty: bool,
    patch_devices_dirty: bool,
    custom_dirty_mask: u8,
    last_custom_req: Instant,
    logged_im_msgs: u32,
    desired_meters: BTreeSet<TrackId>,
    registered_meters: BTreeSet<TrackId>,
    meters_dirty: bool,
    retry_meters_at: Instant,
    last_meter_scan: Instant,
}

pub struct Lv1Bridge {
    store: Arc<MixerStore>,
    publisher: Mutex<Option<StatePublisher>>,
    wmsd_change_sink: Mutex<Option<WmsdChangeSink>>,
    wmsd_sub_group_mask: AtomicU64,
    pending_wmsd_events: Mutex<Vec<WmsdValueEntry>>,
    host: Mutex<HostContext>,
    queues: Mutex<BridgeQueues>,
    busy: AtomicBool,
    last_slow_log: Mutex<Instant>,
    raw_user_keys: Mutex<[[u8; USER_KEY_REC_BYTES]; USER_KEY_COUNT]>,
    raw_custom_layers: Mutex<[Option<Vec<u8>>; 2]>,
    wake_hwnd: AtomicUsize,
    wake_pending: AtomicBool,
    wake_init_tried: AtomicBool,
    last_scene_dirty_raw: AtomicI32,
    log: fn(&str),
}

impl Lv1Bridge {
    pub fn new(store: Arc<MixerStore>, log: fn(&str)) -> Self {
        let _ = store.set_lv1_ready(false);
        Self {
            store,
            publisher: Mutex::new(None),
            wmsd_change_sink: Mutex::new(None),
            wmsd_sub_group_mask: AtomicU64::new(0),
            pending_wmsd_events: Mutex::new(Vec::new()),
            host: Mutex::new(HostContext {
                core: 0,
                api: [0; 7],
                attached: false,
                initialized: false,
                all_candidates: Vec::new(),
            }),
            queues: Mutex::new(BridgeQueues {
                pending_ops: VecDeque::new(),
                pending_wmsd: VecDeque::new(),
                sync_queue: VecDeque::new(),
                sync_seen: BTreeSet::new(),
                sync_in_progress: false,
                resync_pending: false,
                sync_found: 0,
                last_sync_count: 0,
                settled_passes: 0,
                auto_retry_count: 0,
                sync_logged_probe: false,
                last_sync_attempt: Instant::now(),
                refresh_pan: VecDeque::new(),
                refresh_strip: VecDeque::new(),
                refresh_send: VecDeque::new(),
                sends_sync_queue: VecDeque::new(),
                plugin_scan_queue: VecDeque::new(),
                plugin_scan_acc: BTreeSet::new(),
                plugin_scan_dirty: false,
                plugin_scan_due: Instant::now(),
                delayed_resync_due: None,
                pending_scene_recall: None,
                scenes_dirty: false,
                show_filters_dirty: false,
                scope_scene_target: None,
                session_dirty: false,
                mixer_settings_dirty: false,
                health_dirty: false,
                last_health_poll: Instant::now() - Duration::from_secs(10),
                spill_dirty: false,
                spill_dirty_delay: 0,
                patch_dirty: false,
                patch_devices_dirty: false,
                custom_dirty_mask: 0,
                last_custom_req: Instant::now() - Duration::from_secs(10),
                logged_im_msgs: 0,
                desired_meters: BTreeSet::new(),
                registered_meters: BTreeSet::new(),
                meters_dirty: false,
                retry_meters_at: Instant::now(),
                last_meter_scan: Instant::now() - Duration::from_secs(1),
            }),
            busy: AtomicBool::new(false),
            last_slow_log: Mutex::new(Instant::now() - Duration::from_secs(5)),
            raw_user_keys: Mutex::new([[0u8; USER_KEY_REC_BYTES]; USER_KEY_COUNT]),
            raw_custom_layers: Mutex::new([None, None]),
            wake_hwnd: AtomicUsize::new(0),
            wake_pending: AtomicBool::new(false),
            wake_init_tried: AtomicBool::new(false),
            last_scene_dirty_raw: AtomicI32::new(-1),
            log,
        }
    }

    fn request<T, R>(
        &self,
        timeout: Duration,
        limit: usize,
        queue: fn(&mut BridgeQueues) -> &mut VecDeque<Queued<T>>,
        build: impl FnOnce(mpsc::SyncSender<R>) -> T,
    ) -> Result<R, String> {
        let (tx, rx) = mpsc::sync_channel(1);
        let claimed = Arc::new(AtomicBool::new(false));
        let deadline = Instant::now() + timeout;
        {
            let host = self.host.lock().map_err(|_| "Console unavailable.")?;
            if !host.attached {
                return Err("LV1 offline.".into());
            }
            let mut queues = self.queues.lock().map_err(|_| "Console unavailable.")?;
            let q = queue(&mut queues);
            if q.len() >= limit {
                return Err("Console busy.".into());
            }
            q.push_back(Queued {
                payload: build(tx),
                deadline,
                claimed: claimed.clone(),
            });
        }
        self.post_driver_wake();
        let mut wait_until = deadline;
        loop {
            match rx.recv_timeout(wait_until.saturating_duration_since(Instant::now())) {
                Ok(value) => return Ok(value),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("LV1 offline.".into())
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if !claimed.swap(true, Ordering::AcqRel) {
                        return Err("Command timed out.".into());
                    }
                    if wait_until == deadline && dialog_hook::has_active_dialog() {
                        wait_until += Duration::from_secs(63);
                        continue;
                    }
                    return Err("Command timed out.".into());
                }
            }
        }
    }

    fn wmsd_request<R>(
        &self,
        seconds: u64,
        build: impl FnOnce(mpsc::SyncSender<Result<R, String>>) -> PendingWmsdReq,
    ) -> Result<R, String> {
        self.request(
            Duration::from_secs(seconds),
            64,
            |q| &mut q.pending_wmsd,
            build,
        )?
    }

    fn ensure_driver_wake_window(&self) {
        if self.wake_init_tried.swap(true, Ordering::AcqRel) {
            return;
        }
        let hwnd = win_wake::create_wake_window(self as *const Lv1Bridge as usize, self.log);
        if hwnd != 0 {
            self.wake_hwnd.store(hwnd, Ordering::Release);
            (self.log)(&format!("Created LV1 UI-thread HWND_MESSAGE wake window: 0x{hwnd:x}"));
        }
    }

    fn post_driver_wake(&self) {
        let hwnd = self.wake_hwnd.load(Ordering::Acquire);
        if hwnd == 0 {
            return;
        }
        if self
            .wake_pending
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
        {
            if !win_wake::post_drain(hwnd) {
                self.wake_pending.store(false, Ordering::Release);
            }
        }
    }

    pub fn attach_publisher(&self, publisher: StatePublisher) {
        let emit_pub = publisher.clone();
        let clients_pub = publisher.clone();
        dialog_hook::set_dialog_emitter(
            Arc::new(move |msg| emit_pub.publish_reliable(msg)),
            Arc::new(move || clients_pub.has_active_clients()),
        );
        dialog_hook::ensure_waveslib_iat_hooked(self.log);
        if let Ok(mut g) = self.publisher.lock() {
            *g = Some(publisher);
        }
    }

    pub fn attach_host(&self, core: usize, api: [usize; 7], topology: &[TrackGroupInfo]) {
        self.last_scene_dirty_raw.store(-1, Ordering::Release);
        let mut candidates = Vec::new();
        for &tt in STRIP_TRACK_TYPES {
            if let Some(group) = topology.iter().find(|g| g.track_type == tt as usize) {
                let cap = if tt == 7 || tt == 8 { 1 } else { 128 };
                let count = group.count.clamp(0, cap) as u16;
                for i in 0..count {
                    candidates.push(TrackId {
                        track_type: tt,
                        index: i,
                    });
                }
            }
        }
        // Always include Cue (tt=7, idx=0) and Talkback (tt=8, idx=0) even if omitted from topology.
        for special in [CUE_TRACK, TALK_TRACK] {
            if !candidates.contains(&special) {
                candidates.push(special);
            }
        }
        let total = candidates.len();
        if let Ok(mut h) = self.host.lock() {
            h.core = core;
            h.api = api;
            h.attached = core != 0 && api[0] != 0 && api[1] != 0;
            h.initialized = false;
            h.all_candidates = candidates;
        }
        if let Ok(mut q) = self.queues.lock() {
            q.sync_queue.clear();
            q.sync_seen.clear();
            q.sync_in_progress = false;
            q.resync_pending = false;
            q.sync_found = 0;
            q.last_sync_count = 0;
            q.settled_passes = 0;
            q.auto_retry_count = 0;
            q.sync_logged_probe = false;
            q.refresh_pan.clear();
            q.refresh_strip.clear();
            q.refresh_send.clear();
            q.sends_sync_queue.clear();
            q.delayed_resync_due = None;
            q.pending_scene_recall = None;
            q.scenes_dirty = false;
            q.spill_dirty = false;
            q.spill_dirty_delay = 0;
            q.patch_dirty = false;
            q.patch_devices_dirty = false;
            q.plugin_scan_dirty = false;
            q.plugin_scan_queue.clear();
            q.plugin_scan_acc.clear();
            q.custom_dirty_mask = 0;
            q.logged_im_msgs = 0;
            q.registered_meters.clear();
            q.meters_dirty = !q.desired_meters.is_empty();
        }
        if let Some(rev) = self.store.set_lv1_ready(false) {
            self.emit_delta(rev, StatePatch::Lv1ReadyUpdated { ready: false });
        }
        (self.log)(&format!(
            "Lv1Bridge attached ({total} candidate strips, waiting for WMSD_InitControllerForType)"
        ));
    }

    pub fn mark_initialized(&self) {
        if let Ok(mut h) = self.host.lock() {
            h.initialized = true;
        }
        self.enqueue_full_sync(true);
    }

    pub fn detach_host(&self) {
        if let Ok(mut h) = self.host.lock() {
            h.attached = false;
            h.initialized = false;
            h.core = 0;
            h.api = [0; 7];
        }
        dialog_hook::uninstall_all(self.log);
        #[cfg(windows)]
        win_wake::destroy_wake_window(self.wake_hwnd.swap(0, Ordering::AcqRel), self.log);
        self.wake_init_tried.store(false, Ordering::Release);
        self.wake_pending.store(false, Ordering::Release);
        if let Ok(mut q) = self.queues.lock() {
            // Dropping senders wakes all waiting requests as disconnected.
            q.pending_ops.clear();
            q.pending_wmsd.clear();
            q.desired_meters.clear();
            q.sync_queue.clear();
            q.sync_seen.clear();
            q.sync_in_progress = false;
            q.resync_pending = false;
            q.delayed_resync_due = None;
            q.pending_scene_recall = None;
            q.plugin_scan_dirty = false;
            q.plugin_scan_queue.clear();
            q.plugin_scan_acc.clear();
            q.registered_meters.clear();
        }
        if let Some(rev) = self.store.set_lv1_ready(false) {
            self.emit_delta(rev, StatePatch::Lv1ReadyUpdated { ready: false });
        }
        if let Ok(mut evs) = self.pending_wmsd_events.lock() {
            evs.clear();
        }
    }

    fn enqueue_full_sync(&self, reset_stabilization: bool) {
        let candidates = {
            let Ok(h) = self.host.lock() else { return };
            if !h.attached || h.all_candidates.is_empty() {
                return;
            }
            h.all_candidates.clone()
        };
        if let Ok(mut q) = self.queues.lock() {
            if reset_stabilization {
                q.settled_passes = 0;
                q.auto_retry_count = 0;
                q.custom_dirty_mask = 0b11;
                q.scenes_dirty = true;
                q.spill_dirty = true;
                q.patch_dirty = true;
                q.patch_devices_dirty = true;
            }
            if q.sync_in_progress {
                q.resync_pending = true;
                return;
            }
            q.sync_queue = candidates.into();
            q.sync_seen.clear();
            q.sync_in_progress = true;
            q.resync_pending = false;
            q.sync_found = 0;
            q.sync_logged_probe = false;
            q.last_sync_attempt = Instant::now();
        }
    }

    /// Called on LV1's main UI thread (`WMSD_MixerParamWasChanged` or `WM_APP_DRAIN`). Runs non-reentrantly.
    pub fn on_driver_tick(&self) {
        if !self.host.lock().is_ok_and(|h| h.attached) {
            return;
        }
        self.ensure_driver_wake_window();
        self.wake_pending.store(false, Ordering::Release);
        if self
            .busy
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        struct BusyGuard<'a>(&'a AtomicBool);
        impl Drop for BusyGuard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let guard = BusyGuard(&self.busy);
        let start = Instant::now();
        self.drain_on_driver_thread();
        let elapsed = start.elapsed();
        if elapsed >= Duration::from_millis(30) {
            let mut last = self.last_slow_log.lock().unwrap_or_else(|e| e.into_inner());
            if last.elapsed() >= Duration::from_secs(5) {
                *last = Instant::now();
                (self.log)(&format!("Slow LV1 driver tick: {elapsed:?}"));
            }
        }
        drop(guard);
        // If new work arrived while busy, immediately schedule another wake message.
        let has_more = self
            .queues
            .lock()
            .map(|q| !q.pending_ops.is_empty() || !q.pending_wmsd.is_empty())
            .unwrap_or(false);
        if has_more {
            self.post_driver_wake();
        }
    }

    pub fn mark_scenes_dirty(&self) {
        if let Ok(mut q) = self.queues.lock() {
            q.scenes_dirty = true;
        }
    }

    /// Ignore duplicate SceneDirty (param 9) notifications; LV1 emits param 9 periodically
    /// even when the dirty flag has not changed.
    pub fn on_scene_dirty_param(&self, pm: *const u8) {
        if pm.is_null() || !win_safe::is_readable(pm, 0x34) {
            return;
        }
        let val = unsafe { std::ptr::read_unaligned(pm.add(0x2c) as *const i32) };
        if self.last_scene_dirty_raw.swap(val, Ordering::AcqRel) != val {
            self.mark_scenes_dirty();
        }
    }

    fn schedule_delayed_full_sync(&self, delay: Duration) {
        let target = Instant::now() + delay;
        if let Ok(mut q) = self.queues.lock() {
            // Prefer the sooner deadline so LV1's param-1 change notification accelerates the fallback timer.
            q.delayed_resync_due = Some(match q.delayed_resync_due {
                Some(existing) => existing.min(target),
                None => target,
            });
        }
    }

    pub fn mark_show_filters_dirty(&self) {
        if let Ok(mut q) = self.queues.lock() {
            q.show_filters_dirty = true;
        }
    }

    pub fn mark_session_dirty(&self) {
        if let Ok(mut q) = self.queues.lock() {
            q.session_dirty = true;
        }
    }

    pub fn mark_mixer_settings_dirty(&self) {
        if let Ok(mut q) = self.queues.lock() {
            q.mixer_settings_dirty = true;
        }
    }

    pub fn mark_health_dirty(&self) {
        if let Ok(mut q) = self.queues.lock() {
            q.health_dirty = true;
        }
    }

    pub fn mark_patch_dirty(&self, refresh_devices: bool) {
        if let Ok(mut q) = self.queues.lock() {
            q.patch_dirty = true;
            q.spill_dirty = true;
            if refresh_devices {
                q.patch_devices_dirty = true;
            }
        }
        self.post_driver_wake();
    }

    pub fn on_cur_scene_param(&self, pm: *const u8) {
        if pm.is_null() || !win_safe::is_readable(pm, 0x34) {
            return;
        }
        let idx = unsafe { std::ptr::read_unaligned(pm.add(0x2c) as *const i32) };
        let current = if idx >= 0 && idx <= u16::MAX as i32 {
            Some(idx as u16)
        } else {
            None
        };
        if let Some((rev, scenes)) = self.store.set_current_scene(current) {
            self.emit_delta(rev, StatePatch::ScenesUpdated { scenes });
        }
        let recall_in_flight = {
            if let Ok(mut q) = self.queues.lock() {
                q.scenes_dirty = true;
                q.pending_scene_recall.is_some()
            } else {
                false
            }
        };
        if !recall_in_flight {
            // External console scene switch: schedule a fallback resync in case no scene-loaded broadcast arrives.
            self.schedule_delayed_full_sync(Duration::from_millis(250));
        }
        self.mark_plugin_scan_dirty(Duration::from_millis(350));
    }

    /// Live-sync Cue Operation Mode (4014) and Cue Alternate (4018) notifications
    /// broadcast by LV1 when changed on the console or after a write completes.
    pub fn on_cue_param_changed(&self, param_id: u32, pm: *const u8) {
        if pm.is_null() || !win_safe::is_readable(pm, 0x40) {
            return;
        }
        let updated = match param_id {
            4014 => {
                let raw = unsafe { std::ptr::read_unaligned(pm.add(0x2c) as *const i32) };
                let mode = if raw != 0 { 1 } else { 0 };
                self.store.update_global(|g| {
                    if g.cue.operation_mode == mode {
                        false
                    } else {
                        g.cue.operation_mode = mode;
                        true
                    }
                })
            }
            4018 => {
                let mut slice = [0u8; 0x40];
                unsafe {
                    std::ptr::copy_nonoverlapping(pm, slice.as_mut_ptr(), 0x40);
                }
                let (tap, track) = protocol::decode_cue_alternate_buf(&slice);
                self.store.update_global(|g| {
                    if g.cue.source_alternate == tap && g.cue.alternate_track == track {
                        false
                    } else {
                        g.cue.source_alternate = tap;
                        g.cue.alternate_track = track;
                        true
                    }
                })
            }
            _ => None,
        };
        if let Some((rev, global)) = updated {
            self.emit_delta(rev, StatePatch::GlobalUpdated { global });
        }
    }

    pub fn mark_plugin_scan_dirty(&self, delay: Duration) {
        if let Ok(mut q) = self.queues.lock() {
            q.plugin_scan_dirty = true;
            q.plugin_scan_due = Instant::now() + delay;
        }
    }

    /// Parse LV1 InterMapper notifications arriving via `WMSD_MixerMessageSent`.
    /// Handles `0x3a` (WSSurfaceCustomLayersNamesCommand) for Mixer 1 (`src=0`) and Mixer 2 (`src=1`),
    /// and schedules debounced `0x3a` refresh when a view posts `msg 0` state updates.
    pub fn on_mixer_message(&self, msg_ptr: *const u8) {
        if msg_ptr.is_null() || !win_safe::is_readable(msg_ptr, 0x28) {
            return;
        }
        let struct_type = unsafe { std::ptr::read_unaligned(msg_ptr.add(0x04) as *const u32) };
        let envelope_id = unsafe { std::ptr::read_unaligned(msg_ptr.add(0x24) as *const u32) };
        if struct_type == 4 && envelope_id != 0xfbf {
            let msg_id = unsafe { std::ptr::read_unaligned(msg_ptr.add(0x20) as *const u32) };
            // LV1 emits (struct_type=4, msg_id=0, arg=1) immediately after LoadScene finishes applying state.
            let scene_load_done = msg_id == 0 && envelope_id == 1 && {
                if let Ok(mut q) = self.queues.lock() {
                    if q.pending_scene_recall.take().is_some() {
                        q.delayed_resync_due = None;
                        q.scenes_dirty = true;
                        q.spill_dirty = true;
                        q.patch_dirty = true;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            };
            if scene_load_done {
                self.enqueue_full_sync(false);
                self.mark_plugin_scan_dirty(Duration::from_millis(200));
                self.post_driver_wake();
            }
            return;
        }
        if struct_type != 4 || !win_safe::is_readable(msg_ptr, 0x460) {
            return;
        }
        let data = unsafe { std::ptr::read_unaligned(msg_ptr.add(0x448) as *const *const u8) };
        let size = unsafe { std::ptr::read_unaligned(msg_ptr.add(0x450) as *const usize) };
        if data.is_null() || size < 0x1c || size > 0x10000 || !win_safe::is_readable(data, size) {
            return;
        }
        let msg_id = unsafe { std::ptr::read_unaligned(data.add(0x04) as *const u32) };
        let src_view = unsafe { std::ptr::read_unaligned(data.add(0x08) as *const i32) };
        let slice = unsafe { std::slice::from_raw_parts(data, size) };

        if msg_id == 7 && matches!(src_view, 5 | 16) && size >= USER_KEY_IM_SIZE {
            if let Some((info, raw)) = parse_ws_user_key(slice) {
                let idx = info.index as usize;
                if let Ok(mut raw_keys) = self.raw_user_keys.lock() {
                    raw_keys[idx] = raw;
                }
                if let Some((rev, user_keys)) = self.store.upsert_user_key(info) {
                    self.emit_delta(rev, StatePatch::UserKeysUpdated { user_keys });
                }
            }
            return;
        }

        if src_view != 0 && src_view != 1 {
            return;
        }

        if msg_id == 0x3a && size >= 0x9d + CUSTOM_LAYER_COUNT * LAYOUT_REC_BYTES {
            if size >= CUSTOM_LAYERS_IM_SIZE {
                if let Ok(mut cache) = self.raw_custom_layers.lock() {
                    cache[src_view as usize] = Some(slice[..CUSTOM_LAYERS_IM_SIZE].to_vec());
                }
            }
            let layers = parse_ws_layers_block(slice, CUSTOM_LAYER_COUNT);
            let non_empty_slots: usize = layers
                .iter()
                .map(|l| l.slots.iter().filter(|s| s.is_some()).count())
                .sum();
            let first_names: Vec<String> = layers.iter().take(4).map(|l| l.name.clone()).collect();
            if let Some((rev, custom_layouts)) =
                self.store.set_custom_layers_for_view(src_view as u8, layers)
            {
                (self.log)(&format!(
                    "LV1 Custom Layers updated for Mixer {} (msg=0x3a size=0x{:x} slots={} names={:?} rev={})",
                    src_view + 1,
                    size,
                    non_empty_slots,
                    first_names,
                    rev
                ));
                self.emit_delta(rev, StatePatch::CustomLayoutsUpdated { custom_layouts });
            }
            return;
        }

        if msg_id == 0 {
            let should_log = if let Ok(mut q) = self.queues.lock() {
                q.custom_dirty_mask |= 1u8 << (src_view as u8);
                q.logged_im_msgs += 1;
                q.logged_im_msgs <= 4
            } else {
                false
            };
            if should_log {
                (self.log)(&format!(
                    "LV1 InterMapper view state received: Mixer {} msg=0 size=0x{:x} -> queued Custom 0x3a refresh",
                    src_view + 1,
                    size
                ));
            }
        }
    }

    fn drain_on_driver_thread(&self) {
        let (core, api, initialized, total_candidates) = {
            let Ok(h) = self.host.lock() else { return };
            if !h.attached {
                return;
            }
            (h.core, h.api, h.initialized, h.all_candidates.len())
        };
        let api_set = api[0];
        let api_get = api[1];

        // 1. Prioritize live browser control commands (up to 32 per tick so multi-fader
        //    and multi-user concurrent drags land together in one LV1 driver tick).
        let ops: Vec<_> = {
            let Ok(mut q) = self.queues.lock() else {
                return;
            };
            let mut batch = Vec::new();
            for _ in 0..32 {
                if let Some(op) = q.pending_ops.pop_front() {
                    batch.push(op);
                } else {
                    break;
                }
            }
            batch
        };
        for queued in ops {
            let Some(mut pending) = queued.start() else {
                continue;
            };
            let mut res = self.exec_write_op(core, api, &pending.op);
            // Publish in execution order, even if the caller timed out after
            // the native operation began. Return only unpublished patches.
            if let Ok(patches) = &mut res {
                if let Some(publisher) = self.publisher.lock().ok().and_then(|p| p.clone()) {
                    let rev = self.store.rev();
                    for patch in patches.drain(..) {
                        publisher.publish_delta(rev, patch);
                    }
                }
            }
            if let Some(last_reply) = pending.replies.pop() {
                for earlier in pending.replies {
                    let _ = earlier.send(match &res {
                        Ok(_) => Ok(Vec::new()),
                        Err(err) => Err(err.clone()),
                    });
                }
                let _ = last_reply.send(res);
            }
        }

        // 1b. Drain on-demand Partial WMSD RPCs (up to 8 per tick; bounded batches).
        let wmsd_reqs: Vec<_> = {
            let Ok(mut q) = self.queues.lock() else {
                return;
            };
            let mut batch = Vec::new();
            for _ in 0..8 {
                if let Some(req) = q.pending_wmsd.pop_front() {
                    batch.push(req);
                } else {
                    break;
                }
            }
            batch
        };
        for queued in wmsd_reqs {
            let Some(req) = queued.start() else { continue };
            match req {
                PendingWmsdReq::BatchGet { items, reply } => {
                    let count = items.len().min(MAX_WMSD_BATCH);
                    let mut out = Vec::with_capacity(count);
                    for item in &items[..count] {
                        out.push(call_ctl_get_value_entry(core, api_get, item.addr, item.mode));
                    }
                    let _ = reply.send(Ok(out));
                }
                PendingWmsdReq::BatchGetProps { addrs, reply } => {
                    let count = addrs.len().min(MAX_WMSD_BATCH);
                    let mut out = Vec::with_capacity(count);
                    for &addr in &addrs[..count] {
                        out.push(call_ctl_get_props_entry(core, api_get, addr));
                    }
                    let _ = reply.send(Ok(out));
                }
                PendingWmsdReq::EnumPluginParams { track, slot, reply } => {
                    let res = exec_wmsd_enum_plugin_params(core, api_get, track, slot);
                    let _ = reply.send(res);
                }
                PendingWmsdReq::GetPluginPresets { track, slot, reply } => {
                    let state = exec_wmsd_get_plugin_presets(core, track, slot, true);
                    let _ = reply.send(Ok(state));
                }
                PendingWmsdReq::GetPluginDisabledParams { track, slot, reply } => {
                    let res = resolve_plugin_instance(core, track, slot)
                        .map(read_plugin_disabled_params)
                        .unwrap_or_default();
                    let _ = reply.send(Ok(res));
                }
                PendingWmsdReq::SetPluginAlgParam {
                    track,
                    slot,
                    param_name,
                    real_world,
                    reply,
                } => {
                    dialog_hook::ensure_waveslib_iat_hooked(self.log);
                    let res = dialog_hook::with_remote_dialog(|| {
                        match resolve_plugin_instance(core, track, slot) {
                            Some(inst) => {
                                set_plugin_alg_param(inst, &param_name, real_world, self.log)
                            }
                            None => Err("plugin slot empty or unresolved".into()),
                        }
                    });
                    let _ = reply.send(res);
                }
                PendingWmsdReq::GetPluginGraphData { track, slot, reply } => {
                    let res = resolve_plugin_instance(core, track, slot)
                        .map(read_plugin_native_graph_data)
                        .unwrap_or_default();
                    let _ = reply.send(Ok(res));
                }
                PendingWmsdReq::PluginPresetAction {
                    track,
                    slot,
                    action,
                    reply,
                } => {
                    dialog_hook::ensure_waveslib_iat_hooked(self.log);
                    let res = dialog_hook::with_remote_dialog(|| {
                        exec_wmsd_plugin_preset_action(core, track, slot, &action)
                    });
                    let _ = reply.send(res);
                }
                PendingWmsdReq::ListAvailablePlugins { track, slot, reply } => {
                    let list = exec_wmsd_list_available_plugins(core, track, slot);
                    let _ = reply.send(Ok(list));
                }
                PendingWmsdReq::LoadPlugin {
                    track,
                    slot,
                    plugin_index,
                    plugin_name,
                    reply,
                } => {
                    let res = exec_wmsd_load_plugin(core, track, slot, plugin_index, &plugin_name);
                    if let Ok(mut q) = self.queues.lock() {
                        q.refresh_strip.push_back(track);
                    }
                    if res.is_ok() {
                        self.mark_plugin_scan_dirty(Duration::from_millis(120));
                    }
                    let _ = reply.send(res);
                }
                PendingWmsdReq::RemovePlugin { track, slot, reply } => {
                    let res = exec_wmsd_remove_plugin(core, track, slot);
                    if let Ok(mut q) = self.queues.lock() {
                        q.refresh_strip.push_back(track);
                    }
                    if res.is_ok() {
                        self.mark_plugin_scan_dirty(Duration::from_millis(120));
                    }
                    let _ = reply.send(res);
                }
                PendingWmsdReq::ReadPluginGraph { track, slot, reply } => {
                    let frame = exec_read_plugin_graph(core, track, slot);
                    let _ = reply.send(frame);
                }
                PendingWmsdReq::Set {
                    addr,
                    mode,
                    value,
                    text,
                    reply,
                } => {
                    let set = || {
                        exec_wmsd_set(core, api_set, api_get, &addr, mode, value, text.as_deref())
                    };
                    let res = if addr.group == 4 && addr.cid == 11 {
                        dialog_hook::ensure_waveslib_iat_hooked(self.log);
                        dialog_hook::with_remote_dialog(set)
                    } else {
                        set()
                    };
                    let _ = reply.send(res);
                }
            }
        }

        // 1c. Flush coalesced live WMSD display-update events to subscribed clients.
        self.flush_wmsd_events(core);

        // 2. Sync meter registrations if client subscriptions changed.
        self.sync_meter_registrations(core, api_set);

        // 3a. Refresh pan values requested by DisplayUpdate notifications (up to 8 per tick).
        let pans: Vec<TrackId> = {
            let Ok(mut q) = self.queues.lock() else { return };
            let mut batch = Vec::new();
            for _ in 0..8 {
                if let Some(id) = q.refresh_pan.pop_front() {
                    batch.push(id);
                } else {
                    break;
                }
            }
            batch
        };
        for id in pans {
            let pan_opt = call_ctl_get(core, api_get, id, 7, 6, 3)
                .ok()
                .map(|deg| (deg as f32 / 45.0).clamp(-1.0, 1.0));
            let (width_opt, rotate_opt) = if id.track_type != 12 && id.track_type != 3 {
                let w = call_ctl_get(core, api_get, id, 7, 5, 3)
                    .ok()
                    .filter(|v| (-1.45..=1.45).contains(v))
                    .map(|v| (v as f32).clamp(-1.4, 1.4));
                let r = call_ctl_get(core, api_get, id, 7, 2, 3)
                    .ok()
                    .filter(|v| (-45.5..=45.5).contains(v))
                    .map(|v| (v as f32).clamp(-45.0, 45.0));
                (w, r)
            } else {
                (None, None)
            };
            if pan_opt.is_some() || width_opt.is_some() || rotate_opt.is_some() {
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    let mut changed = false;
                    if let Some(pan) = pan_opt {
                        if (s.pan - pan).abs() > 0.001 {
                            s.pan = pan;
                            changed = true;
                        }
                    }
                    if s.channels >= 2 {
                        if let Some(w) = width_opt {
                            if s.pan_width.map(|cur| (cur - w).abs() > 0.004).unwrap_or(true) {
                                s.pan_width = Some(w);
                                changed = true;
                            }
                        }
                        if let Some(r) = rotate_opt {
                            if s.pan_rotate.map(|cur| (cur - r).abs() > 0.05).unwrap_or(true) {
                                s.pan_rotate = Some(r);
                                changed = true;
                            }
                        }
                    }
                    changed
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            }
        }

        // 3c. Handle incremental refreshes for Scenes, Spill Groups, Patch, and Mixer 1/2 Custom Layers.
        if initialized {
            let has_clients = self
                .publisher
                .lock()
                .ok()
                .and_then(|p| p.as_ref().map(|pub_| pub_.has_active_clients()))
                .unwrap_or(false);
            let (
                need_scenes,
                need_filters,
                scope_target,
                need_session,
                need_settings,
                need_health,
                need_spill,
                need_patch,
                need_patch_devices,
                custom_mask,
            ) = {
                let Ok(mut q) = self.queues.lock() else { return };
                let ns = std::mem::take(&mut q.scenes_dirty);
                let nf = std::mem::take(&mut q.show_filters_dirty);
                let st = q.scope_scene_target;
                let nsess = std::mem::take(&mut q.session_dirty);
                let nset = std::mem::take(&mut q.mixer_settings_dirty);
                let nh = std::mem::take(&mut q.health_dirty)
                    || (has_clients && q.last_health_poll.elapsed() >= HEALTH_POLL_INTERVAL);
                if nh {
                    q.last_health_poll = Instant::now();
                }
                let nsp = if q.spill_dirty {
                    if q.spill_dirty_delay > 0 {
                        q.spill_dirty_delay -= 1;
                        false
                    } else {
                        q.spill_dirty = false;
                        true
                    }
                } else {
                    false
                };
                let np = std::mem::take(&mut q.patch_dirty);
                let npd = std::mem::take(&mut q.patch_devices_dirty);
                let cm = if q.custom_dirty_mask != 0
                    && q.last_custom_req.elapsed() >= CUSTOM_LAYERS_REQ_INTERVAL
                {
                    q.last_custom_req = Instant::now();
                    std::mem::take(&mut q.custom_dirty_mask)
                } else {
                    0
                };
                (ns, nf, st, nsess, nset, nh, nsp, np, npd, cm)
            };
            if need_scenes {
                self.refresh_scenes(core, api[5], true);
            }
            if need_filters {
                self.refresh_show_filters(core, api[5], scope_target, true);
            }
            if need_session {
                self.refresh_session_info(core, api[5], true);
            }
            if need_settings {
                self.refresh_mixer_settings(core, api[5], true);
            }
            if need_health {
                self.refresh_system_health(core, api[5], true);
            }
            if need_spill {
                self.refresh_spill_groups(core, api[3], true);
            }
            if need_patch {
                self.refresh_patch(core, api[5], api[3], need_patch_devices, true);
            }
            if (custom_mask & 1) != 0 {
                self.request_custom_layers(core, api[6], 0);
            }
            if (custom_mask & 2) != 0 {
                self.request_custom_layers(core, api[6], 1);
            }
        }

        // 3d. Incrementally refresh per-strip sends (from console edits or post-discovery sends backfill).
        let aux_buses_now = self.store.aux_buses();
        if !aux_buses_now.is_empty() {
            let sends_to_refresh: Vec<(TrackId, u16)> = {
                let Ok(mut q) = self.queues.lock() else { return };
                let mut batch = Vec::new();
                for _ in 0..8 {
                    if let Some(pair) = q.refresh_send.pop_front() {
                        batch.push(pair);
                    } else {
                        break;
                    }
                }
                batch
            };
            for (id, aux_idx) in sends_to_refresh {
                if let Some(bus) = aux_buses_now.iter().find(|b| b.aux_index == aux_idx) {
                    if let Some(fresh_send) = read_single_send(core, api_get, id, bus) {
                        if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                            if let Some(existing) =
                                s.sends.iter_mut().find(|x| x.aux_index == aux_idx)
                            {
                                if *existing != fresh_send {
                                    *existing = fresh_send.clone();
                                    return true;
                                }
                                false
                            } else {
                                s.sends.push(fresh_send.clone());
                                s.sends.sort_by_key(|x| x.aux_index);
                                true
                            }
                        }) {
                            self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                        }
                    }
                }
            }

            let sends_backfill: Vec<TrackId> = {
                let Ok(mut q) = self.queues.lock() else { return };
                let limit = if aux_buses_now.len() > 12 { 3 } else { 6 };
                let mut batch = Vec::new();
                for _ in 0..limit {
                    if let Some(id) = q.sends_sync_queue.pop_front() {
                        batch.push(id);
                    } else {
                        break;
                    }
                }
                batch
            };
            for id in sends_backfill {
                let sends = read_strip_sends(core, api_get, id, &aux_buses_now);
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    if s.sends != sends {
                        s.sends = sends.clone();
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            }
        }

        // 3b. Refresh full strip state when input-stage controls change on LV1 console (up to 4 per tick).
        let strips_to_refresh: Vec<TrackId> = {
            let Ok(mut q) = self.queues.lock() else { return };
            let mut batch = Vec::new();
            for _ in 0..4 {
                if let Some(id) = q.refresh_strip.pop_front() {
                    batch.push(id);
                } else {
                    break;
                }
            }
            batch
        };
        for id in strips_to_refresh {
            if let Some(fresh) = read_full_strip(core, api_get, id, &aux_buses_now) {
                let changed = self.store.get_strip(id).as_ref() != Some(&fresh);
                if changed {
                    let (rev, stored) = self.store.upsert_strip(fresh);
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: stored });
                }
            }
        }

        // 4. Retry initial/partial strip sync until LV1 session finishes loading and stabilizes.
        //    - While strip_count == 0: keep retrying every 2s until session tracks appear.
        //    - After partial load (e.g. 33 of 49): run confirmation rescans 2s apart until two
        //      consecutive passes report the exact same non-zero active count (or cap reached).
        if initialized {
            let need_retry = {
                let Ok(mut q) = self.queues.lock() else { return };
                let delayed_due = q
                    .delayed_resync_due
                    .is_some_and(|due| Instant::now() >= due);
                if delayed_due {
                    q.delayed_resync_due = None;
                    q.pending_scene_recall = None;
                    q.scenes_dirty = true;
                    q.spill_dirty = true;
                    q.patch_dirty = true;
                    true
                } else if q.sync_in_progress {
                    false
                } else if q.resync_pending {
                    q.resync_pending = false;
                    true
                } else if q.last_sync_attempt.elapsed() >= RESYNC_RETRY_INTERVAL {
                    let current_count = self.store.strip_count();
                    if current_count == 0 {
                        true
                    } else if current_count < total_candidates
                        && q.settled_passes == 0
                        && q.auto_retry_count < MAX_STARTUP_RESCAN_ATTEMPTS
                    {
                        q.auto_retry_count += 1;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            };
            if need_retry {
                self.enqueue_full_sync(false);
            }
        }

        // 5. Incrementally read strip state within a soft 12ms per-tick budget (capped at 32 strips)
        //    so post-recall full sync finishes in a few ticks without stalling LV1's UI thread.
        let (sync_batch, log_first_probe) = {
            let Ok(mut q) = self.queues.lock() else { return };
            let mut batch = Vec::new();
            for _ in 0..32 {
                if let Some(id) = q.sync_queue.pop_front() {
                    batch.push(id);
                } else {
                    break;
                }
            }
            let do_probe_log = !batch.is_empty() && !q.sync_logged_probe;
            if do_probe_log {
                q.sync_logged_probe = true;
            }
            (batch, do_probe_log)
        };

        if !sync_batch.is_empty() {
            let batch_start = Instant::now();
            let mut seen_in_batch = Vec::new();
            let mut leftover = Vec::new();
            for (idx, id) in sync_batch.into_iter().enumerate() {
                if idx >= 10 && batch_start.elapsed() >= Duration::from_millis(12) {
                    leftover.push(id);
                    continue;
                }
                if log_first_probe && idx == 0 {
                    let name_dbg = call_ctl_get_name_debug(core, api_get, id);
                    let fader_dbg = call_ctl_get(core, api_get, id, 7, 0, 3);
                    let color_dbg = call_ctl_get_ex(core, api_get, id, 18, -1, -1, -1, 0);
                    let chans_dbg = call_query_channels(core, api_get, id);
                    (self.log)(&format!(
                        "Probe strip {}:{} -> name={:?}, fader_m3={:?}, color={:?}, chans={:?}",
                        id.track_type, id.index, name_dbg, fader_dbg, color_dbg, chans_dbg
                    ));
                }
                if let Some(strip) = read_full_strip(core, api_get, id, &aux_buses_now) {
                    if log_first_probe && id.track_type == 0 && id.index < 3 {
                        let p0 = call_ctl_get_props_range(core, api_get, id, 0, 0, 0, 0);
                        let p1 = call_ctl_get_props_range(core, api_get, id, 0, 0, 1, 0);
                        (self.log)(&format!(
                            "Probe input {}:{} -> ch={} color={} propsL={:?} propsR={:?} input={:?}",
                            id.track_type, id.index, strip.channels, strip.color_index, p0, p1, strip.input
                        ));
                    }
                    self.store.upsert_strip(strip);
                    seen_in_batch.push(id);
                }
            }
            if !leftover.is_empty() {
                if let Ok(mut q) = self.queues.lock() {
                    for id in leftover.into_iter().rev() {
                        q.sync_queue.push_front(id);
                    }
                }
            }

            let finished_seen: Option<(BTreeSet<TrackId>, bool)> = {
                let Ok(mut q) = self.queues.lock() else { return };
                q.sync_found += seen_in_batch.len();
                for id in seen_in_batch {
                    q.sync_seen.insert(id);
                }
                if q.sync_queue.is_empty() && q.sync_in_progress {
                    q.sync_in_progress = false;
                    q.last_sync_attempt = Instant::now();
                    let found = q.sync_seen.len();
                    if found > 0 && found == q.last_sync_count {
                        q.settled_passes = q.settled_passes.saturating_add(1);
                    } else {
                        q.settled_passes = 0;
                        q.last_sync_count = found;
                    }
                    let rerun_immediately = q.resync_pending;
                    q.resync_pending = false;
                    let seen = std::mem::take(&mut q.sync_seen);
                    Some((seen, rerun_immediately))
                } else {
                    None
                }
            };

            if let Some((seen, rerun_immediately)) = finished_seen {
                if !seen.is_empty() {
                    self.store.retain_strips(&seen);
                }
                self.read_all_mute_groups(core, api_get);
                self.read_global_controls(core, api_get, api[5]);
                self.refresh_aux_buses(core, api_get, false);
                self.refresh_scenes(core, api[5], false);
                self.refresh_mixer_settings(core, api[5], false);
                self.refresh_session_info(core, api[5], false);
                self.refresh_system_health(core, api[5], false);
                self.refresh_show_filters(core, api[5], None, false);
                self.refresh_spill_groups(core, api[3], false);
                self.refresh_patch(core, api[5], api[3], true, false);
                self.request_custom_layers(core, api[6], 0);
                self.request_custom_layers(core, api[6], 1);
                self.request_user_keys(core, api[6]);

                let snap = self.store.full_snapshot();
                if !snap.aux_buses.is_empty() {
                    let need_backfill: Vec<TrackId> = snap
                        .strips
                        .iter()
                        .filter(|s| strip_supports_sends(s.id) && s.sends.is_empty())
                        .map(|s| s.id)
                        .collect();
                    if !need_backfill.is_empty() {
                        if let Ok(mut q) = self.queues.lock() {
                            for id in need_backfill {
                                if !q.sends_sync_queue.contains(&id) {
                                    q.sends_sync_queue.push_back(id);
                                }
                            }
                        }
                    }
                }
                (self.log)(&format!(
                    "LV1 sync pass complete: {} strips, {} aux buses, {} routes ({} spill), {} patch devs ({} asgns), {} scenes (cur={:?}), talk={} mute_all={} (rev={})",
                    snap.strips.len(),
                    snap.aux_buses.len(),
                    snap.routes.len(),
                    snap.spill_groups.len(),
                    snap.patch.devices.len(),
                    snap.patch.assignments.len(),
                    snap.scenes.list.len(),
                    snap.scenes.current,
                    snap.global.talk,
                    snap.global.mute_all,
                    snap.rev,
                ));
                let (is_settled, auto_retries) = self
                    .queues
                    .lock()
                    .map(|q| (q.settled_passes >= 1, q.auto_retry_count))
                    .unwrap_or((false, 0));
                if !snap.strips.is_empty()
                    && (is_settled || auto_retries >= MAX_STARTUP_RESCAN_ATTEMPTS)
                {
                    if let Some(rev) = self.store.set_lv1_ready(true) {
                        self.emit_delta(rev, StatePatch::Lv1ReadyUpdated { ready: true });
                        (self.log)(&format!(
                            "LV1 startup settled and ready ({} strips, rev={rev})",
                            snap.strips.len()
                        ));
                    }
                    self.mark_plugin_scan_dirty(Duration::ZERO);
                }
                if !snap.strips.is_empty() {
                    if let Ok(g) = self.publisher.lock() {
                        if let Some(pub_h) = g.as_ref() {
                            pub_h.publish_snapshot();
                        }
                    }
                }
                if rerun_immediately {
                    self.enqueue_full_sync(false);
                }
            }
        }

        // 6. Incrementally scan active session plugins (16 tracks/tick) for fast browser preloading.
        if initialized && self.store.lv1_ready() {
            self.step_session_plugin_scan(core, api_get);
        }
    }

    fn step_session_plugin_scan(&self, core: usize, api_get: usize) {
        let start_new = {
            let Ok(mut q) = self.queues.lock() else {
                return;
            };
            if q.plugin_scan_queue.is_empty()
                && q.plugin_scan_dirty
                && Instant::now() >= q.plugin_scan_due
            {
                q.plugin_scan_dirty = false;
                q.plugin_scan_acc.clear();
                true
            } else {
                false
            }
        };
        if start_new {
            let tracks: Vec<TrackId> = self
                .store
                .strips_snapshot()
                .into_iter()
                .filter(|s| s.id.track_type != 12)
                .map(|s| s.id)
                .collect();
            if let Ok(mut q) = self.queues.lock() {
                q.plugin_scan_queue = tracks.into();
            }
        }

        let batch: Vec<TrackId> = {
            let Ok(mut q) = self.queues.lock() else {
                return;
            };
            let mut out = Vec::new();
            for _ in 0..16 {
                if let Some(id) = q.plugin_scan_queue.pop_front() {
                    out.push(id);
                } else {
                    break;
                }
            }
            out
        };
        if batch.is_empty() {
            return;
        }

        let mut found: Vec<SessionPluginInfo> = Vec::new();
        for track in batch {
            for slot in 0..8i32 {
                let addr6 = WmsdAddr {
                    tt: track.track_type,
                    track: track.index,
                    group: 4,
                    sec_type: slot,
                    sec_idx: -1,
                    cid: 6,
                };
                let e6 = call_ctl_get_value_entry(core, api_get, addr6, 0);
                let mut name = if e6.ok { e6.text.trim().to_string() } else { String::new() };
                if name.is_empty() {
                    let addr0 = WmsdAddr { cid: 0, ..addr6 };
                    let e0 = call_ctl_get_value_entry(core, api_get, addr0, 0);
                    if e0.ok {
                        name = e0.text.trim().to_string();
                    }
                }
                if name.is_empty() {
                    continue;
                }
                let addr1 = WmsdAddr { cid: 1, ..addr6 };
                let e1 = call_ctl_get_value_entry(core, api_get, addr1, 0);
                let subcomp = if e1.ok { e1.text.trim().to_string() } else { String::new() };
                found.push(SessionPluginInfo { name, subcomp });
            }
        }

        let finished: Option<Vec<SessionPluginInfo>> = {
            let Ok(mut q) = self.queues.lock() else {
                return;
            };
            for item in found {
                q.plugin_scan_acc.insert(item);
            }
            if q.plugin_scan_queue.is_empty() {
                Some(std::mem::take(&mut q.plugin_scan_acc).into_iter().collect())
            } else {
                None
            }
        };
        if let Some(plugins) = finished {
            if let Some((rev, updated)) = self.store.set_session_plugins(plugins) {
                (self.log)(&format!(
                    "Session plugin scan updated: {} unique plugins (rev={rev})",
                    updated.len()
                ));
                self.emit_delta(
                    rev,
                    StatePatch::SessionPluginsUpdated {
                        session_plugins: updated,
                    },
                );
            }
        }
    }

    fn sync_meter_registrations(&self, core: usize, api_set: usize) {
        let meter_changes: Vec<(TrackId, u64)> = {
            let Ok(mut q) = self.queues.lock() else {
                return;
            };
            if !q.meters_dirty || Instant::now() < q.retry_meters_at {
                Vec::new()
            } else {
                let mut changes = Vec::new();
                for &id in &q.registered_meters {
                    if !q.desired_meters.contains(&id) {
                        changes.push((id, 0));
                    }
                }
                for &id in &q.desired_meters {
                    if !q.registered_meters.contains(&id) {
                        changes.push((id, METER_EXT_MASK));
                    }
                }
                q.meters_dirty = false;
                changes
            }
        };
        for (id, mask) in meter_changes {
            let rc = call_meters_register(core, api_set, id, mask);
            if let Ok(mut q) = self.queues.lock() {
                if rc == 0 {
                    if mask == 0 {
                        q.registered_meters.remove(&id);
                    } else {
                        q.registered_meters.insert(id);
                    }
                } else {
                    q.meters_dirty = true;
                    q.retry_meters_at = Instant::now() + Duration::from_millis(500);
                }
            }
            if rc != 0 {
                (self.log)(&format!(
                    "meters_register({}:{}, mask=0x{:x}) -> rc={rc}",
                    id.track_type, id.index, mask
                ));
            }
        }
    }

    fn read_all_mute_groups(&self, core: usize, api_get: usize) {
        for g in 0..MUTE_GROUP_COUNT {
            let id = TrackId {
                track_type: MUTE_GROUP_TT,
                index: g as u16,
            };
            if let Ok(v) = call_ctl_get(core, api_get, id, 7, 11, 3)
                .or_else(|_| call_ctl_get(core, api_get, id, 7, 11, 0))
            {
                let muted = v >= 0.5;
                let _ = self.store.set_mute_group(g as u8, muted);
            }
        }
    }

    fn read_cue_source_for_category(
        &self,
        core: usize,
        api_get: usize,
        cat: yourremote_core::CueSourceCategory,
    ) -> Option<u8> {
        let strips = self.store.strips_snapshot();
        let sample_track = cat
            .track_types()
            .iter()
            .find_map(|&tt| strips.iter().find(|s| s.id.track_type == tt).map(|s| s.id))?;
        call_ctl_get(core, api_get, sample_track, 12, 1, 0)
            .or_else(|_| call_ctl_get(core, api_get, sample_track, 12, 1, 3))
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 3.5)
            .map(|v| v.round() as u8)
    }

    fn read_global_controls(&self, core: usize, api_get: usize, api_get_param: usize) {
        let talk = call_ctl_get(core, api_get, TALK_TRACK, 14, 0, 3)
            .or_else(|_| call_ctl_get(core, api_get, TALK_TRACK, 14, 0, 0))
            .ok()
            .map(|v| v >= 0.5);
        let talk_preset = call_ctl_get(core, api_get, TALK_TRACK, 14, 1, 0)
            .or_else(|_| call_ctl_get(core, api_get, TALK_TRACK, 14, 1, 3))
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 7.5)
            .map(|v| v.round() as u8);
        let mute_all = call_ctl_get(core, api_get, MUTE_ALL_TRACK, 7, 11, 3)
            .or_else(|_| call_ctl_get(core, api_get, MUTE_ALL_TRACK, 7, 11, 0))
            .ok()
            .map(|v| v >= 0.5);
        let cue_op_mode = protocol::read_cue_operation_mode(core, api_get_param);
        let cue_solo_behavior = call_ctl_get(core, api_get, CUE_TRACK, 12, 0, 0)
            .or_else(|_| call_ctl_get(core, api_get, CUE_TRACK, 12, 0, 3))
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 3.5)
            .map(|v| v.round() as u8);
        let cue_alt = protocol::read_cue_alternate(core, api_get_param);
        let cue_in = self.read_cue_source_for_category(core, api_get, yourremote_core::CueSourceCategory::Inputs);
        let cue_grp = self.read_cue_source_for_category(core, api_get, yourremote_core::CueSourceCategory::Groups);
        let cue_fx = self.read_cue_source_for_category(core, api_get, yourremote_core::CueSourceCategory::Fx);
        let cue_mon = self.read_cue_source_for_category(core, api_get, yourremote_core::CueSourceCategory::Mon);
        let cue_main = self.read_cue_source_for_category(core, api_get, yourremote_core::CueSourceCategory::Mains);
        let cue_mtx = self.read_cue_source_for_category(core, api_get, yourremote_core::CueSourceCategory::Matrix);

        let _ = self.store.update_global(|g| {
            let mut changed = false;
            if let Some(t) = talk {
                if g.talk != t {
                    g.talk = t;
                    changed = true;
                }
            }
            if talk_preset.is_some() && g.talk_preset != talk_preset {
                g.talk_preset = talk_preset;
                changed = true;
            }
            if let Some(ma) = mute_all {
                if g.mute_all != ma {
                    g.mute_all = ma;
                    changed = true;
                }
            }
            if let Some(m) = cue_op_mode {
                if g.cue.operation_mode != m {
                    g.cue.operation_mode = m;
                    changed = true;
                }
            }
            if let Some(sb) = cue_solo_behavior {
                if g.cue.solo_behavior != sb {
                    g.cue.solo_behavior = sb;
                    changed = true;
                }
            }
            if let Some((tap, track)) = cue_alt {
                if g.cue.source_alternate != tap || g.cue.alternate_track != track {
                    g.cue.source_alternate = tap;
                    g.cue.alternate_track = track;
                    changed = true;
                }
            }
            for (dst, val) in [
                (&mut g.cue.source_inputs, cue_in),
                (&mut g.cue.source_groups, cue_grp),
                (&mut g.cue.source_fx, cue_fx),
                (&mut g.cue.source_mon, cue_mon),
                (&mut g.cue.source_mains, cue_main),
                (&mut g.cue.source_matrix, cue_mtx),
            ] {
                if let Some(v) = val {
                    if *dst != v {
                        *dst = v;
                        changed = true;
                    }
                }
            }
            changed
        });
    }

    fn refresh_scenes(&self, core: usize, api_get_param: usize, emit: bool) {
        if api_get_param == 0 {
            return;
        }
        let mut list = read_scene_list(core, api_get_param);
        // Preserve optimistic target index while LV1's async LoadScene is still in flight.
        let recall_in_flight = self
            .queues
            .lock()
            .is_ok_and(|q| q.pending_scene_recall.is_some());
        let current = if recall_in_flight {
            self.store
                .full_snapshot()
                .scenes
                .current
                .or_else(|| read_cur_scene_index(core, api_get_param))
        } else {
            read_cur_scene_index(core, api_get_param)
        };
        let hot_list = protocol::read_hot_scenes(core, api_get_param);
        let dirty = protocol::read_i32_param(core, api_get_param, 9)
            .map(|v| v != 0)
            .unwrap_or(false);
        let undo_count = protocol::read_i32_param(core, api_get_param, 11)
            .filter(|&v| v > 0)
            .map(|v| v.min(u16::MAX as i32) as u16)
            .unwrap_or(0);
        let cur_locked = is_scene_locked(core, api_get_param).unwrap_or(false);
        for sc in &mut list {
            sc.hot = hot_list.contains(&sc.index);
            if Some(sc.index) == current {
                sc.locked = cur_locked;
            }
        }
        if let Some((rev, scenes)) = self.store.set_scenes(ScenesState {
            list,
            current,
            dirty,
            undo_count,
        }) {
            if emit {
                self.emit_delta(rev, StatePatch::ScenesUpdated { scenes });
            }
        }
    }

    fn refresh_show_filters(
        &self,
        core: usize,
        api_get_param: usize,
        scope_scene: Option<u16>,
        emit: bool,
    ) {
        if api_get_param == 0 {
            return;
        }
        let strips = self.store.strips_snapshot();
        let track_ids: Vec<TrackId> = strips.iter().map(|s| s.id).collect();
        let filters = protocol::read_show_filters(core, api_get_param, &track_ids, scope_scene);
        if let Some((rev, show_filters)) = self.store.set_show_filters(filters) {
            if emit {
                self.emit_delta(rev, StatePatch::ShowFiltersUpdated { show_filters });
            }
        }
    }

    fn refresh_session_info(&self, core: usize, api_get_param: usize, emit: bool) {
        if api_get_param == 0 {
            return;
        }
        let info = protocol::read_session_info(core, api_get_param);
        if let Some((rev, session_info)) = self.store.set_session_info(info) {
            if emit {
                self.emit_delta(rev, StatePatch::SessionInfoUpdated { session_info });
            }
        }
    }

    fn refresh_mixer_settings(&self, core: usize, api_get_param: usize, emit: bool) {
        if api_get_param == 0 {
            return;
        }
        let settings = protocol::read_mixer_settings(core, api_get_param);
        if let Some((rev, mixer_settings)) = self.store.set_mixer_settings(settings) {
            if emit {
                self.emit_delta(rev, StatePatch::MixerSettingsUpdated { mixer_settings });
            }
        }
    }

    fn refresh_system_health(&self, core: usize, api_get_param: usize, emit: bool) {
        if api_get_param == 0 {
            return;
        }
        let health = protocol::read_system_health(core, api_get_param);
        if let Some((rev, system_health)) = self.store.set_system_health(health) {
            if emit {
                self.emit_delta(rev, StatePatch::SystemHealthUpdated { system_health });
            }
        }
    }

    fn refresh_aux_buses(&self, core: usize, api_get: usize, emit: bool) {
        let strips = self.store.strips_snapshot();
        let detected = detect_aux_buses(core, api_get, &strips, self.log);
        if let Some((rev, buses)) = self.store.set_aux_buses(detected) {
            if emit {
                self.emit_delta(rev, StatePatch::AuxBusesUpdated { aux_buses: buses });
            }
        }
    }

    fn refresh_spill_groups(&self, core: usize, api_get_asgn: usize, emit: bool) {
        if api_get_asgn == 0 {
            return;
        }
        let Some(routes) = read_all_routes(core, api_get_asgn) else {
            return;
        };
        if let Some((rev, stored_routes, maybe_spill)) = self.store.set_routes(routes) {
            if emit {
                self.emit_delta(
                    rev,
                    StatePatch::RoutesUpdated {
                        routes: stored_routes,
                    },
                );
                if let Some(spill) = maybe_spill {
                    self.emit_delta(
                        rev,
                        StatePatch::SpillGroupsUpdated {
                            spill_groups: spill,
                        },
                    );
                }
            }
        }
    }

    fn refresh_patch(
        &self,
        core: usize,
        api_get_param: usize,
        api_get_asgn: usize,
        refresh_devices: bool,
        emit: bool,
    ) {
        if api_get_asgn == 0 {
            return;
        }
        let current = self.store.patch();
        let devices = if (refresh_devices || current.devices.is_empty()) && api_get_param != 0 {
            match read_patch_devices(core, api_get_param) {
                Some(devs) => devs,
                None => current.devices,
            }
        } else {
            current.devices
        };
        let assignments = match read_all_patch_assignments(core, api_get_asgn) {
            Some(list) => list,
            None => current.assignments,
        };
        let next = PatchSnapshot {
            devices,
            assignments,
        };
        if let Some((rev, stored)) = self.store.set_patch(next) {
            if emit {
                self.emit_delta(rev, StatePatch::PatchUpdated { patch: stored });
            }
        }
    }

    fn request_custom_layers(&self, core: usize, api_send_msg: usize, view: i32) {
        if api_send_msg == 0 {
            return;
        }
        match send_ask_custom_layers(core, api_send_msg, view, self.log) {
            Ok(rc) => {
                if rc != 0 {
                    (self.log)(&format!(
                        "AskForCstmLayersData(Mixer {}) -> rc={rc}",
                        view + 1
                    ));
                }
            }
            Err(e) => {
                (self.log)(&format!(
                    "AskForCstmLayersData(Mixer {}) skipped: {e}",
                    view + 1
                ));
            }
        }
    }

    fn request_user_keys(&self, core: usize, api_send_msg: usize) {
        if api_send_msg == 0 {
            return;
        }
        match send_ask_user_keys(core, api_send_msg, self.log) {
            Ok(rc) => {
                if rc != 0 {
                    (self.log)(&format!("AskForUserKeys -> rc={rc}"));
                }
            }
            Err(e) => {
                (self.log)(&format!("AskForUserKeys skipped: {e}"));
            }
        }
    }

    fn exec_write_op(
        &self,
        core: usize,
        api: [usize; 7],
        op: &MixerOp,
    ) -> Result<Vec<StatePatch>, String> {
        let api_set = api[0];
        let api_get = api[1];
        match op {
            &MixerOp::SetMuteGroup { group, muted } => {
                if (group as usize) >= MUTE_GROUP_COUNT {
                    return Err(format!("invalid mute group {group}"));
                }
                let id = TrackId {
                    track_type: MUTE_GROUP_TT,
                    index: group as u16,
                };
                let rc = call_ctl_set_ex(
                    core,
                    api_set,
                    id,
                    7,
                    -1,
                    -1,
                    11,
                    0,
                    if muted { 1.0 } else { 0.0 },
                );
                if rc != 0 {
                    return Err(format!("LV1 host set mute group returned rc={rc}"));
                }
                self.store.set_mute_group_force(group, muted)?;
                return Ok(vec![StatePatch::MuteGroupUpdated { group, muted }]);
            }
            MixerOp::ClearAllSolos => {
                let soloed = self.store.soloed_tracks();
                let mut failed = 0;
                let mut patches = Vec::new();
                for id in soloed {
                    if call_ctl_set_ex(core, api_set, id, 7, -1, -1, 10, 0, 0.0) != 0 {
                        failed += 1;
                        continue;
                    }
                    if let Some((_, strip)) = self.store.mutate_strip(id, |s| {
                        s.solo = false;
                        true
                    }) {
                        patches.push(StatePatch::StripUpdated { strip });
                    }
                }
                if failed > 0 {
                    self.enqueue_full_sync(true);
                    if let Some(publisher) = self.publisher.lock().ok().and_then(|p| p.clone()) {
                        publisher.publish_snapshot();
                    }
                    return Err(format!("Failed to clear solo on {failed} tracks"));
                }
                return Ok(patches);
            }
            &MixerOp::SetTalk { active } => {
                let rc = call_ctl_set_ex(
                    core,
                    api_set,
                    TALK_TRACK,
                    14,
                    -1,
                    -1,
                    0,
                    0,
                    if active { 1.0 } else { 0.0 },
                );
                if rc != 0 {
                    return Err(format!("LV1 SetTalk failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetTalkPreset { preset } => {
                let p = preset.min(7);
                let rc = call_ctl_set_ex(core, api_set, TALK_TRACK, 14, -1, -1, 1, 0, p as f64);
                if rc != 0 {
                    return Err(format!("LV1 SetTalkPreset({p}) failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(&MixerOp::SetTalkPreset { preset: p })?;
                return Ok(patches);
            }
            &MixerOp::SetMuteAll { muted } => {
                let rc = call_ctl_set_ex(
                    core,
                    api_set,
                    MUTE_ALL_TRACK,
                    7,
                    -1,
                    -1,
                    11,
                    0,
                    if muted { 1.0 } else { 0.0 },
                );
                if rc != 0 {
                    return Err(format!("LV1 SetMuteAll failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::RecallScene { index } => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                if is_scene_locked(core, api[5])? {
                    return Err("LV1 scenes are locked".into());
                }
                let rc = send_recall_scene(core, api[6], index);
                if rc != 0 {
                    return Err(format!("LV1 RecallScene({index}) failed (rc={rc})"));
                }
                if let Ok(mut q) = self.queues.lock() {
                    q.pending_scene_recall = Some(index);
                }
                let (_, patches) = self.store.apply_op(op)?;
                // Triggered primarily by LV1's (type=4, msg_id=0, arg=1) broadcast in on_mixer_message;
                // keep a 500ms fallback timer if a no-op recall omits that broadcast.
                self.schedule_delayed_full_sync(Duration::from_millis(500));
                self.mark_plugin_scan_dirty(Duration::from_millis(550));
                return Ok(patches);
            }
            MixerOp::StoreScene => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                if is_scene_locked(core, api[5])? {
                    return Err("LV1 scenes are locked".into());
                }
                let cur = read_cur_scene_index(core, api[5])
                    .ok_or_else(|| "No active LV1 scene to store".to_string())?;
                let rc = send_store_snapshot(core, api[6], cur);
                if rc != 0 {
                    return Err(format!("LV1 StoreSnapshot({cur}) failed (rc={rc})"));
                }
                if let Ok(mut q) = self.queues.lock() {
                    q.scenes_dirty = true;
                }
                let _ = self.store.set_current_scene(Some(cur));
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_plugin_scan_dirty(Duration::from_millis(350));
                return Ok(patches);
            }
            MixerOp::ApplyPatchChanges { unassign, assign } => {
                if api[2] == 0 {
                    return Err("LV1 SetMixerAssignments API unavailable".into());
                }
                if unassign.len().max(assign.len()) > protocol::PATCH_MAX_ASSIGNMENTS {
                    return Err("Patch batch exceeds LV1 capacity".into());
                }
                self.mark_patch_dirty(false);
                if !unassign.is_empty() {
                    let rc = call_patch_assignments_batch(core, api[2], false, unassign);
                    if rc != 0 {
                        return Err(format!(
                            "LV1 ApplyPatchChanges unassign ({} entries) failed (rc={rc})",
                            unassign.len()
                        ));
                    }
                }
                if !assign.is_empty() {
                    let rc = call_patch_assignments_batch(core, api[2], true, assign);
                    if rc != 0 {
                        return Err(format!(
                            "LV1 Patch assignment failed ({} entries, rc={rc}), {} previous connections already unassigned",
                            assign.len(), unassign.len()
                        ));
                    }
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetInternalRoute { src, dst, assigned } => {
                if api[2] == 0 {
                    return Err("LV1 SetInternalAsgn API unavailable".into());
                }
                let rc = call_route_set(core, api[2], src, dst, assigned);
                if rc != 0 {
                    return Err(format!(
                        "LV1 SetInternalRoute({}:{} -> {}:{}, {}) failed (rc={rc})",
                        src.track_type, src.index, dst.track_type, dst.index, assigned
                    ));
                }
                let (_, patches) = self.store.apply_op(op)?;
                if let Ok(mut q) = self.queues.lock() {
                    // Defer spill-group readback by 1 driver tick so LV1 finishes committing
                    // the route before we query GetAllInternalAsgn.
                    q.spill_dirty = true;
                    q.spill_dirty_delay = 1;
                    q.patch_dirty = true;
                }
                return Ok(patches);
            }
            &MixerOp::SetCueOperationMode { mode } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_cue_operation_mode(core, api[4], mode);
                if rc != 0 {
                    return Err(format!("LV1 Cue Operation Mode write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetCueSourceByCategory { category, tap } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let target_tts = category.track_types();
                let clamped = tap.min(3) as f64;
                let entries: Vec<(TrackId, f64)> = self
                    .store
                    .strips_snapshot()
                    .into_iter()
                    .filter(|s| target_tts.contains(&s.id.track_type))
                    .map(|s| (s.id, clamped))
                    .collect();
                let rc = protocol::write_controls_batch(core, api[4], 12, -1, -1, 1, &entries);
                if rc != 0 {
                    return Err(format!("LV1 Cue Source batch write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetCueAlternateSource { tap } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let cur_track = protocol::read_cue_alternate(core, api[5])
                    .map(|(_, tr)| tr)
                    .unwrap_or_else(|| self.store.global_controls().cue.alternate_track);
                let rc = protocol::write_cue_alternate(core, api[4], tap, cur_track);
                if rc != 0 {
                    return Err(format!("LV1 Cue Alternate Source write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetCueAlternateTrack { track } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let cur_tap = protocol::read_cue_alternate(core, api[5])
                    .map(|(t, _)| t)
                    .unwrap_or_else(|| self.store.global_controls().cue.source_alternate);
                let rc = protocol::write_cue_alternate(core, api[4], cur_tap, track);
                if rc != 0 {
                    return Err(format!("LV1 Cue Alternate Track write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetTempo { bpm } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_tempo_bpm(core, api[4], bpm);
                if rc != 0 {
                    return Err(format!("LV1 Tempo write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetSyncTempo { enabled } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_i32_param(core, api[4], 4027, if enabled { 1 } else { 0 });
                if rc != 0 {
                    return Err(format!("LV1 Sync Tempo write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            MixerOp::SetMixerSetting { key, value } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_mixer_setting(core, api[4], api[5], key, *value)?;
                if rc != 0 {
                    return Err(format!("LV1 Mixer setting '{key}' write failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            MixerOp::IdentifyDevice { mac, active } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_identify_device(core, api[4], mac, *active);
                if rc != 0 {
                    return Err(format!("LV1 IdentifyDevice write failed (rc={rc})"));
                }
                return Ok(Vec::new());
            }
            MixerOp::NewScene { after_index, name } => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                if is_scene_locked(core, api[5])? {
                    return Err("LV1 scenes are locked".into());
                }
                let clean = name.trim();
                if clean.is_empty() {
                    return Err("Scene name cannot be empty".into());
                }
                let count_before = protocol::read_scene_count(core, api[5]);
                let insert_index =
                    protocol::resolve_new_scene_insert_index(*after_index, count_before);
                let rc = protocol::send_new_scene(core, api[6], insert_index, clean);
                if rc != 0 {
                    return Err(format!("LV1 NewScene failed (rc={rc})"));
                }
                let post_cur = read_cur_scene_index(core, api[5]);
                let new_cur = insert_index
                    .or(count_before)
                    .or(post_cur)
                    .ok_or_else(|| "LV1 NewScene did not select a scene".to_string())?;
                if post_cur != Some(new_cur) {
                    (self.log)(&format!(
                        "NewScene target/param1 mismatch: target={new_cur}, post_cur={post_cur:?}, count_before={count_before:?}, insert_index={insert_index:?}"
                    ));
                }
                // msg=1 only inserts metadata and updates the active index; snapshot current mixer state explicitly.
                let store_rc = send_store_snapshot(core, api[6], new_cur);
                if store_rc != 0 {
                    return Err(format!(
                        "LV1 NewScene created scene {new_cur}, but StoreSnapshot failed (rc={store_rc})"
                    ));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                self.mark_plugin_scan_dirty(Duration::from_millis(350));
                return Ok(patches);
            }
            MixerOp::RenameScene { index, name } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_scene_name(core, api[4], *index, name);
                if rc != 0 {
                    return Err(format!("LV1 RenameScene failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                return Ok(patches);
            }
            MixerOp::SetSceneNotes { index, notes } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let _ = protocol::write_scene_notes(core, api[4], *index, notes);
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                return Ok(patches);
            }
            &MixerOp::DuplicateScene {
                source_index,
                target_index,
            } => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                let rc = protocol::send_duplicate_scene(core, api[6], source_index, target_index);
                if rc != 0 {
                    return Err(format!("LV1 DuplicateScene failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                return Ok(patches);
            }
            &MixerOp::DeleteScene { index } => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                let rc = protocol::send_delete_scene(core, api[6], index);
                if rc != 0 {
                    return Err(format!("LV1 DeleteScene failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                return Ok(patches);
            }
            MixerOp::UndoScene => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                let rc = protocol::send_undo_scene(core, api[6]);
                if rc != 0 {
                    return Err(format!("LV1 UndoScene failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                return Ok(patches);
            }
            &MixerOp::SetSceneLock { index, locked } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_scene_lock(core, api[4], index, locked);
                if rc != 0 {
                    return Err(format!("LV1 SetSceneLock failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_scenes_dirty();
                return Ok(patches);
            }
            &MixerOp::SetRecallSafeFilter {
                track,
                filter_id,
                enabled,
            } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let mut rc = protocol::write_snapshot_filter(
                    core, api[4], true, None, track, filter_id, enabled,
                );
                if rc != 0 {
                    if let Some(tid) = track {
                        let _ = protocol::write_snapshot_track_state(
                            core, api[4], true, None, tid, true, false,
                        );
                        rc = protocol::write_snapshot_filter(
                            core, api[4], true, None, track, filter_id, enabled,
                        );
                    }
                }
                if rc != 0 {
                    return Err(format!("LV1 SetRecallSafeFilter failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_show_filters_dirty();
                return Ok(patches);
            }
            &MixerOp::SetRecallSafeTrack {
                track,
                enabled,
                use_global,
            } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_snapshot_track_state(
                    core, api[4], true, None, track, enabled, use_global,
                );
                if rc != 0 {
                    return Err(format!("LV1 SetRecallSafeTrack failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_show_filters_dirty();
                return Ok(patches);
            }
            &MixerOp::SetSceneScopeFilter {
                scene_index,
                track,
                filter_id,
                enabled,
            } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let mut rc = protocol::write_snapshot_filter(
                    core,
                    api[4],
                    false,
                    Some(scene_index),
                    track,
                    filter_id,
                    enabled,
                );
                if rc != 0 {
                    if let Some(tid) = track {
                        let _ = protocol::write_snapshot_track_state(
                            core,
                            api[4],
                            false,
                            Some(scene_index),
                            tid,
                            true,
                            false,
                        );
                        rc = protocol::write_snapshot_filter(
                            core,
                            api[4],
                            false,
                            Some(scene_index),
                            track,
                            filter_id,
                            enabled,
                        );
                    }
                }
                if rc != 0 {
                    return Err(format!("LV1 SetSceneScopeFilter failed (rc={rc})"));
                }
                if let Ok(mut q) = self.queues.lock() {
                    q.scope_scene_target = Some(scene_index);
                    q.show_filters_dirty = true;
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::SetSceneScopeTrack {
                scene_index,
                track,
                enabled,
                use_global,
            } => {
                if api[4] == 0 {
                    return Err("LV1 SetMixerParam API unavailable".into());
                }
                let rc = protocol::write_snapshot_track_state(
                    core,
                    api[4],
                    false,
                    Some(scene_index),
                    track,
                    enabled,
                    use_global,
                );
                if rc != 0 {
                    return Err(format!("LV1 SetSceneScopeTrack failed (rc={rc})"));
                }
                if let Ok(mut q) = self.queues.lock() {
                    q.scope_scene_target = Some(scene_index);
                    q.show_filters_dirty = true;
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::LoadSceneScope { scene_index } => {
                if let Ok(mut q) = self.queues.lock() {
                    q.scope_scene_target = Some(scene_index);
                }
                self.refresh_show_filters(core, api[5], Some(scene_index), false);
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            MixerOp::SaveSession => {
                if api[6] == 0 {
                    return Err("LV1 SendMixerMessage API unavailable".into());
                }
                let rc = protocol::send_save_session(core, api[6]);
                if rc != 0 {
                    return Err(format!("LV1 SaveSession failed (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                self.mark_session_dirty();
                return Ok(patches);
            }
            MixerOp::SetSessionNotes { .. } => {
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            &MixerOp::TriggerUserKey { index } => {
                if usize::from(index) >= USER_KEY_COUNT {
                    return Err(format!("invalid user key index {index}"));
                }
                let raw = self
                    .raw_user_keys
                    .lock()
                    .map(|keys| keys[usize::from(index)])
                    .unwrap_or([0u8; USER_KEY_REC_BYTES]);
                let rc = send_trigger_user_key(core, api[6], index, &raw, self.log)?;
                if rc != 0 {
                    return Err(format!("LV1 rejected user key {index} trigger (rc={rc})"));
                }
                let (_, patches) = self.store.apply_op(op)?;
                return Ok(patches);
            }
            MixerOp::SetCustomLayerSlot { view, page, .. }
            | MixerOp::SwapCustomLayerSlots { view, page, .. }
            | MixerOp::RenameCustomLayer { view, page, .. }
            | MixerOp::ClearCustomLayer { view, page } => {
                let view = *view;
                let page = *page;
                let (_, patches) = self.store.apply_op(op)?;
                let layouts = self.store.custom_layouts();
                let layers = if view == 1 {
                    &layouts.mixer2
                } else {
                    &layouts.mixer1
                };
                let base_raw = self
                    .raw_custom_layers
                    .lock()
                    .ok()
                    .and_then(|c| c[usize::from(view.min(1))].clone());
                let (rc, sent_buf) = send_push_custom_layers(
                    core,
                    api[6],
                    base_raw.as_deref(),
                    view,
                    page,
                    layers,
                    self.log,
                )?;
                if rc != 0 {
                    return Err(format!("LV1 rejected custom layer update (rc={rc})"));
                }
                if let Ok(mut cache) = self.raw_custom_layers.lock() {
                    cache[usize::from(view.min(1))] = Some(sent_buf);
                }
                if let Ok(mut q) = self.queues.lock() {
                    q.custom_dirty_mask |= 1u8 << view.min(1);
                }
                return Ok(patches);
            }
            _ => {}
        }

        let id = op.track().ok_or_else(|| "missing track id".to_string())?;
        // A local A/B switch may be queued for refresh behind this write.
        let active_bank = match op {
            MixerOp::SetPhantom { leg, .. } | MixerOp::SetPreampGain { leg, .. } => {
                if *leg > 1 || !matches!(id.track_type, 0 | 8) {
                    return Err("Invalid preamp target".into());
                }
                let bank = protocol::read_input_bank(core, api_get, id)
                    .ok_or("Cannot verify active input bank")?;
                if self.store.get_strip(id).and_then(|s| s.input?.bank) != Some(bank) {
                    if let Ok(mut q) = self.queues.lock() {
                        q.refresh_strip.push_back(id);
                    }
                    return Err("Input bank changed, refresh before retrying".into());
                }
                i32::from(bank)
            }
            _ => -1,
        };

        let rc = match op {
            &MixerOp::SetFader { db, .. } => {
                call_ctl_set_ex(core, api_set, id, 7, -1, -1, 0, 3, db.clamp(-144.0, 10.0) as f64)
            }
            &MixerOp::SetMute { muted, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                7,
                -1,
                -1,
                11,
                0,
                if muted { 1.0 } else { 0.0 },
            ),
            &MixerOp::SetSolo { solo, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                7,
                -1,
                -1,
                10,
                0,
                if solo { 1.0 } else { 0.0 },
            ),
            &MixerOp::SetPan { pan, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                7,
                -1,
                -1,
                6,
                3,
                (pan.clamp(-1.0, 1.0) * 45.0) as f64,
            ),
            &MixerOp::SetPanWidth { width, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                7,
                -1,
                -1,
                5,
                3,
                width.clamp(-1.4, 1.4) as f64,
            ),
            &MixerOp::SetPanRotate { rotate, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                7,
                -1,
                -1,
                2,
                3,
                rotate.clamp(-45.0, 45.0) as f64,
            ),
            MixerOp::SetStripName { name, .. } => {
                let clean: String = name.trim().chars().take(63).collect();
                if clean.is_empty() {
                    return Err("strip name cannot be empty".into());
                }
                call_ctl_set_text(core, api_set, id, 8, -1, -1, -1, &clean)
            }
            &MixerOp::SetStripColor { color_index, .. } => {
                call_ctl_set_ex(core, api_set, id, 18, -1, -1, -1, 0, color_index.min(31) as f64)
            }
            &MixerOp::SetInputFader { db, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                0,
                -1,
                -1,
                8,
                3,
                db.clamp(-144.0, 10.0) as f64,
            ),
            &MixerOp::SetInputBank { bank, .. } => {
                call_ctl_set_ex(core, api_set, id, 0, -1, -1, 5, 0, if bank == 0 { 0.0 } else { 1.0 })
            }
            &MixerOp::SetPreampGain { leg, db, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                0,
                active_bank,
                leg as i32,
                0,
                3,
                db.clamp(-20.0, 80.0) as f64,
            ),
            &MixerOp::SetPhantom { leg, enabled, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                0,
                active_bank,
                leg as i32,
                2,
                0,
                if enabled { 1.0 } else { 0.0 },
            ),
            &MixerOp::SetPolarity { leg, inverted, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                0,
                -1,
                leg as i32,
                7,
                0,
                if inverted { 1.0 } else { 0.0 },
            ),
            &MixerOp::SetTrim { leg, db, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                0,
                -1,
                leg as i32,
                8,
                3,
                db.clamp(-144.0, 10.0) as f64,
            ),
            &MixerOp::SetSendOn { aux_index, on, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                5,
                aux_index as i32,
                -1,
                0,
                0,
                if on { 1.0 } else { 0.0 },
            ),
            &MixerOp::SetSendLevel { aux_index, db, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                5,
                aux_index as i32,
                -1,
                2,
                3,
                db.clamp(-144.0, 10.0) as f64,
            ),
            &MixerOp::SetSendPan { aux_index, pan, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                5,
                aux_index as i32,
                -1,
                7,
                3,
                (pan.clamp(-1.0, 1.0) * 45.0) as f64,
            ),
            &MixerOp::SetMatrixInputBypass { slot, bypass, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                13,
                slot.min(11) as i32,
                -1,
                1,
                0,
                if bypass { 1.0 } else { 0.0 },
            ),
            &MixerOp::SetMatrixInputGain { slot, db, .. } => call_ctl_set_ex(
                core,
                api_set,
                id,
                13,
                slot.min(11) as i32,
                -1,
                2,
                3,
                db.clamp(-144.0, 10.0) as f64,
            ),
            MixerOp::SetMuteGroup { .. }
            | MixerOp::ClearAllSolos
            | MixerOp::SetTalk { .. }
            | MixerOp::SetTalkPreset { .. }
            | MixerOp::SetMuteAll { .. }
            | MixerOp::RecallScene { .. }
            | MixerOp::StoreScene
            | MixerOp::SetInternalRoute { .. }
            | MixerOp::ApplyPatchChanges { .. }
            | MixerOp::SetCueOperationMode { .. }
            | MixerOp::SetCueSourceByCategory { .. }
            | MixerOp::SetCueAlternateSource { .. }
            | MixerOp::SetCueAlternateTrack { .. }
            | MixerOp::SetTempo { .. }
            | MixerOp::SetSyncTempo { .. }
            | MixerOp::SetMixerSetting { .. }
            | MixerOp::IdentifyDevice { .. }
            | MixerOp::NewScene { .. }
            | MixerOp::RenameScene { .. }
            | MixerOp::SetSceneNotes { .. }
            | MixerOp::DuplicateScene { .. }
            | MixerOp::DeleteScene { .. }
            | MixerOp::UndoScene
            | MixerOp::SetSceneLock { .. }
            | MixerOp::SetRecallSafeFilter { .. }
            | MixerOp::SetRecallSafeTrack { .. }
            | MixerOp::SetSceneScopeFilter { .. }
            | MixerOp::SetSceneScopeTrack { .. }
            | MixerOp::LoadSceneScope { .. }
            | MixerOp::SaveSession
            | MixerOp::SetSessionNotes { .. }
            | MixerOp::TriggerUserKey { .. }
            | MixerOp::SetCustomLayerSlot { .. }
            | MixerOp::SwapCustomLayerSlots { .. }
            | MixerOp::RenameCustomLayer { .. }
            | MixerOp::ClearCustomLayer { .. } => unreachable!(),
        };
        if rc != 0 {
            return Err(format!("LV1 host set returned rc={rc}"));
        }

        let aux_buses_now = self.store.aux_buses();
        // Switching input bank A/B alters which hardware preamp & +48V are active, so re-read full strip.
        if matches!(op, MixerOp::SetInputBank { .. }) {
            if let Some(fresh) = read_full_strip(core, api_get, id, &aux_buses_now) {
                let (_, stored) = self.store.upsert_strip(fresh);
                return Ok(vec![StatePatch::StripUpdated { strip: stored }]);
            }
        }

        if let Ok((_, patches)) = self.store.apply_op(op) {
            return Ok(patches);
        }
        if let Some(strip) = read_full_strip(core, api_get, id, &aux_buses_now) {
            let (_, stored) = self.store.upsert_strip(strip);
            return Ok(vec![StatePatch::StripUpdated { strip: stored }]);
        }
        Err(format!("strip {}:{} not found in LV1", id.track_type, id.index))
    }

    /// Parse live changes made directly on the LV1 console (`WMSD_ControllerDisplayUpdate`).
    pub fn on_display_update(&self, ptr: *const u8) {
        if !win_safe::is_readable(ptr, CTL_SIZE) {
            return;
        }
        let size = unsafe { std::ptr::read_unaligned(ptr as *const u32) } as usize;
        if size != CTL_SIZE {
            return;
        }
        let tt = unsafe { std::ptr::read_unaligned(ptr.add(0x2c) as *const i32) };
        let track = unsafe { std::ptr::read_unaligned(ptr.add(0x30) as *const i32) };
        let group = unsafe { std::ptr::read_unaligned(ptr.add(0x34) as *const i32) };
        let sec_type = unsafe { std::ptr::read_unaligned(ptr.add(0x38) as *const i32) };
        let sec_idx = unsafe { std::ptr::read_unaligned(ptr.add(0x3c) as *const i32) };
        let cid = unsafe { std::ptr::read_unaligned(ptr.add(0x40) as *const i32) };
        let mode = unsafe { std::ptr::read_unaligned(ptr.add(0x44) as *const i32) };
        let value = unsafe { std::ptr::read_unaligned(ptr.add(0x48) as *const f64) };

        if tt < 0 || tt > 255 || track < 0 || track > 255 {
            return;
        }
        let tt_u8 = tt as u8;

        // Keep session plugin list fresh whenever a rack slot plugin is changed locally on LV1.
        if group == 4 && (0..8).contains(&sec_type) && matches!(cid, 0 | 1 | 6) {
            self.mark_plugin_scan_dirty(Duration::from_millis(350));
        }

        // Forward live WSMixerControl updates to any client subscribed via `WmsdSubscribe`.
        let sub_mask = self.wmsd_sub_group_mask.load(Ordering::Acquire);
        if sub_mask != 0 && group >= 0 {
            let bit = if group < 63 {
                1u64 << (group as u32)
            } else {
                1u64 << 63
            };
            if (sub_mask & bit) != 0 {
                let clean_val = if value.is_finite() { value } else { 0.0 };
                let text = extract_ctl_text(ptr);
                let entry = WmsdValueEntry {
                    addr: WmsdAddr {
                        tt: tt_u8,
                        track: track as u16,
                        group,
                        sec_type,
                        sec_idx,
                        cid,
                    },
                    mode,
                    ok: true,
                    value: clean_val,
                    text,
                };
                self.queue_wmsd_event(entry);
            }
        }

        // Mute Groups (tt=13, track=0..7, group=7, cid=11)
        if tt_u8 == MUTE_GROUP_TT && group == 7 && sec_type == -1 && cid == 11 {
            if (track as usize) < MUTE_GROUP_COUNT {
                let muted = value >= 0.5;
                if let Some((rev, g, m)) = self.store.set_mute_group(track as u8, muted) {
                    self.emit_delta(rev, StatePatch::MuteGroupUpdated { group: g, muted: m });
                }
            }
            return;
        }

        // Talkback (tt=8, track=0, group=14, cid=0 talk / cid=1 preset)
        if tt_u8 == TALK_TRACK.track_type && track == 0 && group == 14 && sec_type == -1 {
            if cid == 0 {
                let active = value >= 0.5;
                if let Some((rev, global)) = self.store.update_global(|g| {
                    if g.talk != active {
                        g.talk = active;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::GlobalUpdated { global });
                }
            } else if cid == 1 && value.is_finite() && (0.0..=7.5).contains(&value) {
                let preset = Some(value.round() as u8);
                if let Some((rev, global)) = self.store.update_global(|g| {
                    if g.talk_preset != preset {
                        g.talk_preset = preset;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::GlobalUpdated { global });
                }
                if let Ok(mut q) = self.queues.lock() {
                    q.spill_dirty = true;
                    q.spill_dirty_delay = 1;
                }
            } else if matches!(cid, 2 | 4) {
                // TB All / TB Clear bulk-update Talkback internal routes.
                if let Ok(mut q) = self.queues.lock() {
                    q.spill_dirty = true;
                    q.spill_dirty_delay = 1;
                }
            }
            return;
        }

        // Cue Solo Behavior (tt=7, group=12, cid=0) and per-category Cue Source (group=12, cid=1)
        if group == 12 && sec_type == -1 && value.is_finite() && (0.0..=3.5).contains(&value) {
            let v = value.round() as u8;
            if tt_u8 == CUE_TRACK.track_type && track == 0 && cid == 0 {
                if let Some((rev, global)) = self.store.update_global(|g| {
                    if g.cue.solo_behavior != v {
                        g.cue.solo_behavior = v;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::GlobalUpdated { global });
                }
            } else if cid == 1 {
                if let Some((rev, global)) = self.store.update_global(|g| {
                    let slot = match tt_u8 {
                        0 => &mut g.cue.source_inputs,
                        1 => &mut g.cue.source_groups,
                        2 => &mut g.cue.source_fx,
                        25 => &mut g.cue.source_mon,
                        3 | 4 | 5 => &mut g.cue.source_mains,
                        6 => &mut g.cue.source_matrix,
                        _ => return false,
                    };
                    if *slot != v {
                        *slot = v;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::GlobalUpdated { global });
                }
            }
        }

        // Mute All Outputs (tt=16, track=1, group=7, cid=11)
        if tt_u8 == MUTE_ALL_TRACK.track_type
            && track == MUTE_ALL_TRACK.index as i32
            && group == 7
            && sec_type == -1
            && cid == 11
        {
            let muted = value >= 0.5;
            if let Some((rev, global)) = self.store.update_global(|g| {
                if g.mute_all != muted {
                    g.mute_all = muted;
                    true
                } else {
                    false
                }
            }) {
                self.emit_delta(rev, StatePatch::GlobalUpdated { global });
            }
            return;
        }

        if !STRIP_TRACK_TYPES.contains(&tt_u8) {
            return;
        }
        let id = TrackId {
            track_type: tt_u8,
            index: track as u16,
        };

        // Input section & Mix Buss mode updates (group=0: bank, preamp, 48V, polarity, trim/input-fader, mix-buss)
        if group == 0 && matches!(cid, 0 | 2 | 5 | 7 | 8 | 21) {
            if let Ok(mut q) = self.queues.lock() {
                if q.refresh_strip.len() < 64 && !q.refresh_strip.contains(&id) {
                    q.refresh_strip.push_back(id);
                }
            }
            return;
        }

        // Matrix 12-source input controls (tt=6, group=13, sec_type=0..11, cid=1 bypass / cid=2 gain dB)
        if tt_u8 == 6 && group == 13 && (0..12).contains(&sec_type) && matches!(cid, 1 | 2) {
            let slot = sec_type as u8;
            if cid == 1 {
                let bypass = value >= 0.5;
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    if let Some(mi) = s.matrix_inputs.iter_mut().find(|m| m.slot == slot) {
                        if mi.bypass != bypass {
                            mi.bypass = bypass;
                            return true;
                        }
                        false
                    } else {
                        s.matrix_inputs.push(MatrixInputState {
                            slot,
                            bypass,
                            gain_db: 0.0,
                        });
                        s.matrix_inputs.sort_by_key(|m| m.slot);
                        true
                    }
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            } else {
                let text = extract_ctl_text(ptr);
                if let Some(db) = parse_display_db(&text) {
                    if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                        if let Some(mi) = s.matrix_inputs.iter_mut().find(|m| m.slot == slot) {
                            if (mi.gain_db - db).abs() > 0.05 {
                                mi.gain_db = db;
                                return true;
                            }
                            false
                        } else {
                            s.matrix_inputs.push(MatrixInputState {
                                slot,
                                bypass: false,
                                gain_db: db,
                            });
                            s.matrix_inputs.sort_by_key(|m| m.slot);
                            true
                        }
                    }) {
                        self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                    }
                } else if let Ok(mut q) = self.queues.lock() {
                    if q.refresh_strip.len() < 64 && !q.refresh_strip.contains(&id) {
                        q.refresh_strip.push_back(id);
                    }
                }
            }
            return;
        }

        // Aux Sends (group=5, sec_type = combined aux index): cid=0 On, cid=2 Level, cid=7 Pan
        if group == 5 && sec_type >= 0 && sec_type < 64 {
            let aux_idx = sec_type as u16;
            match cid {
                0 => {
                    let on = value >= 0.5;
                    if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                        if let Some(send) = s.sends.iter_mut().find(|x| x.aux_index == aux_idx) {
                            if send.on != on {
                                send.on = on;
                                return true;
                            }
                            false
                        } else {
                            s.sends.push(SendState {
                                aux_index: aux_idx,
                                on,
                                level_db: -144.0,
                                pan: None,
                                src: None,
                            });
                            s.sends.sort_by_key(|x| x.aux_index);
                            true
                        }
                    }) {
                        self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                    }
                }
                2 | 3 => {
                    let text = extract_ctl_text(ptr);
                    if let Some(db) = parse_display_db(&text) {
                        if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                            if let Some(send) = s.sends.iter_mut().find(|x| x.aux_index == aux_idx)
                            {
                                if (send.level_db - db).abs() > 0.05 {
                                    send.level_db = db;
                                    return true;
                                }
                                false
                            } else {
                                s.sends.push(SendState {
                                    aux_index: aux_idx,
                                    on: false,
                                    level_db: db,
                                    pan: None,
                                    src: None,
                                });
                                s.sends.sort_by_key(|x| x.aux_index);
                                true
                            }
                        }) {
                            self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                        }
                    } else if let Ok(mut q) = self.queues.lock() {
                        if q.refresh_send.len() < 128 && !q.refresh_send.contains(&(id, aux_idx)) {
                            q.refresh_send.push_back((id, aux_idx));
                        }
                    }
                }
                7 | 8 => {
                    if let Ok(mut q) = self.queues.lock() {
                        if q.refresh_send.len() < 128 && !q.refresh_send.contains(&(id, aux_idx)) {
                            q.refresh_send.push_back((id, aux_idx));
                        }
                    }
                }
                _ => {}
            }
            return;
        }

        if sec_type != -1 {
            return;
        }

        let text = extract_ctl_text(ptr);

        match (group, cid) {
            (8, -1) if !text.is_empty() => {
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    if s.name != text {
                        s.name = text.clone();
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            }
            (18, -1) if value.is_finite() => {
                let color_idx = (value.round() as i32).rem_euclid(32) as u8;
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    if s.color_index != color_idx {
                        s.color_index = color_idx;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            }
            (7, 1) => {
                if let Some(db) = parse_display_db(&text) {
                    if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                        if (s.fader_db - db).abs() > 0.05 {
                            s.fader_db = db;
                            true
                        } else {
                            false
                        }
                    }) {
                        self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                    }
                }
            }
            (7, 11) => {
                let muted = value >= 0.5;
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    if s.mute != muted {
                        s.mute = muted;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            }
            (7, 10) => {
                let solo = value >= 0.5;
                if let Some((rev, updated)) = self.store.mutate_strip(id, |s| {
                    if s.solo != solo {
                        s.solo = solo;
                        true
                    } else {
                        false
                    }
                }) {
                    self.emit_delta(rev, StatePatch::StripUpdated { strip: updated });
                }
            }
            (7, 2) | (7, 5) | (7, 6) => {
                if let Ok(mut q) = self.queues.lock() {
                    if q.refresh_pan.len() < 64 && !q.refresh_pan.contains(&id) {
                        q.refresh_pan.push_back(id);
                    }
                }
            }
            _ => {}
        }
    }

    /// Read real-time linear peak and clip flags from LV1's `WSMixerParamMeterInfoBatch` (`0x1b7a`).
    pub fn on_meters_batch(&self, param_ptr: *const u8) {
        let tracks_to_read: Vec<TrackId> = {
            let Ok(mut q) = self.queues.lock() else { return };
            if q.registered_meters.is_empty() {
                return;
            }
            let now = Instant::now();
            if now.duration_since(q.last_meter_scan) < METER_SEND_INTERVAL {
                return;
            }
            q.last_meter_scan = now;
            q.registered_meters.iter().copied().collect()
        };

        if !win_safe::is_readable(param_ptr, 0x35 + 8) {
            return;
        }
        let tbl_addr = unsafe { std::ptr::read_unaligned(param_ptr.add(0x35) as *const usize) };
        let tbl = tbl_addr as *const u8;
        if tbl_addr == 0 || !win_safe::is_readable(tbl, METER_TABLE_INDEX_OFFSET + 0x100) {
            return;
        }

        let mut samples = Vec::with_capacity(tracks_to_read.len());
        for id in tracks_to_read {
            if let Some(entry) = find_meter_entry(tbl, id.track_type as u32, id.index as u32) {
                let (db_l, clip_l) = read_meter_slot(entry, 16);
                let (db_r, clip_r) = read_meter_slot(entry, 17);
                let (in_l, in_clip_l) = read_meter_slot(entry, 0);
                let (in_r, in_clip_r) = read_meter_slot(entry, 1);
                let gate_gr = read_gr_meter_slot(entry, 33);
                let comp_gr = read_gr_meter_slot(entry, 35);
                let lim_gr = read_gr_meter_slot(entry, 36);
                let comb_gr = read_gr_meter_slot(entry, 37);
                let automix_gr = read_gr_meter_slot(entry, 39);
                samples.push(MeterExtSample {
                    track: id,
                    db_l,
                    db_r,
                    clip_l,
                    clip_r,
                    in_l,
                    in_r,
                    in_clip_l,
                    in_clip_r,
                    gate_gr,
                    comp_gr,
                    lim_gr,
                    comb_gr,
                    automix_gr,
                });
            }
        }
        if !samples.is_empty() {
            self.store.update_ext_meters(&samples);
        }
    }

    fn queue_wmsd_event(&self, entry: WmsdValueEntry) {
        if let Ok(mut buf) = self.pending_wmsd_events.lock() {
            if let Some(existing) = buf
                .iter_mut()
                .find(|e| e.addr == entry.addr && e.mode == entry.mode)
            {
                *existing = entry;
            } else if buf.len() < MAX_WMSD_BATCH {
                buf.push(entry);
            }
        }
        self.post_driver_wake();
    }

    fn flush_wmsd_events(&self, core: usize) {
        let mut events = {
            let Ok(mut guard) = self.pending_wmsd_events.lock() else {
                return;
            };
            if guard.is_empty() {
                return;
            }
            std::mem::take(&mut *guard)
        };
        // Never invoke private plugin methods from a nested DisplayUpdate.
        for entry in &mut events {
            let a = entry.addr;
            if entry.mode == 0
                && a.group == 4
                && a.cid == 11
                && (0..8).contains(&a.sec_type)
                && (0..=u16::MAX as i32).contains(&a.sec_idx)
                && entry.value.fract().abs() < 1e-6
                && (0.0..=256.0).contains(&entry.value)
            {
                let id = TrackId {
                    track_type: a.tt,
                    index: a.track,
                };
                if let Some(live) = resolve_plugin_instance(core, id, a.sec_type as u8)
                    .and_then(|inst| {
                        translate_plugin_param_value(inst, a.sec_idx as u16, entry.value)
                    })
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unused"))
                {
                    entry.text = live;
                }
            }
        }
        let sink = self.wmsd_change_sink.lock().ok().and_then(|g| g.clone());
        if let Some(cb) = sink {
            cb(events);
        }
    }

    fn emit_delta(&self, rev: u64, patch: StatePatch) {
        if let Some(publisher) = self.publisher.lock().ok().and_then(|p| p.clone()) {
            publisher.publish_delta(rev, patch);
        }
    }
}

impl MixerBackend for Lv1Bridge {
    fn apply_op(&self, op: &MixerOp) -> Result<Vec<StatePatch>, String> {
        let timeout = Duration::from_secs(2);
        let coalesce_key = continuous_op_key(op);
        let (tx, rx) = mpsc::sync_channel(1);
        let claimed = Arc::new(AtomicBool::new(false));
        let deadline = Instant::now() + timeout;
        let coalesced_into_existing = {
            let host = self.host.lock().map_err(|_| "Console unavailable.")?;
            if !host.attached {
                return Err("LV1 offline.".into());
            }
            let mut queues = self.queues.lock().map_err(|_| "Console unavailable.")?;
            let q = &mut queues.pending_ops;
            let now = Instant::now();
            let mut merged = false;
            if let Some(key) = coalesce_key {
                for entry in q.iter_mut().rev() {
                    if continuous_op_key(&entry.payload.op) == Some(key)
                        && now < entry.deadline
                        && !entry.claimed.load(Ordering::Acquire)
                    {
                        entry.payload.op = op.clone();
                        entry.payload.replies.push(tx.clone());
                        entry.deadline = entry.deadline.max(deadline);
                        // Replace entry claim token with the newest waiter so an older
                        // waiter timing out cannot cancel the newer write.
                        entry.claimed = claimed.clone();
                        merged = true;
                        break;
                    }
                }
            }
            if !merged {
                if q.len() >= 128 {
                    return Err("Console busy.".into());
                }
                q.push_back(Queued {
                    payload: PendingOp {
                        op: op.clone(),
                        replies: vec![tx],
                    },
                    deadline,
                    claimed: claimed.clone(),
                });
            }
            merged
        };
        let _ = coalesced_into_existing;
        self.post_driver_wake();
        let mut wait_until = deadline;
        loop {
            match rx.recv_timeout(wait_until.saturating_duration_since(Instant::now())) {
                Ok(value) => return value,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("LV1 offline.".into())
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if !claimed.swap(true, Ordering::AcqRel) {
                        return Err("Command timed out.".into());
                    }
                    if wait_until == deadline && dialog_hook::has_active_dialog() {
                        wait_until += Duration::from_secs(63);
                        continue;
                    }
                    return Err("Command timed out.".into());
                }
            }
        }
    }

    fn set_meter_subscriptions(&self, tracks: &[TrackId]) {
        if let Ok(mut q) = self.queues.lock() {
            let next: BTreeSet<TrackId> = tracks
                .iter()
                .copied()
                .filter(|id| STRIP_TRACK_TYPES.contains(&id.track_type) && id.index < 128)
                .collect();
            if next != q.desired_meters {
                q.desired_meters = next;
                q.retry_meters_at = Instant::now();
                q.meters_dirty = true;
                drop(q);
                self.post_driver_wake();
            }
        }
    }

    fn request_resync(&self) {
        self.enqueue_full_sync(true);
        self.post_driver_wake();
    }

    fn wmsd_batch_get(&self, items: &[WmsdQueryItem]) -> Result<Vec<WmsdValueEntry>, String> {
        let count = items.len().min(MAX_WMSD_BATCH);
        if count == 0 {
            return Ok(Vec::new());
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::BatchGet {
            items: items[..count].to_vec(),
            reply,
        })
    }

    fn wmsd_batch_get_props(&self, addrs: &[WmsdAddr]) -> Result<Vec<WmsdPropsEntry>, String> {
        let count = addrs.len().min(MAX_WMSD_BATCH);
        if count == 0 {
            return Ok(Vec::new());
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::BatchGetProps {
            addrs: addrs[..count].to_vec(),
            reply,
        })
    }

    fn wmsd_enum_plugin_params(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<WmsdPluginParamsSnapshot, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::EnumPluginParams {
            track,
            slot,
            reply,
        })
    }

    fn wmsd_get_plugin_presets(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<PluginPresetState, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(3, |reply| PendingWmsdReq::GetPluginPresets {
            track,
            slot,
            reply,
        })
    }

    fn wmsd_get_plugin_disabled_params(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<PluginAlgStateSnapshot, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::GetPluginDisabledParams {
            track,
            slot,
            reply,
        })
    }

    fn wmsd_set_plugin_alg_param(
        &self,
        track: TrackId,
        slot: u8,
        param_name: &str,
        real_world: f64,
    ) -> Result<PluginAlgStateSnapshot, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        if !real_world.is_finite() {
            return Err("non-finite real_world value".into());
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::SetPluginAlgParam {
            track,
            slot,
            param_name: param_name.to_string(),
            real_world,
            reply,
        })
    }

    fn wmsd_get_plugin_graph_data(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<PluginNativeGraphData, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::GetPluginGraphData {
            track,
            slot,
            reply,
        })
    }

    fn wmsd_plugin_preset_action(
        &self,
        track: TrackId,
        slot: u8,
        action: PluginPresetAction,
    ) -> Result<PluginPresetState, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(3, |reply| PendingWmsdReq::PluginPresetAction {
            track,
            slot,
            action,
            reply,
        })
    }

    fn wmsd_list_available_plugins(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<Vec<AvailablePluginItem>, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(3, |reply| PendingWmsdReq::ListAvailablePlugins {
            track,
            slot,
            reply,
        })
    }

    fn wmsd_load_plugin(
        &self,
        track: TrackId,
        slot: u8,
        plugin_index: u32,
        plugin_name: &str,
    ) -> Result<(), String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(6, |reply| PendingWmsdReq::LoadPlugin {
            track,
            slot,
            plugin_index,
            plugin_name: plugin_name.to_string(),
            reply,
        })
    }

    fn wmsd_remove_plugin(&self, track: TrackId, slot: u8) -> Result<(), String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        self.wmsd_request(4, |reply| PendingWmsdReq::RemovePlugin {
            track,
            slot,
            reply,
        })
    }

    fn read_plugin_graph(&self, track: TrackId, slot: u8) -> Option<PluginGraphFrame> {
        if slot >= 8 {
            return None;
        }
        self.request(
            Duration::from_millis(80),
            4,
            |q| &mut q.pending_wmsd,
            |reply| PendingWmsdReq::ReadPluginGraph { track, slot, reply },
        )
        .ok()
        .flatten()
    }

    fn wmsd_set(
        &self,
        addr: &WmsdAddr,
        mode: i32,
        value: Option<f64>,
        text: Option<&str>,
    ) -> Result<WmsdValueEntry, String> {
        if !is_wmsd_write_allowed(addr) {
            return Err(format!(
                "WMSD write rejected by server guard (group={}, cid={})",
                addr.group, addr.cid
            ));
        }
        if let Some(v) = value {
            if !v.is_finite() {
                return Err("WMSD write rejected: non-finite value".into());
            }
        }
        if value.is_none() && text.is_none() {
            return Err("WMSD write requires either value or text".into());
        }
        self.wmsd_request(2, |reply| PendingWmsdReq::Set {
            addr: *addr,
            mode,
            value,
            text: text.map(|s| s.to_string()),
            reply,
        })
    }

    fn set_wmsd_subscriptions(&self, subs: &[WmsdSubscription]) {
        let mut mask = 0u64;
        for sub in subs {
            for &g in &sub.groups {
                if g >= 0 {
                    let bit = if g < 63 { 1u64 << (g as u32) } else { 1u64 << 63 };
                    mask |= bit;
                }
            }
        }
        self.wmsd_sub_group_mask.store(mask, Ordering::Release);
        if mask == 0 {
            if let Ok(mut guard) = self.pending_wmsd_events.lock() {
                guard.clear();
            }
        }
    }

    fn set_wmsd_change_sink(&self, sink: WmsdChangeSink) {
        if let Ok(mut g) = self.wmsd_change_sink.lock() {
            *g = Some(sink);
        }
    }

    fn reply_dialog(&self, dialog_id: u64, result: i32) -> bool {
        dialog_hook::reply_dialog(dialog_id, result)
    }
}


/// Enumerate all active automated parameters (`sec_idx = 0..256`, stop after 4 consecutive misses)
/// for one plugin rack slot (`group=4, sec_type=slot, cid=11`), plus slot name (`cid=6`) & subcomp (`cid=1`).
fn exec_wmsd_enum_plugin_params(
    core: usize,
    api_get: usize,
    track: TrackId,
    slot: u8,
) -> Result<WmsdPluginParamsSnapshot, String> {
    if slot >= 8 {
        return Err(format!("invalid plugin rack slot {slot}"));
    }
    let slot_i = slot as i32;
    let name_entry = call_ctl_get_value_entry(
        core,
        api_get,
        WmsdAddr {
            tt: track.track_type,
            track: track.index,
            group: 4,
            sec_type: slot_i,
            sec_idx: -1,
            cid: 6,
        },
        0,
    );
    let plugin_name = if !name_entry.text.is_empty() {
        name_entry.text
    } else {
        call_ctl_get_value_entry(
            core,
            api_get,
            WmsdAddr {
                tt: track.track_type,
                track: track.index,
                group: 4,
                sec_type: slot_i,
                sec_idx: -1,
                cid: 0,
            },
            0,
        )
        .text
    };
    let subcomp = call_ctl_get_value_entry(
        core,
        api_get,
        WmsdAddr {
            tt: track.track_type,
            track: track.index,
            group: 4,
            sec_type: slot_i,
            sec_idx: -1,
            cid: 1,
        },
        0,
    )
    .text;

    let plugin_inst = resolve_plugin_instance(core, track, slot);

    let mut params = Vec::new();
    let mut misses = 0u32;
    const MAX_PLUGIN_ENUM_PARAMS: u16 = 1024;
    for param_idx in 0..MAX_PLUGIN_ENUM_PARAMS {
        let addr = WmsdAddr {
            tt: track.track_type,
            track: track.index,
            group: 4,
            sec_type: slot_i,
            sec_idx: param_idx as i32,
            cid: 11,
        };
        let val_entry = call_ctl_get_value_entry(core, api_get, addr, 0);
        let props_entry = call_ctl_get_props_entry(core, api_get, addr);
        if !is_valid_plugin_param(&val_entry, &props_entry) {
            misses += 1;
            if misses >= 4 {
                break;
            }
            continue;
        }
        misses = 0;
        let options = if (2..=1024).contains(&props_entry.num_steps) {
            plugin_inst
                .map(|inst| enumerate_plugin_param_options(inst, param_idx, props_entry.num_steps))
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let display = if !options.is_empty() {
            options
                .iter()
                .find(|opt| (opt.value - val_entry.value).abs() < 0.5)
                .map(|opt| opt.label.clone())
                .unwrap_or(val_entry.text)
        } else {
            val_entry.text
        };
        params.push(PluginParamEntry {
            param_idx,
            name: props_entry.name,
            value: val_entry.value,
            display,
            min: props_entry.min,
            max: props_entry.max,
            step: props_entry.step,
            flags: props_entry.flags,
            num_steps: props_entry.num_steps,
            options,
        });
    }

    let alg_snap = plugin_inst
        .map(read_plugin_disabled_params)
        .unwrap_or_default();
    crate::log_line(&format!(
        "Plugin params enum: {} ({}) track={}:{} slot={} params={} disabled_supported={} disabled_count={} subseq_count={} alg_states={} image_idx={}",
        plugin_name,
        subcomp,
        track.track_type,
        track.index,
        slot,
        params.len(),
        alg_snap.supported,
        alg_snap.disabled_params.len(),
        alg_snap.param_sub_seq.len(),
        alg_snap.param_alg_states.len(),
        alg_snap.param_image_idx.len()
    ));

    Ok(WmsdPluginParamsSnapshot {
        plugin_name,
        subcomp,
        params,
        disabled_params: alg_snap.disabled_params,
        param_sub_seq: alg_snap.param_sub_seq,
        param_alg_states: alg_snap.param_alg_states,
        param_image_idx: alg_snap.param_image_idx,
    })
}

#[cfg(windows)]
mod win_wake {
    use super::Lv1Bridge;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};

    const WM_APP_DRAIN: u32 = 0x8041;
    const WM_APP_DESTROY: u32 = 0x8042;
    const CLASS_NAME: &str = "YourRemoteLv1WakeMsgWnd\0";
    const HWND_MESSAGE: *mut c_void = (-3isize) as *mut c_void;
    const GWLP_USERDATA: i32 = -21;

    static FIRST_WAKE_LOGGED: AtomicBool = AtomicBool::new(false);

    #[repr(C)]
    struct WndClassExW {
        cb_size: u32,
        style: u32,
        lpfn_wnd_proc: unsafe extern "system" fn(*mut c_void, u32, usize, isize) -> isize,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: *mut c_void,
        h_icon: *mut c_void,
        h_cursor: *mut c_void,
        hbr_background: *mut c_void,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
        h_icon_sm: *mut c_void,
    }

    #[link(name = "user32")]
    extern "system" {
        fn UnregisterClassW(name: *const u16, instance: *mut c_void) -> i32;
        fn DestroyWindow(hwnd: *mut c_void) -> i32;
        fn SendMessageTimeoutW(
            hwnd: *mut c_void,
            msg: u32,
            wp: usize,
            lp: isize,
            flags: u32,
            timeout_ms: u32,
            result: *mut usize,
        ) -> isize;
        fn RegisterClassExW(wc: *const WndClassExW) -> u16;
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            h_wnd_parent: *mut c_void,
            h_menu: *mut c_void,
            h_instance: *mut c_void,
            lp_param: *mut c_void,
        ) -> *mut c_void;
        fn DefWindowProcW(hwnd: *mut c_void, msg: u32, wp: usize, lp: isize) -> isize;
        fn PostMessageW(hwnd: *mut c_void, msg: u32, wp: usize, lp: isize) -> i32;
        fn SetWindowLongPtrW(hwnd: *mut c_void, idx: i32, val: isize) -> isize;
        fn GetWindowLongPtrW(hwnd: *mut c_void, idx: i32) -> isize;
    }

    unsafe extern "system" fn wake_wnd_proc(
        hwnd: *mut c_void,
        msg: u32,
        wp: usize,
        lp: isize,
    ) -> isize {
        if msg == WM_APP_DESTROY {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            return DestroyWindow(hwnd) as isize;
        }
        if msg == WM_APP_DRAIN {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as usize;
            if ptr >= 0x10000 {
                let bridge = &*(ptr as *const Lv1Bridge);
                if !FIRST_WAKE_LOGGED.swap(true, Ordering::AcqRel) {
                    (bridge.log)("WM_APP_DRAIN delivered on LV1 UI thread (proactive wake active)");
                }
                crate::guard_ffi("wake_wnd_proc", || bridge.on_driver_tick());
            }
            return 0;
        }
        DefWindowProcW(hwnd, msg, wp, lp)
    }

    pub fn destroy_wake_window(hwnd: usize, log: fn(&str)) {
        if hwnd == 0 {
            return;
        }
        // DestroyWindow must run on the owner thread. Bound cross-thread
        // shutdown if the host message pump has already stopped.
        let class_name: Vec<u16> = CLASS_NAME.encode_utf16().collect();
        let mut destroyed = 0;
        unsafe {
            let _ = SendMessageTimeoutW(
                hwnd as *mut c_void,
                WM_APP_DESTROY,
                0,
                0,
                0x0002,
                500,
                &mut destroyed,
            ); // SMTO_ABORTIFHUNG
            if destroyed == 0 || UnregisterClassW(class_name.as_ptr(), std::ptr::null_mut()) == 0 {
                log("Could not completely retire LV1 wake window on detach");
            }
        }
    }

    pub fn create_wake_window(bridge_ptr: usize, log: fn(&str)) -> usize {
        let class_name: Vec<u16> = CLASS_NAME.encode_utf16().collect();
        let wc = WndClassExW {
            cb_size: std::mem::size_of::<WndClassExW>() as u32,
            style: 0,
            lpfn_wnd_proc: wake_wnd_proc,
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: std::ptr::null_mut(),
            h_icon: std::ptr::null_mut(),
            h_cursor: std::ptr::null_mut(),
            hbr_background: std::ptr::null_mut(),
            lpsz_menu_name: std::ptr::null(),
            lpsz_class_name: class_name.as_ptr(),
            h_icon_sm: std::ptr::null_mut(),
        };
        unsafe {
            if RegisterClassExW(&wc) == 0 {
                log("Wake window class unavailable, falling back to WMSD tick");
                return 0;
            }
            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                class_name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            if hwnd.is_null() {
                let _ = UnregisterClassW(class_name.as_ptr(), std::ptr::null_mut());
                log("CreateWindowExW(HWND_MESSAGE) failed; falling back to WMSD tick");
                return 0;
            }
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, bridge_ptr as isize);
            hwnd as usize
        }
    }

    pub fn post_drain(hwnd: usize) -> bool {
        if hwnd == 0 {
            return false;
        }
        unsafe { PostMessageW(hwnd as *mut c_void, WM_APP_DRAIN, 0, 0) != 0 }
    }
}

#[cfg(not(windows))]
mod win_wake {
    pub fn create_wake_window(_bridge_ptr: usize, _log: fn(&str)) -> usize {
        0
    }
    pub fn post_drain(_hwnd: usize) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::native_abi::{
        enumerate_options_with_reader, finalize_plugin_param_options, parse_graphic_stream_bytes,
    };
    use super::*;
    use yourremote_core::StripState;

    #[test]
    fn expired_command_cannot_start_even_if_already_dequeued() {
        let bridge = Lv1Bridge::new(Arc::new(MixerStore::new()), |_| {});
        bridge.host.lock().unwrap().attached = true;
        let result = bridge.request(
            Duration::ZERO,
            1,
            |q| &mut q.pending_ops,
            |reply| PendingOp {
                op: MixerOp::StoreScene,
                replies: vec![reply],
            },
        );
        assert!(result.unwrap_err().contains("timed out"));
        let queued = bridge
            .queues
            .lock()
            .unwrap()
            .pending_ops
            .pop_front()
            .unwrap();
        assert!(queued.start().is_none());
    }

    #[test]
    fn pending_ops_coalesce_continuous_writes_and_notify_all_waiters() {
        use std::ffi::c_void;
        unsafe extern "C" fn capture_set(core: *mut c_void, buf: *mut u8) -> isize {
            let writes = &mut *core.cast::<Vec<(i32, f64)>>();
            let track = buf.add(0x30).cast::<i32>().read_unaligned();
            let val = buf.add(0x48).cast::<f64>().read_unaligned();
            writes.push((track, val));
            0
        }

        let store = Arc::new(MixerStore::new());
        let ch0 = TrackId { track_type: 0, index: 0 };
        let ch1 = TrackId { track_type: 0, index: 1 };
        store.seed_strips(vec![
            StripState::basic(ch0, "Ch 1", -20.0, false, false, 0.0),
            StripState::basic(ch1, "Ch 2", -20.0, false, false, 0.0),
        ]);
        let bridge = Arc::new(Lv1Bridge::new(Arc::clone(&store), |_| {}));
        let mut writes = Vec::<(i32, f64)>::new();
        {
            let mut h = bridge.host.lock().unwrap();
            h.attached = true;
            h.initialized = true;
            h.core = (&mut writes as *mut Vec<(i32, f64)>) as usize;
            h.api[0] = capture_set as protocol::HostFn as usize;
        }

        let b1 = Arc::clone(&bridge);
        let t1 = std::thread::spawn(move || {
            b1.apply_op(&MixerOp::SetFader { track: ch0, db: -12.0 })
        });
        while bridge.queues.lock().unwrap().pending_ops.len() < 1 {
            std::thread::yield_now();
        }
        let b2 = Arc::clone(&bridge);
        let t2 = std::thread::spawn(move || {
            b2.apply_op(&MixerOp::SetFader { track: ch0, db: -4.0 })
        });
        let b3 = Arc::clone(&bridge);
        let t3 = std::thread::spawn(move || {
            b3.apply_op(&MixerOp::SetFader { track: ch1, db: -6.0 })
        });
        // Wait until both t2 (merged into ch0) and t3 (queued for ch1) are registered.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let ready = {
                let q = bridge.queues.lock().unwrap();
                q.pending_ops.len() == 2 && q.pending_ops[0].payload.replies.len() == 2
            };
            if ready || Instant::now() >= deadline {
                break;
            }
            std::thread::yield_now();
        }

        assert_eq!(bridge.queues.lock().unwrap().pending_ops.len(), 2);
        bridge.drain_on_driver_thread();

        assert!(t1.join().unwrap().is_ok());
        assert!(t2.join().unwrap().is_ok());
        assert!(t3.join().unwrap().is_ok());
        // Ch 1 only executed ONCE with the latest value (-4.0), and Ch 2 executed in the same tick!
        assert_eq!(writes, vec![(0, -4.0), (1, -6.0)]);
    }

    #[derive(Default)]
    struct Host {
        bank: Option<f64>,
        writes: Vec<(i32, i32)>,
    }

    impl Host {
        fn run(&mut self, bridge: &Lv1Bridge, op: MixerOp) -> Result<Vec<StatePatch>, String> {
            use std::ffi::c_void;
            unsafe extern "C" fn get(core: *mut c_void, buf: *mut u8) -> isize {
                let host = &*core.cast::<Host>();
                if let Some(bank) = host.bank {
                    buf.add(0x48).cast::<f64>().write_unaligned(bank);
                    return 0;
                }
                -1
            }
            unsafe extern "C" fn set(core: *mut c_void, buf: *mut u8) -> isize {
                let host = &mut *core.cast::<Host>();
                let track = buf.add(0x30).cast::<i32>().read_unaligned();
                let bank = buf.add(0x38).cast::<i32>().read_unaligned();
                host.writes.push((track, bank));
                if track == 1 {
                    -1
                } else {
                    0
                }
            }
            let api = [
                set as protocol::HostFn as usize,
                get as protocol::HostFn as usize,
                0,
                0,
                0,
                0,
                0,
            ];
            bridge.exec_write_op(self as *mut Self as usize, api, &op)
        }
    }

    #[test]
    fn failed_clear_solos_preserves_failed_track() {
        let bridge = Lv1Bridge::new(Arc::new(MixerStore::new()), |_| {});
        let tracks = [0, 1].map(|index| TrackId {
            track_type: 0,
            index,
        });
        bridge.store.seed_strips(
            tracks
                .map(|id| StripState::basic(id, "test", 0.0, false, true, 0.0))
                .to_vec(),
        );
        let mut host = Host::default();
        assert!(host.run(&bridge, MixerOp::ClearAllSolos).is_err());
        assert_eq!(host.writes.len(), 2);
        assert_eq!(bridge.store.soloed_tracks(), vec![tracks[1]]);
    }

    #[test]
    fn partial_patch_failure_requests_host_readback() {
        unsafe extern "C" fn assign(core: *mut std::ffi::c_void, buf: *mut u8) -> isize {
            let flags = &mut *core.cast::<Vec<u8>>();
            let assigning = *buf.add(0x20);
            flags.push(assigning);
            -(assigning as isize)
        }
        let bridge = Lv1Bridge::new(Arc::new(MixerStore::new()), |_| {});
        let mut flags = Vec::<u8>::new();
        let mut api = [0; 7];
        api[2] = assign as protocol::HostFn as usize;
        let op = MixerOp::ApplyPatchChanges {
            unassign: vec![Default::default()],
            assign: vec![Default::default()],
        };
        let result = bridge.exec_write_op(&mut flags as *mut Vec<u8> as usize, api, &op);
        assert!(result.unwrap_err().contains("1 previous"));
        assert_eq!(flags, [0, 1]);
        let q = bridge.queues.lock().unwrap();
        assert!(q.patch_dirty && q.spill_dirty);
        assert!(bridge.store.patch().assignments.is_empty());
    }

    #[test]
    fn set_internal_route_defers_spill_readback_by_one_tick() {
        unsafe extern "C" fn assign_ok(_core: *mut std::ffi::c_void, _buf: *mut u8) -> isize {
            0
        }
        let bridge = Lv1Bridge::new(Arc::new(MixerStore::new()), |_| {});
        let mut api = [0; 7];
        api[2] = assign_ok as protocol::HostFn as usize;
        let op = MixerOp::SetInternalRoute {
            src: TrackId { track_type: 8, index: 0 },
            dst: TrackId { track_type: 1, index: 0 },
            assigned: true,
        };
        assert!(bridge.exec_write_op(1, api, &op).is_ok());
        let q = bridge.queues.lock().unwrap();
        assert!(q.spill_dirty);
        assert_eq!(q.spill_dirty_delay, 1);
    }

    #[test]
    fn meter_registration_retries_only_failed_tracks() {
        unsafe extern "C" fn register(core: *mut std::ffi::c_void, buf: *mut u8) -> isize {
            let calls = &mut *core.cast::<Vec<i32>>();
            calls.push(buf.add(0x30).cast::<i32>().read_unaligned());
            if calls.len() == 1 {
                -1
            } else {
                0
            }
        }
        let bridge = Lv1Bridge::new(Arc::new(MixerStore::new()), |_| {});
        let mut calls = Vec::<i32>::new();
        let core = &mut calls as *mut Vec<i32> as usize;
        let api = register as protocol::HostFn as usize;
        bridge.set_meter_subscriptions(&[0, 1].map(|index| TrackId {
            track_type: 0,
            index,
        }));
        bridge.sync_meter_registrations(core, api);
        bridge.queues.lock().unwrap().retry_meters_at = Instant::now();
        bridge.sync_meter_registrations(core, api);
        bridge.sync_meter_registrations(core, api);
        assert_eq!(calls, [0, 1, 0]);
    }

    #[test]
    fn phantom_requires_confirmed_bank() {
        let bridge = Lv1Bridge::new(Arc::new(MixerStore::new()), |_| {});
        let track = TrackId {
            track_type: 0,
            index: 0,
        };
        let mut strip = StripState::basic(track, "test", 0.0, false, false, 0.0);
        strip.input = Some(yourremote_core::InputSectionState {
            bank: Some(1),
            ..Default::default()
        });
        bridge.store.seed_strips(vec![strip]);
        let op = MixerOp::SetPhantom {
            track,
            leg: 0,
            enabled: true,
        };
        let mut host = Host::default();
        assert!(host.run(&bridge, op.clone()).is_err());
        host.bank = Some(0.0);
        assert!(host.run(&bridge, op.clone()).is_err());
        assert!(host.writes.is_empty());
        host.bank = Some(1.0);
        host.run(&bridge, op).unwrap();
        assert_eq!(host.writes, vec![(0, 1)]);
    }

    #[test]
    fn rejects_lv1_out_of_range_plugin_param_ghosts() {
        let addr = WmsdAddr {
            tt: 3,
            track: 0,
            group: 4,
            sec_type: 2,
            sec_idx: 60,
            cid: 11,
        };
        let empty_props = WmsdPropsEntry {
            addr,
            ok: false,
            name: String::new(),
            min: 0.0,
            max: 0.0,
            step: 0.0,
            flags: 0,
            num_steps: 0,
        };
        let ghost_neg1 = WmsdValueEntry {
            addr,
            mode: 0,
            ok: true,
            value: -1.0,
            text: String::new(),
        };
        let ghost_zero = WmsdValueEntry {
            value: 0.0,
            ..ghost_neg1.clone()
        };
        assert!(!is_valid_plugin_param(&ghost_neg1, &empty_props));
        assert!(!is_valid_plugin_param(&ghost_zero, &empty_props));

        let real_display = WmsdValueEntry {
            addr,
            mode: 0,
            ok: true,
            value: 220.0,
            text: "92".into(),
        };
        let real_props = WmsdPropsEntry {
            addr,
            ok: true,
            name: "Band1 Frq-L".into(),
            min: 16.0,
            max: 21357.0,
            step: 1.0,
            flags: 0,
            num_steps: 0,
        };
        assert!(is_valid_plugin_param(&real_display, &real_props));
        assert!(is_valid_plugin_param(&ghost_neg1, &real_props));
        assert!(is_valid_plugin_param(&real_display, &empty_props));
    }

    #[test]
    fn finalize_plugin_param_options_strips_unused_and_clamped_tail() {
        // Simulates GTRAmp Cabinet 1 (Unused tail) and Microphone 1 (clamped duplicate tail).
        let cab_raw = vec![
            (0.0, "4_12inchVintage".into()),
            (1.0, "4_10InchOpenBack".into()),
            (2.0, "Neil Citron".into()),
            (3.0, "Unused".into()),
            (4.0, "Unused".into()),
            (5.0, "".into()),
        ];
        let cab_opts = finalize_plugin_param_options(cab_raw);
        assert_eq!(cab_opts.len(), 3);
        assert_eq!(cab_opts[2].value, 2.0);
        assert_eq!(cab_opts[2].label, "Neil Citron");

        let mic_raw = vec![
            (0.0, "Dyn409_OffAxis".into()),
            (1.0, "Dyn57_OnAxis".into()),
            (2.0, "Cond87_Room".into()),
            (3.0, "Cond87_Room".into()),
            (4.0, "Cond87_Room".into()),
        ];
        let mic_opts = finalize_plugin_param_options(mic_raw);
        assert_eq!(mic_opts.len(), 3);
        assert_eq!(mic_opts[2].value, 2.0);
        assert_eq!(mic_opts[2].label, "Cond87_Room");
    }

    #[test]
    fn enumerate_options_supports_1001_steps_with_early_stop() {
        let mut calls = 0usize;
        let opts = enumerate_options_with_reader(1001, |step| {
            calls += 1;
            match step {
                0 => Some("None".into()),
                1..=16 => Some(format!("IOX / Ch {step}")),
                _ => Some("Unused".into()),
            }
        });
        assert_eq!(opts.len(), 17);
        assert_eq!(opts[0].label, "None");
        assert_eq!(opts[16].label, "IOX / Ch 16");
        // Stopped early after 24 consecutive Unused entries instead of scanning all 1001 steps.
        assert!(calls < 50, "expected early stop, got {calls} calls");
    }

    #[test]
    fn parse_graphic_stream_decodes_frame_data_here_and_draw_vertices() {
        let mut stream = Vec::new();
        // 1. BeginFrame (cmd=1297237570, size=32, x=10, y=20, w=400, h=200)
        stream.extend_from_slice(&1297237570u32.to_le_bytes());
        stream.extend_from_slice(&32i32.to_le_bytes());
        stream.extend_from_slice(&0u64.to_le_bytes());
        stream.extend_from_slice(&10i32.to_le_bytes());
        stream.extend_from_slice(&20i32.to_le_bytes());
        stream.extend_from_slice(&400i32.to_le_bytes());
        stream.extend_from_slice(&200i32.to_le_bytes());

        // 2. DataHere (cmd=1044266509, dtype=f32=1953459302, purpose=1601793633, count=6)
        let verts: [f32; 6] = [0.0, 50.0, 100.0, 25.0, 200.0, 50.0];
        let rec_size = (28 + verts.len() * 4) as i32;
        stream.extend_from_slice(&1044266509u32.to_le_bytes());
        stream.extend_from_slice(&rec_size.to_le_bytes());
        stream.extend_from_slice(&1953459302u32.to_le_bytes());
        stream.extend_from_slice(&1601793633u32.to_le_bytes());
        stream.extend_from_slice(&(verts.len() as u32).to_le_bytes());
        stream.extend_from_slice(&0u64.to_le_bytes());
        for v in verts {
            stream.extend_from_slice(&v.to_le_bytes());
        }

        // 3. DrawVertices (cmd=1313429092, size=48, mode=polygon fill 1886350457, scale 200x100)
        stream.extend_from_slice(&1313429092u32.to_le_bytes());
        stream.extend_from_slice(&48i32.to_le_bytes());
        stream.extend_from_slice(&1886350457u32.to_le_bytes());
        stream.extend_from_slice(&1.5f32.to_le_bytes());
        stream.extend_from_slice(&0u64.to_le_bytes());
        stream.extend_from_slice(&[50u8, 200u8, 255u8, 128u8]);
        stream.extend_from_slice(&200i32.to_le_bytes());
        stream.extend_from_slice(&100i32.to_le_bytes());
        stream.extend_from_slice(&[0u8; 12]);

        let track = TrackId {
            track_type: 0,
            index: 0,
        };
        assert!(parse_graphic_stream_bytes(&stream[..stream.len() - 1], false, track, 1).is_none());
        let mut invalid = stream.clone();
        invalid[16..20].copy_from_slice(&i32::MAX.to_le_bytes());
        assert!(parse_graphic_stream_bytes(&invalid, false, track, 1).is_none());
        let frame = parse_graphic_stream_bytes(&stream, false, track, 1).expect("parsed frame");
        assert_eq!(frame.frame_x, 10);
        assert_eq!(frame.frame_y, 20);
        assert_eq!(frame.frame_w, 400);
        assert_eq!(frame.frame_h, 200);
        assert_eq!(frame.primitives.len(), 1);
        let p = &frame.primitives[0];
        assert!(p.is_fill);
        assert_eq!(p.rgba, [50, 200, 255, 128]);
        // Scale 200x100 -> 400x200 doubles every vertex coordinate
        assert_eq!(p.points, vec![(0.0, 100.0), (200.0, 50.0), (400.0, 100.0)]);
    }

    #[test]
    fn normalize_alg_param_state_handles_discrete_3state_img_override_and_continuous() {
        use super::native_abi::normalize_alg_param_state;

        // 3-state discrete param (PARAM_FILTER_MODE_DISPLAY: Setup=0, Listen/Stop=1, Show=2)
        assert_eq!(normalize_alg_param_state(0, 3, -1, Some(0.0)), Some(0.0));
        assert_eq!(normalize_alg_param_state(0, 3, -1, Some(1.0)), Some(0.5));
        assert_eq!(normalize_alg_param_state(0, 3, -1, Some(2.0)), Some(1.0));

        // 2-state discrete param (PARAM_FILTER_MODE: 0 or 1)
        assert_eq!(normalize_alg_param_state(0, 2, -1, Some(0.0)), Some(0.0));
        assert_eq!(normalize_alg_param_state(0, 2, -1, Some(1.0)), Some(1.0));

        // Explicit current_image_idx (>= 0) overrides raw state for discrete AlgBitmap
        assert_eq!(normalize_alg_param_state(0, 3, 2, Some(0.0)), Some(1.0));
        assert_eq!(normalize_alg_param_state(0, 3, 1, Some(0.0)), Some(0.5));

        // Continuous param (param_type != 0): 0..=1000 normalized to 0..=1
        assert_eq!(normalize_alg_param_state(1, 0, -1, Some(0.0)), Some(0.0));
        assert_eq!(normalize_alg_param_state(1, 0, -1, Some(500.0)), Some(0.5));
        assert_eq!(normalize_alg_param_state(1, 0, -1, Some(1000.0)), Some(1.0));
        assert_eq!(normalize_alg_param_state(1, 0, -1, Some(f64::NAN)), None);
    }

    #[test]
    fn device_channel_regions_are_contiguous() {
        use super::protocol::*;
        let bytes = DEV_CH_MAX_CHANNELS * DEV_CH_REC_STRIDE;
        assert_eq!(DEV_CH_IN_OFFSET + bytes, DEV_CH_OUT_OFFSET);
        assert_eq!(DEV_CH_OUT_OFFSET + bytes, DEV_CH_INFO_SIZE);
    }

    #[test]
    fn patch_assignment_and_batch_header_roundtrip() {
        use super::protocol::{
            decode_patch_assignment, encode_patch_assignment, init_patch_batch_buf,
            ROUTE_ENTRY_STRIDE, ROUTE_SIZE,
        };
        use yourremote_core::{PatchAssignment, PatchEndpoint};

        let sample = PatchAssignment {
            src: PatchEndpoint {
                track_type: 10,
                track_idx: 0,
                group: 0,
                sec_type: -1,
                sec_idx: 7,
                cid: -1,
                extra: 0,
            },
            dst: PatchEndpoint {
                track_type: 0,
                track_idx: 3,
                group: 0,
                sec_type: 1,
                sec_idx: 0,
                cid: -1,
                extra: 0,
            },
            flags: 1,
        };

        let mut raw = [0u8; ROUTE_ENTRY_STRIDE];
        encode_patch_assignment(&sample, &mut raw);
        // Check header metadata and tail fields
        assert_eq!(u32::from_le_bytes(raw[0x00..0x04].try_into().unwrap()), 36);
        assert_eq!(u32::from_le_bytes(raw[0x04..0x08].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(raw[0x24..0x28].try_into().unwrap()), 36);
        assert_eq!(u32::from_le_bytes(raw[0x28..0x2c].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(raw[0x48..0x4c].try_into().unwrap()), 1);
        assert_eq!(raw[0x4c], 1);
        assert_eq!(i64::from_le_bytes(raw[0x4d..0x55].try_into().unwrap()), -1);

        let decoded = decode_patch_assignment(&raw);
        assert_eq!(decoded, sample);

        // Verify batch header layout for assign=true and wildcard filter
        let mut batch = [0u8; ROUTE_SIZE];
        init_patch_batch_buf(&mut batch, true, raw.as_mut_ptr(), 1, 1);
        assert_eq!(u32::from_le_bytes(batch[0x00..0x04].try_into().unwrap()), 0xB0);
        assert_eq!(u32::from_le_bytes(batch[0x04..0x08].try_into().unwrap()), 1);
        assert_eq!(batch[0x20], 1); // m_bAssign = true
        assert_eq!(i32::from_le_bytes(batch[0x22..0x26].try_into().unwrap()), 0); // NoOrdr
        assert_eq!(i32::from_le_bytes(batch[0x26..0x2a].try_into().unwrap()), 0); // Absolute
        // Wildcard filter src & dst must all be -1 (including dst group & extra)
        for off in [
            0x32, 0x36, 0x3a, 0x3e, 0x42, 0x46, 0x4a, 0x56, 0x5a, 0x5e, 0x62, 0x66, 0x6a, 0x6e,
        ] {
            assert_eq!(
                i32::from_le_bytes(batch[off..off + 4].try_into().unwrap()),
                -1,
                "expected -1 wildcard at batch+0x{off:x}"
            );
        }
        assert_eq!(i32::from_le_bytes(batch[0x8b..0x8f].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(batch[0x9c..0xa0].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(batch[0xa0..0xa4].try_into().unwrap()), 1);
    }

    #[test]
    fn patch_inventory_and_device_channels_parse_binary_buffers() {
        use super::protocol::{
            init_device_channels_param_buf, init_inventory_param_buf, parse_assigned_inventory,
            parse_device_channels_info, DEV_CH_INFO_SIZE, DEV_CH_IN_OFFSET, DEV_CH_OUT_OFFSET,
            DEV_CH_REC_STRIDE, SG_DEVICE_STRIDE, SG_INVENTORY_DRV_COUNT_OFF,
            SG_INVENTORY_DRV_DATA_OFF, SG_INVENTORY_IO_COUNT_OFF, SG_INVENTORY_IO_DATA_OFF,
            SG_INVENTORY_SIZE,
        };
        use yourremote_core::PatchDeviceGender;

        // 1. Inventory buffer init + parse
        let mut inv_buf = vec![0u8; SG_INVENTORY_SIZE].into_boxed_slice();
        init_inventory_param_buf(&mut inv_buf);
        assert_eq!(u32::from_le_bytes(inv_buf[40..44].try_into().unwrap()), 9001);
        assert_eq!(inv_buf[52], 1);
        assert_eq!(inv_buf[465_491], 1);

        // Populate 1 IOBox and 1 SG Driver
        inv_buf[SG_INVENTORY_IO_COUNT_OFF..SG_INVENTORY_IO_COUNT_OFF + 4]
            .copy_from_slice(&1u32.to_le_bytes());
        let io0 = &mut inv_buf[SG_INVENTORY_IO_DATA_OFF..SG_INVENTORY_IO_DATA_OFF + SG_DEVICE_STRIDE];
        io0[0..4].copy_from_slice(&0i32.to_le_bytes());
        io0[4..8].copy_from_slice(&0i32.to_le_bytes());
        io0[20..28].copy_from_slice(b"SG4000-2");
        io0[110..124].copy_from_slice(b"StageGrid 4000");
        io0[135..152].copy_from_slice(b"aa:bb:cc:dd:ee:01");
        io0[153..172].copy_from_slice(b"aa:bb:cc:dd:ee:01#0");
        io0[537] = 1;
        io0[1832..1836].copy_from_slice(&32i32.to_le_bytes());
        io0[1836..1840].copy_from_slice(&16i32.to_le_bytes());

        inv_buf[SG_INVENTORY_DRV_COUNT_OFF..SG_INVENTORY_DRV_COUNT_OFF + 4]
            .copy_from_slice(&1u32.to_le_bytes());
        let drv0 =
            &mut inv_buf[SG_INVENTORY_DRV_DATA_OFF..SG_INVENTORY_DRV_DATA_OFF + SG_DEVICE_STRIDE];
        drv0[0..4].copy_from_slice(&1i32.to_le_bytes());
        drv0[4..8].copy_from_slice(&1i32.to_le_bytes());
        drv0[20..27].copy_from_slice(b"Rec DAW");
        drv0[110..119].copy_from_slice(b"SG Driver");
        drv0[135..152].copy_from_slice(b"aa:bb:cc:dd:ee:02");
        drv0[153..172].copy_from_slice(b"aa:bb:cc:dd:ee:02#1");
        drv0[537] = 1;
        drv0[1832..1836].copy_from_slice(&64i32.to_le_bytes());
        drv0[1836..1840].copy_from_slice(&64i32.to_le_bytes());

        let devs = parse_assigned_inventory(&inv_buf);
        assert_eq!(devs.len(), 2);
        assert_eq!(devs[0].gender, PatchDeviceGender::Io);
        assert_eq!(devs[0].mac, "aa:bb:cc:dd:ee:01");
        assert_eq!(devs[0].name, "SG4000-2");
        assert!(devs[0].online);
        assert_eq!(devs[1].gender, PatchDeviceGender::Driver);
        assert_eq!(devs[1].model, "SG Driver");
        assert_eq!(devs[1].num_inputs, 64);

        // 2. DeviceChannelsInfo buffer init (pinned internal pointers) + parse
        let mut ch_buf = vec![0u8; DEV_CH_INFO_SIZE].into_boxed_slice();
        let mac = "aa:bb:cc:dd:ee:01";
        init_device_channels_param_buf(&mut ch_buf, 0, mac);
        let base_ptr = ch_buf.as_ptr() as u64;
        assert_eq!(u32::from_le_bytes(ch_buf[40..44].try_into().unwrap()), 9003);
        assert_eq!(u64::from_le_bytes(ch_buf[53..61].try_into().unwrap()), base_ptr + 77);
        assert_eq!(u64::from_le_bytes(ch_buf[61..69].try_into().unwrap()), 1023);
        assert_eq!(
            u64::from_le_bytes(ch_buf[69..77].try_into().unwrap()),
            base_ptr + 77 + mac.len() as u64
        );
        assert_eq!(&ch_buf[77..77 + mac.len()], mac.as_bytes());
        assert_eq!(ch_buf[77 + mac.len()], 0);

        // Populate response fields and 1 input + 1 output channel record
        ch_buf[1101..1105].copy_from_slice(&10i32.to_le_bytes());
        ch_buf[1105..1109].copy_from_slice(&2i32.to_le_bytes());
        ch_buf[1109..1113].copy_from_slice(&11i32.to_le_bytes());
        ch_buf[1113..1117].copy_from_slice(&2i32.to_le_bytes());
        ch_buf[1117..1121].copy_from_slice(&1i32.to_le_bytes());
        ch_buf[1121..1125].copy_from_slice(&1i32.to_le_bytes());

        let in0 = &mut ch_buf[DEV_CH_IN_OFFSET..DEV_CH_IN_OFFSET + DEV_CH_REC_STRIDE];
        in0[0..4].copy_from_slice(&0i32.to_le_bytes());
        in0[117..123].copy_from_slice(b"Analog");
        in0[142..150].copy_from_slice(b"Mic/Line");
        in0[167..168].copy_from_slice(b"1");

        let out0 = &mut ch_buf[DEV_CH_OUT_OFFSET..DEV_CH_OUT_OFFSET + DEV_CH_REC_STRIDE];
        out0[0..4].copy_from_slice(&0i32.to_le_bytes());
        out0[117..123].copy_from_slice(b"Analog");
        out0[142..146].copy_from_slice(b"Line");
        out0[167..168].copy_from_slice(b"1");

        let parsed = parse_device_channels_info(&ch_buf).expect("parsed channels info");
        assert_eq!(parsed.in_abs_assign_idx, 2);
        assert_eq!(parsed.out_abs_assign_idx, 2);
        assert_eq!(parsed.in_channels.len(), 1);
        assert_eq!(parsed.in_channels[0].domain, "Analog");
        assert_eq!(parsed.in_channels[0].connector, "Mic/Line");
        assert_eq!(parsed.in_channels[0].label, "1");
        assert_eq!(parsed.in_channels[0].short_name, "ML 1");
        assert_eq!(parsed.in_channels[0].friendly_name, "Mic/Line 1");
        assert_eq!(parsed.out_channels.len(), 1);
        assert_eq!(parsed.out_channels[0].domain, "Analog");
        assert_eq!(parsed.out_channels[0].connector, "Line");
        assert_eq!(parsed.out_channels[0].label, "1");
        assert_eq!(parsed.out_channels[0].short_name, "LN 1");
        assert_eq!(parsed.out_channels[0].friendly_name, "Line 1");
    }
}

