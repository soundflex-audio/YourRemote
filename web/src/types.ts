export interface TrackId {
  track_type: number;
  index: number;
}

export interface InputSectionState {
  bank?: number;
  preamp_gain_l?: number;
  preamp_gain_r?: number;
  phantom_l?: boolean;
  phantom_r?: boolean;
  polarity_l?: boolean;
  polarity_r?: boolean;
  trim_l?: number;
  trim_r?: number;
}

export interface AuxBusInfo {
  aux_index: number;
  track: TrackId;
  name: string;
  channels: number;
  color_index: number;
}

export interface SendState {
  aux_index: number;
  on: boolean;
  level_db: number;
  pan?: number;
  /** Tap point (0=INP green, 1=PRE purple, 2=PST orange, 3=PSP cyan). */
  src?: number;
}

export interface MatrixInputState {
  slot: number;
  bypass: boolean;
  gain_db: number;
}

export interface InternalRoute {
  src: TrackId;
  dst: TrackId;
  dst_slot?: number;
  tap_point?: number;
}

export interface RouteTargets {
  mains: StripState[];
  groups: StripState[];
  matrices: StripState[];
  dcas: StripState[];
}

export interface StripState {
  id: TrackId;
  name: string;
  fader_db: number;
  mute: boolean;
  solo: boolean;
  pan: number;
  pan_width?: number;
  pan_rotate?: number;
  mix_buss_mode?: boolean;
  input_fader_db?: number;
  color_index: number;
  channels: number;
  input?: InputSectionState;
  sends?: SendState[];
  matrix_inputs?: MatrixInputState[];
}

export interface MeterSample {
  track: TrackId;
  dbL: number;
  dbR: number;
  clipL: boolean;
  clipR: boolean;
}

export interface MeterReading {
  dbL: number;
  dbR: number;
  clipL: boolean;
  clipR: boolean;
}

export interface MeterExtReading extends MeterReading {
  inL: number;
  inR: number;
  inClipL: boolean;
  inClipR: boolean;
  gateGr: number;
  compGr: number;
  limGr: number;
  combGr: number;
  automixGr: number;
}

export interface MeterExtSample extends MeterExtReading {
  track: TrackId;
}

export interface WmsdAddr {
  tt: number;
  track: number;
  group: number;
  sec_type?: number;
  sec_idx?: number;
  cid?: number;
}

export interface WmsdQueryItem extends WmsdAddr {
  mode?: number;
}

export interface WmsdValueEntry {
  tt: number;
  track: number;
  group: number;
  sec_type: number;
  sec_idx: number;
  cid: number;
  mode: number;
  ok: boolean;
  value: number;
  text: string;
}

export interface WmsdPropsEntry {
  tt: number;
  track: number;
  group: number;
  sec_type: number;
  sec_idx: number;
  cid: number;
  ok: boolean;
  name: string;
  min: number;
  max: number;
  step: number;
  flags: number;
  num_steps: number;
}

export interface PluginParamOption {
  value: number;
  label: string;
}

export interface PluginParamEntry {
  param_idx: number;
  name: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  flags: number;
  num_steps: number;
  options?: PluginParamOption[];
}

export interface WmsdSubscription {
  /** Empty means all tracks. */
  tracks: TrackId[];
  groups: number[];
}

export interface CustomLayerDef {
  name: string;
  slots: Array<TrackId | null>;
}

export interface CustomLayoutsState {
  mixer1: CustomLayerDef[];
  mixer2: CustomLayerDef[];
}

export interface SpillGroup {
  owner: TrackId;
  members: TrackId[];
}

export interface PatchChannelInfo {
  index: number;
  short_name: string;
  friendly_name: string;
  domain?: string;
  connector?: string;
  label?: string;
}

export type PatchDeviceGender = 'io' | 'driver';

export interface PatchDeviceInfo {
  gender: PatchDeviceGender;
  assign_idx: number;
  mac: string;
  name: string;
  model: string;
  online: boolean;
  in_channels: PatchChannelInfo[];
  out_channels: PatchChannelInfo[];
}

export interface PatchEndpoint {
  track_type: number;
  track_idx: number;
  group: number;
  sec_type: number;
  sec_idx: number;
  cid: number;
  extra: number;
}

export interface PatchAssignment {
  src: PatchEndpoint;
  dst: PatchEndpoint;
  flags: number;
}

export interface PatchSnapshot {
  devices: PatchDeviceInfo[];
  assignments: PatchAssignment[];
}

export interface SceneInfo {
  index: number;
  name: string;
  notes?: string;
  locked?: boolean;
  hot?: boolean;
}

export interface ScenesState {
  list: SceneInfo[];
  current?: number | null;
  dirty?: boolean;
  undo_count?: number;
}

export interface SnapshotFilterEntry {
  track: TrackId;
  enabled?: boolean;
  filters: number[];
  use_global: boolean;
}

export interface ShowFiltersState {
  recall_safe_global: number[];
  recall_safe_tracks: SnapshotFilterEntry[];
  scope_scene_index?: number | null;
  scope_global: number[];
  scope_tracks: SnapshotFilterEntry[];
}

export interface SessionHistoryItem {
  name: string;
  timestamp?: string;
  notes?: string;
}

export interface SessionInfoState {
  name: string;
  notes?: string;
  dirty?: boolean;
  history: SessionHistoryItem[];
}

export interface ServerHealthInfo {
  slot: number;
  name: string;
  online: boolean;
  cpu_pct: number;
  cpu_cores?: number[];
  mem_used_pct: number;
  temp_c?: number | null;
  drop_count?: number;
}

export interface SystemHealthState {
  sample_rate_hz: number;
  clock_master: string;
  soundgrid_status: number;
  host_locked: boolean;
  servers: ServerHealthInfo[];
  offline_devices: string[];
}

export type MixerSettingKey =
  | 'plugin_delay_comp'
  | 'delay_group_scheme'
  | 'mute_mode'
  | 'mute_pos'
  | 'auto_save_on_snapshot_edit';

export interface MixerSettingsState {
  tempo_bpm: number;
  sync_tempo: boolean;
  plugin_delay_comp: boolean;
  delay_group_scheme: number;
  mute_mode: number;
  mute_pos: number;
  auto_save_on_snapshot_edit: boolean;
}

export interface UserKeyInfo {
  index: number;
  label: string;
  default_name: string;
  custom_name: string;
  action_type: number;
  color_index: number;
  assigned: boolean;
  active: boolean;
}

export interface UserKeysState {
  keys: UserKeyInfo[];
}

export interface SnapshotFilterDef {
  id: number;
  key: string;
  label: string;
  group: 'input' | 'processing' | 'mix' | 'routing' | 'fx' | 'mon' | 'global';
}

/** Official LV1 snapshot_settings_filters catalog (IDs 0..63). */
export const SNAPSHOT_FILTER_CATALOG: ReadonlyArray<SnapshotFilterDef> = [
  { id: 0, key: 'Preamp', label: 'Preamp', group: 'input' },
  { id: 2, key: 'ChTrim', label: 'Ch Trim', group: 'input' },
  { id: 4, key: 'GrpTrim', label: 'Grp Trim', group: 'input' },
  { id: 27, key: 'InputAB', label: 'Input A/B', group: 'input' },
  { id: 13, key: 'Filters', label: 'Filters', group: 'processing' },
  { id: 1, key: 'EQ', label: 'EQ', group: 'processing' },
  { id: 3, key: 'Dynamics', label: 'Dynamics', group: 'processing' },
  { id: 19, key: 'Dugan', label: 'Dugan', group: 'processing' },
  { id: 20, key: 'Rack On', label: 'Rack On', group: 'processing' },
  { id: 26, key: 'BypassRack', label: 'Bypass Rack', group: 'processing' },
  { id: 5, key: 'Plugin1', label: 'Slot 1', group: 'processing' },
  { id: 6, key: 'Plugin2', label: 'Slot 2', group: 'processing' },
  { id: 7, key: 'Plugin3', label: 'Slot 3', group: 'processing' },
  { id: 8, key: 'Plugin4', label: 'Slot 4', group: 'processing' },
  { id: 9, key: 'Plugin5', label: 'Slot 5', group: 'processing' },
  { id: 10, key: 'Plugin6', label: 'Slot 6', group: 'processing' },
  { id: 11, key: 'Plugin7', label: 'Slot 7', group: 'processing' },
  { id: 12, key: 'Plugin8', label: 'Slot 8', group: 'processing' },
  { id: 17, key: 'Fader', label: 'Fader', group: 'mix' },
  { id: 16, key: 'Mute', label: 'Mute', group: 'mix' },
  { id: 14, key: 'Pan', label: 'Pan', group: 'mix' },
  { id: 15, key: 'Names', label: 'Names', group: 'mix' },
  { id: 21, key: 'Output', label: 'Output', group: 'routing' },
  { id: 28, key: 'OutputAB', label: 'Output A/B', group: 'routing' },
  { id: 18, key: 'Route', label: 'Route', group: 'routing' },
  { id: 54, key: 'LinkRoute', label: 'Link Route', group: 'routing' },
  { id: 55, key: 'MuteGrpRoute', label: 'Mute Grp Route', group: 'routing' },
  { id: 29, key: 'MuteGrps', label: 'Mute Groups', group: 'global' },
  { id: 23, key: 'Tempo', label: 'Tempo', group: 'global' },
  { id: 30, key: 'Aux_1', label: 'FX 1', group: 'fx' },
  { id: 31, key: 'Aux_2', label: 'FX 2', group: 'fx' },
  { id: 32, key: 'Aux_3', label: 'FX 3', group: 'fx' },
  { id: 33, key: 'Aux_4', label: 'FX 4', group: 'fx' },
  { id: 34, key: 'Aux_5', label: 'FX 5', group: 'fx' },
  { id: 35, key: 'Aux_6', label: 'FX 6', group: 'fx' },
  { id: 36, key: 'Aux_7', label: 'FX 7', group: 'fx' },
  { id: 37, key: 'Aux_8', label: 'FX 8', group: 'fx' },
  { id: 38, key: 'Mon_1', label: 'Mon 1', group: 'mon' },
  { id: 39, key: 'Mon_2', label: 'Mon 2', group: 'mon' },
  { id: 40, key: 'Mon_3', label: 'Mon 3', group: 'mon' },
  { id: 41, key: 'Mon_4', label: 'Mon 4', group: 'mon' },
  { id: 42, key: 'Mon_5', label: 'Mon 5', group: 'mon' },
  { id: 43, key: 'Mon_6', label: 'Mon 6', group: 'mon' },
  { id: 44, key: 'Mon_7', label: 'Mon 7', group: 'mon' },
  { id: 45, key: 'Mon_8', label: 'Mon 8', group: 'mon' },
  { id: 46, key: 'Mon_9', label: 'Mon 9', group: 'mon' },
  { id: 47, key: 'Mon_10', label: 'Mon 10', group: 'mon' },
  { id: 48, key: 'Mon_11', label: 'Mon 11', group: 'mon' },
  { id: 49, key: 'Mon_12', label: 'Mon 12', group: 'mon' },
  { id: 50, key: 'Mon_13', label: 'Mon 13', group: 'mon' },
  { id: 51, key: 'Mon_14', label: 'Mon 14', group: 'mon' },
  { id: 52, key: 'Mon_15', label: 'Mon 15', group: 'mon' },
  { id: 53, key: 'Mon_16', label: 'Mon 16', group: 'mon' },
  { id: 56, key: 'Mon_17', label: 'Mon 17', group: 'mon' },
  { id: 57, key: 'Mon_18', label: 'Mon 18', group: 'mon' },
  { id: 58, key: 'Mon_19', label: 'Mon 19', group: 'mon' },
  { id: 59, key: 'Mon_20', label: 'Mon 20', group: 'mon' },
  { id: 60, key: 'Mon_21', label: 'Mon 21', group: 'mon' },
  { id: 61, key: 'Mon_22', label: 'Mon 22', group: 'mon' },
  { id: 62, key: 'Mon_23', label: 'Mon 23', group: 'mon' },
  { id: 63, key: 'Mon_24', label: 'Mon 24', group: 'mon' },
];

export type CueSourceCategory = 'inputs' | 'groups' | 'fx' | 'mon' | 'mains' | 'matrix';

export interface CueSettingsState {
  operation_mode: number;
  solo_behavior: number;
  source_inputs: number;
  source_groups: number;
  source_fx: number;
  source_mon: number;
  source_mains: number;
  source_matrix: number;
  source_alternate: number;
  alternate_track?: TrackId | null;
}

export interface GlobalControlsState {
  talk: boolean;
  talk_preset?: number | null;
  mute_all: boolean;
  cue?: CueSettingsState;
}

export type BankMode = 'factory' | 'custom' | 'spill';
export type TopBayMode = 'off' | 'input' | 'fx' | 'mon1' | 'mon2' | 'mon3' | 'route';
export type MixerViewId = 0 | 1;

export type MixerOp =
  | { op: 'set_fader'; track: TrackId; db: number }
  | { op: 'set_mute'; track: TrackId; muted: boolean }
  | { op: 'set_solo'; track: TrackId; solo: boolean }
  | { op: 'set_pan'; track: TrackId; pan: number }
  | { op: 'set_pan_width'; track: TrackId; width: number }
  | { op: 'set_pan_rotate'; track: TrackId; rotate: number }
  | { op: 'set_strip_name'; track: TrackId; name: string }
  | { op: 'set_input_fader'; track: TrackId; db: number }
  | { op: 'set_input_bank'; track: TrackId; bank: number }
  | { op: 'set_preamp_gain'; track: TrackId; leg: number; db: number }
  | { op: 'set_phantom'; track: TrackId; leg: number; enabled: boolean }
  | { op: 'set_polarity'; track: TrackId; leg: number; inverted: boolean }
  | { op: 'set_trim'; track: TrackId; leg: number; db: number }
  | { op: 'set_mute_group'; group: number; muted: boolean }
  | { op: 'clear_all_solos' }
  | { op: 'set_talk'; active: boolean }
  | { op: 'set_talk_preset'; preset: number }
  | { op: 'set_mute_all'; muted: boolean }
  | { op: 'recall_scene'; index: number }
  | { op: 'store_scene' }
  | { op: 'set_send_on'; track: TrackId; aux_index: number; on: boolean }
  | { op: 'set_send_level'; track: TrackId; aux_index: number; db: number }
  | { op: 'set_send_pan'; track: TrackId; aux_index: number; pan: number }
  | { op: 'set_internal_route'; src: TrackId; dst: TrackId; assigned: boolean }
  | { op: 'apply_patch_changes'; unassign: PatchAssignment[]; assign: PatchAssignment[] }
  | { op: 'set_matrix_input_bypass'; track: TrackId; slot: number; bypass: boolean }
  | { op: 'set_matrix_input_gain'; track: TrackId; slot: number; db: number }
  | { op: 'set_strip_color'; track: TrackId; color_index: number }
  | { op: 'set_cue_operation_mode'; mode: number }
  | { op: 'set_cue_source_by_category'; category: CueSourceCategory; tap: number }
  | { op: 'set_cue_alternate_source'; tap: number }
  | { op: 'set_cue_alternate_track'; track: TrackId | null }
  | { op: 'set_tempo'; bpm: number }
  | { op: 'set_sync_tempo'; enabled: boolean }
  | { op: 'set_mixer_setting'; key: MixerSettingKey; value: number }
  | { op: 'identify_device'; mac: string; active: boolean }
  | { op: 'new_scene'; after_index: number | null; name: string }
  | { op: 'rename_scene'; index: number; name: string }
  | { op: 'set_scene_notes'; index: number; notes: string }
  | { op: 'duplicate_scene'; source_index: number; target_index: number | null }
  | { op: 'delete_scene'; index: number }
  | { op: 'undo_scene' }
  | { op: 'set_scene_lock'; index: number; locked: boolean }
  | { op: 'set_recall_safe_filter'; track: TrackId | null; filter_id: number; enabled: boolean }
  | { op: 'set_recall_safe_track'; track: TrackId; enabled: boolean; use_global: boolean }
  | { op: 'set_scene_scope_filter'; scene_index: number; track: TrackId | null; filter_id: number; enabled: boolean }
  | { op: 'set_scene_scope_track'; scene_index: number; track: TrackId; enabled: boolean; use_global: boolean }
  | { op: 'load_scene_scope'; scene_index: number }
  | { op: 'save_session' }
  | { op: 'set_session_notes'; notes: string }
  | { op: 'trigger_user_key'; index: number }
  | { op: 'set_custom_layer_slot'; view: number; page: number; slot: number; track: TrackId | null }
  | { op: 'swap_custom_layer_slots'; view: number; page: number; slot_a: number; slot_b: number }
  | { op: 'rename_custom_layer'; view: number; page: number; name: string }
  | { op: 'clear_custom_layer'; view: number; page: number };

export interface PluginPresetItem {
  section: string;
  index: number;
  name: string;
}

export interface PluginPresetState {
  supported: boolean;
  active_setup: string;
  current_preset: string;
  presets: PluginPresetItem[];
}

export type PluginPresetAction =
  | { action: 'load_preset'; section: string; index: number; name: string }
  | { action: 'set_setup'; setup: 'A' | 'B' }
  | { action: 'copy_setup' };

export interface AvailablePluginItem {
  index: number;
  name: string;
  category: string;
}

export interface PluginGraphPrimitive {
  isFill: boolean;
  strokeWidth: number;
  rgba: [number, number, number, number];
  points: Array<[number, number]>;
}

export interface PluginGraphFrame {
  seq: number;
  track: TrackId;
  slot: number;
  frameX: number;
  frameY: number;
  frameW: number;
  frameH: number;
  primitives: PluginGraphPrimitive[];
}

export type ClientReliableMsg =
  | { type: 'sync'; last_rev: number | null }
  | { type: 'command'; cmd_id: number; op: MixerOp }
  | { type: 'subscribe_meters'; tracks: TrackId[] }
  | { type: 'subscribe_ext_meters'; tracks: TrackId[] }
  | { type: 'ping'; ts_ms: number }
  | { type: 'wmsd_batch_get'; req_id: number; items: WmsdQueryItem[] }
  | { type: 'wmsd_batch_get_props'; req_id: number; addrs: WmsdAddr[] }
  | { type: 'wmsd_enum_plugin_params'; req_id: number; track: TrackId; slot: number }
  | { type: 'wmsd_get_plugin_presets'; req_id: number; track: TrackId; slot: number }
  | { type: 'wmsd_get_plugin_disabled_params'; req_id: number; track: TrackId; slot: number }
  | {
      type: 'wmsd_set_plugin_alg_param';
      req_id: number;
      track: TrackId;
      slot: number;
      param_name: string;
      real_world: number;
    }
  | { type: 'wmsd_get_plugin_graph_data'; req_id: number; track: TrackId; slot: number }
  | ({ type: 'wmsd_plugin_preset_action'; req_id: number; track: TrackId; slot: number } & PluginPresetAction)
  | {
      type: 'wmsd_set';
      req_id: number;
      addr: WmsdAddr;
      mode?: number;
      value?: number | null;
      text?: string | null;
    }
  | { type: 'wmsd_subscribe'; subs: WmsdSubscription[] }
  | { type: 'wmsd_list_available_plugins'; req_id: number; track: TrackId; slot: number }
  | {
      type: 'wmsd_load_plugin';
      req_id: number;
      track: TrackId;
      slot: number;
      plugin_index: number;
      plugin_name: string;
    }
  | { type: 'wmsd_remove_plugin'; req_id: number; track: TrackId; slot: number }
  | { type: 'subscribe_plugin_graph'; track: TrackId | null; slot: number | null }
  | { type: 'dialog_reply'; dialog_id: number; result: number };

export interface SessionPluginInfo {
  name: string;
  subcomp?: string;
}

export type StatePatch =
  | { kind: 'strip_updated'; strip: StripState }
  | { kind: 'mute_group_updated'; group: number; muted: boolean }
  | { kind: 'global_updated'; global: GlobalControlsState }
  | { kind: 'scenes_updated'; scenes: ScenesState }
  | { kind: 'custom_layouts_updated'; custom_layouts: CustomLayoutsState }
  | { kind: 'spill_groups_updated'; spill_groups: SpillGroup[] }
  | { kind: 'aux_buses_updated'; aux_buses: AuxBusInfo[] }
  | { kind: 'routes_updated'; routes: InternalRoute[] }
  | { kind: 'patch_updated'; patch: PatchSnapshot }
  | { kind: 'lv1_ready_updated'; ready: boolean }
  | { kind: 'session_plugins_updated'; session_plugins: SessionPluginInfo[] }
  | { kind: 'show_filters_updated'; show_filters: ShowFiltersState }
  | { kind: 'session_info_updated'; session_info: SessionInfoState }
  | { kind: 'system_health_updated'; system_health: SystemHealthState }
  | { kind: 'mixer_settings_updated'; mixer_settings: MixerSettingsState }
  | { kind: 'user_keys_updated'; user_keys: UserKeysState };

export type ServerReliableMsg =
  | { type: 'hello'; protocol_version: number; transport: string; rev: number }
  | {
      type: 'snapshot';
      rev: number;
      lv1_ready?: boolean;
      strips: StripState[];
      mute_groups?: boolean[];
      global?: GlobalControlsState;
      scenes?: ScenesState;
      custom_layouts?: CustomLayoutsState;
      spill_groups?: SpillGroup[];
      aux_buses?: AuxBusInfo[];
      routes?: InternalRoute[];
      patch?: PatchSnapshot;
      session_plugins?: SessionPluginInfo[];
      show_filters?: ShowFiltersState;
      session_info?: SessionInfoState;
      system_health?: SystemHealthState;
      mixer_settings?: MixerSettingsState;
      user_keys?: UserKeysState;
    }
  | { type: 'delta'; rev: number; patch: StatePatch }
  | { type: 'ack'; cmd_id: number; ok: boolean; rev: number; error: string | null }
  | { type: 'pong'; ts_ms: number; server_rev: number }
  | { type: 'wmsd_batch_result'; req_id: number; entries: WmsdValueEntry[] }
  | { type: 'wmsd_props_result'; req_id: number; entries: WmsdPropsEntry[] }
  | {
      type: 'wmsd_plugin_params';
      req_id: number;
      track: TrackId;
      slot: number;
      plugin_name: string;
      subcomp: string;
      params: PluginParamEntry[];
      disabled_params?: string[];
      param_sub_seq?: Record<string, number>;
      param_alg_states?: Record<string, number>;
      param_image_idx?: Record<string, number>;
    }
  | {
      type: 'wmsd_plugin_disabled_params';
      req_id: number;
      track: TrackId;
      slot: number;
      supported: boolean;
      disabled_params: string[];
      param_sub_seq?: Record<string, number>;
      param_alg_states?: Record<string, number>;
      param_image_idx?: Record<string, number>;
    }
  | {
      type: 'wmsd_plugin_graph_data';
      req_id: number;
      track: TrackId;
      slot: number;
      supported: boolean;
      sample_rate: number;
      curves: Array<{
        param_name: string;
        draw_class_type: number;
        top: [number, number][];
        bottom?: [number, number][];
      }>;
    }
  | {
      type: 'wmsd_plugin_presets';
      req_id: number;
      track: TrackId;
      slot: number;
      state: PluginPresetState;
    }
  | {
      type: 'wmsd_plugin_preset_action_result';
      req_id: number;
      track: TrackId;
      slot: number;
      ok: boolean;
      error: string | null;
      state: PluginPresetState | null;
    }
  | {
      type: 'wmsd_set_result';
      req_id: number;
      ok: boolean;
      error: string | null;
      entry: WmsdValueEntry | null;
    }
  | { type: 'wmsd_changed'; events: WmsdValueEntry[] }
  | {
      type: 'wmsd_available_plugins';
      req_id: number;
      track: TrackId;
      slot: number;
      plugins: AvailablePluginItem[];
    }
  | {
      type: 'wmsd_rack_op_result';
      req_id: number;
      track: TrackId;
      slot: number;
      ok: boolean;
      error: string | null;
    }
  | {
      type: 'dialog_prompt';
      dialog_id: number;
      caption: string;
      text: string;
      /** Win32 MessageBox button style (uType & 0x0F: 0=OK, 1=OKCancel, 3=YesNoCancel, 4=YesNo). */
      style: number;
    }
  | {
      type: 'dialog_dismiss';
      dialog_id: number;
    };

export interface HostDialogPrompt {
  dialog_id: number;
  caption: string;
  text: string;
  style: number;
}

export interface TransportMeta {
  port: number;
  wt_path: string;
  ws_path: string;
  cert_sha256_b64: string;
  cert_sha256_hex: string;
  cert_valid_days: number;
  san_entries: string[];
}

export const LV1_BANK_SLOTS = 16;

export interface LayerDef {
  id: string;
  label: string;
  /** Fixed 16-slot LV1 bank grid; `null` renders as an LV1 OVVEmpty slot. */
  slots: Array<StripState | null>;
  /** Non-null real strips contained in this layer. */
  strips: StripState[];
}

export function trackKey(id: TrackId): string {
  return `${id.track_type}:${id.index}`;
}

export function routeKey(src: TrackId, dst: TrackId): string {
  return `${src.track_type}:${src.index}>${dst.track_type}:${dst.index}`;
}

export function stripShortNumber(id: TrackId): string {
  const n = id.index + 1;
  switch (id.track_type) {
    case 0:
      return String(n);
    case 1:
      return `G${n}`;
    case 2:
      return `FX${n}`;
    case 3:
      return 'LR';
    case 4:
      return 'C';
    case 5:
      return 'M';
    case 6:
      return `M${n}`;
    case 7:
      return 'CUE';
    case 8:
      return 'TB';
    case 12:
      return `L${n}`;
    case 25:
      return `A${n}`;
    default:
      return String(n);
  }
}

/** True for console utility strips (Cue tt=7, Talkback tt=8) that stay out of Mixer 1/2 Factory layers. */
export function isUtilityStrip(id: TrackId): boolean {
  return id.track_type === 7 || id.track_type === 8;
}

export interface AllPageGroup {
  id: string;
  label: string;
  isUtility: boolean;
  strips: StripState[];
}

/**
 * Group all console strips into clean sections for the LV1 All (OVLA) overview page,
 * keeping Cue (tt=7) and Talkback (tt=8) separated into a dedicated utility section.
 */
export function getAllPageGroups(allStrips: StripState[]): AllPageGroup[] {
  const byTypes = (...tts: number[]) =>
    allStrips
      .filter((s) => tts.includes(s.id.track_type))
      .sort((a, b) => {
        const ai = tts.indexOf(a.id.track_type);
        const bi = tts.indexOf(b.id.track_type);
        return ai !== bi ? ai - bi : a.id.index - b.id.index;
      });

  const defs: Array<{ id: string; label: string; isUtility: boolean; strips: StripState[] }> = [
    { id: 'inputs', label: 'Channels', isUtility: false, strips: byTypes(0) },
    { id: 'groups', label: 'Groups', isUtility: false, strips: byTypes(1) },
    { id: 'fx', label: 'FX', isUtility: false, strips: byTypes(2) },
    { id: 'monitors', label: 'Monitors', isUtility: false, strips: byTypes(25) },
    { id: 'masters', label: 'Masters', isUtility: false, strips: byTypes(3, 4, 5) },
    { id: 'matrices', label: 'Matrix', isUtility: false, strips: byTypes(6) },
    { id: 'dcas', label: 'Link DCA', isUtility: false, strips: byTypes(12) },
    { id: 'utility', label: 'Cue / Talkback', isUtility: true, strips: byTypes(7, 8) },
  ];

  return defs.filter((g) => g.strips.length > 0);
}

function makeLayer(id: string, label: string, rawSlots: Array<StripState | null>): LayerDef {
  const slots: Array<StripState | null> = Array(LV1_BANK_SLOTS).fill(null);
  for (let i = 0; i < Math.min(LV1_BANK_SLOTS, rawSlots.length); i++) {
    slots[i] = rawSlots[i] ?? null;
  }
  const strips = slots.filter((s): s is StripState => s !== null);
  return { id, label, slots, strips };
}

/**
 * Group real strips from LV1 into authentic 16-slot eMotion LV1 Factory Layers:
 * - `Ch 1-16`, `Ch 17-32`, ...: sequential slots `0..15`
 * - `Grp/Fx`: Groups `1..8` on left half (`0..7`), FX `1..8` on right half (`8..15`)
 * - `Monitor`: sequential slots `0..15`
 * - `Masters`: Main buses on left half (`0..7`), Matrix `1..8` on right half (`8..15`)
 * - `Link DCA`: sequential slots `0..15`
 * Only layers that actually contain real strips are created (empty halves render as OVVEmpty).
 */
export function buildLv1Layers(
  allStrips: StripState[],
  excludeMasterLr = false,
): LayerDef[] {
  // Never mix Cue (tt=7) or Talkback (tt=8) utility strips into Mixer 1/2 Factory layers.
  const mixerStrips = allStrips.filter((s) => !isUtilityStrip(s.id));
  const byType = (tt: number) =>
    mixerStrips
      .filter((s) => s.id.track_type === tt)
      .sort((a, b) => a.id.index - b.id.index);

  const layers: LayerDef[] = [];

  // Input channels split into 16-strip banks (`Ch 1-16`, `Ch 17-32`, ...)
  const inputs = byType(0);
  for (let start = 0; start < inputs.length; start += LV1_BANK_SLOTS) {
    const slice = inputs.slice(start, start + LV1_BANK_SLOTS);
    const firstNum = slice[0].id.index + 1;
    const lastNum = firstNum + LV1_BANK_SLOTS - 1;
    layers.push(makeLayer(`ch-${firstNum}-${lastNum}`, `Ch ${firstNum}-${lastNum}`, slice));
  }

  // Groups + FX (`Grp/Fx`): LV1 puts Groups 1..8 on left half (0..7) and FX 1..8 on right half (8..15)
  const groups = byType(1);
  const fx = byType(2);
  if (groups.length > 0 || fx.length > 0) {
    if (groups.length <= 8 && fx.length <= 8) {
      const slots: Array<StripState | null> = Array(LV1_BANK_SLOTS).fill(null);
      for (let i = 0; i < groups.length; i++) slots[i] = groups[i];
      for (let i = 0; i < fx.length; i++) slots[8 + i] = fx[i];
      layers.push(makeLayer('grp-fx', 'Grp/Fx', slots));
    } else {
      if (groups.length > 0) {
        layers.push(makeLayer('groups', 'Groups', groups.slice(0, LV1_BANK_SLOTS)));
      }
      if (fx.length > 0) {
        layers.push(makeLayer('fx', 'FX', fx.slice(0, LV1_BANK_SLOTS)));
      }
    }
  }

  // Monitors (`Monitor`)
  const monitors = byType(25);
  if (monitors.length > 0) {
    if (monitors.length <= LV1_BANK_SLOTS) {
      layers.push(makeLayer('monitor', 'Monitor', monitors));
    } else {
      for (let start = 0; start < monitors.length; start += LV1_BANK_SLOTS) {
        const page = Math.floor(start / LV1_BANK_SLOTS) + 1;
        layers.push(
          makeLayer(
            `monitor-${page}`,
            `Mon ${start + 1}-${start + LV1_BANK_SLOTS}`,
            monitors.slice(start, start + LV1_BANK_SLOTS),
          ),
        );
      }
    }
  }

  // Masters: LV1 places Main buses (LR/Center/Mono) on left half (0..7) and Matrix 1..8 on right half (8..15)
  const lr = excludeMasterLr ? [] : byType(3);
  const center = byType(4);
  const mono = byType(5);
  const matrices = byType(6);
  const leftMains = [...lr, ...center, ...mono];
  if (leftMains.length > 0 || matrices.length > 0) {
    if (matrices.length <= 8) {
      const slots: Array<StripState | null> = Array(LV1_BANK_SLOTS).fill(null);
      for (let i = 0; i < Math.min(8, leftMains.length); i++) slots[i] = leftMains[i];
      for (let i = 0; i < matrices.length; i++) slots[8 + i] = matrices[i];
      layers.push(makeLayer('masters', 'Masters', slots));
    } else {
      if (leftMains.length > 0) {
        layers.push(makeLayer('masters-main', 'Masters', leftMains));
      }
      layers.push(makeLayer('masters-mtx', 'Matrix', matrices.slice(0, LV1_BANK_SLOTS)));
    }
  }

  // Link DCA
  const dcas = byType(12);
  if (dcas.length > 0) {
    layers.push(makeLayer('link-dca', 'Link DCA', dcas.slice(0, LV1_BANK_SLOTS)));
  }

  return layers;
}

/** Build the 8 LV1 Custom Layers for the active Mixer viewport (Mixer 1 and Mixer 2 are independent). */
export function buildCustomLayers(
  defs: CustomLayerDef[],
  stripsMap: Map<string, StripState>,
  mixerView: MixerViewId,
): LayerDef[] {
  const source: CustomLayerDef[] =
    defs.length > 0
      ? defs
      : Array.from({ length: 8 }, (_, idx) => ({
          name: `Page-${idx + 1}`,
          slots: Array(LV1_BANK_SLOTS).fill(null),
        }));
  return source.map((def, idx) => {
    const slots: Array<StripState | null> = Array(LV1_BANK_SLOTS).fill(null);
    for (let i = 0; i < Math.min(LV1_BANK_SLOTS, def.slots.length); i++) {
      const tid = def.slots[i];
      if (tid) {
        slots[i] = stripsMap.get(trackKey(tid)) ?? null;
      }
    }
    const strips = slots.filter((s): s is StripState => s !== null);
    return {
      id: `custom-m${mixerView + 1}-${idx}`,
      label: def.name || `Page-${idx + 1}`,
      slots,
      strips,
    };
  });
}

/**
 * Build LV1's exact 8 non-scrolling Spill pages (Page-1..Page-8) for the currently spilled
 * Link DCA (tt=12) or Group (tt=1): master fader in slot 0, followed by up to 15 members per page.
 */
export function buildSpillLayers(
  spillOwnerKey: string,
  spillGroups: SpillGroup[],
  stripsMap: Map<string, StripState>,
): LayerDef[] {
  const owner = spillOwnerKey ? stripsMap.get(spillOwnerKey) ?? null : null;
  const members: StripState[] = [];
  if (owner) {
    const sg = spillGroups.find((g) => trackKey(g.owner) === spillOwnerKey);
    if (sg) {
      const seen = new Set<string>([spillOwnerKey]);
      for (const mid of sg.members) {
        const mk = trackKey(mid);
        if (seen.has(mk)) continue;
        const st = stripsMap.get(mk);
        if (st) {
          seen.add(mk);
          members.push(st);
        }
      }
      members.sort((a, b) =>
        a.id.track_type !== b.id.track_type
          ? a.id.track_type - b.id.track_type
          : a.id.index - b.id.index,
      );
    }
  }

  const perPage = LV1_BANK_SLOTS - 1; // 15 members + 1 master slot
  return Array.from({ length: 8 }, (_, pageIdx) => {
    const slots: Array<StripState | null> = Array(LV1_BANK_SLOTS).fill(null);
    const start = pageIdx * perPage;
    const slice = members.slice(start, start + perPage);
    if (owner && (pageIdx === 0 || slice.length > 0)) {
      slots[0] = owner;
      for (let i = 0; i < slice.length; i++) {
        slots[i + 1] = slice[i];
      }
    }
    const strips = slots.filter((s): s is StripState => s !== null);
    return {
      id: `spill-p${pageIdx}`,
      label: `Page-${pageIdx + 1}`,
      slots,
      strips,
    };
  });
}
