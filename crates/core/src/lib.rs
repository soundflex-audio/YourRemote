use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};

/// One track-type entry from eMotion LV1's WMSD topology table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackGroupInfo {
    pub track_type: usize,
    pub count: i32,
    pub tag: String,
}

/// Unique track address inside the mixer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct TrackId {
    pub track_type: u8,
    pub index: u16,
}

/// Number of Mute Groups supported by eMotion LV1 (track type 13, indices 0..8).
pub const MUTE_GROUP_COUNT: usize = 8;

/// One LV1 Custom Layer definition (name + fixed-position strip mapping, usually 16 slots).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomLayerDef {
    pub name: String,
    #[serde(default)]
    pub slots: Vec<Option<TrackId>>,
}

/// Real LV1 Custom Layers per Mixer viewport (Mixer 1 and Mixer 2 are independent in LV1).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomLayoutsState {
    #[serde(default)]
    pub mixer1: Vec<CustomLayerDef>,
    #[serde(default)]
    pub mixer2: Vec<CustomLayerDef>,
}

/// One LV1 User Defined Key slot (index 0..15).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserKeyInfo {
    pub index: u8,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub default_name: String,
    #[serde(default)]
    pub custom_name: String,
    #[serde(default)]
    pub action_type: i32,
    #[serde(default = "default_neg1_i8")]
    pub color_index: i8,
    #[serde(default)]
    pub assigned: bool,
    #[serde(default)]
    pub active: bool,
}

fn default_neg1_i8() -> i8 {
    -1
}

/// Full 16-key User Defined Keys state mirrored from LV1 Setup.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserKeysState {
    #[serde(default)]
    pub keys: Vec<UserKeyInfo>,
}

/// Membership of a Link DCA (`track_type = 12`) or Group (`track_type = 1`) for Spill view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpillGroup {
    pub owner: TrackId,
    #[serde(default)]
    pub members: Vec<TrackId>,
}

/// One Aux destination bus (FX `tt=2` or Monitor `tt=25`) in LV1's combined aux index space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuxBusInfo {
    /// Combined aux index used as `sec_type` in `WSMixerControl` `group=5`.
    pub aux_index: u16,
    pub track: TrackId,
    pub name: String,
    #[serde(default = "default_channels")]
    pub channels: u8,
    #[serde(default)]
    pub color_index: u8,
}

/// Per-strip send state to a specific Aux bus (`WSMixerControl` `group=5, sec_type=aux_index`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SendState {
    pub aux_index: u16,
    pub on: bool,
    pub level_db: f32,
    /// Normalized stereo send pan in `-1.0 ..= 1.0` (maps linearly to `-45.0 ..= +45.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan: Option<f32>,
    /// Aux send tap point (`group=5, cid=8`): `0`=INP (green), `1`=PRE (purple), `2`=PST (orange), `3`=PSP (cyan).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src: Option<u8>,
}

/// One input slot (`0..12`) of a Matrix track (`tt=6`) over pure WMSD `group=13`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MatrixInputState {
    pub slot: u8,
    /// Muted / bypassed (`group=13, sec_type=slot, cid=1`).
    pub bypass: bool,
    /// Input gain in dB (`group=13, sec_type=slot, cid=2`, `-144.0..=10.0`).
    pub gain_db: f32,
}

/// One active internal routing assignment (`src` routed to `dst`) via WMSD `api[2]/api[3]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct InternalRoute {
    pub src: TrackId,
    pub dst: TrackId,
    /// Destination slot `0..11` when `dst.track_type == 6` (Matrix 12-input mixer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dst_slot: Option<u8>,
    /// Matrix source tap point (`1`=INP, `2`=PRE, `3`=POST, `4`=PSP) decoded from `InternalAsgn`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tap_point: Option<u8>,
}

/// One hardware input or output channel on a SoundGrid I/O box or Driver/DAW.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchChannelInfo {
    pub index: u16,
    pub short_name: String,
    pub friendly_name: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub connector: String,
    #[serde(default)]
    pub label: String,
}

/// Device gender in SoundGrid inventory (`io` = I/O box, `driver` = SG Driver / DAW).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchDeviceGender {
    Io,
    Driver,
}

impl Default for PatchDeviceGender {
    fn default() -> Self {
        Self::Io
    }
}

/// One assigned SoundGrid I/O device or Driver/DAW exposed to the Patch matrix.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchDeviceInfo {
    pub gender: PatchDeviceGender,
    pub assign_idx: i32,
    pub mac: String,
    pub name: String,
    pub model: String,
    pub online: bool,
    #[serde(default)]
    pub in_channels: Vec<PatchChannelInfo>,
    #[serde(default)]
    pub out_channels: Vec<PatchChannelInfo>,
}

/// Unified 36-byte LV1 `WSMixerEndpoint` representation used across all 6 Patch views.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct PatchEndpoint {
    pub track_type: i32,
    pub track_idx: i32,
    pub group: i32,
    pub sec_type: i32,
    pub sec_idx: i32,
    pub cid: i32,
    pub extra: i32,
}

/// One active 97-byte LV1 `WSMixerAssignment` (`src -> dst`) with status flags.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct PatchAssignment {
    pub src: PatchEndpoint,
    pub dst: PatchEndpoint,
    #[serde(default)]
    pub flags: u32,
}

/// Full live Patch state (assigned I/O devices + all active assignments across 6 views).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchSnapshot {
    #[serde(default)]
    pub devices: Vec<PatchDeviceInfo>,
    #[serde(default)]
    pub assignments: Vec<PatchAssignment>,
}

/// One scene entry from LV1's session scene list.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SceneInfo {
    pub index: u16,
    pub name: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub hot: bool,
}

/// Session scene list and active scene index.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScenesState {
    #[serde(default)]
    pub list: Vec<SceneInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<u16>,
    #[serde(default)]
    pub dirty: bool,
    #[serde(default)]
    pub undo_count: u16,
}

/// Per-track Recall Safe or Scene Scope filter entry (`filter_id` uses LV1 `0..=63` enum).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotFilterEntry {
    pub track: TrackId,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub filters: Vec<u8>,
    #[serde(default)]
    pub use_global: bool,
}

/// Recall Safe and active Scene Scope matrices synchronized from LV1 (`WSMixerParam 1003/1004`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShowFiltersState {
    #[serde(default)]
    pub recall_safe_global: Vec<u8>,
    #[serde(default)]
    pub recall_safe_tracks: Vec<SnapshotFilterEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_scene_index: Option<u16>,
    #[serde(default)]
    pub scope_global: Vec<u8>,
    #[serde(default)]
    pub scope_tracks: Vec<SnapshotFilterEntry>,
}

/// One auto-saved session history entry reported by LV1 (`WSMixerParam 2014`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionHistoryItem {
    pub name: String,
    #[serde(default)]
    pub timestamp: String,
    #[serde(default)]
    pub notes: String,
}

/// Read-mostly session summary and history (`WSMixerParam 2001/2004/2014/2019`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionInfoState {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub dirty: bool,
    #[serde(default)]
    pub history: Vec<SessionHistoryItem>,
}

/// Telemetry for one SoundGrid Server slot (`0..=3` = Server A..D).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ServerHealthInfo {
    pub slot: u8,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub cpu_pct: f32,
    #[serde(default)]
    pub cpu_cores: Vec<f32>,
    #[serde(default)]
    pub mem_used_pct: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temp_c: Option<f32>,
    #[serde(default)]
    pub drop_count: u32,
}

/// SoundGrid system and server health telemetry for topbar and Setup -> System Inventory.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SystemHealthState {
    #[serde(default)]
    pub sample_rate_hz: u32,
    #[serde(default)]
    pub clock_master: String,
    #[serde(default)]
    pub soundgrid_status: i32,
    #[serde(default)]
    pub host_locked: bool,
    #[serde(default)]
    pub servers: Vec<ServerHealthInfo>,
    #[serde(default)]
    pub offline_devices: Vec<String>,
}

fn default_tempo_bpm() -> f64 {
    120.0
}

/// Safe remote-controllable global mixer settings (`WSMixerParam 4003/4015/4019/4027/7056`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MixerSettingsState {
    #[serde(default = "default_tempo_bpm")]
    pub tempo_bpm: f64,
    #[serde(default)]
    pub sync_tempo: bool,
    #[serde(default)]
    pub plugin_delay_comp: bool,
    #[serde(default)]
    pub delay_group_scheme: u8,
    #[serde(default)]
    pub mute_mode: u8,
    #[serde(default)]
    pub mute_pos: u8,
    #[serde(default)]
    pub auto_save_on_snapshot_edit: bool,
}

impl Default for MixerSettingsState {
    fn default() -> Self {
        Self {
            tempo_bpm: 120.0,
            sync_tempo: false,
            plugin_delay_comp: true,
            delay_group_scheme: 0,
            mute_mode: 0,
            mute_pos: 0,
            auto_save_on_snapshot_edit: false,
        }
    }
}

/// Track category for Cue source tap-point selection (`group=12, cid=1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueSourceCategory {
    Inputs,
    Groups,
    Fx,
    Mon,
    Mains,
    Matrix,
}

impl CueSourceCategory {
    /// LV1 `track_type` values belonging to this Cue source category.
    pub const fn track_types(self) -> &'static [u8] {
        match self {
            Self::Inputs => &[0],
            Self::Groups => &[1],
            Self::Fx => &[2],
            Self::Mon => &[25],
            Self::Mains => &[3, 5, 4],
            Self::Matrix => &[6],
        }
    }
}

/// Global Cue settings synchronized from LV1 (`WSMixerParam 4014/4018` and `group=12`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CueSettingsState {
    /// `0` = Solo, `1` = Cue (`WSMixerParam 4014`).
    #[serde(default)]
    pub operation_mode: u8,
    /// Cue Solo Behavior (`tt=7, track=0, group=12, cid=0`).
    #[serde(default)]
    pub solo_behavior: u8,
    /// Cue source tap (`0`=INP, `1`=PRE, `2`=PST, `3`=PSP) for Input channels (`tt=0`).
    #[serde(default)]
    pub source_inputs: u8,
    /// Cue source tap for Groups (`tt=1`).
    #[serde(default)]
    pub source_groups: u8,
    /// Cue source tap for FX Aux buses (`tt=2`).
    #[serde(default)]
    pub source_fx: u8,
    /// Cue source tap for Monitor Aux buses (`tt=25`).
    #[serde(default)]
    pub source_mon: u8,
    /// Cue source tap for Main buses (`tt=3/4/5`).
    #[serde(default)]
    pub source_mains: u8,
    /// Cue source tap for Matrix buses (`tt=6`).
    #[serde(default)]
    pub source_matrix: u8,
    /// Cue source tap for Alternate source (`WSMixerParam 4018`).
    #[serde(default)]
    pub source_alternate: u8,
    /// Alternate Cue source track (`WSMixerParam 4018`, `None` when unassigned).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alternate_track: Option<TrackId>,
}

/// Global console controls synchronized over pure WMSD v6.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlobalControlsState {
    /// Talkback active (`tt=8, track=0, group=14, cid=0`).
    #[serde(default)]
    pub talk: bool,
    /// Active 0-based Talkback preset (`tt=8, track=0, group=14, cid=1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub talk_preset: Option<u8>,
    /// Global Mute All Outputs (`tt=16, track=1, group=7, cid=11`).
    #[serde(default)]
    pub mute_all: bool,
    /// Global Cue Settings (Operation Mode, Solo Behavior, per-category Cue sources, Alternate).
    #[serde(default)]
    pub cue: CueSettingsState,
}

/// Default LV1 32-color palette index per track type when color read is unavailable.
pub fn default_strip_color(track_type: u8) -> u8 {
    match track_type {
        0 => 13,        // #0fa2ab LV1 input cyan (0-based group 18 index)
        1 => 3,         // #1a8e66 group emerald
        2 => 2,         // #61ac61 FX green
        3 | 4 | 5 => 8, // #1b6cff LV1 master blue
        6 => 8,         // #1b6cff matrix blue
        7 => 10,        // #239dcb cue cyan-blue
        8 => 24,        // #a0a0a0 talkback neutral/slate
        12 => 24,       // #fa7b14 Link/DCA orange
        25 => 6,        // #d9a964 monitor amber
        _ => 13,
    }
}

fn default_channels() -> u8 {
    2
}

/// Real input-stage state read from LV1 group 0 (only populated for strips that expose it).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct InputSectionState {
    /// Active input bank: `0` = A, `1` = B (`None` on buses without A/B input switching).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bank: Option<u8>,
    /// Hardware preamp gain in dB on the active bank (`None` when no preamp is patched).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preamp_gain_l: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preamp_gain_r: Option<f32>,
    /// Hardware +48V phantom power on the active bank (`None` when no preamp is patched).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phantom_l: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phantom_r: Option<bool>,
    /// Polarity invert per leg (`None` when not exposed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polarity_l: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polarity_r: Option<bool>,
    /// Digital trim in dB per leg (`None` when not exposed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trim_l: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trim_r: Option<f32>,
}

impl InputSectionState {
    pub fn is_empty(&self) -> bool {
        self.bank.is_none()
            && self.preamp_gain_l.is_none()
            && self.preamp_gain_r.is_none()
            && self.phantom_l.is_none()
            && self.phantom_r.is_none()
            && self.polarity_l.is_none()
            && self.polarity_r.is_none()
            && self.trim_l.is_none()
            && self.trim_r.is_none()
    }
}

/// Canonical strip state synchronized reliably with browsers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StripState {
    pub id: TrackId,
    pub name: String,
    pub fader_db: f32,
    pub mute: bool,
    pub solo: bool,
    /// Normalized pan/balance in `-1.0 ..= 1.0` (maps linearly to LV1's `-45.0 ..= +45.0`).
    pub pan: f32,
    /// Stereo pan width in `-1.4 ..= 1.4` (read from group 7 cid 5 on stereo tracks; `1.0` = normal).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan_width: Option<f32>,
    /// Stereo pan rotation in degrees `-45.0 ..= +45.0` (read from group 7 cid 2 on stereo tracks).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pan_rotate: Option<f32>,
    /// LV1 Mix Buss / Input Fader mode (`group=0, cid=21`), populated on buses that expose it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mix_buss_mode: Option<bool>,
    /// Mix Buss Input Fader level in dB (`group=0, sec_type=-1, cid=8`, `-144.0..=10.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_fader_db: Option<f32>,
    /// Index into LV1's 32-color palette (`0..32`), read from group 18 cid -1.
    #[serde(default)]
    pub color_index: u8,
    /// Channel width reported by LV1 (`1` = mono, `2` = stereo).
    #[serde(default = "default_channels")]
    pub channels: u8,
    /// Input-stage controls (`A/B`, preamp gain, 48V, polarity, trim) when present on this strip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<InputSectionState>,
    /// Per-strip FX / Monitor sends (`WSMixerControl` `group=5`), sorted by `aux_index`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sends: Vec<SendState>,
    /// Matrix 12-source input controls (`WSMixerControl` `group=13`, only populated on `tt=6`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matrix_inputs: Vec<MatrixInputState>,
}

impl StripState {
    pub fn basic(
        id: TrackId,
        name: impl Into<String>,
        fader_db: f32,
        mute: bool,
        solo: bool,
        pan: f32,
    ) -> Self {
        Self {
            id,
            name: name.into(),
            fader_db,
            mute,
            solo,
            pan,
            pan_width: None,
            pan_rotate: None,
            mix_buss_mode: None,
            input_fader_db: None,
            color_index: default_strip_color(id.track_type),
            channels: 2,
            input: None,
            sends: Vec::new(),
            matrix_inputs: Vec::new(),
        }
    }
}

/// Runtime probe telemetry exposed on `/api/status` and reliable `Hello` frames.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeSnapshot {
    pub controller_active: bool,
    pub host_api_slots: usize,
    pub topology: Vec<TrackGroupInfo>,
    pub param_changed_calls: u64,
    pub meter_batch_calls: u64,
    pub meter_heartbeat_calls: u64,
    pub display_update_calls: u64,
    pub assignments_changed_calls: u64,
    pub config_window_calls: u64,
    pub last_param_id: String,
    pub log_path: String,
}

/// Thread-safe shared probe state updated from LV1 callbacks and read by the transport layer.
pub struct ProbeState {
    controller_active: AtomicBool,
    host_api_slots: AtomicU64,
    param_changed_calls: AtomicU64,
    meter_batch_calls: AtomicU64,
    meter_heartbeat_calls: AtomicU64,
    display_update_calls: AtomicU64,
    assignments_changed_calls: AtomicU64,
    config_window_calls: AtomicU64,
    last_param_id: AtomicU64,
    topology: RwLock<Vec<TrackGroupInfo>>,
    log_path: RwLock<String>,
}

impl ProbeState {
    pub fn new(log_path: impl Into<String>) -> Self {
        Self {
            controller_active: AtomicBool::new(false),
            host_api_slots: AtomicU64::new(0),
            param_changed_calls: AtomicU64::new(0),
            meter_batch_calls: AtomicU64::new(0),
            meter_heartbeat_calls: AtomicU64::new(0),
            display_update_calls: AtomicU64::new(0),
            assignments_changed_calls: AtomicU64::new(0),
            config_window_calls: AtomicU64::new(0),
            last_param_id: AtomicU64::new(0),
            topology: RwLock::new(Vec::new()),
            log_path: RwLock::new(log_path.into()),
        }
    }

    pub fn set_controller_active(&self, active: bool) {
        self.controller_active.store(active, Ordering::Relaxed);
    }

    pub fn set_host_api_slots(&self, count: usize) {
        self.host_api_slots.store(count as u64, Ordering::Relaxed);
    }

    pub fn set_topology(&self, groups: Vec<TrackGroupInfo>) {
        if let Ok(mut guard) = self.topology.write() {
            *guard = groups;
        }
    }

    pub fn record_param_changed(&self, param_id: Option<u32>) -> u64 {
        let total = self.param_changed_calls.fetch_add(1, Ordering::Relaxed) + 1;
        if let Some(id) = param_id {
            self.last_param_id.store(id as u64, Ordering::Relaxed);
            if id == 0x1b7a {
                self.meter_batch_calls.fetch_add(1, Ordering::Relaxed);
            } else if id == 0x1b93 {
                self.meter_heartbeat_calls.fetch_add(1, Ordering::Relaxed);
            }
        }
        total
    }

    pub fn record_display_update(&self) -> u64 {
        self.display_update_calls.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn record_assignments_changed(&self) -> u64 {
        self.assignments_changed_calls
            .fetch_add(1, Ordering::Relaxed)
            + 1
    }

    pub fn record_config_window(&self) -> u64 {
        self.config_window_calls.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn snapshot(&self) -> ProbeSnapshot {
        let topology = self
            .topology
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let log_path = self
            .log_path
            .read()
            .map(|p| p.clone())
            .unwrap_or_default();
        ProbeSnapshot {
            controller_active: self.controller_active.load(Ordering::Relaxed),
            host_api_slots: self.host_api_slots.load(Ordering::Relaxed) as usize,
            topology,
            param_changed_calls: self.param_changed_calls.load(Ordering::Relaxed),
            meter_batch_calls: self.meter_batch_calls.load(Ordering::Relaxed),
            meter_heartbeat_calls: self.meter_heartbeat_calls.load(Ordering::Relaxed),
            display_update_calls: self.display_update_calls.load(Ordering::Relaxed),
            assignments_changed_calls: self.assignments_changed_calls.load(Ordering::Relaxed),
            config_window_calls: self.config_window_calls.load(Ordering::Relaxed),
            last_param_id: format!("0x{:x}", self.last_param_id.load(Ordering::Relaxed)),
            log_path,
        }
    }
}

// ---------------------------------------------------------------------------
// Reliable Control Protocol (WebTransport Bidirectional Stream / WebSocket Text)
// ---------------------------------------------------------------------------

/// Idempotent mixer operations sent over the reliable control stream.
/// Switches always use explicit target values (never Toggle) so retries are safe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum MixerOp {
    SetFader { track: TrackId, db: f32 },
    SetMute { track: TrackId, muted: bool },
    SetSolo { track: TrackId, solo: bool },
    SetPan { track: TrackId, pan: f32 },
    SetPanWidth { track: TrackId, width: f32 },
    SetPanRotate { track: TrackId, rotate: f32 },
    SetStripName { track: TrackId, name: String },
    SetInputFader { track: TrackId, db: f32 },
    SetInputBank { track: TrackId, bank: u8 },
    SetPreampGain { track: TrackId, leg: u8, db: f32 },
    SetPhantom { track: TrackId, leg: u8, enabled: bool },
    SetPolarity { track: TrackId, leg: u8, inverted: bool },
    SetTrim { track: TrackId, leg: u8, db: f32 },
    SetMuteGroup { group: u8, muted: bool },
    ClearAllSolos,
    SetTalk { active: bool },
    SetTalkPreset { preset: u8 },
    SetMuteAll { muted: bool },
    RecallScene { index: u16 },
    StoreScene,
    SetSendOn { track: TrackId, aux_index: u16, on: bool },
    SetSendLevel { track: TrackId, aux_index: u16, db: f32 },
    SetSendPan { track: TrackId, aux_index: u16, pan: f32 },
    SetInternalRoute { src: TrackId, dst: TrackId, assigned: bool },
    ApplyPatchChanges {
        #[serde(default)]
        unassign: Vec<PatchAssignment>,
        #[serde(default)]
        assign: Vec<PatchAssignment>,
    },
    SetMatrixInputBypass { track: TrackId, slot: u8, bypass: bool },
    SetMatrixInputGain { track: TrackId, slot: u8, db: f32 },
    SetStripColor { track: TrackId, color_index: u8 },
    SetCueOperationMode { mode: u8 },
    SetCueSourceByCategory { category: CueSourceCategory, tap: u8 },
    SetCueAlternateSource { tap: u8 },
    SetCueAlternateTrack { track: Option<TrackId> },
    SetTempo { bpm: f64 },
    SetSyncTempo { enabled: bool },
    SetMixerSetting { key: String, value: i32 },
    IdentifyDevice { mac: String, active: bool },
    NewScene { after_index: Option<u16>, name: String },
    RenameScene { index: u16, name: String },
    SetSceneNotes { index: u16, notes: String },
    DuplicateScene { source_index: u16, target_index: Option<u16> },
    DeleteScene { index: u16 },
    UndoScene,
    SetSceneLock { index: u16, locked: bool },
    SetRecallSafeFilter { track: Option<TrackId>, filter_id: u8, enabled: bool },
    SetRecallSafeTrack { track: TrackId, enabled: bool, use_global: bool },
    SetSceneScopeFilter { scene_index: u16, track: Option<TrackId>, filter_id: u8, enabled: bool },
    SetSceneScopeTrack { scene_index: u16, track: TrackId, enabled: bool, use_global: bool },
    LoadSceneScope { scene_index: u16 },
    SaveSession,
    SetSessionNotes { notes: String },
    TriggerUserKey { index: u8 },
    SetCustomLayerSlot { view: u8, page: u8, slot: u8, track: Option<TrackId> },
    SwapCustomLayerSlots { view: u8, page: u8, slot_a: u8, slot_b: u8 },
    RenameCustomLayer { view: u8, page: u8, name: String },
    ClearCustomLayer { view: u8, page: u8 },
}

impl MixerOp {
    pub fn track(&self) -> Option<TrackId> {
        match self {
            MixerOp::SetFader { track, .. }
            | MixerOp::SetMute { track, .. }
            | MixerOp::SetSolo { track, .. }
            | MixerOp::SetPan { track, .. }
            | MixerOp::SetPanWidth { track, .. }
            | MixerOp::SetPanRotate { track, .. }
            | MixerOp::SetStripName { track, .. }
            | MixerOp::SetStripColor { track, .. }
            | MixerOp::SetInputFader { track, .. }
            | MixerOp::SetInputBank { track, .. }
            | MixerOp::SetPreampGain { track, .. }
            | MixerOp::SetPhantom { track, .. }
            | MixerOp::SetPolarity { track, .. }
            | MixerOp::SetTrim { track, .. }
            | MixerOp::SetSendOn { track, .. }
            | MixerOp::SetSendLevel { track, .. }
            | MixerOp::SetSendPan { track, .. }
            | MixerOp::SetMatrixInputBypass { track, .. }
            | MixerOp::SetMatrixInputGain { track, .. } => Some(*track),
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
            | MixerOp::ClearCustomLayer { .. } => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Partial WMSD v6 Generic Control Protocol & Server-Side Write Guard
// ---------------------------------------------------------------------------

/// Maximum number of items accepted in a single `WmsdBatchGet` or `WmsdBatchGetProps` request.
pub const MAX_WMSD_BATCH: usize = 256;

fn default_neg_one() -> i32 {
    -1
}

/// Generic pure-WMSD v6 `WSMixerControl` address tuple.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct WmsdAddr {
    pub tt: u8,
    pub track: u16,
    pub group: i32,
    #[serde(default = "default_neg_one")]
    pub sec_type: i32,
    #[serde(default = "default_neg_one")]
    pub sec_idx: i32,
    #[serde(default = "default_neg_one")]
    pub cid: i32,
}

/// One control read query inside `ClientReliableMsg::WmsdBatchGet`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WmsdQueryItem {
    #[serde(flatten)]
    pub addr: WmsdAddr,
    #[serde(default)]
    pub mode: i32,
}

/// One control value + formatted display string returned by `WmsdBatchResult`, `WmsdSetResult`,
/// or live `WmsdChanged` push events.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WmsdValueEntry {
    #[serde(flatten)]
    pub addr: WmsdAddr,
    pub mode: i32,
    pub ok: bool,
    pub value: f64,
    #[serde(default)]
    pub text: String,
}

/// One control property record (`CTL_PROPS_SIZE = 0x2fd`) returned by `WmsdPropsResult`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WmsdPropsEntry {
    #[serde(flatten)]
    pub addr: WmsdAddr,
    pub ok: bool,
    #[serde(default)]
    pub name: String,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub flags: u32,
    pub num_steps: i32,
}

/// One discrete option (step value + LV1-translated display label) for a discrete plugin parameter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginParamOption {
    pub value: f64,
    pub label: String,
}

/// One enumerated plugin parameter (`group=4, sec_type=slot, sec_idx=param_idx, cid=11`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginParamEntry {
    pub param_idx: u16,
    pub name: String,
    pub value: f64,
    pub display: String,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub flags: u32,
    pub num_steps: i32,
    /// Authoritative discrete options queried read-only from LV1 (`TranslateController`),
    /// excluding `"Unused"` / empty / trailing clamped duplicates. Empty for continuous params.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<PluginParamOption>,
}

/// Live `cALGORITHM` state snapshot for one plugin rack slot: disabled params,
/// `SubSequence` indices, normalized states, and raw `AlgBitmap` `current_image_idx`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PluginAlgStateSnapshot {
    pub supported: bool,
    pub disabled_params: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub param_sub_seq: BTreeMap<String, i16>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub param_alg_states: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub param_image_idx: BTreeMap<String, i32>,
}

/// One native Waves `WCGraphData` curve read directly from `sCONTROL_PARAM::GetGraphDataObject`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PluginNativeCurve {
    pub param_name: String,
    /// Waves `WCGraphDataBase::GetDrawClassType()`: 0 = LineStrip/Generic, 1 = GradientPipeShort, 2 = GradientPipeFloat.
    pub draw_class_type: u32,
    /// Primary curve points (or top border for GradientPipe) in native Waves coordinates.
    pub top: Vec<[f32; 2]>,
    /// Bottom border points for GradientPipe (empty for single-line curves).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bottom: Vec<[f32; 2]>,
}

/// Snapshot of all native `WCGraphData` curves currently stored inside a plugin's `cALGORITHM`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PluginNativeGraphData {
    pub supported: bool,
    pub sample_rate: u32,
    pub curves: Vec<PluginNativeCurve>,
}

/// Result of enumerating all active parameters in a plugin rack slot.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WmsdPluginParamsSnapshot {
    pub plugin_name: String,
    pub subcomp: String,
    pub params: Vec<PluginParamEntry>,
    pub disabled_params: Vec<String>,
    pub param_sub_seq: BTreeMap<String, i16>,
    /// Live normalized (`0.0..=1.0`) `cALGORITHM::GetParamState` values keyed by `ParamXML` name,
    /// exposing non-automatable / `DisplayOnly` params (e.g. `PARAM_FILTER_MODE_DISPLAY`).
    pub param_alg_states: BTreeMap<String, f64>,
    /// Live raw `sCONTROL_PARAM + 1344` (`current_image_idx >= 0`) values keyed by `ParamXML` name.
    pub param_image_idx: BTreeMap<String, i32>,
}

/// One native plugin preset entry reported by LV1 (`Factory` or `User` section).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginPresetItem {
    /// Section accepted by LV1 (`"Factory"` or `"User"`).
    pub section: String,
    /// 0-based index within `section`.
    pub index: u32,
    /// Native preset name.
    pub name: String,
}

/// Native plugin preset & Setup A/B state for one rack slot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginPresetState {
    /// Whether native preset/setup queries are supported for this slot's plugin instance.
    pub supported: bool,
    /// Active setup (`"A"` or `"B"`), empty when unavailable.
    #[serde(default)]
    pub active_setup: String,
    /// Current preset name reported by LV1 (empty when unavailable).
    #[serde(default)]
    pub current_preset: String,
    /// Native factory + user presets enumerated from LV1.
    #[serde(default)]
    pub presets: Vec<PluginPresetItem>,
}

/// Native plugin preset / Setup A-B action executed on LV1's callback thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum PluginPresetAction {
    LoadPreset {
        section: String,
        index: u32,
        name: String,
    },
    SetSetup {
        setup: String,
    },
    CopySetup,
}

/// One installable plugin entry available for a track/slot reported by LV1's `MixerChainerCore`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AvailablePluginItem {
    /// Index in LV1's `CPluginInfo*` catalog vector (stable within the running LV1 session).
    pub index: u32,
    /// Native plugin display name (e.g. `"EMO-Q4 Stereo"`, `"F6-RTA Stereo"`).
    pub name: String,
    /// Primary Waves plugin category (e.g. `"EQ"`, `"Dynamics"`, `"Reverb"`).
    pub category: String,
}

/// One vector primitive extracted from a Waves `GraphicStream` frame (`DrawVertices`).
#[derive(Debug, Clone, PartialEq)]
pub struct PluginGraphPrimitive {
    /// `true` for filled polygon (`'poly'`), `false` for polyline / line strip.
    pub is_fill: bool,
    /// Stroke width in native plugin pixels.
    pub stroke_width: f32,
    /// RGBA color bytes (`[r, g, b, a]`).
    pub rgba: [u8; 4],
    /// Vertices in native frame-local pixel coordinates `(x, y)` relative to `frame_x, frame_y`.
    pub points: Vec<(f32, f32)>,
}

/// One real-time plugin `GraphicStream` frame (RTA spectrum, dynamic EQ curve, waveform, GR graph).
#[derive(Debug, Clone, PartialEq)]
pub struct PluginGraphFrame {
    pub track: TrackId,
    pub slot: u8,
    pub frame_x: i16,
    pub frame_y: i16,
    pub frame_w: u16,
    pub frame_h: u16,
    pub primitives: Vec<PluginGraphPrimitive>,
}

/// Per-client live `WmsdChanged` subscription filter.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WmsdSubscription {
    /// Track filter; empty means all tracks.
    #[serde(default)]
    pub tracks: Vec<TrackId>,
    /// WMSD groups to receive live updates for.
    #[serde(default)]
    pub groups: Vec<i32>,
}

impl WmsdSubscription {
    pub fn matches(&self, addr: &WmsdAddr) -> bool {
        if self.groups.is_empty() || !self.groups.contains(&addr.group) {
            return false;
        }
        self.tracks.is_empty()
            || self
                .tracks
                .iter()
                .any(|t| t.track_type == addr.tt && t.index == addr.track)
    }
}

/// Filter a batch of live `WmsdValueEntry` events against a client's active subscriptions.
pub fn filter_wmsd_events(
    subs: &[WmsdSubscription],
    events: &[WmsdValueEntry],
) -> Vec<WmsdValueEntry> {
    if subs.is_empty() || events.is_empty() {
        return Vec::new();
    }
    events
        .iter()
        .filter(|e| subs.iter().any(|s| s.matches(&e.addr)))
        .cloned()
        .collect()
}

/// HARD SERVER-SIDE WRITE GUARD for generic `WmsdSet` requests.
///
/// Enforces strict web-client independence from LV1 desktop views/layouts:
/// - ALWAYS rejects `group == 0 && cid == 21` (Mix Buss Trim/Fader — web-local only).
/// - ALWAYS rejects layout/window groups: `group == 6` (Mixer), `group == 9` (Display),
///   `group == 19` (FloatWnd), plus read-only/unknown groups (10 latency, 18 color, etc.).
/// - Inside `group == 4` (Plugins), ONLY allows real audio DSP controls (`cid=3` Bypass,
///   `cid=4` Disable, `cid=11` plugin parameter with `sec_idx >= 0`) on slots `0..8`,
///   rejecting UI selection (`cid=9`) and plugin window open/close (`cid=10`).
pub fn is_wmsd_write_allowed(addr: &WmsdAddr) -> bool {
    match addr.group {
        // Group 0: Input (NEVER allow cid=21 Mix Buss Trim/Fader UI toggle)
        0 => addr.cid != 21,
        // Built-in DSP & mixing groups
        1 | 2 | 3 | 7 | 8 | 11 | 12 | 14 | 15 | 21 => true,
        // Group 4: Plugins / Rack (audio controls only, no window/selection writes)
        4 => {
            (0..8).contains(&addr.sec_type)
                && match addr.cid {
                    3 | 4 => addr.sec_idx == -1,
                    11 => addr.sec_idx >= 0,
                    _ => false,
                }
        }
        // Group 5: Aux Sends
        5 => addr.sec_type >= 0,
        // Group 13: Matrix 12-input mixer
        13 => addr.sec_type == -1 || (0..12).contains(&addr.sec_type),
        // Group 17: Pre/Post FX toggle on Group buses (cid=2)
        17 => addr.sec_type == -1 && addr.sec_idx == -1 && addr.cid == 2,
        // Explicitly reject layout/window groups (6, 9, 19) and all unknown/read-only groups
        _ => false,
    }
}

/// Abstract backend implemented by the eMotion LV1 DLL or the local simulator.
pub trait MixerBackend: Send + Sync + 'static {
    /// Apply an idempotent mixer operation and return resulting state patches to broadcast.
    fn apply_op(&self, op: &MixerOp) -> Result<Vec<StatePatch>, String>;

    /// Update the union of tracks currently subscribed to real-time meters across all clients.
    fn set_meter_subscriptions(&self, tracks: &[TrackId]);

    /// Trigger a full re-read from the underlying desk when requested by a client.
    fn request_resync(&self) {}

    /// Batch-read up to `MAX_WMSD_BATCH` generic WMSD control values/texts.
    fn wmsd_batch_get(&self, _items: &[WmsdQueryItem]) -> Result<Vec<WmsdValueEntry>, String> {
        Err("WMSD batch get not supported by backend".into())
    }

    /// Batch-read up to `MAX_WMSD_BATCH` generic WMSD control property records (`0x2fd`).
    fn wmsd_batch_get_props(&self, _addrs: &[WmsdAddr]) -> Result<Vec<WmsdPropsEntry>, String> {
        Err("WMSD batch get props not supported by backend".into())
    }

    /// Enumerate all active automated parameters (`sec_idx = 0..256`, stop after 4 misses)
    /// for one plugin rack slot (`group=4, sec_type=slot, cid=11`), plus slot name & subcomp.
    fn wmsd_enum_plugin_params(
        &self,
        _track: TrackId,
        _slot: u8,
    ) -> Result<WmsdPluginParamsSnapshot, String> {
        Err("WMSD plugin param enumeration not supported by backend".into())
    }

    /// Query native LV1 plugin presets (Factory + User), current preset name, and Setup A/B state.
    fn wmsd_get_plugin_presets(
        &self,
        _track: TrackId,
        _slot: u8,
    ) -> Result<PluginPresetState, String> {
        Ok(PluginPresetState::default())
    }

    /// Query currently disabled `ParamXML` parameter names, active `CRotationKnob`
    /// `SubSequence` indices (`sCONTROL_PARAM::GetGraph`), and live normalized `cALGORITHM`
    /// parameter states (`GetParamState / 1000.0`) from a live Waves plugin.
    fn wmsd_get_plugin_disabled_params(
        &self,
        _track: TrackId,
        _slot: u8,
    ) -> Result<PluginAlgStateSnapshot, String> {
        Ok(PluginAlgStateSnapshot::default())
    }

    /// Write a non-automatable `cALGORITHM` parameter by `ParamXML` name (via `UpdateParamRealWorld`)
    /// and return the refreshed `PluginAlgStateSnapshot`.
    fn wmsd_set_plugin_alg_param(
        &self,
        _track: TrackId,
        _slot: u8,
        _param_name: &str,
        _real_world: f64,
    ) -> Result<PluginAlgStateSnapshot, String> {
        Err("Plugin cALGORITHM parameter write not supported by backend".into())
    }

    /// Read native `WCGraphData` point arrays directly from `cALGORITHM` memory for verification/RTA.
    fn wmsd_get_plugin_graph_data(
        &self,
        _track: TrackId,
        _slot: u8,
    ) -> Result<PluginNativeGraphData, String> {
        Ok(PluginNativeGraphData::default())
    }

    /// Execute a native LV1 plugin preset load, Setup A/B switch, or CopySetup action.
    fn wmsd_plugin_preset_action(
        &self,
        _track: TrackId,
        _slot: u8,
        _action: PluginPresetAction,
    ) -> Result<PluginPresetState, String> {
        Err("Native plugin preset/setup actions not supported by backend".into())
    }

    /// List all compatible Waves plugins installable into `(track, slot)`.
    fn wmsd_list_available_plugins(
        &self,
        _track: TrackId,
        _slot: u8,
    ) -> Result<Vec<AvailablePluginItem>, String> {
        Ok(Vec::new())
    }

    /// Load a plugin from LV1's native catalog into rack `(track, slot)`.
    fn wmsd_load_plugin(
        &self,
        _track: TrackId,
        _slot: u8,
        _plugin_index: u32,
        _plugin_name: &str,
    ) -> Result<(), String> {
        Err("Plugin rack loading not supported by backend".into())
    }

    /// Remove the currently loaded plugin from rack `(track, slot)`.
    fn wmsd_remove_plugin(&self, _track: TrackId, _slot: u8) -> Result<(), String> {
        Err("Plugin rack removal not supported by backend".into())
    }

    /// Poll one real-time `GraphicStream` vector frame (RTA / dynamic curves / waveforms)
    /// for an actively viewed plugin slot. Returns `None` if unavailable or empty.
    fn read_plugin_graph(&self, _track: TrackId, _slot: u8) -> Option<PluginGraphFrame> {
        None
    }

    /// Write one WMSD control value or text (guarded by [`is_wmsd_write_allowed`])
    /// and read back the resulting value + formatted display text.
    fn wmsd_set(
        &self,
        _addr: &WmsdAddr,
        _mode: i32,
        _value: Option<f64>,
        _text: Option<&str>,
    ) -> Result<WmsdValueEntry, String> {
        Err("WMSD set not supported by backend".into())
    }

    /// Update the union of WMSD live subscriptions across all connected clients.
    fn set_wmsd_subscriptions(&self, _subs: &[WmsdSubscription]) {}

    /// Attach a callback invoked when the desk emits live WMSD control updates.
    fn set_wmsd_change_sink(&self, _sink: Arc<dyn Fn(Vec<WmsdValueEntry>) + Send + Sync>) {}

    /// Deliver a user's button choice (`IDOK=1`, `IDCANCEL=2`, `IDYES=6`, `IDNO=7`) to an
    /// active intercepted plugin modal dialog. Must never block on the LV1 driver queue.
    fn reply_dialog(&self, _dialog_id: u64, _result: i32) -> bool {
        false
    }
}

/// Client -> Server reliable JSON message.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientReliableMsg {
    /// Request initial sync or catch-up from `last_rev`.
    Sync { last_rev: Option<u64> },
    /// Execute an idempotent mixer control command.
    Command { cmd_id: u64, op: MixerOp },
    /// Subscribe to unreliable v1 meter frames (Output L/R) for a set of visible tracks.
    SubscribeMeters { tracks: Vec<TrackId> },
    /// Subscribe to unreliable v2 extended meter frames (Output L/R + Input L/R + GR) for visible tracks.
    SubscribeExtMeters { tracks: Vec<TrackId> },
    /// Application-level RTT probe.
    Ping { ts_ms: u64 },
    /// Generic WMSD batch value/text read (capped at `MAX_WMSD_BATCH = 256`).
    WmsdBatchGet {
        req_id: u32,
        items: Vec<WmsdQueryItem>,
    },
    /// Generic WMSD batch `0x2fd` property read (capped at `MAX_WMSD_BATCH = 256`).
    WmsdBatchGetProps {
        req_id: u32,
        addrs: Vec<WmsdAddr>,
    },
    /// Enumerate all automated parameters for one plugin rack slot.
    WmsdEnumPluginParams {
        req_id: u32,
        track: TrackId,
        slot: u8,
    },
    /// Query native plugin presets (Factory/User), current preset name, and active Setup A/B.
    WmsdGetPluginPresets {
        req_id: u32,
        track: TrackId,
        slot: u8,
    },
    /// Query currently disabled `ParamXML` parameter names for one plugin rack slot.
    WmsdGetPluginDisabledParams {
        req_id: u32,
        track: TrackId,
        slot: u8,
    },
    /// Write a non-automatable `cALGORITHM` parameter by `ParamXML` name (e.g. `PARAM_SELECTED_BAND`).
    WmsdSetPluginAlgParam {
        req_id: u32,
        track: TrackId,
        slot: u8,
        param_name: String,
        real_world: f64,
    },
    /// Read native `WCGraphData` point arrays directly from `cALGORITHM` for one plugin rack slot.
    WmsdGetPluginGraphData {
        req_id: u32,
        track: TrackId,
        slot: u8,
    },
    /// Execute a native plugin preset load, Setup A/B switch, or CopySetup command.
    WmsdPluginPresetAction {
        req_id: u32,
        track: TrackId,
        slot: u8,
        #[serde(flatten)]
        action: PluginPresetAction,
    },
    /// Generic WMSD write (strictly filtered by [`is_wmsd_write_allowed`]).
    WmsdSet {
        req_id: u32,
        addr: WmsdAddr,
        #[serde(default)]
        mode: i32,
        #[serde(default)]
        value: Option<f64>,
        #[serde(default)]
        text: Option<String>,
    },
    /// Replace per-client live `WmsdChanged` subscription filters.
    WmsdSubscribe { subs: Vec<WmsdSubscription> },
    /// Query all compatible Waves plugins installable into rack `(track, slot)`.
    WmsdListAvailablePlugins {
        req_id: u32,
        track: TrackId,
        slot: u8,
    },
    /// Load a Waves plugin into rack `(track, slot)`.
    WmsdLoadPlugin {
        req_id: u32,
        track: TrackId,
        slot: u8,
        plugin_index: u32,
        plugin_name: String,
    },
    /// Remove the loaded Waves plugin from rack `(track, slot)`.
    WmsdRemovePlugin {
        req_id: u32,
        track: TrackId,
        slot: u8,
    },
    /// Subscribe (or unsubscribe when `track`/`slot` is `None`) to real-time `0x04`
    /// `GraphicStream` frames for the currently open plugin panel.
    SubscribePluginGraph {
        #[serde(default)]
        track: Option<TrackId>,
        #[serde(default)]
        slot: Option<u8>,
    },
    /// User's response to an intercepted host plugin confirmation dialog (`ServerReliableMsg::DialogPrompt`).
    DialogReply {
        dialog_id: u64,
        /// Standard Win32 MessageBox return value (`IDOK=1`, `IDCANCEL=2`, `IDYES=6`, `IDNO=7`).
        result: i32,
    },
}

/// Incremental state mutation broadcast with a monotonic revision number.
/// Unique plugin currently loaded in the active LV1 session (used for fast asset preloading).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SessionPluginInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub subcomp: String,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StatePatch {
    StripUpdated { strip: StripState },
    MuteGroupUpdated { group: u8, muted: bool },
    GlobalUpdated { global: GlobalControlsState },
    ScenesUpdated { scenes: ScenesState },
    CustomLayoutsUpdated { custom_layouts: CustomLayoutsState },
    SpillGroupsUpdated { spill_groups: Vec<SpillGroup> },
    AuxBusesUpdated { aux_buses: Vec<AuxBusInfo> },
    RoutesUpdated { routes: Vec<InternalRoute> },
    PatchUpdated { patch: PatchSnapshot },
    Lv1ReadyUpdated { ready: bool },
    SessionPluginsUpdated { session_plugins: Vec<SessionPluginInfo> },
    ShowFiltersUpdated { show_filters: ShowFiltersState },
    SessionInfoUpdated { session_info: SessionInfoState },
    SystemHealthUpdated { system_health: SystemHealthState },
    MixerSettingsUpdated { mixer_settings: MixerSettingsState },
    UserKeysUpdated { user_keys: UserKeysState },
}

/// Server -> Client reliable JSON message.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerReliableMsg {
    Hello {
        protocol_version: u32,
        transport: String,
        rev: u64,
        probe: ProbeSnapshot,
    },
    Snapshot {
        rev: u64,
        #[serde(default = "default_true")]
        lv1_ready: bool,
        strips: Vec<StripState>,
        #[serde(default)]
        mute_groups: [bool; MUTE_GROUP_COUNT],
        #[serde(default)]
        global: GlobalControlsState,
        #[serde(default)]
        scenes: ScenesState,
        #[serde(default)]
        custom_layouts: CustomLayoutsState,
        #[serde(default)]
        spill_groups: Vec<SpillGroup>,
        #[serde(default)]
        aux_buses: Vec<AuxBusInfo>,
        #[serde(default)]
        routes: Vec<InternalRoute>,
        #[serde(default)]
        patch: PatchSnapshot,
        #[serde(default)]
        session_plugins: Vec<SessionPluginInfo>,
        #[serde(default)]
        show_filters: ShowFiltersState,
        #[serde(default)]
        session_info: SessionInfoState,
        #[serde(default)]
        system_health: SystemHealthState,
        #[serde(default)]
        mixer_settings: MixerSettingsState,
        #[serde(default)]
        user_keys: UserKeysState,
    },
    Delta {
        rev: u64,
        patch: StatePatch,
    },
    Ack {
        cmd_id: u64,
        ok: bool,
        rev: u64,
        error: Option<String>,
    },
    Pong {
        ts_ms: u64,
        server_rev: u64,
    },
    WmsdBatchResult {
        req_id: u32,
        entries: Vec<WmsdValueEntry>,
    },
    WmsdPropsResult {
        req_id: u32,
        entries: Vec<WmsdPropsEntry>,
    },
    WmsdPluginParams {
        req_id: u32,
        track: TrackId,
        slot: u8,
        plugin_name: String,
        subcomp: String,
        params: Vec<PluginParamEntry>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        disabled_params: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        param_sub_seq: BTreeMap<String, i16>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        param_alg_states: BTreeMap<String, f64>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        param_image_idx: BTreeMap<String, i32>,
    },
    WmsdPluginDisabledParams {
        req_id: u32,
        track: TrackId,
        slot: u8,
        supported: bool,
        disabled_params: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        param_sub_seq: BTreeMap<String, i16>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        param_alg_states: BTreeMap<String, f64>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        param_image_idx: BTreeMap<String, i32>,
    },
    WmsdPluginGraphData {
        req_id: u32,
        track: TrackId,
        slot: u8,
        supported: bool,
        sample_rate: u32,
        curves: Vec<PluginNativeCurve>,
    },
    WmsdPluginPresets {
        req_id: u32,
        track: TrackId,
        slot: u8,
        state: PluginPresetState,
    },
    WmsdPluginPresetActionResult {
        req_id: u32,
        track: TrackId,
        slot: u8,
        ok: bool,
        error: Option<String>,
        state: Option<PluginPresetState>,
    },
    WmsdSetResult {
        req_id: u32,
        ok: bool,
        error: Option<String>,
        entry: Option<WmsdValueEntry>,
    },
    WmsdChanged {
        events: Vec<WmsdValueEntry>,
    },
    WmsdAvailablePlugins {
        req_id: u32,
        track: TrackId,
        slot: u8,
        plugins: Vec<AvailablePluginItem>,
    },
    WmsdRackOpResult {
        req_id: u32,
        track: TrackId,
        slot: u8,
        ok: bool,
        error: Option<String>,
    },
    /// Intercepted plugin confirmation alert (e.g. Feedback Hunter / TRACT Measure loud-noise warning).
    DialogPrompt {
        dialog_id: u64,
        caption: String,
        text: String,
        /// Win32 MessageBox button style (`uType & 0x0F`: `0`=OK, `1`=OKCancel, `3`=YesNoCancel, `4`=YesNo).
        style: u32,
    },
    /// Dismiss a previously broadcast `DialogPrompt` once resolved or timed out.
    DialogDismiss {
        dialog_id: u64,
    },
}

// ---------------------------------------------------------------------------
// Unreliable Real-Time Datagram Protocol (WebTransport Datagram / WS Binary)
// ---------------------------------------------------------------------------

pub const DGRAM_TAG_METERS: u8 = 0x01;
pub const DGRAM_TAG_TILE_FRAME: u8 = 0x02;
pub const DGRAM_TAG_METERS_V2: u8 = 0x03;
pub const DGRAM_TAG_PLUGIN_GRAPH: u8 = 0x04;
pub const METER_ENTRY_BYTES: usize = 8;
pub const METER_V2_ENTRY_BYTES: usize = 22;

/// One stereo/mono meter sample carried inside a v1 (`0x01`) unreliable meter datagram.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeterSample {
    pub track: TrackId,
    /// Peak level in dBFS (e.g. -144.0 .. +12.0).
    pub db_l: f32,
    pub db_r: f32,
    pub clip_l: bool,
    pub clip_r: bool,
}

/// Extended per-track meter sample carried inside a v2 (`0x03`) unreliable meter datagram,
/// populated from LV1's `0x1b7a` shared meter table (`METER_EXT_MASK`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeterExtSample {
    pub track: TrackId,
    /// Output peak L/R in dBFS (slots 16 & 17).
    pub db_l: f32,
    pub db_r: f32,
    pub clip_l: bool,
    pub clip_r: bool,
    /// Input peak L/R in dBFS (slots 0 & 1).
    pub in_l: f32,
    pub in_r: f32,
    pub in_clip_l: bool,
    pub in_clip_r: bool,
    /// Gain reduction in dB (`0.0` = no reduction, negative = attenuation):
    /// slot 33 Gate GR, 35 Comp GR, 36 Limiter GR, 37 Combined GR, 39 AutoMix (Dugan) GR.
    pub gate_gr: f32,
    pub comp_gr: f32,
    pub lim_gr: f32,
    pub comb_gr: f32,
    pub automix_gr: f32,
}

impl MeterExtSample {
    pub fn to_basic(self) -> MeterSample {
        MeterSample {
            track: self.track,
            db_l: self.db_l,
            db_r: self.db_r,
            clip_l: self.clip_l,
            clip_r: self.clip_r,
        }
    }

    pub fn from_basic(s: MeterSample) -> Self {
        Self {
            track: s.track,
            db_l: s.db_l,
            db_r: s.db_r,
            clip_l: s.clip_l,
            clip_r: s.clip_r,
            in_l: -144.0,
            in_r: -144.0,
            in_clip_l: false,
            in_clip_r: false,
            gate_gr: 0.0,
            comp_gr: 0.0,
            lim_gr: 0.0,
            comb_gr: 0.0,
            automix_gr: 0.0,
        }
    }
}

/// Encode a self-contained v1 unreliable meter datagram:
/// `[tag=0x01: u8][seq: u32 LE][count: u16 LE]` followed by `count` entries of 8 bytes:
/// `[track_type: u8][track_idx: u16 LE][db_l_x10: i16 LE][db_r_x10: i16 LE][flags: u8]`.
pub fn encode_meter_datagram(seq: u32, samples: &[MeterSample]) -> Vec<u8> {
    let count = samples.len().min(u16::MAX as usize);
    let mut buf = Vec::with_capacity(7 + count * METER_ENTRY_BYTES);
    buf.push(DGRAM_TAG_METERS);
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(&(count as u16).to_le_bytes());
    for s in &samples[..count] {
        buf.push(s.track.track_type);
        buf.extend_from_slice(&s.track.index.to_le_bytes());
        let l = (s.db_l.clamp(-144.0, 24.0) * 10.0).round() as i16;
        let r = (s.db_r.clamp(-144.0, 24.0) * 10.0).round() as i16;
        buf.extend_from_slice(&l.to_le_bytes());
        buf.extend_from_slice(&r.to_le_bytes());
        let flags = (u8::from(s.clip_l)) | (u8::from(s.clip_r) << 1);
        buf.push(flags);
    }
    buf
}

/// Decode a v1 meter datagram encoded by [`encode_meter_datagram`].
pub fn decode_meter_datagram(buf: &[u8]) -> Option<(u32, Vec<MeterSample>)> {
    if buf.len() < 7 || buf[0] != DGRAM_TAG_METERS {
        return None;
    }
    let seq = u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]);
    let count = u16::from_le_bytes([buf[5], buf[6]]) as usize;
    if buf.len() < 7 + count * METER_ENTRY_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    let mut off = 7;
    for _ in 0..count {
        let track_type = buf[off];
        let index = u16::from_le_bytes([buf[off + 1], buf[off + 2]]);
        let db_l = i16::from_le_bytes([buf[off + 3], buf[off + 4]]) as f32 / 10.0;
        let db_r = i16::from_le_bytes([buf[off + 5], buf[off + 6]]) as f32 / 10.0;
        let flags = buf[off + 7];
        out.push(MeterSample {
            track: TrackId { track_type, index },
            db_l,
            db_r,
            clip_l: (flags & 1) != 0,
            clip_r: (flags & 2) != 0,
        });
        off += METER_ENTRY_BYTES;
    }
    Some((seq, out))
}

fn enc_db_x10(v: f32, lo: f32, hi: f32) -> [u8; 2] {
    let clamped = if v.is_finite() { v.clamp(lo, hi) } else { lo };
    ((clamped * 10.0).round() as i16).to_le_bytes()
}

/// Encode a self-contained v2 extended unreliable meter datagram:
/// `[tag=0x03: u8][seq: u32 LE][count: u16 LE]` followed by `count` entries of 22 bytes:
/// `[track_type: u8][track_idx: u16 LE][db_l_x10: i16][db_r_x10: i16][in_l_x10: i16][in_r_x10: i16]`
/// `[gate_gr_x10: i16][comp_gr_x10: i16][lim_gr_x10: i16][comb_gr_x10: i16][automix_gr_x10: i16][flags: u8]`.
/// `flags`: bit0=`clip_l`, bit1=`clip_r`, bit2=`in_clip_l`, bit3=`in_clip_r`.
pub fn encode_meter_datagram_v2(seq: u32, samples: &[MeterExtSample]) -> Vec<u8> {
    let count = samples.len().min(u16::MAX as usize);
    let mut buf = Vec::with_capacity(7 + count * METER_V2_ENTRY_BYTES);
    buf.push(DGRAM_TAG_METERS_V2);
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(&(count as u16).to_le_bytes());
    for s in &samples[..count] {
        buf.push(s.track.track_type);
        buf.extend_from_slice(&s.track.index.to_le_bytes());
        buf.extend_from_slice(&enc_db_x10(s.db_l, -144.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.db_r, -144.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.in_l, -144.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.in_r, -144.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.gate_gr, -60.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.comp_gr, -60.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.lim_gr, -60.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.comb_gr, -60.0, 24.0));
        buf.extend_from_slice(&enc_db_x10(s.automix_gr, -60.0, 24.0));
        let flags = (u8::from(s.clip_l))
            | (u8::from(s.clip_r) << 1)
            | (u8::from(s.in_clip_l) << 2)
            | (u8::from(s.in_clip_r) << 3);
        buf.push(flags);
    }
    buf
}

/// Decode a v2 extended meter datagram encoded by [`encode_meter_datagram_v2`].
pub fn decode_meter_datagram_v2(buf: &[u8]) -> Option<(u32, Vec<MeterExtSample>)> {
    if buf.len() < 7 || buf[0] != DGRAM_TAG_METERS_V2 {
        return None;
    }
    let seq = u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]);
    let count = u16::from_le_bytes([buf[5], buf[6]]) as usize;
    if buf.len() < 7 + count * METER_V2_ENTRY_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    let mut off = 7;
    for _ in 0..count {
        let track_type = buf[off];
        let index = u16::from_le_bytes([buf[off + 1], buf[off + 2]]);
        let db_l = i16::from_le_bytes([buf[off + 3], buf[off + 4]]) as f32 / 10.0;
        let db_r = i16::from_le_bytes([buf[off + 5], buf[off + 6]]) as f32 / 10.0;
        let in_l = i16::from_le_bytes([buf[off + 7], buf[off + 8]]) as f32 / 10.0;
        let in_r = i16::from_le_bytes([buf[off + 9], buf[off + 10]]) as f32 / 10.0;
        let gate_gr = i16::from_le_bytes([buf[off + 11], buf[off + 12]]) as f32 / 10.0;
        let comp_gr = i16::from_le_bytes([buf[off + 13], buf[off + 14]]) as f32 / 10.0;
        let lim_gr = i16::from_le_bytes([buf[off + 15], buf[off + 16]]) as f32 / 10.0;
        let comb_gr = i16::from_le_bytes([buf[off + 17], buf[off + 18]]) as f32 / 10.0;
        let automix_gr = i16::from_le_bytes([buf[off + 19], buf[off + 20]]) as f32 / 10.0;
        let flags = buf[off + 21];
        out.push(MeterExtSample {
            track: TrackId { track_type, index },
            db_l,
            db_r,
            clip_l: (flags & 1) != 0,
            clip_r: (flags & 2) != 0,
            in_clip_l: (flags & 4) != 0,
            in_clip_r: (flags & 8) != 0,
            in_l,
            in_r,
            gate_gr,
            comp_gr,
            lim_gr,
            comb_gr,
            automix_gr,
        });
        off += METER_V2_ENTRY_BYTES;
    }
    Some((seq, out))
}

/// Maximum payload budget for a single `0x04` real-time plugin graph QUIC datagram.
pub const MAX_PLUGIN_GRAPH_DGRAM_BYTES: usize = 1120;

/// Encode a `PluginGraphFrame` into a compact binary datagram (`DGRAM_TAG_PLUGIN_GRAPH = 0x04`).
///
/// Header (18 bytes):
/// `[tag=0x04][seq:u32 LE][tt:u8][track:u16 LE][slot:u8][fx:i16 LE][fy:i16 LE][fw:u16 LE][fh:u16 LE][prim_count:u8]`
/// Each primitive:
/// `[flags:u8][r,g,b,a:4B][stroke_q4:u8][pt_count:u16 LE] + pt_count * [x_q16:u16 LE, y_q16:u16 LE]`
/// Coordinates are normalized to `[0..65535]` relative to `frame_w × frame_h`.
/// Automatically thins vertex lists if needed so the datagram stays within `MAX_PLUGIN_GRAPH_DGRAM_BYTES`.
pub fn encode_plugin_graph_datagram(seq: u32, frame: &PluginGraphFrame) -> Vec<u8> {
    let fw = frame.frame_w.max(1) as f32;
    let fh = frame.frame_h.max(1) as f32;
    let mut buf = Vec::with_capacity(512);
    buf.push(DGRAM_TAG_PLUGIN_GRAPH);
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.push(frame.track.track_type);
    buf.extend_from_slice(&frame.track.index.to_le_bytes());
    buf.push(frame.slot);
    buf.extend_from_slice(&frame.frame_x.to_le_bytes());
    buf.extend_from_slice(&frame.frame_y.to_le_bytes());
    buf.extend_from_slice(&frame.frame_w.to_le_bytes());
    buf.extend_from_slice(&frame.frame_h.to_le_bytes());
    buf.push(0u8); // placeholder for prim_count

    let mut written_prims: u8 = 0;
    for prim in frame.primitives.iter().take(32) {
        if prim.points.len() < 2 {
            continue;
        }
        // Leave 8 bytes for primitive header + at least 8 bytes for 2 vertices.
        let avail = MAX_PLUGIN_GRAPH_DGRAM_BYTES.saturating_sub(buf.len());
        if avail < 16 {
            break;
        }
        let max_pts = ((avail - 8) / 4).min(160);
        let src_len = prim.points.len();
        let stride = if src_len > max_pts {
            (src_len + max_pts - 1) / max_pts
        } else {
            1
        };
        let mut pts: Vec<(f32, f32)> = Vec::with_capacity(src_len.min(max_pts));
        let mut idx = 0usize;
        while idx < src_len && pts.len() < max_pts {
            pts.push(prim.points[idx]);
            idx += stride;
        }
        if let Some(&last) = prim.points.last() {
            if pts.last() != Some(&last) && pts.len() < max_pts {
                pts.push(last);
            } else if !pts.is_empty() && pts.last() != Some(&last) {
                let last_idx = pts.len() - 1;
                pts[last_idx] = last;
            }
        }
        if pts.len() < 2 {
            continue;
        }
        let flags: u8 = if prim.is_fill { 1 } else { 0 };
        let stroke_q4 = (prim.stroke_width * 4.0).round().clamp(1.0, 255.0) as u8;
        buf.push(flags);
        buf.extend_from_slice(&prim.rgba);
        buf.push(stroke_q4);
        buf.extend_from_slice(&(pts.len() as u16).to_le_bytes());
        for (px, py) in pts {
            let nx = ((px / fw).clamp(0.0, 1.0) * 65535.0).round() as u16;
            let ny = ((py / fh).clamp(0.0, 1.0) * 65535.0).round() as u16;
            buf.extend_from_slice(&nx.to_le_bytes());
            buf.extend_from_slice(&ny.to_le_bytes());
        }
        written_prims = written_prims.saturating_add(1);
    }
    buf[17] = written_prims;
    buf
}

/// Decode a `DGRAM_TAG_PLUGIN_GRAPH` (`0x04`) binary datagram back into `(seq, PluginGraphFrame)`.
pub fn decode_plugin_graph_datagram(buf: &[u8]) -> Option<(u32, PluginGraphFrame)> {
    if buf.len() < 18 || buf[0] != DGRAM_TAG_PLUGIN_GRAPH {
        return None;
    }
    let seq = u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]);
    let track = TrackId {
        track_type: buf[5],
        index: u16::from_le_bytes([buf[6], buf[7]]),
    };
    let slot = buf[8];
    let frame_x = i16::from_le_bytes([buf[9], buf[10]]);
    let frame_y = i16::from_le_bytes([buf[11], buf[12]]);
    let frame_w = u16::from_le_bytes([buf[13], buf[14]]);
    let frame_h = u16::from_le_bytes([buf[15], buf[16]]);
    let prim_count = buf[17] as usize;
    let fw = frame_w.max(1) as f32;
    let fh = frame_h.max(1) as f32;

    let mut off = 18usize;
    let mut primitives = Vec::with_capacity(prim_count);
    for _ in 0..prim_count {
        if off + 8 > buf.len() {
            break;
        }
        let flags = buf[off];
        let rgba = [buf[off + 1], buf[off + 2], buf[off + 3], buf[off + 4]];
        let stroke_width = buf[off + 5] as f32 / 4.0;
        let pt_count = u16::from_le_bytes([buf[off + 6], buf[off + 7]]) as usize;
        off += 8;
        if off + pt_count * 4 > buf.len() {
            break;
        }
        let mut points = Vec::with_capacity(pt_count);
        for _ in 0..pt_count {
            let nx = u16::from_le_bytes([buf[off], buf[off + 1]]) as f32 / 65535.0;
            let ny = u16::from_le_bytes([buf[off + 2], buf[off + 3]]) as f32 / 65535.0;
            points.push((nx * fw, ny * fh));
            off += 4;
        }
        primitives.push(PluginGraphPrimitive {
            is_fill: (flags & 1) != 0,
            stroke_width,
            rgba,
            points,
        });
    }
    Some((
        seq,
        PluginGraphFrame {
            track,
            slot,
            frame_x,
            frame_y,
            frame_w,
            frame_h,
            primitives,
        },
    ))
}

// ---------------------------------------------------------------------------
// In-Memory Versioned Mixer State Store (shared by LV1 backend & Simulator)
// ---------------------------------------------------------------------------

/// Full snapshot returned by `MixerStore::full_snapshot`.
#[derive(Debug, Clone)]
pub struct StoreSnapshot {
    pub rev: u64,
    pub lv1_ready: bool,
    pub strips: Vec<StripState>,
    pub mute_groups: [bool; MUTE_GROUP_COUNT],
    pub global: GlobalControlsState,
    pub scenes: ScenesState,
    pub custom_layouts: CustomLayoutsState,
    pub spill_groups: Vec<SpillGroup>,
    pub aux_buses: Vec<AuxBusInfo>,
    pub routes: Vec<InternalRoute>,
    pub patch: PatchSnapshot,
    pub session_plugins: Vec<SessionPluginInfo>,
    pub show_filters: ShowFiltersState,
    pub session_info: SessionInfoState,
    pub system_health: SystemHealthState,
    pub mixer_settings: MixerSettingsState,
    pub user_keys: UserKeysState,
}

struct StoreInner {
    rev: u64,
    lv1_ready: bool,
    strips: BTreeMap<TrackId, StripState>,
    mute_groups: [bool; MUTE_GROUP_COUNT],
    global: GlobalControlsState,
    scenes: ScenesState,
    custom_layouts: CustomLayoutsState,
    spill_groups: Vec<SpillGroup>,
    aux_buses: Vec<AuxBusInfo>,
    routes: BTreeSet<InternalRoute>,
    patch: PatchSnapshot,
    session_plugins: Vec<SessionPluginInfo>,
    show_filters: ShowFiltersState,
    session_info: SessionInfoState,
    system_health: SystemHealthState,
    mixer_settings: MixerSettingsState,
    user_keys: UserKeysState,
    meters: BTreeMap<TrackId, MeterSample>,
    ext_meters: BTreeMap<TrackId, MeterExtSample>,
    wmsd_values: BTreeMap<(WmsdAddr, i32), (f64, String)>,
    wmsd_props: BTreeMap<WmsdAddr, WmsdPropsEntry>,
    client_wmsd_subs: HashMap<u64, Vec<WmsdSubscription>>,
}

fn derive_spill_groups(routes: &BTreeSet<InternalRoute>) -> Vec<SpillGroup> {
    let mut map: BTreeMap<TrackId, BTreeSet<TrackId>> = BTreeMap::new();
    for &r in routes {
        if (r.dst.track_type == 12 || r.dst.track_type == 1) && r.src != r.dst {
            map.entry(r.dst).or_default().insert(r.src);
        }
    }
    map.into_iter()
        .map(|(owner, members)| SpillGroup {
            owner,
            members: members.into_iter().collect(),
        })
        .collect()
}

/// Thread-safe versioned mixer state shared between backend and network sessions.
pub struct MixerStore {
    inner: RwLock<StoreInner>,
}

impl Default for MixerStore {
    fn default() -> Self {
        Self::new()
    }
}

impl MixerStore {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(StoreInner {
                rev: 1,
                lv1_ready: true,
                strips: BTreeMap::new(),
                mute_groups: [false; MUTE_GROUP_COUNT],
                global: GlobalControlsState::default(),
                scenes: ScenesState::default(),
                custom_layouts: CustomLayoutsState::default(),
                spill_groups: Vec::new(),
                aux_buses: Vec::new(),
                routes: BTreeSet::new(),
                patch: PatchSnapshot::default(),
                session_plugins: Vec::new(),
                show_filters: ShowFiltersState::default(),
                session_info: SessionInfoState::default(),
                system_health: SystemHealthState::default(),
                mixer_settings: MixerSettingsState::default(),
                user_keys: UserKeysState::default(),
                meters: BTreeMap::new(),
                ext_meters: BTreeMap::new(),
                wmsd_values: BTreeMap::new(),
                wmsd_props: BTreeMap::new(),
                client_wmsd_subs: HashMap::new(),
            }),
        }
    }

    pub fn seed_strips(&self, strips: Vec<StripState>) -> u64 {
        let mut g = self.inner.write().expect("mixer store poisoned");
        g.strips.clear();
        for s in strips {
            g.strips.insert(s.id, s);
        }
        g.rev += 1;
        g.rev
    }

    pub fn upsert_strip(&self, strip: StripState) -> (u64, StripState) {
        let mut g = self.inner.write().expect("mixer store poisoned");
        g.strips.insert(strip.id, strip.clone());
        g.rev += 1;
        (g.rev, strip)
    }

    /// Remove strips that were not seen during a full rescan pass.
    pub fn retain_strips(&self, keep: &BTreeSet<TrackId>) -> bool {
        let Ok(mut g) = self.inner.write() else {
            return false;
        };
        let before = g.strips.len();
        g.strips.retain(|id, _| keep.contains(id));
        if g.strips.len() != before {
            g.rev += 1;
            true
        } else {
            false
        }
    }

    pub fn mutate_strip<F>(&self, id: TrackId, f: F) -> Option<(u64, StripState)>
    where
        F: FnOnce(&mut StripState) -> bool,
    {
        let mut g = self.inner.write().ok()?;
        let strip = g.strips.get_mut(&id)?;
        if !f(strip) {
            return None;
        }
        let updated = strip.clone();
        g.rev += 1;
        Some((g.rev, updated))
    }

    pub fn set_mute_group(&self, group: u8, muted: bool) -> Option<(u64, u8, bool)> {
        let idx = group as usize;
        if idx >= MUTE_GROUP_COUNT {
            return None;
        }
        let mut g = self.inner.write().ok()?;
        if g.mute_groups[idx] == muted {
            return None;
        }
        g.mute_groups[idx] = muted;
        g.rev += 1;
        Some((g.rev, group, muted))
    }

    pub fn set_mute_group_force(&self, group: u8, muted: bool) -> Result<(u64, u8, bool), String> {
        let idx = group as usize;
        if idx >= MUTE_GROUP_COUNT {
            return Err(format!("invalid mute group {group}"));
        }
        let mut g = self.inner.write().expect("mixer store poisoned");
        g.mute_groups[idx] = muted;
        g.rev += 1;
        Ok((g.rev, group, muted))
    }

    pub fn get_strip(&self, id: TrackId) -> Option<StripState> {
        self.inner.read().ok()?.strips.get(&id).cloned()
    }

    pub fn strip_count(&self) -> usize {
        self.inner.read().map(|g| g.strips.len()).unwrap_or(0)
    }

    pub fn soloed_tracks(&self) -> Vec<TrackId> {
        self.inner
            .read()
            .map(|g| {
                g.strips
                    .values()
                    .filter(|s| s.solo)
                    .map(|s| s.id)
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn rev(&self) -> u64 {
        self.inner.read().expect("mixer store poisoned").rev
    }

    pub fn snapshot(&self) -> (u64, Vec<StripState>, [bool; MUTE_GROUP_COUNT]) {
        let g = self.inner.read().expect("mixer store poisoned");
        (g.rev, g.strips.values().cloned().collect(), g.mute_groups)
    }

    pub fn full_snapshot(&self) -> StoreSnapshot {
        let g = self.inner.read().expect("mixer store poisoned");
        StoreSnapshot {
            rev: g.rev,
            lv1_ready: g.lv1_ready,
            strips: g.strips.values().cloned().collect(),
            mute_groups: g.mute_groups,
            global: g.global.clone(),
            scenes: g.scenes.clone(),
            custom_layouts: g.custom_layouts.clone(),
            spill_groups: g.spill_groups.clone(),
            aux_buses: g.aux_buses.clone(),
            routes: g.routes.iter().copied().collect(),
            patch: g.patch.clone(),
            session_plugins: g.session_plugins.clone(),
            show_filters: g.show_filters.clone(),
            session_info: g.session_info.clone(),
            system_health: g.system_health.clone(),
            mixer_settings: g.mixer_settings.clone(),
            user_keys: g.user_keys.clone(),
        }
    }

    pub fn lv1_ready(&self) -> bool {
        self.inner.read().map(|g| g.lv1_ready).unwrap_or(false)
    }

    pub fn set_lv1_ready(&self, ready: bool) -> Option<u64> {
        let mut g = self.inner.write().ok()?;
        if g.lv1_ready == ready {
            return None;
        }
        g.lv1_ready = ready;
        g.rev += 1;
        Some(g.rev)
    }

    pub fn session_plugins(&self) -> Vec<SessionPluginInfo> {
        self.inner
            .read()
            .map(|g| g.session_plugins.clone())
            .unwrap_or_default()
    }

    pub fn set_session_plugins(
        &self,
        mut plugins: Vec<SessionPluginInfo>,
    ) -> Option<(u64, Vec<SessionPluginInfo>)> {
        plugins.sort();
        plugins.dedup();
        let mut g = self.inner.write().ok()?;
        if g.session_plugins == plugins {
            return None;
        }
        g.session_plugins = plugins.clone();
        g.rev += 1;
        Some((g.rev, plugins))
    }

    pub fn strips_snapshot(&self) -> Vec<StripState> {
        self.inner
            .read()
            .map(|g| g.strips.values().cloned().collect())
            .unwrap_or_default()
    }

    pub fn aux_buses(&self) -> Vec<AuxBusInfo> {
        self.inner
            .read()
            .map(|g| g.aux_buses.clone())
            .unwrap_or_default()
    }

    pub fn set_aux_buses(&self, aux_buses: Vec<AuxBusInfo>) -> Option<(u64, Vec<AuxBusInfo>)> {
        let mut g = self.inner.write().ok()?;
        if g.aux_buses == aux_buses {
            return None;
        }
        g.aux_buses = aux_buses.clone();
        g.rev += 1;
        Some((g.rev, aux_buses))
    }

    pub fn patch(&self) -> PatchSnapshot {
        self.inner
            .read()
            .expect("mixer store poisoned")
            .patch
            .clone()
    }

    pub fn set_patch(&self, patch: PatchSnapshot) -> Option<(u64, PatchSnapshot)> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.patch == patch {
            return None;
        }
        g.patch = patch.clone();
        g.rev += 1;
        Some((g.rev, patch))
    }

    pub fn set_routes(
        &self,
        routes: Vec<InternalRoute>,
    ) -> Option<(u64, Vec<InternalRoute>, Option<Vec<SpillGroup>>)> {
        let mut g = self.inner.write().ok()?;
        let next_set: BTreeSet<InternalRoute> = routes.into_iter().collect();
        let routes_changed = g.routes != next_set;
        let derived_spill = derive_spill_groups(&next_set);
        let spill_changed = g.spill_groups != derived_spill;
        if !routes_changed && !spill_changed {
            return None;
        }
        g.routes = next_set;
        if spill_changed {
            g.spill_groups = derived_spill.clone();
        }
        g.rev += 1;
        Some((
            g.rev,
            g.routes.iter().copied().collect(),
            if spill_changed { Some(derived_spill) } else { None },
        ))
    }

    pub fn global_controls(&self) -> GlobalControlsState {
        self.inner
            .read()
            .map(|g| g.global.clone())
            .unwrap_or_default()
    }

    pub fn update_global<F>(&self, f: F) -> Option<(u64, GlobalControlsState)>
    where
        F: FnOnce(&mut GlobalControlsState) -> bool,
    {
        let mut g = self.inner.write().ok()?;
        if !f(&mut g.global) {
            return None;
        }
        g.rev += 1;
        Some((g.rev, g.global.clone()))
    }

    pub fn set_show_filters(&self, show_filters: ShowFiltersState) -> Option<(u64, ShowFiltersState)> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.show_filters == show_filters {
            return None;
        }
        g.show_filters = show_filters.clone();
        g.rev += 1;
        Some((g.rev, show_filters))
    }

    pub fn set_session_info(&self, session_info: SessionInfoState) -> Option<(u64, SessionInfoState)> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.session_info == session_info {
            return None;
        }
        g.session_info = session_info.clone();
        g.rev += 1;
        Some((g.rev, session_info))
    }

    pub fn set_system_health(&self, system_health: SystemHealthState) -> Option<(u64, SystemHealthState)> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.system_health == system_health {
            return None;
        }
        g.system_health = system_health.clone();
        g.rev += 1;
        Some((g.rev, system_health))
    }

    pub fn set_mixer_settings(&self, mixer_settings: MixerSettingsState) -> Option<(u64, MixerSettingsState)> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.mixer_settings == mixer_settings {
            return None;
        }
        g.mixer_settings = mixer_settings.clone();
        g.rev += 1;
        Some((g.rev, mixer_settings))
    }

    pub fn mixer_settings(&self) -> MixerSettingsState {
        self.inner
            .read()
            .map(|g| g.mixer_settings.clone())
            .unwrap_or_default()
    }

    pub fn set_user_keys(&self, user_keys: UserKeysState) -> Option<(u64, UserKeysState)> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.user_keys == user_keys {
            return None;
        }
        g.user_keys = user_keys.clone();
        g.rev += 1;
        Some((g.rev, user_keys))
    }

    pub fn upsert_user_key(&self, key: UserKeyInfo) -> Option<(u64, UserKeysState)> {
        if key.index >= 16 {
            return None;
        }
        let mut g = self.inner.write().expect("mixer store poisoned");
        if g.user_keys.keys.len() < 16 {
            let mut next: Vec<UserKeyInfo> = (0..16u8)
                .map(|idx| UserKeyInfo {
                    index: idx,
                    color_index: -1,
                    ..Default::default()
                })
                .collect();
            for existing in &g.user_keys.keys {
                if (existing.index as usize) < 16 {
                    next[existing.index as usize] = existing.clone();
                }
            }
            g.user_keys.keys = next;
        }
        let idx = key.index as usize;
        if g.user_keys.keys[idx] == key {
            return None;
        }
        g.user_keys.keys[idx] = key;
        g.rev += 1;
        Some((g.rev, g.user_keys.clone()))
    }

    pub fn custom_layouts(&self) -> CustomLayoutsState {
        self.inner
            .read()
            .map(|g| g.custom_layouts.clone())
            .unwrap_or_default()
    }

    pub fn set_scenes(&self, scenes: ScenesState) -> Option<(u64, ScenesState)> {
        let mut g = self.inner.write().ok()?;
        if g.scenes == scenes {
            return None;
        }
        g.scenes = scenes.clone();
        g.rev += 1;
        Some((g.rev, scenes))
    }

    pub fn set_current_scene(&self, current: Option<u16>) -> Option<(u64, ScenesState)> {
        let mut g = self.inner.write().ok()?;
        if g.scenes.current == current {
            return None;
        }
        g.scenes.current = current;
        g.rev += 1;
        Some((g.rev, g.scenes.clone()))
    }

    pub fn set_custom_layers_for_view(
        &self,
        view: u8,
        layers: Vec<CustomLayerDef>,
    ) -> Option<(u64, CustomLayoutsState)> {
        let mut g = self.inner.write().ok()?;
        let target = if view == 1 {
            &mut g.custom_layouts.mixer2
        } else {
            &mut g.custom_layouts.mixer1
        };
        if *target == layers {
            return None;
        }
        *target = layers;
        g.rev += 1;
        Some((g.rev, g.custom_layouts.clone()))
    }

    pub fn set_custom_layouts(
        &self,
        layouts: CustomLayoutsState,
    ) -> Option<(u64, CustomLayoutsState)> {
        let mut g = self.inner.write().ok()?;
        if g.custom_layouts == layouts {
            return None;
        }
        g.custom_layouts = layouts.clone();
        g.rev += 1;
        Some((g.rev, layouts))
    }

    pub fn has_custom_layers_for_view(&self, view: u8) -> bool {
        self.inner
            .read()
            .map(|g| {
                if view == 1 {
                    !g.custom_layouts.mixer2.is_empty()
                } else {
                    !g.custom_layouts.mixer1.is_empty()
                }
            })
            .unwrap_or(false)
    }

    pub fn set_spill_groups(&self, spill_groups: Vec<SpillGroup>) -> Option<(u64, Vec<SpillGroup>)> {
        let mut g = self.inner.write().ok()?;
        if g.spill_groups == spill_groups {
            return None;
        }
        g.spill_groups = spill_groups.clone();
        g.rev += 1;
        Some((g.rev, spill_groups))
    }

    pub fn apply_op(&self, op: &MixerOp) -> Result<(u64, Vec<StatePatch>), String> {
        let mut g = self.inner.write().expect("mixer store poisoned");
        match op {
            &MixerOp::SetMuteGroup { group, muted } => {
                let idx = group as usize;
                if idx >= MUTE_GROUP_COUNT {
                    return Err(format!("invalid mute group {group}"));
                }
                g.mute_groups[idx] = muted;
                g.rev += 1;
                return Ok((g.rev, vec![StatePatch::MuteGroupUpdated { group, muted }]));
            }
            MixerOp::ClearAllSolos => {
                let mut patches = Vec::new();
                for strip in g.strips.values_mut() {
                    if strip.solo {
                        strip.solo = false;
                        patches.push(StatePatch::StripUpdated {
                            strip: strip.clone(),
                        });
                    }
                }
                if !patches.is_empty() {
                    g.rev += 1;
                }
                return Ok((g.rev, patches));
            }
            &MixerOp::SetTalk { active } => {
                g.global.talk = active;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::SetTalkPreset { preset } => {
                g.global.talk_preset = Some(preset.min(7));
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::SetMuteAll { muted } => {
                g.global.mute_all = muted;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::SetCueOperationMode { mode } => {
                g.global.cue.operation_mode = if mode != 0 { 1 } else { 0 };
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::SetCueSourceByCategory { category, tap } => {
                let clamped = tap.min(3);
                match category {
                    CueSourceCategory::Inputs => g.global.cue.source_inputs = clamped,
                    CueSourceCategory::Groups => g.global.cue.source_groups = clamped,
                    CueSourceCategory::Fx => g.global.cue.source_fx = clamped,
                    CueSourceCategory::Mon => g.global.cue.source_mon = clamped,
                    CueSourceCategory::Mains => g.global.cue.source_mains = clamped,
                    CueSourceCategory::Matrix => g.global.cue.source_matrix = clamped,
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::SetCueAlternateSource { tap } => {
                g.global.cue.source_alternate = tap.min(3);
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::SetCueAlternateTrack { track } => {
                g.global.cue.alternate_track = track;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::GlobalUpdated {
                        global: g.global.clone(),
                    }],
                ));
            }
            &MixerOp::RecallScene { index } => {
                if !g.scenes.list.is_empty()
                    && !g.scenes.list.iter().any(|s| s.index == index)
                {
                    return Err(format!("unknown scene index {index}"));
                }
                g.scenes.current = Some(index);
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            MixerOp::StoreScene => {
                if g.scenes.current.is_none() {
                    return Err("no active scene to store".into());
                }
                g.scenes.dirty = false;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            MixerOp::NewScene { after_index, name } => {
                let insert_pos = after_index
                    .map(|i| (i as usize + 1).min(g.scenes.list.len()))
                    .unwrap_or(g.scenes.list.len());
                let clean = name.trim();
                let label = if clean.is_empty() {
                    format!("Scene {}", insert_pos + 1)
                } else {
                    clean.chars().take(64).collect()
                };
                g.scenes.list.insert(
                    insert_pos,
                    SceneInfo {
                        index: insert_pos as u16,
                        name: label,
                        notes: String::new(),
                        locked: false,
                        hot: false,
                    },
                );
                for (i, s) in g.scenes.list.iter_mut().enumerate() {
                    s.index = i as u16;
                }
                g.scenes.current = Some(insert_pos as u16);
                g.scenes.dirty = false;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            MixerOp::RenameScene { index, name } => {
                let clean: String = name.trim().chars().take(64).collect();
                if clean.is_empty() {
                    return Err("scene name cannot be empty".into());
                }
                if let Some(sc) = g.scenes.list.iter_mut().find(|s| s.index == *index) {
                    sc.name = clean;
                } else {
                    return Err(format!("unknown scene index {index}"));
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            MixerOp::SetSceneNotes { index, notes } => {
                if let Some(sc) = g.scenes.list.iter_mut().find(|s| s.index == *index) {
                    sc.notes = notes.chars().take(1024).collect();
                } else {
                    return Err(format!("unknown scene index {index}"));
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            &MixerOp::DuplicateScene {
                source_index,
                target_index,
            } => {
                let Some(src) = g
                    .scenes
                    .list
                    .iter()
                    .find(|s| s.index == source_index)
                    .cloned()
                else {
                    return Err(format!("unknown source scene index {source_index}"));
                };
                let pos = target_index
                    .map(|i| (i as usize).min(g.scenes.list.len()))
                    .unwrap_or((source_index as usize + 1).min(g.scenes.list.len()));
                let mut dup = src;
                dup.name = format!("{} Copy", dup.name);
                dup.locked = false;
                g.scenes.list.insert(pos, dup);
                for (i, s) in g.scenes.list.iter_mut().enumerate() {
                    s.index = i as u16;
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            &MixerOp::DeleteScene { index } => {
                if let Some(pos) = g.scenes.list.iter().position(|s| s.index == index) {
                    if g.scenes.list[pos].locked {
                        return Err("cannot delete locked scene".into());
                    }
                    g.scenes.list.remove(pos);
                    for (i, s) in g.scenes.list.iter_mut().enumerate() {
                        s.index = i as u16;
                    }
                    if g.scenes.current == Some(index) {
                        g.scenes.current = if g.scenes.list.is_empty() {
                            None
                        } else {
                            Some(pos.min(g.scenes.list.len() - 1) as u16)
                        };
                    }
                } else {
                    return Err(format!("unknown scene index {index}"));
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            MixerOp::UndoScene => {
                g.scenes.undo_count = g.scenes.undo_count.saturating_sub(1);
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            &MixerOp::SetSceneLock { index, locked } => {
                if let Some(sc) = g.scenes.list.iter_mut().find(|s| s.index == index) {
                    sc.locked = locked;
                } else {
                    return Err(format!("unknown scene index {index}"));
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ScenesUpdated {
                        scenes: g.scenes.clone(),
                    }],
                ));
            }
            &MixerOp::SetRecallSafeFilter {
                track,
                filter_id,
                enabled,
            } => {
                let fid = filter_id.min(63);
                if let Some(tid) = track {
                    let entry = match g
                        .show_filters
                        .recall_safe_tracks
                        .iter_mut()
                        .find(|e| e.track == tid)
                    {
                        Some(e) => e,
                        None => {
                            g.show_filters
                                .recall_safe_tracks
                                .push(SnapshotFilterEntry {
                                    track: tid,
                                    enabled: true,
                                    filters: Vec::new(),
                                    use_global: false,
                                });
                            g.show_filters.recall_safe_tracks.last_mut().unwrap()
                        }
                    };
                    if enabled {
                        if !entry.filters.contains(&fid) {
                            entry.filters.push(fid);
                            entry.filters.sort_unstable();
                        }
                    } else {
                        entry.filters.retain(|&x| x != fid);
                    }
                } else if enabled {
                    if !g.show_filters.recall_safe_global.contains(&fid) {
                        g.show_filters.recall_safe_global.push(fid);
                        g.show_filters.recall_safe_global.sort_unstable();
                    }
                } else {
                    g.show_filters.recall_safe_global.retain(|&x| x != fid);
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ShowFiltersUpdated {
                        show_filters: g.show_filters.clone(),
                    }],
                ));
            }
            &MixerOp::SetRecallSafeTrack {
                track,
                enabled,
                use_global,
            } => {
                if let Some(e) = g
                    .show_filters
                    .recall_safe_tracks
                    .iter_mut()
                    .find(|e| e.track == track)
                {
                    e.enabled = enabled;
                    e.use_global = use_global;
                    if use_global {
                        e.filters.clear();
                    }
                } else {
                    g.show_filters
                        .recall_safe_tracks
                        .push(SnapshotFilterEntry {
                            track,
                            enabled,
                            filters: Vec::new(),
                            use_global,
                        });
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ShowFiltersUpdated {
                        show_filters: g.show_filters.clone(),
                    }],
                ));
            }
            &MixerOp::SetSceneScopeFilter {
                scene_index,
                track,
                filter_id,
                enabled,
            } => {
                let fid = filter_id.min(63);
                g.show_filters.scope_scene_index = Some(scene_index);
                if let Some(tid) = track {
                    let entry = match g
                        .show_filters
                        .scope_tracks
                        .iter_mut()
                        .find(|e| e.track == tid)
                    {
                        Some(e) => e,
                        None => {
                            g.show_filters.scope_tracks.push(SnapshotFilterEntry {
                                track: tid,
                                enabled: true,
                                filters: Vec::new(),
                                use_global: false,
                            });
                            g.show_filters.scope_tracks.last_mut().unwrap()
                        }
                    };
                    if enabled {
                        if !entry.filters.contains(&fid) {
                            entry.filters.push(fid);
                            entry.filters.sort_unstable();
                        }
                    } else {
                        entry.filters.retain(|&x| x != fid);
                    }
                } else if enabled {
                    if !g.show_filters.scope_global.contains(&fid) {
                        g.show_filters.scope_global.push(fid);
                        g.show_filters.scope_global.sort_unstable();
                    }
                } else {
                    g.show_filters.scope_global.retain(|&x| x != fid);
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ShowFiltersUpdated {
                        show_filters: g.show_filters.clone(),
                    }],
                ));
            }
            &MixerOp::SetSceneScopeTrack {
                scene_index,
                track,
                enabled,
                use_global,
            } => {
                g.show_filters.scope_scene_index = Some(scene_index);
                if let Some(e) = g
                    .show_filters
                    .scope_tracks
                    .iter_mut()
                    .find(|e| e.track == track)
                {
                    e.enabled = enabled;
                    e.use_global = use_global;
                    if use_global {
                        e.filters.clear();
                    }
                } else {
                    g.show_filters.scope_tracks.push(SnapshotFilterEntry {
                        track,
                        enabled,
                        filters: Vec::new(),
                        use_global,
                    });
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ShowFiltersUpdated {
                        show_filters: g.show_filters.clone(),
                    }],
                ));
            }
            &MixerOp::LoadSceneScope { scene_index } => {
                g.show_filters.scope_scene_index = Some(scene_index);
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::ShowFiltersUpdated {
                        show_filters: g.show_filters.clone(),
                    }],
                ));
            }
            MixerOp::SaveSession => {
                g.session_info.dirty = false;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::SessionInfoUpdated {
                        session_info: g.session_info.clone(),
                    }],
                ));
            }
            MixerOp::SetSessionNotes { notes } => {
                g.session_info.notes = notes.chars().take(2048).collect();
                g.session_info.dirty = true;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::SessionInfoUpdated {
                        session_info: g.session_info.clone(),
                    }],
                ));
            }
            &MixerOp::TriggerUserKey { index } => {
                if index >= 16 {
                    return Err(format!("invalid user key index {index}"));
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::UserKeysUpdated {
                        user_keys: g.user_keys.clone(),
                    }],
                ));
            }
            &MixerOp::SetCustomLayerSlot {
                view,
                page,
                slot,
                track,
            } => {
                if view > 1 || page >= 8 || slot >= 16 {
                    return Err("invalid custom layer target".into());
                }
                let layers = if view == 1 {
                    &mut g.custom_layouts.mixer2
                } else {
                    &mut g.custom_layouts.mixer1
                };
                while layers.len() <= page as usize {
                    let n = layers.len() + 1;
                    layers.push(CustomLayerDef {
                        name: format!("Page-{n}"),
                        slots: vec![None; 16],
                    });
                }
                let def = &mut layers[page as usize];
                if def.slots.len() < 16 {
                    def.slots.resize(16, None);
                }
                def.slots[slot as usize] = track;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::CustomLayoutsUpdated {
                        custom_layouts: g.custom_layouts.clone(),
                    }],
                ));
            }
            &MixerOp::SwapCustomLayerSlots {
                view,
                page,
                slot_a,
                slot_b,
            } => {
                if view > 1 || page >= 8 || slot_a >= 16 || slot_b >= 16 {
                    return Err("invalid custom layer swap target".into());
                }
                let layers = if view == 1 {
                    &mut g.custom_layouts.mixer2
                } else {
                    &mut g.custom_layouts.mixer1
                };
                while layers.len() <= page as usize {
                    let n = layers.len() + 1;
                    layers.push(CustomLayerDef {
                        name: format!("Page-{n}"),
                        slots: vec![None; 16],
                    });
                }
                let def = &mut layers[page as usize];
                if def.slots.len() < 16 {
                    def.slots.resize(16, None);
                }
                def.slots.swap(slot_a as usize, slot_b as usize);
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::CustomLayoutsUpdated {
                        custom_layouts: g.custom_layouts.clone(),
                    }],
                ));
            }
            MixerOp::RenameCustomLayer { view, page, name } => {
                if *view > 1 || *page >= 8 {
                    return Err("invalid custom layer target".into());
                }
                let layers = if *view == 1 {
                    &mut g.custom_layouts.mixer2
                } else {
                    &mut g.custom_layouts.mixer1
                };
                while layers.len() <= *page as usize {
                    let n = layers.len() + 1;
                    layers.push(CustomLayerDef {
                        name: format!("Page-{n}"),
                        slots: vec![None; 16],
                    });
                }
                let trimmed = name.trim();
                let next_name: String = if trimmed.is_empty() {
                    format!("Page-{}", *page + 1)
                } else {
                    trimmed.chars().take(63).collect()
                };
                layers[*page as usize].name = next_name;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::CustomLayoutsUpdated {
                        custom_layouts: g.custom_layouts.clone(),
                    }],
                ));
            }
            &MixerOp::ClearCustomLayer { view, page } => {
                if view > 1 || page >= 8 {
                    return Err("invalid custom layer target".into());
                }
                let layers = if view == 1 {
                    &mut g.custom_layouts.mixer2
                } else {
                    &mut g.custom_layouts.mixer1
                };
                while layers.len() <= page as usize {
                    let n = layers.len() + 1;
                    layers.push(CustomLayerDef {
                        name: format!("Page-{n}"),
                        slots: vec![None; 16],
                    });
                }
                layers[page as usize].slots = vec![None; 16];
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::CustomLayoutsUpdated {
                        custom_layouts: g.custom_layouts.clone(),
                    }],
                ));
            }
            &MixerOp::SetTempo { bpm } => {
                g.mixer_settings.tempo_bpm = (bpm.clamp(20.0, 300.0) * 10.0).round() / 10.0;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::MixerSettingsUpdated {
                        mixer_settings: g.mixer_settings.clone(),
                    }],
                ));
            }
            &MixerOp::SetSyncTempo { enabled } => {
                g.mixer_settings.sync_tempo = enabled;
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::MixerSettingsUpdated {
                        mixer_settings: g.mixer_settings.clone(),
                    }],
                ));
            }
            MixerOp::SetMixerSetting { key, value } => {
                match key.as_str() {
                    "plugin_delay_comp" => g.mixer_settings.plugin_delay_comp = *value != 0,
                    "delay_group_scheme" => {
                        g.mixer_settings.delay_group_scheme = (*value).clamp(0, 2) as u8
                    }
                    "mute_mode" => g.mixer_settings.mute_mode = (*value).clamp(0, 3) as u8,
                    "mute_pos" => g.mixer_settings.mute_pos = (*value).clamp(0, 3) as u8,
                    "auto_save_on_snapshot_edit" => {
                        g.mixer_settings.auto_save_on_snapshot_edit = *value != 0
                    }
                    _ => return Err(format!("unknown mixer setting key: {key}")),
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::MixerSettingsUpdated {
                        mixer_settings: g.mixer_settings.clone(),
                    }],
                ));
            }
            MixerOp::IdentifyDevice { .. } => {
                return Ok((g.rev, Vec::new()));
            }
            MixerOp::ApplyPatchChanges { unassign, assign } => {
                for rm in unassign {
                    g.patch
                        .assignments
                        .retain(|a| !(a.src == rm.src && a.dst == rm.dst));
                }
                for add in assign {
                    if let Some(existing) = g
                        .patch
                        .assignments
                        .iter_mut()
                        .find(|a| a.src == add.src && a.dst == add.dst)
                    {
                        existing.flags = add.flags;
                    } else {
                        g.patch.assignments.push(*add);
                    }
                }
                g.rev += 1;
                return Ok((
                    g.rev,
                    vec![StatePatch::PatchUpdated {
                        patch: g.patch.clone(),
                    }],
                ));
            }
            &MixerOp::SetInternalRoute { src, dst, assigned } => {
                if assigned {
                    if !g.routes.iter().any(|r| r.src == src && r.dst == dst) {
                        g.routes.insert(InternalRoute {
                            src,
                            dst,
                            dst_slot: None,
                            tap_point: None,
                        });
                    }
                } else {
                    g.routes.retain(|r| !(r.src == src && r.dst == dst));
                }
                let mut patches = vec![StatePatch::RoutesUpdated {
                    routes: g.routes.iter().copied().collect(),
                }];
                if dst.track_type == 12 || dst.track_type == 1 {
                    let derived = derive_spill_groups(&g.routes);
                    if g.spill_groups != derived {
                        g.spill_groups = derived.clone();
                        patches.push(StatePatch::SpillGroupsUpdated {
                            spill_groups: derived,
                        });
                    }
                }
                g.rev += 1;
                return Ok((g.rev, patches));
            }
            _ => {}
        }

        let id = op.track().ok_or_else(|| "missing track id".to_string())?;
        let strip = g
            .strips
            .get_mut(&id)
            .ok_or_else(|| format!("unknown track {}:{}", id.track_type, id.index))?;
        match op {
            &MixerOp::SetFader { db, .. } => strip.fader_db = db.clamp(-144.0, 10.0),
            &MixerOp::SetMute { muted, .. } => strip.mute = muted,
            &MixerOp::SetSolo { solo, .. } => strip.solo = solo,
            &MixerOp::SetPan { pan, .. } => strip.pan = pan.clamp(-1.0, 1.0),
            &MixerOp::SetPanWidth { width, .. } => {
                strip.pan_width = Some(width.clamp(-1.4, 1.4));
            }
            &MixerOp::SetPanRotate { rotate, .. } => {
                strip.pan_rotate = Some(rotate.clamp(-45.0, 45.0));
            }
            MixerOp::SetStripName { name, .. } => {
                let clean: String = name.trim().chars().take(63).collect();
                if !clean.is_empty() {
                    strip.name = clean;
                }
            }
            &MixerOp::SetStripColor { color_index, .. } => {
                strip.color_index = color_index.min(31);
            }
            &MixerOp::SetInputFader { db, .. } => {
                strip.input_fader_db = Some(db.clamp(-144.0, 10.0));
            }
            &MixerOp::SetInputBank { bank, .. } => {
                let input = strip.input.get_or_insert_with(InputSectionState::default);
                input.bank = Some(if bank == 0 { 0 } else { 1 });
            }
            &MixerOp::SetPreampGain { leg, db, .. } => {
                let input = strip.input.get_or_insert_with(InputSectionState::default);
                let v = db.clamp(-20.0, 80.0);
                if leg == 1 {
                    input.preamp_gain_r = Some(v);
                } else {
                    input.preamp_gain_l = Some(v);
                }
            }
            &MixerOp::SetPhantom { leg, enabled, .. } => {
                let input = strip.input.get_or_insert_with(InputSectionState::default);
                if leg == 1 {
                    input.phantom_r = Some(enabled);
                } else {
                    input.phantom_l = Some(enabled);
                }
            }
            &MixerOp::SetPolarity { leg, inverted, .. } => {
                let input = strip.input.get_or_insert_with(InputSectionState::default);
                if leg == 1 {
                    input.polarity_r = Some(inverted);
                } else {
                    input.polarity_l = Some(inverted);
                }
            }
            &MixerOp::SetTrim { leg, db, .. } => {
                let input = strip.input.get_or_insert_with(InputSectionState::default);
                let v = db.clamp(-144.0, 10.0);
                if leg == 1 {
                    input.trim_r = Some(v);
                } else {
                    input.trim_l = Some(v);
                }
            }
            &MixerOp::SetSendOn { aux_index, on, .. } => {
                if let Some(s) = strip.sends.iter_mut().find(|s| s.aux_index == aux_index) {
                    s.on = on;
                } else {
                    strip.sends.push(SendState {
                        aux_index,
                        on,
                        level_db: -144.0,
                        pan: None,
                        src: None,
                    });
                    strip.sends.sort_by_key(|s| s.aux_index);
                }
            }
            &MixerOp::SetSendLevel { aux_index, db, .. } => {
                let v = db.clamp(-144.0, 10.0);
                if let Some(s) = strip.sends.iter_mut().find(|s| s.aux_index == aux_index) {
                    s.level_db = v;
                } else {
                    strip.sends.push(SendState {
                        aux_index,
                        on: false,
                        level_db: v,
                        pan: None,
                        src: None,
                    });
                    strip.sends.sort_by_key(|s| s.aux_index);
                }
            }
            &MixerOp::SetSendPan { aux_index, pan, .. } => {
                let v = pan.clamp(-1.0, 1.0);
                if let Some(s) = strip.sends.iter_mut().find(|s| s.aux_index == aux_index) {
                    s.pan = Some(v);
                } else {
                    strip.sends.push(SendState {
                        aux_index,
                        on: false,
                        level_db: -144.0,
                        pan: Some(v),
                        src: None,
                    });
                    strip.sends.sort_by_key(|s| s.aux_index);
                }
            }
            &MixerOp::SetMatrixInputBypass { slot, bypass, .. } => {
                let slot = slot.min(11);
                if let Some(mi) = strip.matrix_inputs.iter_mut().find(|m| m.slot == slot) {
                    mi.bypass = bypass;
                } else {
                    strip.matrix_inputs.push(MatrixInputState {
                        slot,
                        bypass,
                        gain_db: 0.0,
                    });
                    strip.matrix_inputs.sort_by_key(|m| m.slot);
                }
            }
            &MixerOp::SetMatrixInputGain { slot, db, .. } => {
                let slot = slot.min(11);
                let v = db.clamp(-144.0, 10.0);
                if let Some(mi) = strip.matrix_inputs.iter_mut().find(|m| m.slot == slot) {
                    mi.gain_db = v;
                } else {
                    strip.matrix_inputs.push(MatrixInputState {
                        slot,
                        bypass: false,
                        gain_db: v,
                    });
                    strip.matrix_inputs.sort_by_key(|m| m.slot);
                }
            }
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
        }
        let updated = strip.clone();
        g.rev += 1;
        Ok((g.rev, vec![StatePatch::StripUpdated { strip: updated }]))
    }

    pub fn update_meters(&self, samples: &[MeterSample]) {
        if let Ok(mut g) = self.inner.write() {
            for &s in samples {
                g.meters.insert(s.track, s);
                if let Some(ext) = g.ext_meters.get_mut(&s.track) {
                    ext.db_l = s.db_l;
                    ext.db_r = s.db_r;
                    ext.clip_l = s.clip_l;
                    ext.clip_r = s.clip_r;
                }
            }
        }
    }

    pub fn update_ext_meters(&self, samples: &[MeterExtSample]) {
        if let Ok(mut g) = self.inner.write() {
            for &s in samples {
                g.ext_meters.insert(s.track, s);
                g.meters.insert(s.track, s.to_basic());
            }
        }
    }

    pub fn read_meters(&self, filter: Option<&[TrackId]>) -> Vec<MeterSample> {
        let g = match self.inner.read() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        match filter {
            Some(ids) if !ids.is_empty() => ids
                .iter()
                .filter_map(|id| g.meters.get(id).copied())
                .collect(),
            _ => g.meters.values().take(64).copied().collect(),
        }
    }

    pub fn read_ext_meters(&self, filter: Option<&[TrackId]>) -> Vec<MeterExtSample> {
        let g = match self.inner.read() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        let lookup = |id: &TrackId| {
            g.ext_meters
                .get(id)
                .copied()
                .or_else(|| g.meters.get(id).copied().map(MeterExtSample::from_basic))
        };
        match filter {
            Some(ids) if !ids.is_empty() => ids.iter().filter_map(lookup).collect(),
            _ => g.ext_meters.values().take(64).copied().collect(),
        }
    }

    /// Seed or update a generic WMSD control value + display text in the in-memory store.
    pub fn set_wmsd_value(
        &self,
        addr: WmsdAddr,
        mode: i32,
        value: f64,
        text: impl Into<String>,
    ) {
        if let Ok(mut g) = self.inner.write() {
            let v = if value.is_finite() { value } else { 0.0 };
            g.wmsd_values.insert((addr, mode), (v, text.into()));
        }
    }

    /// Seed or update a generic WMSD control property record (`0x2fd`) in the in-memory store.
    pub fn set_wmsd_props(&self, props: WmsdPropsEntry) {
        if let Ok(mut g) = self.inner.write() {
            g.wmsd_props.insert(props.addr, props);
        }
    }

    /// Update one client's active `WmsdSubscribe` filters and return the union across all clients.
    pub fn update_client_wmsd_subs(
        &self,
        client_id: u64,
        subs: Vec<WmsdSubscription>,
    ) -> Vec<WmsdSubscription> {
        let Ok(mut g) = self.inner.write() else {
            return Vec::new();
        };
        if subs.is_empty() {
            g.client_wmsd_subs.remove(&client_id);
        } else {
            g.client_wmsd_subs.insert(client_id, subs);
        }
        g.client_wmsd_subs
            .values()
            .flat_map(|v| v.iter().cloned())
            .collect()
    }

    /// Remove a disconnected client's `WmsdSubscribe` filters and return the remaining union.
    pub fn remove_client_wmsd_subs(&self, client_id: u64) -> Vec<WmsdSubscription> {
        self.update_client_wmsd_subs(client_id, Vec::new())
    }

    fn synth_wmsd_from_store(g: &StoreInner, addr: WmsdAddr, mode: i32) -> Option<(f64, String)> {
        if addr.tt == 8 && addr.track == 0 && addr.group == 14 && addr.sec_type == -1 {
            return match addr.cid {
                0 => {
                    let v = if g.global.talk { 1.0 } else { 0.0 };
                    Some((v, if g.global.talk { "On" } else { "Off" }.into()))
                }
                1 => {
                    let p = g.global.talk_preset.unwrap_or(0) as f64;
                    Some((p, format!("Preset {}", p as u8 + 1)))
                }
                _ => None,
            };
        }
        let id = TrackId {
            track_type: addr.tt,
            index: addr.track,
        };
        let strip = g.strips.get(&id)?;
        match (addr.group, addr.sec_type, addr.sec_idx, addr.cid) {
            (8, -1, -1, -1) => Some((1.0, strip.name.clone())),
            (18, -1, -1, -1) => Some((strip.color_index as f64, strip.color_index.to_string())),
            (7, -1, -1, 0) | (7, -1, -1, 1) => {
                let db = strip.fader_db as f64;
                let txt = if strip.fader_db <= -143.5 {
                    "-inf".into()
                } else {
                    format!("{:.1}", strip.fader_db)
                };
                Some((db, txt))
            }
            (7, -1, -1, 11) => Some((
                if strip.mute { 1.0 } else { 0.0 },
                if strip.mute { "On" } else { "Off" }.into(),
            )),
            (7, -1, -1, 10) => Some((
                if strip.solo { 1.0 } else { 0.0 },
                if strip.solo { "On" } else { "Off" }.into(),
            )),
            (7, -1, -1, 6) => {
                let deg = (strip.pan * 45.0) as f64;
                Some((deg, format!("{:.1}", deg)))
            }
            (7, -1, -1, 5) => strip.pan_width.map(|w| (w as f64, format!("{:.2}", w))),
            (7, -1, -1, 2) => strip.pan_rotate.map(|r| (r as f64, format!("{:.1}", r))),
            (5, aux, -1, cid) if aux >= 0 => {
                let send = strip.sends.iter().find(|s| s.aux_index == aux as u16)?;
                match cid {
                    0 => Some((
                        if send.on { 1.0 } else { 0.0 },
                        if send.on { "On" } else { "Off" }.into(),
                    )),
                    2 | 3 => {
                        let db = send.level_db as f64;
                        let txt = if send.level_db <= -143.5 {
                            "-inf".into()
                        } else {
                            format!("{:.1}", send.level_db)
                        };
                        Some((db, txt))
                    }
                    7 => send.pan.map(|p| {
                        let deg = (p * 45.0) as f64;
                        (deg, format!("{:.1}", deg))
                    }),
                    8 => send.src.map(|s| {
                        let label = match s {
                            0 => "INP",
                            1 => "PRE",
                            2 => "PST",
                            _ => "PSP",
                        };
                        (s as f64, label.into())
                    }),
                    _ => None,
                }
            }
            (0, -1, -1, 8) => strip.input_fader_db.map(|db| (db as f64, format!("{:.1}", db))),
            (0, -1, -1, 21) => strip
                .mix_buss_mode
                .map(|m| (if m { 1.0 } else { 0.0 }, if m { "Fader" } else { "Trim" }.into())),
            _ => {
                let _ = mode;
                None
            }
        }
    }

    pub fn wmsd_batch_get(&self, items: &[WmsdQueryItem]) -> Vec<WmsdValueEntry> {
        let g = match self.inner.read() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        let count = items.len().min(MAX_WMSD_BATCH);
        let mut out = Vec::with_capacity(count);
        for item in &items[..count] {
            let found = g
                .wmsd_values
                .get(&(item.addr, item.mode))
                .or_else(|| g.wmsd_values.get(&(item.addr, 0)))
                .cloned()
                .or_else(|| Self::synth_wmsd_from_store(&g, item.addr, item.mode));
            if let Some((value, text)) = found {
                out.push(WmsdValueEntry {
                    addr: item.addr,
                    mode: item.mode,
                    ok: true,
                    value: if value.is_finite() { value } else { 0.0 },
                    text,
                });
            } else {
                out.push(WmsdValueEntry {
                    addr: item.addr,
                    mode: item.mode,
                    ok: false,
                    value: 0.0,
                    text: String::new(),
                });
            }
        }
        out
    }

    pub fn wmsd_batch_get_props(&self, addrs: &[WmsdAddr]) -> Vec<WmsdPropsEntry> {
        let g = match self.inner.read() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        let count = addrs.len().min(MAX_WMSD_BATCH);
        let mut out = Vec::with_capacity(count);
        for &addr in &addrs[..count] {
            if let Some(p) = g.wmsd_props.get(&addr) {
                out.push(p.clone());
            } else {
                out.push(WmsdPropsEntry {
                    addr,
                    ok: false,
                    name: String::new(),
                    min: 0.0,
                    max: 0.0,
                    step: 0.0,
                    flags: 0,
                    num_steps: 0,
                });
            }
        }
        out
    }

    pub fn wmsd_enum_plugin_params(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<WmsdPluginParamsSnapshot, String> {
        if slot >= 8 {
            return Err(format!("invalid plugin rack slot {slot}"));
        }
        let g = self
            .inner
            .read()
            .map_err(|_| "mixer store poisoned".to_string())?;
        let slot_i = slot as i32;
        let name_addr = WmsdAddr {
            tt: track.track_type,
            track: track.index,
            group: 4,
            sec_type: slot_i,
            sec_idx: -1,
            cid: 6,
        };
        let has_addr = WmsdAddr { cid: 0, ..name_addr };
        let subcomp_addr = WmsdAddr { cid: 1, ..name_addr };

        let plugin_name = g
            .wmsd_values
            .get(&(name_addr, 0))
            .map(|(_, t)| t.clone())
            .filter(|t| !t.is_empty())
            .or_else(|| g.wmsd_values.get(&(has_addr, 0)).map(|(_, t)| t.clone()))
            .unwrap_or_default();
        let subcomp = g
            .wmsd_values
            .get(&(subcomp_addr, 0))
            .map(|(_, t)| t.clone())
            .unwrap_or_default();

        let mut params = Vec::new();
        let mut misses = 0u32;
        for param_idx in 0..MAX_WMSD_BATCH as u16 {
            let addr = WmsdAddr {
                tt: track.track_type,
                track: track.index,
                group: 4,
                sec_type: slot_i,
                sec_idx: param_idx as i32,
                cid: 11,
            };
            let val_opt = g.wmsd_values.get(&(addr, 0));
            let props_opt = g.wmsd_props.get(&addr);
            let has_val = val_opt.is_some();
            let has_name = props_opt.map(|p| p.ok && !p.name.is_empty()).unwrap_or(false);
            if !has_val && !has_name {
                misses += 1;
                if misses >= 4 {
                    break;
                }
                continue;
            }
            misses = 0;
            let (value, display) = val_opt
                .map(|(v, t)| (if v.is_finite() { *v } else { 0.0 }, t.clone()))
                .unwrap_or((0.0, String::new()));
            let (name, min, max, step, flags, num_steps) = props_opt
                .map(|p| {
                    (
                        p.name.clone(),
                        p.min,
                        p.max,
                        p.step,
                        p.flags,
                        p.num_steps,
                    )
                })
                .unwrap_or_else(|| (String::new(), 0.0, 1000.0, 1.0, 0, 0));
            params.push(PluginParamEntry {
                param_idx,
                name,
                value,
                display,
                min,
                max,
                step,
                flags,
                num_steps,
                options: Vec::new(),
            });
        }

        Ok(WmsdPluginParamsSnapshot {
            plugin_name,
            subcomp,
            params,
            disabled_params: Vec::new(),
            param_sub_seq: BTreeMap::new(),
            param_alg_states: BTreeMap::new(),
            param_image_idx: BTreeMap::new(),
        })
    }

    pub fn wmsd_set(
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

        let mut g = self
            .inner
            .write()
            .map_err(|_| "mixer store poisoned".to_string())?;

        let existing = g
            .wmsd_values
            .get(&(*addr, mode))
            .or_else(|| g.wmsd_values.get(&(*addr, 0)))
            .cloned();
        let props = g.wmsd_props.get(addr).cloned();

        let next_val = value.unwrap_or_else(|| existing.as_ref().map(|(v, _)| *v).unwrap_or(0.0));
        let next_text = if let Some(t) = text {
            t.trim().chars().take(127).collect::<String>()
        } else if let Some(p) = &props {
            if p.num_steps == 2 {
                if next_val >= 0.5 {
                    "On".into()
                } else {
                    "Off".into()
                }
            } else if p.num_steps > 2 {
                format!("{}", next_val.round() as i32)
            } else {
                let frac = if (p.max - p.min).abs() > 1e-6 && next_val >= 0.0 && next_val <= 1000.0
                {
                    p.min + (next_val / 1000.0) * (p.max - p.min)
                } else {
                    next_val
                };
                format!("{:.2}", frac)
            }
        } else {
            format!("{:.2}", next_val)
        };

        g.wmsd_values
            .insert((*addr, mode), (next_val, next_text.clone()));
        if mode != 0 {
            g.wmsd_values
                .insert((*addr, 0), (next_val, next_text.clone()));
        }

        // Keep core strip/global snapshot consistent when standard controls are mutated via WmsdSet
        let id = TrackId {
            track_type: addr.tt,
            index: addr.track,
        };
        if addr.tt == 8 && addr.track == 0 && addr.group == 14 && addr.sec_type == -1 {
            if addr.cid == 0 {
                g.global.talk = next_val >= 0.5;
            } else if addr.cid == 1 {
                g.global.talk_preset = Some((next_val.round().clamp(0.0, 7.0)) as u8);
            }
        } else if addr.tt == 7 && addr.track == 0 && addr.group == 12 && addr.sec_type == -1 && addr.cid == 0 {
            g.global.cue.solo_behavior = next_val.round().clamp(0.0, 3.0) as u8;
        } else if let Some(strip) = g.strips.get_mut(&id) {
            match (addr.group, addr.sec_type, addr.sec_idx, addr.cid) {
                (8, -1, -1, -1) if !next_text.is_empty() => strip.name = next_text.clone(),
                (7, -1, -1, 0) => strip.fader_db = (next_val as f32).clamp(-144.0, 10.0),
                (7, -1, -1, 11) => strip.mute = next_val >= 0.5,
                (7, -1, -1, 10) => strip.solo = next_val >= 0.5,
                (7, -1, -1, 6) => strip.pan = (next_val as f32 / 45.0).clamp(-1.0, 1.0),
                (5, aux, -1, 8) if aux >= 0 => {
                    if let Some(s) = strip.sends.iter_mut().find(|s| s.aux_index == aux as u16) {
                        s.src = Some((next_val.round().clamp(0.0, 3.0)) as u8);
                    }
                }
                _ => {}
            }
        }
        g.rev += 1;

        Ok(WmsdValueEntry {
            addr: *addr,
            mode,
            ok: true,
            value: next_val,
            text: next_text,
        })
    }
}

/// Simple in-memory backend backed directly by [`MixerStore`] (for simulator and unit tests).
pub struct StoreOnlyBackend {
    store: Arc<MixerStore>,
}

impl StoreOnlyBackend {
    pub fn new(store: Arc<MixerStore>) -> Self {
        Self { store }
    }
}

impl MixerBackend for StoreOnlyBackend {
    fn apply_op(&self, op: &MixerOp) -> Result<Vec<StatePatch>, String> {
        self.store.apply_op(op).map(|(_, patches)| patches)
    }

    fn set_meter_subscriptions(&self, _tracks: &[TrackId]) {}

    fn wmsd_batch_get(&self, items: &[WmsdQueryItem]) -> Result<Vec<WmsdValueEntry>, String> {
        Ok(self.store.wmsd_batch_get(items))
    }

    fn wmsd_batch_get_props(&self, addrs: &[WmsdAddr]) -> Result<Vec<WmsdPropsEntry>, String> {
        Ok(self.store.wmsd_batch_get_props(addrs))
    }

    fn wmsd_enum_plugin_params(
        &self,
        track: TrackId,
        slot: u8,
    ) -> Result<WmsdPluginParamsSnapshot, String> {
        self.store.wmsd_enum_plugin_params(track, slot)
    }

    fn wmsd_set(
        &self,
        addr: &WmsdAddr,
        mode: i32,
        value: Option<f64>,
        text: Option<&str>,
    ) -> Result<WmsdValueEntry, String> {
        self.store.wmsd_set(addr, mode, value, text)
    }
}

/// Parse LV1's WMSD topology array: 8-byte slots of `{ i32 count, [u8; 4] fourcc }`.
pub fn parse_wmsd_topology(raw: &[u8]) -> Vec<TrackGroupInfo> {
    let mut out = Vec::new();
    for (idx, chunk) in raw.chunks_exact(8).enumerate() {
        let count = i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let tag_bytes = [chunk[7], chunk[6], chunk[5], chunk[4]];
        let printable = tag_bytes.iter().all(|b| (0x20..=0x7e).contains(b));
        if count > 0 && count <= 512 && printable {
            let tag = String::from_utf8_lossy(&tag_bytes).trim().to_string();
            if !tag.is_empty() {
                out.push(TrackGroupInfo {
                    track_type: idx,
                    count,
                    tag,
                });
            }
        }
    }
    out
}

/// Parse a display dB string from LV1 (e.g. `"-6.3"`, `"+2.0 dB"`, `"-inf"`).
pub fn parse_display_db(text: &str) -> Option<f32> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("inf") || lower == "-oo" {
        return Some(-144.0);
    }
    let mut num = String::new();
    let mut started = false;
    for ch in trimmed.chars() {
        if !started {
            if ch == '-' || ch == '+' || ch.is_ascii_digit() || ch == '.' {
                num.push(ch);
                started = true;
            }
        } else if ch.is_ascii_digit() || ch == '.' {
            num.push(ch);
        } else {
            break;
        }
    }
    num.parse::<f32>().ok().map(|v| v.clamp(-144.0, 12.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lv1_topology_slots() {
        let mut buf = vec![0u8; 26 * 8];
        buf[0..4].copy_from_slice(&64i32.to_le_bytes());
        buf[4..8].copy_from_slice(b"HCCM");
        let off2 = 2 * 8;
        buf[off2..off2 + 4].copy_from_slice(&8i32.to_le_bytes());
        buf[off2 + 4..off2 + 8].copy_from_slice(b"UACM");

        let groups = parse_wmsd_topology(&buf);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].tag, "MCCH");
        assert_eq!(groups[1].tag, "MCAU");
    }

    #[test]
    fn roundtrips_meter_datagram() {
        let samples = vec![
            MeterSample {
                track: TrackId {
                    track_type: 0,
                    index: 1,
                },
                db_l: -12.3,
                db_r: -8.7,
                clip_l: false,
                clip_r: true,
            },
            MeterSample {
                track: TrackId {
                    track_type: 25,
                    index: 0,
                },
                db_l: -144.0,
                db_r: 0.0,
                clip_l: false,
                clip_r: false,
            },
        ];
        let encoded = encode_meter_datagram(42, &samples);
        assert_eq!(encoded.len(), 7 + 2 * METER_ENTRY_BYTES);
        let (seq, decoded) = decode_meter_datagram(&encoded).expect("valid datagram");
        assert_eq!(seq, 42);
        assert_eq!(decoded.len(), 2);
        assert!((decoded[0].db_l - (-12.3)).abs() < 0.05);
        assert!(!decoded[0].clip_l);
        assert!(decoded[0].clip_r);
    }

    #[test]
    fn parses_lv1_display_db_strings() {
        assert_eq!(parse_display_db("-6.3"), Some(-6.3));
        assert_eq!(parse_display_db("+2.5 dB"), Some(2.5));
        assert_eq!(parse_display_db("-inf"), Some(-144.0));
        assert_eq!(parse_display_db("0.0"), Some(0.0));
        assert_eq!(parse_display_db(""), None);
    }

    #[test]
    fn mute_groups_and_clear_solos_work_idempotently() {
        let store = MixerStore::new();
        let t0 = TrackId { track_type: 0, index: 0 };
        let t1 = TrackId { track_type: 0, index: 1 };
        store.seed_strips(vec![
            StripState::basic(t0, "Channel 1", -6.0, false, true, 0.0),
            StripState::basic(t1, "Channel 2", -12.0, false, true, 0.0),
        ]);

        let (_, patches) = store
            .apply_op(&MixerOp::SetMuteGroup {
                group: 2,
                muted: true,
            })
            .unwrap();
        assert_eq!(patches.len(), 1);
        assert!(store.snapshot().2[2]);

        let (_, cleared) = store.apply_op(&MixerOp::ClearAllSolos).unwrap();
        assert_eq!(cleared.len(), 2);
        assert!(store.soloed_tracks().is_empty());
    }

    #[test]
    fn roundtrips_extended_meter_datagram_v2() {
        let samples = vec![MeterExtSample {
            track: TrackId {
                track_type: 0,
                index: 3,
            },
            db_l: -6.4,
            db_r: -7.2,
            clip_l: true,
            clip_r: false,
            in_l: -12.1,
            in_r: -11.8,
            in_clip_l: false,
            in_clip_r: true,
            gate_gr: -18.5,
            comp_gr: -4.2,
            lim_gr: -1.1,
            comb_gr: -5.3,
            automix_gr: -2.0,
        }];
        let encoded = encode_meter_datagram_v2(99, &samples);
        assert_eq!(encoded.len(), 7 + METER_V2_ENTRY_BYTES);
        assert_eq!(encoded[0], DGRAM_TAG_METERS_V2);
        let (seq, decoded) = decode_meter_datagram_v2(&encoded).expect("valid v2 datagram");
        assert_eq!(seq, 99);
        assert_eq!(decoded.len(), 1);
        let s = decoded[0];
        assert_eq!(s.track, TrackId { track_type: 0, index: 3 });
        assert!((s.db_l - (-6.4)).abs() < 0.05);
        assert!((s.in_l - (-12.1)).abs() < 0.05);
        assert!((s.gate_gr - (-18.5)).abs() < 0.05);
        assert!((s.comp_gr - (-4.2)).abs() < 0.05);
        assert!((s.lim_gr - (-1.1)).abs() < 0.05);
        assert!((s.comb_gr - (-5.3)).abs() < 0.05);
        assert!((s.automix_gr - (-2.0)).abs() < 0.05);
        assert!(s.clip_l && !s.clip_r && !s.in_clip_l && s.in_clip_r);
    }

    #[test]
    fn wmsd_write_guard_blocks_mix_buss_and_ui_groups() {
        let mk = |group, sec_type, sec_idx, cid| WmsdAddr {
            tt: 0,
            track: 0,
            group,
            sec_type,
            sec_idx,
            cid,
        };
        // Hard red lines: Mix Buss (group=0, cid=21) and UI/window groups (6, 9, 19)
        assert!(!is_wmsd_write_allowed(&mk(0, -1, -1, 21)));
        assert!(!is_wmsd_write_allowed(&mk(6, -1, -1, 0)));
        assert!(!is_wmsd_write_allowed(&mk(9, -1, -1, 0)));
        assert!(!is_wmsd_write_allowed(&mk(19, -1, -1, 0)));
        // Read-only groups (10 latency, 18 color) and plugin UI selection/window (group=4 cid=9/10)
        assert!(!is_wmsd_write_allowed(&mk(10, -1, -1, 4)));
        assert!(!is_wmsd_write_allowed(&mk(18, -1, -1, -1)));
        assert!(!is_wmsd_write_allowed(&mk(4, 0, -1, 9)));
        assert!(!is_wmsd_write_allowed(&mk(4, 0, -1, 10)));
        assert!(!is_wmsd_write_allowed(&mk(4, 0, -1, 11))); // cid=11 requires sec_idx >= 0
        assert!(!is_wmsd_write_allowed(&mk(4, 8, -1, 3))); // slot 8 out of range

        // Allowed mixing & DSP controls
        assert!(is_wmsd_write_allowed(&mk(0, -1, -1, 8))); // Trim / Input Fader
        assert!(is_wmsd_write_allowed(&mk(0, -1, -1, 6))); // Stereo Link
        assert!(is_wmsd_write_allowed(&mk(1, 1, -1, 2))); // Filter LPF freq
        assert!(is_wmsd_write_allowed(&mk(2, 2, -1, 3))); // Dynamics Comp thresh
        assert!(is_wmsd_write_allowed(&mk(3, 1, -1, 2))); // EQ Band1 freq
        assert!(is_wmsd_write_allowed(&mk(4, 2, -1, 3))); // Rack Bypass
        assert!(is_wmsd_write_allowed(&mk(4, 2, -1, 4))); // Rack Disable
        assert!(is_wmsd_write_allowed(&mk(4, 2, 5, 11))); // Universal Plugin Param
        assert!(is_wmsd_write_allowed(&mk(5, 0, -1, 8))); // Aux Send Tap
        assert!(is_wmsd_write_allowed(&mk(7, -1, -1, 0))); // Output Fader
        assert!(is_wmsd_write_allowed(&mk(8, -1, -1, -1))); // Strip Name
        assert!(is_wmsd_write_allowed(&mk(11, -1, -1, 0))); // Monitor
        assert!(is_wmsd_write_allowed(&mk(12, -1, -1, 0))); // Cue
        assert!(is_wmsd_write_allowed(&mk(13, 0, -1, 2))); // Matrix Input
        assert!(is_wmsd_write_allowed(&mk(14, -1, -1, 0))); // Talkback
        assert!(is_wmsd_write_allowed(&mk(15, -1, -1, 0))); // ExtInsert
        assert!(is_wmsd_write_allowed(&mk(17, -1, -1, 2))); // Group Pre/Post FX
        assert!(!is_wmsd_write_allowed(&mk(17, -1, -1, 0))); // Other group 17 cids blocked
        assert!(is_wmsd_write_allowed(&mk(21, -1, -1, 0))); // 31-band GEQ
    }

    #[test]
    fn wmsd_subscription_filtering_and_store_roundtrip() {
        let store = MixerStore::new();
        let ch0 = TrackId {
            track_type: 0,
            index: 0,
        };
        store.seed_strips(vec![StripState::basic(ch0, "Lead", -6.0, false, false, 0.0)]);
        let slot_name = WmsdAddr {
            tt: 0,
            track: 0,
            group: 4,
            sec_type: 2,
            sec_idx: -1,
            cid: 6,
        };
        let slot_subcomp = WmsdAddr { cid: 1, ..slot_name };
        let param0 = WmsdAddr {
            sec_idx: 0,
            cid: 11,
            ..slot_name
        };
        store.set_wmsd_value(slot_name, 0, 1.0, "EMO-Q4");
        store.set_wmsd_value(slot_subcomp, 0, 1.0, "MQ4S");
        store.set_wmsd_value(param0, 0, 500.0, "1000");
        store.set_wmsd_props(WmsdPropsEntry {
            addr: param0,
            ok: true,
            name: "Band1 Frq-L".into(),
            min: 20.0,
            max: 20000.0,
            step: 1.0,
            flags: 0,
            num_steps: 0,
        });

        // Enumerate plugin params
        let snap = store.wmsd_enum_plugin_params(ch0, 2).unwrap();
        assert_eq!(snap.plugin_name, "EMO-Q4");
        assert_eq!(snap.subcomp, "MQ4S");
        assert_eq!(snap.params.len(), 1);
        assert_eq!(snap.params[0].name, "Band1 Frq-L");

        // Write guard rejects Mix Buss (group=0, cid=21)
        let mix_buss = WmsdAddr {
            tt: 2,
            track: 0,
            group: 0,
            sec_type: -1,
            sec_idx: -1,
            cid: 21,
        };
        assert!(store.wmsd_set(&mix_buss, 0, Some(1.0), None).is_err());

        // Valid write succeeds and updates value
        let updated = store.wmsd_set(&param0, 0, Some(750.0), None).unwrap();
        assert!(updated.ok);
        assert_eq!(updated.value, 750.0);

        // Subscription filter only matches subscribed track & group
        let subs = vec![WmsdSubscription {
            tracks: vec![ch0],
            groups: vec![4],
        }];
        let other = WmsdValueEntry {
            addr: WmsdAddr {
                tt: 0,
                track: 1,
                group: 4,
                sec_type: 0,
                sec_idx: -1,
                cid: 3,
            },
            mode: 0,
            ok: true,
            value: 1.0,
            text: "On".into(),
        };
        let filtered = filter_wmsd_events(&subs, &[updated.clone(), other]);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].addr, param0);
    }

    #[test]
    fn plugin_graph_datagram_roundtrip_and_thinning() {
        let track = TrackId {
            track_type: 0,
            index: 3,
        };
        let dense_pts: Vec<(f32, f32)> = (0..400)
            .map(|i| (i as f32 * 1.5, 100.0 + (i as f32 * 0.1).sin() * 40.0))
            .collect();
        let frame = PluginGraphFrame {
            track,
            slot: 2,
            frame_x: 24,
            frame_y: 48,
            frame_w: 600,
            frame_h: 240,
            primitives: vec![
                PluginGraphPrimitive {
                    is_fill: true,
                    stroke_width: 1.5,
                    rgba: [40, 190, 255, 96],
                    points: dense_pts,
                },
                PluginGraphPrimitive {
                    is_fill: false,
                    stroke_width: 2.0,
                    rgba: [255, 220, 60, 255],
                    points: vec![(0.0, 120.0), (300.0, 60.0), (600.0, 120.0)],
                },
            ],
        };
        let encoded = encode_plugin_graph_datagram(77, &frame);
        assert!(encoded.len() <= MAX_PLUGIN_GRAPH_DGRAM_BYTES);
        assert_eq!(encoded[0], DGRAM_TAG_PLUGIN_GRAPH);

        let (seq, decoded) = decode_plugin_graph_datagram(&encoded).expect("valid decode");
        assert_eq!(seq, 77);
        assert_eq!(decoded.track, track);
        assert_eq!(decoded.slot, 2);
        assert_eq!(decoded.frame_x, 24);
        assert_eq!(decoded.frame_y, 48);
        assert_eq!(decoded.frame_w, 600);
        assert_eq!(decoded.frame_h, 240);
        assert_eq!(decoded.primitives.len(), 2);
        assert!(decoded.primitives[0].is_fill);
        assert!(decoded.primitives[0].points.len() <= 160);
        assert!(!decoded.primitives[1].is_fill);
        assert_eq!(decoded.primitives[1].rgba, [255, 220, 60, 255]);
        assert!((decoded.primitives[1].points[1].0 - 300.0).abs() < 0.1);
        assert!((decoded.primitives[1].points[1].1 - 60.0).abs() < 0.1);
    }

    #[test]
    fn apply_patch_changes_updates_assignments_and_flags() {
        let store = MixerStore::new();
        let dev = PatchDeviceInfo {
            gender: PatchDeviceGender::Io,
            assign_idx: 0,
            mac: "00:1a:2b:3c:4d:01".into(),
            name: "StageGrid 4000".into(),
            model: "StageGrid 4000".into(),
            online: true,
            in_channels: vec![PatchChannelInfo {
                index: 0,
                short_name: "ML 1".into(),
                friendly_name: "Mic/Line 1".into(),
                domain: "Analog".into(),
                connector: "Mic/Line".into(),
                label: "1".into(),
            }],
            out_channels: vec![PatchChannelInfo {
                index: 0,
                short_name: "LO 1".into(),
                friendly_name: "Line Out 1".into(),
                domain: "Analog".into(),
                connector: "Line".into(),
                label: "1".into(),
            }],
        };
        let ep_hw_in0 = PatchEndpoint {
            track_type: 10,
            track_idx: 0,
            group: 0,
            sec_type: -1,
            sec_idx: 0,
            cid: -1,
            extra: 0,
        };
        let ep_hw_in1 = PatchEndpoint {
            sec_idx: 1,
            ..ep_hw_in0
        };
        let ep_ch0_a_l = PatchEndpoint {
            track_type: 0,
            track_idx: 0,
            group: 0,
            sec_type: 0,
            sec_idx: 0,
            cid: -1,
            extra: 0,
        };
        let initial_asgn = PatchAssignment {
            src: ep_hw_in0,
            dst: ep_ch0_a_l,
            flags: 0,
        };
        let replacement_asgn = PatchAssignment {
            src: ep_hw_in1,
            dst: ep_ch0_a_l,
            flags: 0,
        };

        assert!(store
            .set_patch(PatchSnapshot {
                devices: vec![dev.clone()],
                assignments: vec![initial_asgn],
            })
            .is_some());
        // Setting identical patch returns None (no spurious delta)
        assert!(store
            .set_patch(PatchSnapshot {
                devices: vec![dev],
                assignments: vec![initial_asgn],
            })
            .is_none());

        // Overwrite: unassign old + assign new
        let op = MixerOp::ApplyPatchChanges {
            unassign: vec![initial_asgn],
            assign: vec![replacement_asgn],
        };
        let (_, patches) = store.apply_op(&op).expect("apply patch changes");
        assert_eq!(patches.len(), 1);
        match &patches[0] {
            StatePatch::PatchUpdated { patch } => {
                assert_eq!(patch.devices.len(), 1);
                assert_eq!(patch.assignments, vec![replacement_asgn]);
            }
            other => panic!("unexpected patch variant: {other:?}"),
        }

        // Updating flags on existing assignment does not duplicate it
        let updated_flags = PatchAssignment {
            flags: 1,
            ..replacement_asgn
        };
        store
            .apply_op(&MixerOp::ApplyPatchChanges {
                unassign: vec![],
                assign: vec![updated_flags],
            })
            .expect("update flags");
        assert_eq!(store.patch().assignments, vec![updated_flags]);
        assert_eq!(store.full_snapshot().patch.assignments, vec![updated_flags]);
    }
}
