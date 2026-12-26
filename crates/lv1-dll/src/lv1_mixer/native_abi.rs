//! Direct LV1 / WavesLib / WaveShell native memory & vtable ABI interop.
//!
//! Everything in this module accesses host capabilities that are **not exposed**
//! through LV1's official `WSMixerControl` / `WSMixerSession` protocol APIs:
//!
//! 1. **Plugin Instance & Proxy Resolution** (`MixerCoreSG.dll`):
//!    - `resolve_plugin_instance`: locates `CMatrixWrapedPlugInInstance*` for `(track, slot)`.
//!    - `resolve_plugin_proxy`: reads `WCPluginInstanceProxy*` via `plugin_inst->vtable[+0x8E8]`.
//! 2. **Synchronous Discrete Label Translation & Option Enumeration**:
//!    - `translate_plugin_param_value` / `enumerate_plugin_param_options`: calls read-only
//!      `TranslateController` (`+0x1E0`) to resolve live `DynamicPopup` strings without waiting
//!      for async DSP string cache refresh.
//! 3. **Headless `cALGORITHM` Disabled & Sub-Sequence State** (`WaveShell1-WPAPI_2` + `WavesLib`):
//!    - `read_plugin_disabled_params`: flushes dirty plugin display state via `DoIdleAlg`
//!      (`proxy->vtable[+0x40]`), resolves `cALGORITHM*` through `WaveShell1-WPAPI_2` with
//!      canary validation, and reads per-param `bDisabled` (`+0x498`) & `GetGraph` `sub_seq`.
//! 4. **Native Plugin Presets & Setup A/B** (`CMatrixWrapedPlugInInstance` + `WCPluginInstanceProxy`):
//!    - `exec_wmsd_get_plugin_presets` / `exec_wmsd_plugin_preset_action`: queries/switches
//!      Factory/User presets and Setup A/B (`vtable[+0x168/+0x170/+0x348]`, `+0x2F0/+0x3D8/+0x3E0/+0x3F8/+0x400`).
//! 5. **Windows PE / UCRT Interop** (`win_interop`):
//!    - Resolves `WCStMemObj` ctor/assign/dtor and `ucrt_free` from loaded Waves DLLs for
//!      LV1 heap-allocated IPC buffers.
//!
//! Every raw pointer dereference is guarded with `win_safe::is_readable` before reading.

use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CString};
use std::sync::OnceLock;

use yourremote_core::{
    AvailablePluginItem, PluginAlgStateSnapshot, PluginGraphFrame, PluginGraphPrimitive,
    PluginNativeCurve, PluginNativeGraphData, PluginParamOption, PluginPresetAction,
    PluginPresetItem, PluginPresetState, TrackId, WmsdValueEntry,
};

use super::protocol::read_cstr_bounded_slice;
use crate::win_safe;

/// Overlay live `TranslateController` (+0x1E0) label onto a discrete plugin parameter
/// (`group=4, cid=11, mode=0`) whose LV1 cached string at `param + 688` can lag behind
/// async IR/model switches (e.g. GTRAmp Cabinet/Mic).
pub(super) fn overlay_live_plugin_param_text(core: usize, entry: &mut WmsdValueEntry) {
    if !entry.ok
        || entry.mode != 0
        || entry.addr.group != 4
        || entry.addr.cid != 11
        || !(0..8).contains(&entry.addr.sec_type)
        || !(0..=u16::MAX as i32).contains(&entry.addr.sec_idx)
        || entry.value.fract().abs() >= 1e-6
        || !(0.0..=1024.0).contains(&entry.value)
    {
        return;
    }
    let id = TrackId {
        track_type: entry.addr.tt,
        index: entry.addr.track,
    };
    if let Some(plugin_inst) = resolve_plugin_instance(core, id, entry.addr.sec_type as u8) {
        if let Some(live) =
            translate_plugin_param_value(plugin_inst, entry.addr.sec_idx as u16, entry.value)
        {
            if !live.is_empty() && !live.eq_ignore_ascii_case("unused") {
                entry.text = live;
            }
        }
    }
}

#[repr(C)]
struct WcFixedStringBase {
    buf: *mut u8,
    cap: usize,
    end: *mut u8,
}

#[inline]
fn safe_read_usize(addr: usize) -> Option<usize> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<usize>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const usize) })
}

#[inline]
fn safe_read_u32(addr: usize) -> Option<u32> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<u32>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const u32) })
}

#[inline]
fn safe_read_i16(addr: usize) -> Option<i16> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<i16>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const i16) })
}

#[inline]
fn safe_read_f64(addr: usize) -> Option<f64> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, std::mem::size_of::<f64>()) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const f64) })
}

#[inline]
fn safe_read_u8(addr: usize) -> Option<u8> {
    if addr < 0x10000 || !win_safe::is_readable(addr as *const u8, 1) {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(addr as *const u8) })
}

#[inline]
fn safe_vtable_fn(obj: usize, vtable_byte_offset: usize) -> Option<usize> {
    let vtable = safe_read_usize(obj)?;
    let fn_ptr = safe_read_usize(vtable.checked_add(vtable_byte_offset)?)?;
    if !win_safe::is_executable(fn_ptr as *const u8) {
        return None;
    }
    Some(fn_ptr)
}

/// Resolve the live `MixerChainerCore*` (`EMO-Track.dll`) for a given `TrackId`
/// strictly on LV1's callback thread.
///
/// Verified pointer chain against live `MixerCoreSG.dll` + `EMO-Track.dll`:
/// - `core + 344`: RB-tree sentinel (`WCMixerCore` map of `(tt: u32, track: u32) -> TrackEntry*`)
/// - `track_entry + 408`: valid flag (`u8 != 0`), `+64`: chainer holder, `+32`: adapter
/// - `adapter + 8`: `WCChainerInstanceProxy*`, `+1000` (`0x3E8`): chainer handle, `+880` (`0x370`): `MixerChainerCore*`
pub(super) fn resolve_track_chainer(core: usize, track: TrackId) -> Option<usize> {
    if core < 0x10000 {
        return None;
    }
    // 1. Lookup (tt, track) in WCMixerCore's TrackId RB-tree (`core + 312 + 24 + 8`).
    let sentinel = safe_read_usize(core.checked_add(344)?)?;
    let mut node = safe_read_usize(sentinel.checked_add(8)?)?;
    let mut lower_bound = sentinel;
    let target_tt = track.track_type as u32;
    let target_tr = track.index as u32;

    for _ in 0..256 {
        if node < 0x10000 {
            return None;
        }
        if safe_read_u8(node.checked_add(25)?)? != 0 {
            break;
        }
        let n_tt = safe_read_u32(node.checked_add(32)?)?;
        let n_tr = safe_read_u32(node.checked_add(36)?)?;
        let less = n_tt < target_tt || (n_tt == target_tt && n_tr < target_tr);
        if less {
            node = safe_read_usize(node.checked_add(16)?)?;
        } else {
            lower_bound = node;
            node = safe_read_usize(node)?;
        }
    }
    if lower_bound == sentinel || safe_read_u8(lower_bound.checked_add(25)?)? != 0 {
        return None;
    }
    let lb_tt = safe_read_u32(lower_bound.checked_add(32)?)?;
    let lb_tr = safe_read_u32(lower_bound.checked_add(36)?)?;
    if lb_tt != target_tt || lb_tr != target_tr {
        return None;
    }

    // 2. Follow TrackEntry -> ChainerHolder -> Adapter -> WCChainerInstanceProxy -> MixerChainerCore.
    let track_entry = safe_read_usize(lower_bound.checked_add(40)?)?;
    if safe_read_u8(track_entry.checked_add(408)?)? == 0 {
        return None;
    }
    let holder = safe_read_usize(track_entry.checked_add(64)?)?;
    let chainer_adap = safe_read_usize(holder.checked_add(32)?)?;
    let chainer_proxy = safe_read_usize(chainer_adap.checked_add(8)?)?;
    let chainer_handle = safe_read_usize(chainer_proxy.checked_add(1000)?)?;
    let chainer = safe_read_usize(chainer_handle.checked_add(880)?)?;
    if chainer < 0x10000 {
        return None;
    }
    Some(chainer)
}

/// Resolve the live slot plugin host interface (`IPluginHost` / `WCPluginInstance*`) inside LV1's
/// `MixerChainerCore` (`EMO-Track.dll`) for `(track, slot)`, strictly on LV1's callback thread.
pub(super) fn resolve_plugin_instance(core: usize, track: TrackId, slot: u8) -> Option<usize> {
    if slot >= 8 {
        return None;
    }
    let chainer = resolve_track_chainer(core, track)?;

    // Resolve slot -> cPluginSlot* -> plugin_inst via verified EMO-Track vtable offsets.
    let fn_slot_id: unsafe extern "C" fn(*mut c_void, u16) -> u32 =
        unsafe { std::mem::transmute(safe_vtable_fn(chainer, 3592)?) };
    let slot_id = unsafe { fn_slot_id(chainer as *mut c_void, slot as u16) };
    if slot_id == u32::MAX {
        return None;
    }

    let fn_get_slot: unsafe extern "C" fn(*mut c_void, *const u32) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(chainer, 5416)?) };
    let slot_obj = unsafe { fn_get_slot(chainer as *mut c_void, &slot_id as *const u32) };
    if slot_obj < 0x10000 {
        return None;
    }

    let fn_has_plugin: unsafe extern "C" fn(*mut c_void) -> u8 =
        unsafe { std::mem::transmute(safe_vtable_fn(slot_obj, 8)?) };
    if unsafe { fn_has_plugin(slot_obj as *mut c_void) } == 0 {
        return None;
    }

    let fn_get_inst: unsafe extern "C" fn(*mut c_void) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(slot_obj, 112)?) };
    let plugin_inst = unsafe { fn_get_inst(slot_obj as *mut c_void) };
    if plugin_inst < 0x10000 {
        return None;
    }
    Some(plugin_inst)
}

/// Read-only call into `plugin_inst->vtable[+480]` (`TranslateController`) to format a step/value
/// to its authoritative LV1 display string without modifying live audio state.
pub(super) fn translate_plugin_param_value(plugin_inst: usize, param_idx: u16, value: f64) -> Option<String> {
    let fn_translate: unsafe extern "C" fn(
        *mut c_void,
        u32,
        f64,
        *mut WcFixedStringBase,
    ) -> i32 = unsafe { std::mem::transmute(safe_vtable_fn(plugin_inst, 480)?) };
    let mut raw = [0u8; 256];
    let mut fstr = WcFixedStringBase {
        buf: raw.as_mut_ptr(),
        cap: 255,
        end: raw.as_mut_ptr(),
    };
    let rc = unsafe {
        fn_translate(
            plugin_inst as *mut c_void,
            param_idx as u32,
            value,
            &mut fstr as *mut WcFixedStringBase,
        )
    };
    if rc != 0 {
        return None;
    }
    let start = raw.as_ptr() as usize;
    let end = fstr.end as usize;
    let len = if end >= start && end <= start + 255 {
        end - start
    } else {
        255
    };
    let s = read_cstr_bounded_slice(&raw[..len]);
    Some(s)
}

const FOURCC_SETUP_A: u32 = 0x7365_7441; // 'setA'
const FOURCC_SETUP_B: u32 = 0x7365_7442; // 'setB'

/// Resolve the underlying `WCPluginInstanceProxy*` from `plugin_inst->vtable[+0x8E8]`
/// (verified in `EMO-Track.dll`: `return *(plugin_inst + 912)`; returns null for non-Waves plugins).
fn resolve_plugin_proxy(plugin_inst: usize) -> Option<usize> {
    let fn_get_proxy: unsafe extern "C" fn(*mut c_void) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(plugin_inst, 0x8E8)?) };
    let proxy = unsafe { fn_get_proxy(plugin_inst as *mut c_void) };
    if proxy < 0x10000 || !win_safe::is_readable(proxy as *const u8, 8) {
        return None;
    }
    Some(proxy)
}

/// Safely read a Waves `WCFixedStringBase` (`{ buf: *const u8, cap: usize, end: *const u8 }`)
/// containing a printable ASCII parameter identifier (e.g. `PARAM_DELAY_TIME_MS`).
fn read_wc_fixed_string_ascii(addr: usize) -> Option<String> {
    let buf = safe_read_usize(addr)?;
    let cap = safe_read_usize(addr.checked_add(8)?)?;
    let end = safe_read_usize(addr.checked_add(16)?)?;
    if buf < 0x10000 || cap == 0 || cap > 2048 || end < buf {
        return None;
    }
    let len = end - buf;
    if len == 0 || len > cap || len > 256 {
        return None;
    }
    if !win_safe::is_readable(buf as *const u8, len) {
        return None;
    }
    let slice = unsafe { std::slice::from_raw_parts(buf as *const u8, len) };
    if !slice.iter().all(|&b| (0x20..=0x7E).contains(&b)) {
        return None;
    }
    Some(String::from_utf8_lossy(slice).into_owned())
}

struct VerifiedAlgTable {
    begin: usize,
    count: usize,
    active_setup: u32,
}

/// Validate a candidate `cALGORITHM*` pointer and locate its `std::vector<sCONTROL_PARAM>` table.
///
/// Verified across all installed `WavesLib1_17.{1,3,4,9}` DLLs:
/// - `*(u32*)(alg + 0x230)` -> `active_setup` (`0` = Setup A, `1` = Setup B)
/// - `std::vector<sCONTROL_PARAM>` at `alg + 0x590` (`17.3/17.4/17.9`) or `alg + 0x598` (`17.1`),
///   stride `1536` (`0x600`) bytes per `sCONTROL_PARAM`
/// - `sCONTROL_PARAM + 0x008`: `WCFixedStringBase` parameter XML name
/// - `sCONTROL_PARAM + 0x348` (`840`): `u32` dirty-display counter (`>= 1` pending `DoIdleAlg`)
/// - `sCONTROL_PARAM + 0x498 + 4 * active_setup`: `u32 bDisabled` (`!= 0` means disabled)
fn locate_alg_param_table(alg: usize) -> Option<VerifiedAlgTable> {
    const PARAM_STRIDE: usize = 1536;
    const MAX_PARAMS: usize = 4096;

    if alg < 0x10000 {
        return None;
    }
    let active_setup = safe_read_u32(alg.saturating_add(0x230))?;
    if active_setup > 1 {
        return None;
    }

    for vec_off in [0x590usize, 0x598usize] {
        let Some(begin) = safe_read_usize(alg.saturating_add(vec_off)) else {
            continue;
        };
        let Some(end) = safe_read_usize(alg.saturating_add(vec_off + 8)) else {
            continue;
        };
        let Some(cap) = safe_read_usize(alg.saturating_add(vec_off + 16)) else {
            continue;
        };
        if begin < 0x10000 || end <= begin || cap < end {
            continue;
        }
        let byte_len = end - begin;
        let cap_len = cap - begin;
        if byte_len % PARAM_STRIDE != 0 || cap_len % PARAM_STRIDE != 0 {
            continue;
        }
        let count = byte_len / PARAM_STRIDE;
        if count == 0 || count > MAX_PARAMS {
            continue;
        }
        // Self-verifying canary: param[0] must expose a readable ASCII name and sane disabled flag.
        let Some(first_name) = read_wc_fixed_string_ascii(begin + 8) else {
            continue;
        };
        if first_name.is_empty() {
            continue;
        }
        let Some(first_dis) = safe_read_u32(begin + 0x498 + (active_setup as usize) * 4) else {
            continue;
        };
        if first_dis > 4 {
            continue;
        }
        return Some(VerifiedAlgTable {
            begin,
            count,
            active_setup,
        });
    }
    None
}

/// Resolve the live `cALGORITHM*` pointer from `WCPluginInstanceProxy`'s handle (`WaveShell1-WPAPI_2`
/// or direct `WCPluginInstanceProxy`).
fn resolve_alg_from_handle(handle: usize) -> Option<(usize, VerifiedAlgTable)> {
    // 1. WaveShell1-WPAPI_2 `sPluginInstanceData*` -> embedded `WCPluginInstanceProxy` -> `WP_PluginInstance*` -> `cALGORITHM*`
    const WPAPI2_OFFSETS: [(usize, usize); 4] = [
        (0x770, 0x378), // WaveShell1-WPAPI_2 17.9 (0x378 + 0x3F8)
        (0x768, 0x378), // WaveShell1-WPAPI_2 17.4 (0x378 + 0x3F0)
        (0x758, 0x370), // WaveShell1-WPAPI_2 17.3 (0x370 + 0x3E8)
        (0x6E8, 0x358), // WaveShell1-WPAPI_2 17.1 (0x358 + 0x390)
    ];
    for (real_handle_off, alg_off) in WPAPI2_OFFSETS {
        let Some(real_handle) = safe_read_usize(handle.saturating_add(real_handle_off)) else {
            continue;
        };
        if real_handle < 0x10000 {
            continue;
        }
        let Some(alg) = safe_read_usize(real_handle.saturating_add(alg_off)) else {
            continue;
        };
        if let Some(table) = locate_alg_param_table(alg) {
            return Some((alg, table));
        }
    }

    // 2. Direct `WCPluginInstanceProxy` -> `WP_PluginInstance*` -> `cALGORITHM*`
    for alg_off in [0x378usize, 0x370usize, 0x358usize] {
        let Some(alg) = safe_read_usize(handle.saturating_add(alg_off)) else {
            continue;
        };
        if let Some(table) = locate_alg_param_table(alg) {
            return Some((alg, table));
        }
    }
    None
}

/// Read-only inspection of a live Waves plugin's `cALGORITHM` parameter table to collect all
/// currently disabled `ParamXML` parameter names for the active setup (`Setup A` / `Setup B`).
///
/// When a plugin's desktop GUI window is closed in LV1, LV1 pauses `DoIdleAlg` ticks for that slot,
/// leaving `sCONTROL_PARAM + 840` (`>= 1`) dirty so `UpdateDisplaySelf` (which calls
/// `sCONTROL_PARAM::UpdateDisabledMode`) does not run. If any param is dirty, we tick the official
/// `WCPluginInstanceProxy::DoIdleAlg` (`proxy->vtable[+0x40]()`) once before reading `bDisabled`.
/// Read the 1-point `WCPoint2D<short>` `subSeqIndex` written by plugins into `sCONTROL_PARAM::GetGraph(setup)`
/// for `CRotationKnob` controls declaring `SubSequenceSteps` + `<RegisterType>Graph</RegisterType>`
/// (e.g. Sub Align muted red speaker, Butch Vig Vocals, Scheps 73, SSL EV2, Saphira, Submarine).
///
/// Verified across all 5 installed `WavesLib1_17.{1,3,4,9}.dll`:
/// - `sCONTROL_PARAM::GetGraphDataObject(setup)` is unconditionally `*(param + 0x548 + setup * 8)`.
/// - `WCGraphData<WCPoint2D<short>>` vector `(begin, end)` sits at `(0x3D8, 0x3E0)` on 17.9 and
///   `(0x3E0, 0x3E8)` on 17.1/17.3/17.4. A 1-point `WCPoint2D<short>` has `end - begin == 4`.
fn read_graph_sub_seq(param_ptr: usize, active_setup: u32) -> Option<i16> {
    let graph_obj = safe_read_usize(param_ptr + 0x548 + (active_setup as usize) * 8)?;
    if graph_obj < 0x10000 || !win_safe::is_readable(graph_obj as *const u8, 0x3F0) {
        return None;
    }
    for (begin_off, end_off) in [(0x3D8usize, 0x3E0usize), (0x3E0usize, 0x3E8usize)] {
        let Some(begin) = safe_read_usize(graph_obj + begin_off) else {
            continue;
        };
        let Some(end) = safe_read_usize(graph_obj + end_off) else {
            continue;
        };
        if begin >= 0x10000 && end == begin.wrapping_add(4) {
            let x = safe_read_i16(begin)?;
            let y = safe_read_i16(begin + 2)?;
            if y == 0 && (0..=32).contains(&x) {
                return Some(x);
            }
        }
    }
    None
}

/// Normalize a raw `WavesLib1` `sCONTROL_PARAM` state to `[0.0, 1.0]`.
///
/// `sCONTROL_PARAM` layout:
/// - `param_type` (`*(u32*)(param_ptr + 224)`): `0` indicates a discrete parameter.
/// - `num_states` (`*(u32*)(param_ptr + 864)`): discrete state count.
/// - `state` (`*(f64*)(param_ptr + 160 + active_setup * 8)`):
///   holds integer `0..=(num_states - 1)` for discrete params and `0.0..=1000.0` for continuous params.
/// - `current_image_idx` (`*(i32*)(param_ptr + 1344)`):
///   when `>= 0`, overrides the `AlgBitmap` frame index.
pub(crate) fn normalize_alg_param_state(
    param_type: u32,
    num_states: u32,
    current_image_idx: i32,
    raw_state: Option<f64>,
) -> Option<f64> {
    if param_type == 0 {
        let raw = if current_image_idx >= 0 {
            Some(current_image_idx as f64)
        } else {
            raw_state.filter(|v| v.is_finite() && *v >= -0.01)
        }?;
        let denom = if num_states > 1 {
            (num_states - 1) as f64
        } else {
            1.0
        };
        Some((raw / denom).clamp(0.0, 1.0))
    } else {
        raw_state
            .filter(|v| v.is_finite() && *v >= -0.01 && *v <= 1000.01)
            .map(|v| (v / 1000.0).clamp(0.0, 1.0))
    }
}

fn resolve_proxy_and_alg(plugin_inst: usize) -> Option<(usize, usize, VerifiedAlgTable)> {
    let proxy = resolve_plugin_proxy(plugin_inst)?;
    let handle = if let Some(fn_ptr) = safe_vtable_fn(proxy, 0x438) {
        let fn_get_handle: unsafe extern "C" fn(*mut c_void) -> usize =
            unsafe { std::mem::transmute(fn_ptr) };
        unsafe { fn_get_handle(proxy as *mut c_void) }
    } else {
        safe_read_usize(proxy.saturating_add(1000))?
    };
    if handle < 0x10000 {
        return None;
    }
    let (alg, table) = resolve_alg_from_handle(handle)?;
    Some((proxy, alg, table))
}

fn tick_idle_alg_if_dirty(proxy: usize, alg: usize, table: &mut VerifiedAlgTable, force: bool) {
    const PARAM_STRIDE: usize = 1536;
    let mut need_tick = force;
    if !need_tick {
        for i in 0..table.count {
            let p = table.begin + i * PARAM_STRIDE;
            if let Some(dirty) = safe_read_u32(p + 840) {
                if dirty >= 1 {
                    need_tick = true;
                    break;
                }
            }
        }
    }
    if need_tick {
        if let Some(fn_ptr) = safe_vtable_fn(proxy, 0x40) {
            let fn_do_idle_alg: unsafe extern "C" fn(*mut c_void) -> i32 =
                unsafe { std::mem::transmute(fn_ptr) };
            let _ = unsafe { fn_do_idle_alg(proxy as *mut c_void) };
            if let Some(refreshed) = locate_alg_param_table(alg) {
                *table = refreshed;
            }
        }
    }
}

pub(super) fn read_plugin_disabled_params(plugin_inst: usize) -> PluginAlgStateSnapshot {
    const PARAM_STRIDE: usize = 1536;

    let Some((proxy, alg, mut table)) = resolve_proxy_and_alg(plugin_inst) else {
        return PluginAlgStateSnapshot::default();
    };
    tick_idle_alg_if_dirty(proxy, alg, &mut table, false);

    let dis_off = 0x498 + (table.active_setup as usize) * 4;
    let state_off = 160 + (table.active_setup as usize) * 8;
    let mut disabled = Vec::new();
    let mut sub_seq = BTreeMap::new();
    let mut alg_states = BTreeMap::new();
    let mut image_idx = BTreeMap::new();
    for i in 0..table.count {
        let p = table.begin + i * PARAM_STRIDE;
        let Some(mode) = safe_read_u32(p + dis_off) else {
            break;
        };
        let sub_val = read_graph_sub_seq(p, table.active_setup).filter(|&v| v > 0);
        let param_type = safe_read_u32(p + 224).unwrap_or(1);
        let num_states = safe_read_u32(p + 864).unwrap_or(0);
        let current_img_idx = safe_read_u32(p + 1344).map(|u| u as i32).unwrap_or(-1);
        let state_norm = normalize_alg_param_state(
            param_type,
            num_states,
            current_img_idx,
            safe_read_f64(p + state_off),
        );
        if let Some(name) = read_wc_fixed_string_ascii(p + 8) {
            if mode != 0 {
                disabled.push(name.clone());
            }
            if let Some(v) = sub_val {
                sub_seq.insert(name.clone(), v);
            }
            if current_img_idx >= 0 {
                image_idx.insert(name.clone(), current_img_idx);
            }
            if let Some(st) = state_norm {
                alg_states.insert(name, st);
            }
        }
    }
    PluginAlgStateSnapshot {
        supported: true,
        disabled_params: disabled,
        param_sub_seq: sub_seq,
        param_alg_states: alg_states,
        param_image_idx: image_idx,
    }
}

/// Write a non-automatable `cALGORITHM` parameter by `ParamXML` name via the owning `WavesLib1`
/// export `cALGORITHM::UpdateParamRealWorld(alg, param_idx, real_world)`, tick `DoIdleAlg`,
/// and return the refreshed `PluginAlgStateSnapshot`.
pub(super) fn set_plugin_alg_param(
    plugin_inst: usize,
    param_name: &str,
    real_world: f64,
    log: fn(&str),
) -> Result<PluginAlgStateSnapshot, String> {
    const PARAM_STRIDE: usize = 1536;
    if !real_world.is_finite() {
        return Err("non-finite real_world value".into());
    }
    let Some((proxy, alg, mut table)) = resolve_proxy_and_alg(plugin_inst) else {
        return Err("failed to resolve plugin cALGORITHM".into());
    };
    let mut target_idx: Option<usize> = None;
    for i in 0..table.count {
        let p = table.begin + i * PARAM_STRIDE;
        if let Some(name) = read_wc_fixed_string_ascii(p + 8) {
            if name == param_name || name.eq_ignore_ascii_case(param_name) {
                target_idx = Some(i);
                break;
            }
        }
    }
    let Some(param_idx) = target_idx else {
        return Err(format!("cALGORITHM param not found: {param_name}"));
    };
    let Some(update_fn) = win_interop::resolve_update_param_real_world(alg, log) else {
        return Err("failed to resolve WavesLib1 cALGORITHM::UpdateParamRealWorld".into());
    };
    unsafe {
        let _ = update_fn(alg as *mut c_void, param_idx, real_world);
    }
    tick_idle_alg_if_dirty(proxy, alg, &mut table, true);
    Ok(read_plugin_disabled_params(plugin_inst))
}

fn read_point2d_short_vec(vec_ptr: usize) -> Vec<[f32; 2]> {
    let Some(begin) = safe_read_usize(vec_ptr) else {
        return Vec::new();
    };
    let Some(end) = safe_read_usize(vec_ptr.saturating_add(8)) else {
        return Vec::new();
    };
    if begin < 0x10000 || end <= begin {
        return Vec::new();
    }
    let byte_len = end - begin;
    if byte_len > 65536 || byte_len % 4 != 0 || !win_safe::is_readable(begin as *const u8, byte_len)
    {
        return Vec::new();
    }
    let count = (byte_len / 4).min(4096);
    let raw = unsafe { std::slice::from_raw_parts(begin as *const u8, count * 4) };
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let x = i16::from_le_bytes([raw[i * 4], raw[i * 4 + 1]]) as f32;
        let y = i16::from_le_bytes([raw[i * 4 + 2], raw[i * 4 + 3]]) as f32;
        out.push([x, y]);
    }
    out
}

fn read_point2d_float_vec(vec_ptr: usize) -> Vec<[f32; 2]> {
    let Some(begin) = safe_read_usize(vec_ptr) else {
        return Vec::new();
    };
    let Some(end) = safe_read_usize(vec_ptr.saturating_add(8)) else {
        return Vec::new();
    };
    if begin < 0x10000 || end <= begin {
        return Vec::new();
    }
    let byte_len = end - begin;
    if byte_len > 131072
        || byte_len % 8 != 0
        || !win_safe::is_readable(begin as *const u8, byte_len)
    {
        return Vec::new();
    }
    let count = (byte_len / 8).min(4096);
    let raw = unsafe { std::slice::from_raw_parts(begin as *const u8, count * 8) };
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let x = f32::from_le_bytes(raw[i * 8..i * 8 + 4].try_into().unwrap());
        let y = f32::from_le_bytes(raw[i * 8 + 4..i * 8 + 8].try_into().unwrap());
        if x.is_finite() && y.is_finite() {
            out.push([x, y]);
        }
    }
    out
}

/// Read all native Waves `WCGraphData` curves currently stored inside a plugin's `cALGORITHM`.
///
/// Verified offsets in `WavesLib1_17.9.43.dll`:
/// - `alg + 544`: `u32` sample rate (e.g. 48000 / 96000)
/// - `sCONTROL_PARAM + 1352 + active_setup * 8`: `WCGraphDataBase*` (`GetGraphDataObject`)
/// - `WCGraphDataBase + 972`: `u32` `draw_class_type` (`0` LineStrip/Generic, `1` GradientPipeShort, `2` GradientPipeFloat)
/// - `WCGraphData<T> + 984..992`: `std::vector<WCPoint2D<T>>` (begin, end)
/// - `WCDrawGraph_GradientPipe* + 1040..1048`: bottom line vector; `+ 1064..1072`: top line vector
pub(super) fn read_plugin_native_graph_data(plugin_inst: usize) -> PluginNativeGraphData {
    const PARAM_STRIDE: usize = 1536;
    let Some((proxy, alg, mut table)) = resolve_proxy_and_alg(plugin_inst) else {
        return PluginNativeGraphData::default();
    };
    tick_idle_alg_if_dirty(proxy, alg, &mut table, false);

    let sample_rate = safe_read_u32(alg.saturating_add(544))
        .filter(|&sr| (8000..=384_000).contains(&sr))
        .unwrap_or(48_000);
    let graph_off = 1352 + (table.active_setup as usize) * 8;
    let mut curves = Vec::new();
    for i in 0..table.count {
        let p = table.begin + i * PARAM_STRIDE;
        let Some(graph_obj) = safe_read_usize(p + graph_off) else {
            continue;
        };
        if graph_obj < 0x10000 || !win_safe::is_readable(graph_obj as *const u8, 1088) {
            continue;
        }
        let Some(name) = read_wc_fixed_string_ascii(p + 8) else {
            continue;
        };
        let draw_class_type = safe_read_u32(graph_obj + 972).unwrap_or(0);
        match draw_class_type {
            1 => {
                let bottom = read_point2d_short_vec(graph_obj + 1040);
                let top = read_point2d_short_vec(graph_obj + 1064);
                if top.len() >= 2 || bottom.len() >= 2 {
                    curves.push(PluginNativeCurve {
                        param_name: name,
                        draw_class_type,
                        top,
                        bottom,
                    });
                }
            }
            2 => {
                let bottom = read_point2d_float_vec(graph_obj + 1040);
                let top = read_point2d_float_vec(graph_obj + 1064);
                if top.len() >= 2 || bottom.len() >= 2 {
                    curves.push(PluginNativeCurve {
                        param_name: name,
                        draw_class_type,
                        top,
                        bottom,
                    });
                }
            }
            _ => {
                let begin = safe_read_usize(graph_obj + 984).unwrap_or(0);
                let end = safe_read_usize(graph_obj + 992).unwrap_or(0);
                if begin < 0x10000 || end <= begin {
                    continue;
                }
                let byte_len = end - begin;
                let vcount = if let Some(fn_ptr) = safe_vtable_fn(graph_obj, 184) {
                    let fn_size: unsafe extern "C" fn(*mut c_void) -> usize =
                        unsafe { std::mem::transmute(fn_ptr) };
                    unsafe { fn_size(graph_obj as *mut c_void) }
                } else {
                    0
                };
                let pts = if vcount >= 2 && byte_len == vcount.saturating_mul(8) {
                    read_point2d_float_vec(graph_obj + 984)
                } else if vcount >= 2 && byte_len == vcount.saturating_mul(4) {
                    read_point2d_short_vec(graph_obj + 984)
                } else if byte_len >= 8 && byte_len % 4 == 0 {
                    read_point2d_short_vec(graph_obj + 984)
                } else {
                    Vec::new()
                };
                if pts.len() >= 2 {
                    curves.push(PluginNativeCurve {
                        param_name: name,
                        draw_class_type,
                        top: pts,
                        bottom: Vec::new(),
                    });
                }
            }
        }
    }
    PluginNativeGraphData {
        supported: true,
        sample_rate,
        curves,
    }
}

fn read_plugin_active_setup(plugin_inst: usize) -> String {
    let Some(fn_ptr) = safe_vtable_fn(plugin_inst, 0x168) else {
        return String::new();
    };
    let fn_get_setup: unsafe extern "C" fn(*mut c_void, *mut u32) -> i32 =
        unsafe { std::mem::transmute(fn_ptr) };
    let mut fourcc: u32 = 0;
    let rc = unsafe { fn_get_setup(plugin_inst as *mut c_void, &mut fourcc as *mut u32) };
    if rc != 0 {
        return String::new();
    }
    match fourcc {
        FOURCC_SETUP_A => "A".to_string(),
        FOURCC_SETUP_B => "B".to_string(),
        _ => String::new(),
    }
}

fn read_fstr_result(raw: &[u8; 256], fstr: &WcFixedStringBase) -> String {
    let start = raw.as_ptr() as usize;
    let end = fstr.end as usize;
    let len = if end >= start && end <= start + 255 {
        end - start
    } else {
        255
    };
    read_cstr_bounded_slice(&raw[..len]).trim().to_string()
}

fn read_plugin_current_preset(proxy: usize) -> String {
    let Some(fn_ptr) = safe_vtable_fn(proxy, 0x3E0) else {
        return String::new();
    };
    let fn_get_cur: unsafe extern "C" fn(*mut c_void, *mut WcFixedStringBase) -> i32 =
        unsafe { std::mem::transmute(fn_ptr) };
    let mut raw = [0u8; 256];
    let mut fstr = WcFixedStringBase {
        buf: raw.as_mut_ptr(),
        cap: 255,
        end: raw.as_mut_ptr(),
    };
    let rc = unsafe { fn_get_cur(proxy as *mut c_void, &mut fstr as *mut WcFixedStringBase) };
    if rc != 0 {
        return String::new();
    }
    read_fstr_result(&raw, &fstr)
}

fn enumerate_plugin_presets_section(
    proxy: usize,
    section: &str,
    out: &mut Vec<PluginPresetItem>,
) {
    let Ok(c_section) = CString::new(section) else {
        return;
    };
    let Some(fn_num_ptr) = safe_vtable_fn(proxy, 0x3F8) else {
        return;
    };
    let Some(fn_name_ptr) = safe_vtable_fn(proxy, 0x400) else {
        return;
    };
    let fn_num: unsafe extern "C" fn(*mut c_void, *const c_char) -> usize =
        unsafe { std::mem::transmute(fn_num_ptr) };
    let fn_name: unsafe extern "C" fn(*mut c_void, *const c_char, usize, *mut WcFixedStringBase) -> i32 =
        unsafe { std::mem::transmute(fn_name_ptr) };

    let count = unsafe { fn_num(proxy as *mut c_void, c_section.as_ptr()) }.min(512);
    for idx in 0..count {
        let mut raw = [0u8; 256];
        let mut fstr = WcFixedStringBase {
            buf: raw.as_mut_ptr(),
            cap: 255,
            end: raw.as_mut_ptr(),
        };
        let rc = unsafe {
            fn_name(
                proxy as *mut c_void,
                c_section.as_ptr(),
                idx,
                &mut fstr as *mut WcFixedStringBase,
            )
        };
        if rc == 0 {
            let name = read_fstr_result(&raw, &fstr);
            if !name.is_empty() {
                out.push(PluginPresetItem {
                    section: section.to_string(),
                    index: idx as u32,
                    name,
                });
            }
        }
    }
}

/// Query native LV1 plugin presets (Factory + User), current preset name, and Setup A/B state.
pub(super) fn exec_wmsd_get_plugin_presets(
    core: usize,
    track: TrackId,
    slot: u8,
    include_list: bool,
) -> PluginPresetState {
    let Some(plugin_inst) = resolve_plugin_instance(core, track, slot) else {
        return PluginPresetState::default();
    };
    let Some(proxy) = resolve_plugin_proxy(plugin_inst) else {
        return PluginPresetState::default();
    };
    let active_setup = read_plugin_active_setup(plugin_inst);
    let current_preset = read_plugin_current_preset(proxy);
    let mut presets = Vec::new();
    if include_list {
        enumerate_plugin_presets_section(proxy, "Factory", &mut presets);
        enumerate_plugin_presets_section(proxy, "User", &mut presets);
    }
    let supported = !active_setup.is_empty() || !current_preset.is_empty() || !presets.is_empty();
    PluginPresetState {
        supported,
        active_setup,
        current_preset,
        presets,
    }
}

/// Execute a native LV1 plugin preset load, Setup A/B switch, or CopySetup action on LV1's callback thread.
pub(super) fn exec_wmsd_plugin_preset_action(
    core: usize,
    track: TrackId,
    slot: u8,
    action: &PluginPresetAction,
) -> Result<PluginPresetState, String> {
    let plugin_inst = resolve_plugin_instance(core, track, slot)
        .ok_or_else(|| "plugin instance not found in slot".to_string())?;
    let proxy = resolve_plugin_proxy(plugin_inst)
        .ok_or_else(|| "plugin proxy not available for slot".to_string())?;

    match action {
        PluginPresetAction::SetSetup { setup } => {
            let fourcc = match setup.trim() {
                "A" | "a" => FOURCC_SETUP_A,
                "B" | "b" => FOURCC_SETUP_B,
                other => return Err(format!("invalid setup '{other}' (expected A or B)")),
            };
            let fn_set_setup: unsafe extern "C" fn(*mut c_void, u32) -> i32 = unsafe {
                std::mem::transmute(
                    safe_vtable_fn(plugin_inst, 0x170)
                        .ok_or_else(|| "SetActiveSetupType vtable entry unavailable".to_string())?,
                )
            };
            let rc = unsafe { fn_set_setup(plugin_inst as *mut c_void, fourcc) };
            if rc != 0 {
                return Err(format!("LV1 SetActiveSetupType({setup}) failed (rc={rc})"));
            }
        }
        PluginPresetAction::CopySetup => {
            let fn_copy: unsafe extern "C" fn(*mut c_void) -> i32 = unsafe {
                std::mem::transmute(
                    safe_vtable_fn(plugin_inst, 0x348)
                        .ok_or_else(|| "CopySetup vtable entry unavailable".to_string())?,
                )
            };
            let rc = unsafe { fn_copy(plugin_inst as *mut c_void) };
            if rc != 0 {
                return Err(format!("LV1 CopySetup failed (rc={rc})"));
            }
        }
        PluginPresetAction::LoadPreset {
            section,
            index,
            name,
        } => {
            let norm_section = if section.eq_ignore_ascii_case("user") {
                "User"
            } else if section.eq_ignore_ascii_case("factory") {
                "Factory"
            } else {
                return Err(format!("unsupported preset section '{section}'"));
            };
            let c_section = CString::new(norm_section)
                .map_err(|_| "invalid preset section string".to_string())?;
            let c_name = CString::new(name.as_str())
                .map_err(|_| "invalid preset name string".to_string())?;

            let mut rc = -1i32;
            if let Some(fn_load_ptr) = safe_vtable_fn(proxy, 0x3D8) {
                let fn_load: unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> i32 =
                    unsafe { std::mem::transmute(fn_load_ptr) };
                rc = unsafe { fn_load(proxy as *mut c_void, c_section.as_ptr(), c_name.as_ptr()) };
            }
            if rc != 0 && norm_section == "Factory" {
                if let Some(fn_idx_ptr) = safe_vtable_fn(proxy, 0x2F0) {
                    let fn_load_idx: unsafe extern "C" fn(*mut c_void, usize) -> i32 =
                        unsafe { std::mem::transmute(fn_idx_ptr) };
                    rc = unsafe { fn_load_idx(proxy as *mut c_void, *index as usize) };
                }
            }
            if rc != 0 {
                return Err(format!(
                    "LV1 LoadPreset({norm_section}, #{index} '{name}') failed (rc={rc})"
                ));
            }
        }
    }

    Ok(exec_wmsd_get_plugin_presets(core, track, slot, false))
}

/// Clean raw `(step, label)` pairs from `TranslateController`: drop empty / `"Unused"` entries
/// and trim trailing clamped duplicates (e.g. GTRAmp Microphone where out-of-range steps clamp
/// to the last valid mic for the current cabinet).
pub(super) fn finalize_plugin_param_options(raw_pairs: Vec<(f64, String)>) -> Vec<PluginParamOption> {
    let mut out: Vec<PluginParamOption> = Vec::with_capacity(raw_pairs.len());
    for (value, label) in raw_pairs {
        let trimmed = label.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("unused") {
            continue;
        }
        out.push(PluginParamOption {
            value,
            label: trimmed.to_string(),
        });
    }
    while out.len() >= 2 && out[out.len() - 1].label == out[out.len() - 2].label {
        out.pop();
    }
    out
}

/// Enumerate all valid discrete options for a plugin parameter via read-only `TranslateController`.
///
/// Supports up to `1024` steps (covering External Insert `IOsMenu` with `num_steps = 1001`) with
/// early-termination once we encounter 24 consecutive empty/`"Unused"` entries after seeing valid
/// labels, or 8 consecutive clamped trailing duplicates.
pub(super) fn enumerate_plugin_param_options(
    plugin_inst: usize,
    param_idx: u16,
    num_steps: i32,
) -> Vec<PluginParamOption> {
    if !(2..=1024).contains(&num_steps) {
        return Vec::new();
    }
    enumerate_options_with_reader(num_steps, |step| {
        translate_plugin_param_value(plugin_inst, param_idx, step as f64)
    })
}

pub(super) fn enumerate_options_with_reader<F>(
    num_steps: i32,
    mut read_step: F,
) -> Vec<PluginParamOption>
where
    F: FnMut(i32) -> Option<String>,
{
    let cap = (num_steps.max(0) as usize).min(1024);
    let mut raw_pairs = Vec::with_capacity(cap.min(128));
    let mut valid_seen = 0usize;
    let mut empty_run = 0usize;
    let mut last_valid = String::new();
    let mut same_run = 0usize;

    for step in 0..num_steps.min(1024) {
        match read_step(step) {
            Some(label) => {
                let trimmed = label.trim();
                if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("unused") {
                    empty_run += 1;
                    same_run = 0;
                    if valid_seen >= 2 && empty_run >= 24 {
                        break;
                    }
                    continue;
                }
                empty_run = 0;
                valid_seen += 1;
                if trimmed == last_valid {
                    same_run += 1;
                    if same_run >= 8 {
                        break;
                    }
                } else {
                    last_valid.clear();
                    last_valid.push_str(trimmed);
                    same_run = 1;
                }
                raw_pairs.push((step as f64, trimmed.to_string()));
            }
            None => {
                empty_run += 1;
                same_run = 0;
                if valid_seen >= 2 && empty_run >= 24 {
                    break;
                }
            }
        }
    }
    finalize_plugin_param_options(raw_pairs)
}

// ---------------------------------------------------------------------------
// Native Rack Plugin Catalog / Load / Remove (`MixerChainerCore` vtable)
// ---------------------------------------------------------------------------

fn waves_category_name(raw_cat: u32, plugin_name: &str) -> &'static str {
    if plugin_name.contains("Stomp") || plugin_name.contains("GTR") {
        return "Guitars";
    }
    match raw_cat {
        1 => "Dynamics",
        2 => "EQ",
        3 => "Delay",
        4 => "Reverb",
        5 => "Modulation",
        6 => "Pitch & Time",
        7 => "Harmonics",
        8 => "Distortion",
        9 => "Mastering",
        10 => "Spatial",
        11 => "Meters",
        12 => "Post Production",
        13 => "Restoration",
        14 => "Vocals",
        15 => "Live",
        16 => "Channel Strips",
        17 => "Signature Series",
        18 => "Guitars",
        19 => "Bass",
        20 => "Drums",
        21 => "Instruments",
        _ => "Other",
    }
}

fn read_plugin_info_name(plugin_info: usize) -> Option<String> {
    let fn_name: unsafe extern "C" fn(*mut c_void) -> *const c_char =
        unsafe { std::mem::transmute(safe_vtable_fn(plugin_info, 208)?) };
    let ptr = unsafe { fn_name(plugin_info as *mut c_void) };
    if ptr.is_null() || !win_safe::is_readable(ptr as *const u8, 1) {
        return None;
    }
    let mut buf = [0u8; 128];
    let mut len = 0usize;
    while len < buf.len() {
        let p = (ptr as usize).checked_add(len)?;
        let b = safe_read_u8(p)?;
        if b == 0 {
            break;
        }
        buf[len] = b;
        len += 1;
    }
    let s = String::from_utf8_lossy(&buf[..len]).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn read_plugin_info_category(plugin_info: usize, plugin_name: &str) -> &'static str {
    let Some(fn_cats_ptr) = safe_vtable_fn(plugin_info, 296) else {
        return waves_category_name(0, plugin_name);
    };
    let fn_cats: unsafe extern "C" fn(*mut c_void) -> usize =
        unsafe { std::mem::transmute(fn_cats_ptr) };
    let vec_ptr = unsafe { fn_cats(plugin_info as *mut c_void) };
    if let (Some(begin), Some(end)) = (safe_read_usize(vec_ptr), safe_read_usize(vec_ptr + 8)) {
        if begin >= 0x10000 && end >= begin + 4 && (end - begin) <= 256 {
            if let Some(cat_id) = safe_read_u32(begin) {
                return waves_category_name(cat_id, plugin_name);
            }
        }
    }
    waves_category_name(0, plugin_name)
}

fn read_chainer_plugin_catalog(chainer: usize) -> Option<(usize, usize)> {
    let fn_list: unsafe extern "C" fn(*mut c_void) -> usize =
        unsafe { std::mem::transmute(safe_vtable_fn(chainer, 4888)?) };
    let vec_ptr = unsafe { fn_list(chainer as *mut c_void) };
    let begin = safe_read_usize(vec_ptr)?;
    let end = safe_read_usize(vec_ptr.checked_add(8)?)?;
    if begin < 0x10000 || end < begin {
        return None;
    }
    let count = ((end - begin) / std::mem::size_of::<usize>()).min(4096);
    Some((begin, count))
}

/// Enumerate all licensed, track-compatible Waves plugins installable into `(track, slot)`
/// via `MixerChainerCore::vtable[+4888]` + `vtable[+4432]` (`IsPluginCompatibleForSlot`).
pub(super) fn exec_wmsd_list_available_plugins(
    core: usize,
    track: TrackId,
    slot: u8,
) -> Vec<AvailablePluginItem> {
    if slot >= 8 {
        return Vec::new();
    }
    let Some(chainer) = resolve_track_chainer(core, track) else {
        return Vec::new();
    };
    let Some(fn_slot_id_ptr) = safe_vtable_fn(chainer, 3592) else {
        return Vec::new();
    };
    let fn_slot_id: unsafe extern "C" fn(*mut c_void, u16) -> u32 =
        unsafe { std::mem::transmute(fn_slot_id_ptr) };
    let slot_id = unsafe { fn_slot_id(chainer as *mut c_void, slot as u16) };
    if slot_id == u32::MAX {
        return Vec::new();
    }
    let Some((begin, count)) = read_chainer_plugin_catalog(chainer) else {
        return Vec::new();
    };
    let Some(fn_compat_ptr) = safe_vtable_fn(chainer, 4432) else {
        return Vec::new();
    };
    let fn_compat: unsafe extern "C" fn(*mut c_void, usize, u32) -> u8 =
        unsafe { std::mem::transmute(fn_compat_ptr) };

    let mut out = Vec::new();
    for idx in 0..count {
        let Some(plugin_info) = safe_read_usize(begin + idx * std::mem::size_of::<usize>()) else {
            continue;
        };
        if plugin_info < 0x10000 {
            continue;
        }
        if unsafe { fn_compat(chainer as *mut c_void, plugin_info, slot_id) } == 0 {
            continue;
        }
        let Some(name) = read_plugin_info_name(plugin_info) else {
            continue;
        };
        let category = read_plugin_info_category(plugin_info, &name).to_string();
        out.push(AvailablePluginItem {
            index: idx as u32,
            name,
            category,
        });
    }
    out
}

/// Remove the currently loaded plugin from `(track, slot)` via `MixerChainerCore::DeleteSlot`
/// (`vtable[+3176]`). Must run strictly on LV1's callback thread.
pub(super) fn exec_wmsd_remove_plugin(core: usize, track: TrackId, slot: u8) -> Result<(), String> {
    if slot >= 8 {
        return Err(format!("invalid rack slot {slot}"));
    }
    let chainer = resolve_track_chainer(core, track)
        .ok_or_else(|| "unable to resolve track chainer".to_string())?;
    let fn_slot_id: unsafe extern "C" fn(*mut c_void, u16) -> u32 = unsafe {
        std::mem::transmute(
            safe_vtable_fn(chainer, 3592).ok_or_else(|| "missing GetSlotId vtable".to_string())?,
        )
    };
    let slot_id = unsafe { fn_slot_id(chainer as *mut c_void, slot as u16) };
    if slot_id == u32::MAX {
        return Err(format!("invalid slot_id for slot {slot}"));
    }
    let fn_delete: unsafe extern "C" fn(*mut c_void, u32) -> i32 = unsafe {
        std::mem::transmute(
            safe_vtable_fn(chainer, 3176)
                .ok_or_else(|| "missing DeleteSlot vtable".to_string())?,
        )
    };
    let rc = unsafe { fn_delete(chainer as *mut c_void, slot_id) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("LV1 DeleteSlot returned {rc}"))
    }
}

/// Load a Waves plugin from LV1's native `CPluginInfo*` catalog into `(track, slot)` via
/// `MixerChainerCore::vtable[+3664]` (replacing any occupied slot via `DeleteSlot` `+3176`).
pub(super) fn exec_wmsd_load_plugin(
    core: usize,
    track: TrackId,
    slot: u8,
    plugin_index: u32,
    plugin_name: &str,
) -> Result<(), String> {
    if slot >= 8 {
        return Err(format!("invalid rack slot {slot}"));
    }
    let chainer = resolve_track_chainer(core, track)
        .ok_or_else(|| "unable to resolve track chainer".to_string())?;
    let fn_slot_id: unsafe extern "C" fn(*mut c_void, u16) -> u32 = unsafe {
        std::mem::transmute(
            safe_vtable_fn(chainer, 3592).ok_or_else(|| "missing GetSlotId vtable".to_string())?,
        )
    };
    let slot_id = unsafe { fn_slot_id(chainer as *mut c_void, slot as u16) };
    if slot_id == u32::MAX {
        return Err(format!("invalid slot_id for slot {slot}"));
    }
    let (begin, count) = read_chainer_plugin_catalog(chainer)
        .ok_or_else(|| "unable to read LV1 plugin catalog".to_string())?;
    let fn_compat: unsafe extern "C" fn(*mut c_void, usize, u32) -> u8 = unsafe {
        std::mem::transmute(
            safe_vtable_fn(chainer, 4432)
                .ok_or_else(|| "missing IsPluginCompatibleForSlot vtable".to_string())?,
        )
    };

    // Prefer exact catalog index when name matches; fallback to name lookup if catalog shifted.
    let mut chosen: Option<usize> = None;
    if (plugin_index as usize) < count {
        if let Some(pi) = safe_read_usize(begin + (plugin_index as usize) * std::mem::size_of::<usize>()) {
            if pi >= 0x10000
                && unsafe { fn_compat(chainer as *mut c_void, pi, slot_id) } != 0
                && read_plugin_info_name(pi).as_deref() == Some(plugin_name)
            {
                chosen = Some(pi);
            }
        }
    }
    if chosen.is_none() {
        for idx in 0..count {
            let Some(pi) = safe_read_usize(begin + idx * std::mem::size_of::<usize>()) else {
                continue;
            };
            if pi < 0x10000 || unsafe { fn_compat(chainer as *mut c_void, pi, slot_id) } == 0 {
                continue;
            }
            if let Some(nm) = read_plugin_info_name(pi) {
                if nm == plugin_name || nm.eq_ignore_ascii_case(plugin_name) {
                    chosen = Some(pi);
                    break;
                }
            }
        }
    }
    let plugin_info =
        chosen.ok_or_else(|| format!("plugin '{plugin_name}' not compatible with track slot"))?;

    // Clear existing plugin if slot is occupied.
    if resolve_plugin_instance(core, track, slot).is_some() {
        let _ = exec_wmsd_remove_plugin(core, track, slot);
    }

    let fn_get_uid: unsafe extern "C" fn(*mut c_void, *mut u8) -> *const c_void = unsafe {
        std::mem::transmute(
            safe_vtable_fn(plugin_info, 88)
                .ok_or_else(|| "missing CPluginInfo::GetUniqueID vtable".to_string())?,
        )
    };
    let fn_load: unsafe extern "C" fn(*mut c_void, u32, *const c_void, *const c_void) -> i32 = unsafe {
        std::mem::transmute(
            safe_vtable_fn(chainer, 3664)
                .ok_or_else(|| "missing LoadPlugin vtable".to_string())?,
        )
    };
    let mut uid_buf = [0u8; 256];
    let uid_ptr = unsafe { fn_get_uid(plugin_info as *mut c_void, uid_buf.as_mut_ptr()) };
    if uid_ptr.is_null() {
        return Err("CPluginInfo::GetUniqueID returned null".into());
    }
    let rc = unsafe { fn_load(chainer as *mut c_void, slot_id, uid_ptr, std::ptr::null()) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("LV1 LoadPlugin returned {rc}"))
    }
}

// ---------------------------------------------------------------------------
// Universal Real-Time Plugin `GraphicStream` Reader (`proxy->vtable[+0xC8]`)
// ---------------------------------------------------------------------------

const GS_CMD_BEGIN_FRAME: u32 = 1297237570; // 'BFRM'
const GS_CMD_DATA_HERE: u32 = 1044266509;
const GS_CMD_DATA_PTR: u32 = 707406378;
const GS_CMD_DRAW_VERTICES: u32 = 1313429092;
const GS_PURPOSE_VERTICES: u32 = 1601793633;
const GS_DTYPE_F32: u32 = 1953459302;
const GS_DTYPE_I32: u32 = 1852387891;
const GS_DTYPE_I16: u32 = 1852388913;
const GS_MODE_POLYGON_FILL: u32 = 1886350457;

fn decode_vertex_pairs(raw: &[u8], data_type: u32, scalar_count: usize) -> Vec<(f32, f32)> {
    let elem_size = match data_type {
        GS_DTYPE_F32 | GS_DTYPE_I32 => 4usize,
        GS_DTYPE_I16 => 2usize,
        _ => return Vec::new(),
    };
    let clamped = scalar_count.min(raw.len() / elem_size).min(4096);
    let pair_count = clamped / 2;
    let mut pts = Vec::with_capacity(pair_count);
    for i in 0..pair_count {
        let base = i * 2 * elem_size;
        let (x, y) = match data_type {
            GS_DTYPE_F32 => (
                f32::from_le_bytes(raw[base..base + 4].try_into().unwrap()),
                f32::from_le_bytes(raw[base + 4..base + 8].try_into().unwrap()),
            ),
            GS_DTYPE_I32 => (
                i32::from_le_bytes(raw[base..base + 4].try_into().unwrap()) as f32,
                i32::from_le_bytes(raw[base + 4..base + 8].try_into().unwrap()) as f32,
            ),
            GS_DTYPE_I16 => (
                i16::from_le_bytes(raw[base..base + 2].try_into().unwrap()) as f32,
                i16::from_le_bytes(raw[base + 2..base + 4].try_into().unwrap()) as f32,
            ),
            _ => unreachable!(),
        };
        if x.is_finite() && y.is_finite() {
            pts.push((x, y));
        }
    }
    pts
}

/// Parse Waves binary `GraphicStream` command records into a compact `PluginGraphFrame`.
///
/// Verified binary offsets from `WavesLib1_17.9.43.dll` (`WCStGSFrameStructWriter`, `ExecStream`,
/// `WCGraphicStreamToSVG::DrawVertices`, `SGSRGBAColorToHTMLColor`):
/// - Record header: `u32 cmd` (`+0`), `i32 size` (`+4`), advance `off += size`.
/// - `BeginFrame` (`1297237570`, `>=32B`): `x(+16), y(+20), w(+24), h(+28)` (`i32` LE).
/// - `DataHere` (`1044266509`, `>=28B`) & `DataPtr` (`707406378`, `>=28B`):
///   `data_type(+8), purpose(+12), count(+16)`, inline bytes at `+28` or raw `u64` ptr at `+20`.
/// - `DrawVertices` (`1313429092`, `>=44B`):
///   `mode(+8), stroke_width(+12:f32), rgba(+24..+28), scale_w(+28:i32), scale_h(+32:i32)`.
pub(super) fn parse_graphic_stream_bytes(
    bytes: &[u8],
    allow_data_ptr: bool,
    track: TrackId,
    slot: u8,
) -> Option<PluginGraphFrame> {
    let mut off = 0usize;
    let mut cur_frame = (0i32, 0i32, 0i32, 0i32); // (x, y, w, h)
    let mut has_frame = false;
    let mut latest_vertices: Vec<(f32, f32)> = Vec::new();
    // Collect primitives in plugin-global native pixel coordinates along with frame bounds.
    let mut global_prims: Vec<PluginGraphPrimitive> = Vec::new();
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;

    let mut steps = 0usize;
    while off + 8 <= bytes.len() && steps < 4096 {
        steps += 1;
        let cmd = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
        let size = i32::from_le_bytes(bytes[off + 4..off + 8].try_into().unwrap());
        if size < 8 {
            break;
        }
        let rec_len = size as usize;
        if off + rec_len > bytes.len() {
            break;
        }
        let rec = &bytes[off..off + rec_len];
        off += rec_len;

        match cmd {
            GS_CMD_BEGIN_FRAME if rec.len() >= 32 => {
                let fx = i32::from_le_bytes(rec[16..20].try_into().unwrap());
                let fy = i32::from_le_bytes(rec[20..24].try_into().unwrap());
                let fw = i32::from_le_bytes(rec[24..28].try_into().unwrap());
                let fh = i32::from_le_bytes(rec[28..32].try_into().unwrap());
                if fw > 0 && fh > 0 && fw <= 4096 && fh <= 4096 {
                    cur_frame = (fx, fy, fw, fh);
                    has_frame = true;
                    min_x = min_x.min(fx);
                    min_y = min_y.min(fy);
                    max_x = max_x.max(fx + fw);
                    max_y = max_y.max(fy + fh);
                }
            }
            GS_CMD_DATA_HERE if rec.len() >= 28 => {
                let data_type = u32::from_le_bytes(rec[8..12].try_into().unwrap());
                let purpose = u32::from_le_bytes(rec[12..16].try_into().unwrap());
                let count = u32::from_le_bytes(rec[16..20].try_into().unwrap()) as usize;
                if purpose == GS_PURPOSE_VERTICES {
                    latest_vertices = decode_vertex_pairs(&rec[28..], data_type, count);
                }
            }
            GS_CMD_DATA_PTR if rec.len() >= 28 && allow_data_ptr => {
                let data_type = u32::from_le_bytes(rec[8..12].try_into().unwrap());
                let purpose = u32::from_le_bytes(rec[12..16].try_into().unwrap());
                let count = u32::from_le_bytes(rec[16..20].try_into().unwrap()) as usize;
                if purpose == GS_PURPOSE_VERTICES && count >= 4 && count <= 8192 {
                    let raw_ptr = u64::from_le_bytes(rec[20..28].try_into().unwrap()) as usize;
                    let elem_size = match data_type {
                        GS_DTYPE_F32 | GS_DTYPE_I32 => 4usize,
                        GS_DTYPE_I16 => 2usize,
                        _ => 0,
                    };
                    let byte_len = count.saturating_mul(elem_size);
                    if raw_ptr >= 0x10000
                        && byte_len > 0
                        && byte_len <= 65536
                        && win_safe::is_readable(raw_ptr as *const u8, byte_len)
                    {
                        let slice =
                            unsafe { std::slice::from_raw_parts(raw_ptr as *const u8, byte_len) };
                        latest_vertices = decode_vertex_pairs(slice, data_type, count);
                    }
                }
            }
            GS_CMD_DRAW_VERTICES if rec.len() >= 36 && has_frame && latest_vertices.len() >= 2 => {
                let mode = u32::from_le_bytes(rec[8..12].try_into().unwrap());
                let stroke_width = f32::from_le_bytes(rec[12..16].try_into().unwrap());
                let rgba = [rec[24], rec[25], rec[26], rec[27]];
                let scale_w = i32::from_le_bytes(rec[28..32].try_into().unwrap());
                let scale_h = i32::from_le_bytes(rec[32..36].try_into().unwrap());

                let (fx, fy, fw, fh) = cur_frame;
                let sx = if scale_w > 0 {
                    fw as f32 / scale_w as f32
                } else {
                    1.0
                };
                let sy = if scale_h > 0 {
                    fh as f32 / scale_h as f32
                } else {
                    1.0
                };
                let pts: Vec<(f32, f32)> = latest_vertices
                    .iter()
                    .map(|&(vx, vy)| (fx as f32 + vx * sx, fy as f32 + vy * sy))
                    .collect();
                global_prims.push(PluginGraphPrimitive {
                    is_fill: mode == GS_MODE_POLYGON_FILL,
                    stroke_width: if stroke_width.is_finite() && stroke_width > 0.0 {
                        stroke_width
                    } else {
                        1.25
                    },
                    rgba,
                    points: pts,
                });
            }
            _ => {}
        }
    }

    if !has_frame || global_prims.is_empty() || max_x <= min_x || max_y <= min_y {
        return None;
    }
    let frame_w = (max_x - min_x).clamp(1, u16::MAX as i32) as u16;
    let frame_h = (max_y - min_y).clamp(1, u16::MAX as i32) as u16;
    let fx_off = min_x as f32;
    let fy_off = min_y as f32;
    for p in &mut global_prims {
        for pt in &mut p.points {
            pt.0 -= fx_off;
            pt.1 -= fy_off;
        }
    }
    Some(PluginGraphFrame {
        track,
        slot,
        frame_x: min_x.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
        frame_y: min_y.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
        frame_w,
        frame_h,
        primitives: global_prims,
    })
}

/// Poll one live `GraphicStream` frame from `WCPluginInstanceProxy::GetGraphDataAsGraphicStream`
/// (`proxy->vtable[+0xC8]`). Ticks `DoIdleAlg` (`proxy->vtable[+0x40]`) first so headless plugins
/// refresh RTA/dynamic curve data even when their desktop GUI is closed in LV1.
#[cfg(windows)]
pub(super) fn exec_read_plugin_graph(
    core: usize,
    track: TrackId,
    slot: u8,
) -> Option<PluginGraphFrame> {
    let plugin_inst = resolve_plugin_instance(core, track, slot)?;
    let proxy = resolve_plugin_proxy(plugin_inst)?;
    if let Some(fn_idle_ptr) = safe_vtable_fn(proxy, 0x40) {
        let fn_idle: unsafe extern "C" fn(*mut c_void) -> i32 =
            unsafe { std::mem::transmute(fn_idle_ptr) };
        let _ = unsafe { fn_idle(proxy as *mut c_void) };
    }
    let fn_graph_ptr = safe_vtable_fn(proxy, 0xC8)?;
    let fn_graph: unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32 =
        unsafe { std::mem::transmute(fn_graph_ptr) };
    let mem_fns = win_interop::resolve_memobj(crate::log_line)?;

    let mut mem_obj = [0u64; 8];
    let mem_ptr = mem_obj.as_mut_ptr() as *mut c_void;
    unsafe { (mem_fns.ctor)(mem_ptr) };
    let rc = unsafe { fn_graph(proxy as *mut c_void, mem_ptr) };
    let parsed = if rc == 0 {
        let data_ptr = mem_obj[0] as usize;
        let data_len = mem_obj[1] as usize;
        if data_ptr >= 0x10000
            && (8..=2 * 1024 * 1024).contains(&data_len)
            && win_safe::is_readable(data_ptr as *const u8, data_len)
        {
            let slice = unsafe { std::slice::from_raw_parts(data_ptr as *const u8, data_len) };
            parse_graphic_stream_bytes(slice, true, track, slot)
        } else {
            None
        }
    } else {
        None
    };
    unsafe { (mem_fns.dtor)(mem_ptr) };
    parsed
}

#[cfg(not(windows))]
pub(super) fn exec_read_plugin_graph(
    _core: usize,
    _track: TrackId,
    _slot: u8,
) -> Option<PluginGraphFrame> {
    None
}

#[cfg(windows)]
pub(super) mod win_interop {
    use super::*;

    type MoCtor = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
    type MoAssign = unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32;
    type MoDtor = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
    type FreeFn = unsafe extern "C" fn(*mut c_void);
    pub type UpdateParamRealWorldFn =
        unsafe extern "C" fn(*mut c_void, usize, f64) -> *mut c_void;

    #[derive(Clone, Copy)]
    pub struct MemObjFns {
        pub ctor: MoCtor,
        pub assign: MoAssign,
        pub dtor: MoDtor,
    }

    const GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS: u32 = 0x0000_0004;
    const GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT: u32 = 0x0000_0002;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleA(name: *const u8) -> *mut c_void;
        fn GetModuleHandleExW(
            dw_flags: u32,
            lp_module_name: *const c_void,
            ph_module: *mut *mut c_void,
        ) -> i32;
        fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
        fn GetCurrentProcess() -> *mut c_void;
        fn K32EnumProcessModules(
            hprocess: *mut c_void,
            lphmodule: *mut *mut c_void,
            cb: u32,
            lpcbneeded: *mut u32,
        ) -> i32;
        fn K32GetModuleBaseNameA(
            hprocess: *mut c_void,
            hmodule: *mut c_void,
            lpbasename: *mut u8,
            nsize: u32,
        ) -> u32;
    }

    static UCRT_FREE: OnceLock<Option<FreeFn>> = OnceLock::new();
    static MEMOBJ_FNS: OnceLock<Option<MemObjFns>> = OnceLock::new();

    pub fn ucrt_free(ptr: *mut c_void) {
        if ptr.is_null() {
            return;
        }
        let f = UCRT_FREE.get_or_init(|| unsafe {
            let h = GetModuleHandleA(b"ucrtbase.dll\0".as_ptr());
            if h.is_null() {
                return None;
            }
            let p = GetProcAddress(h, b"free\0".as_ptr());
            if p.is_null() {
                None
            } else {
                Some(std::mem::transmute::<*mut c_void, FreeFn>(p))
            }
        });
        if let Some(free_fn) = f {
            unsafe { free_fn(ptr) };
        }
    }

    unsafe fn find_pe_export(module: *mut c_void, prefix: &str, suffix: &str) -> Option<*mut c_void> {
        let base = module as *const u8;
        if !win_safe::is_readable(base, 0x100) {
            return None;
        }
        if *(base as *const u16) != 0x5a4d {
            return None;
        }
        let e_lfanew = *(base.add(0x3c) as *const u32) as usize;
        let nt = base.add(e_lfanew);
        if !win_safe::is_readable(nt, 0x108) || *(nt as *const u32) != 0x0000_4550 {
            return None;
        }
        let magic = *(nt.add(0x18) as *const u16);
        let dd_off = if magic == 0x20b { 0x88 } else { 0x78 };
        let exp_rva = *(nt.add(dd_off) as *const u32) as usize;
        let exp_sz = *(nt.add(dd_off + 4) as *const u32) as usize;
        if exp_rva == 0 || exp_sz == 0 {
            return None;
        }
        let exp = base.add(exp_rva);
        if !win_safe::is_readable(exp, 0x28) {
            return None;
        }
        let num_names = *(exp.add(0x18) as *const u32) as usize;
        let funcs_rva = *(exp.add(0x1c) as *const u32) as usize;
        let names_rva = *(exp.add(0x20) as *const u32) as usize;
        let ords_rva = *(exp.add(0x24) as *const u32) as usize;
        let funcs = base.add(funcs_rva) as *const u32;
        let names = base.add(names_rva) as *const u32;
        let ords = base.add(ords_rva) as *const u16;
        for i in 0..num_names.min(65536) {
            let name_ptr = base.add(*names.add(i) as usize);
            let mut len = 0usize;
            while len < 256 && *name_ptr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(name_ptr, len);
            if let Ok(name) = std::str::from_utf8(slice) {
                if name.len() >= prefix.len() + suffix.len()
                    && name.starts_with(prefix)
                    && name.ends_with(suffix)
                {
                    let ord = *ords.add(i) as usize;
                    let fn_rva = *funcs.add(ord) as usize;
                    return Some(base.add(fn_rva) as *mut c_void);
                }
            }
        }
        None
    }

    unsafe fn try_resolve_from_module(h: *mut c_void) -> Option<MemObjFns> {
        if h.is_null() {
            return None;
        }
        let c = find_pe_export(h, "??0WCStMemObj@Utils@wvWavesV", "@@QEAA@XZ")?;
        let a = find_pe_export(h, "?Assign@WCStMemObj@Utils@wvWavesV", "@@QEAAHPEBD_K@Z")?;
        let d = find_pe_export(h, "??1WCStMemObj@Utils@wvWavesV", "@@QEAA@XZ")?;
        Some(MemObjFns {
            ctor: std::mem::transmute::<*mut c_void, MoCtor>(c),
            assign: std::mem::transmute::<*mut c_void, MoAssign>(a),
            dtor: std::mem::transmute::<*mut c_void, MoDtor>(d),
        })
    }

    pub fn resolve_memobj(log: fn(&str)) -> Option<MemObjFns> {
        *MEMOBJ_FNS.get_or_init(|| unsafe {
            let known: &[&[u8]] = &[
                b"MatrixControlApp.dll\0",
                b"MixerController_MyMon_Control.dll\0",
                b"FaderBank_Control.dll\0",
                b"MiDiPLUS_Control.dll\0",
                b"Mackie_Control.dll\0",
                b"MIDI_Control.dll\0",
            ];
            for &name in known {
                let h = GetModuleHandleA(name.as_ptr());
                if let Some(fns) = try_resolve_from_module(h) {
                    let label = std::str::from_utf8(&name[..name.len() - 1]).unwrap_or("?");
                    log(&format!("Resolved WCStMemObj exports from {label}"));
                    return Some(fns);
                }
            }
            let proc = GetCurrentProcess();
            let mut mods = vec![std::ptr::null_mut::<c_void>(); 512];
            let mut needed = 0u32;
            if K32EnumProcessModules(
                proc,
                mods.as_mut_ptr(),
                (mods.len() * std::mem::size_of::<*mut c_void>()) as u32,
                &mut needed,
            ) != 0
            {
                let count = (needed as usize / std::mem::size_of::<*mut c_void>()).min(mods.len());
                let mut name_buf = [0u8; 256];
                for &h in &mods[..count] {
                    let n = K32GetModuleBaseNameA(
                        proc,
                        h,
                        name_buf.as_mut_ptr(),
                        name_buf.len() as u32,
                    ) as usize;
                    if n > 0 {
                        let nm = String::from_utf8_lossy(&name_buf[..n]);
                        if nm.starts_with("WavesLib1_") || nm.ends_with("_Control.dll") {
                            if let Some(fns) = try_resolve_from_module(h) {
                                log(&format!("Resolved WCStMemObj exports from {nm}"));
                                return Some(fns);
                            }
                        }
                    }
                }
            }
            None
        })
    }

    unsafe fn find_imported_waveslib(plugin_mod: *mut c_void) -> Option<*mut c_void> {
        let base = plugin_mod as *const u8;
        if !win_safe::is_readable(base, 0x100) || *(base as *const u16) != 0x5a4d {
            return None;
        }
        let e_lfanew = *(base.add(0x3c) as *const u32) as usize;
        let nt = base.add(e_lfanew);
        if !win_safe::is_readable(nt, 0x108) || *(nt as *const u32) != 0x0000_4550 {
            return None;
        }
        let magic = *(nt.add(0x18) as *const u16);
        let imp_dd_off = if magic == 0x20b { 0x90 } else { 0x80 };
        let imp_rva = *(nt.add(imp_dd_off) as *const u32) as usize;
        let imp_sz = *(nt.add(imp_dd_off + 4) as *const u32) as usize;
        if imp_rva == 0 || imp_sz < 20 {
            return None;
        }
        let mut desc = base.add(imp_rva);
        for _ in 0..256 {
            if !win_safe::is_readable(desc, 20) {
                break;
            }
            let name_rva = *(desc.add(12) as *const u32) as usize;
            let first_thunk = *(desc.add(16) as *const u32) as usize;
            if name_rva == 0 && first_thunk == 0 {
                break;
            }
            if name_rva != 0 {
                let np = base.add(name_rva);
                if win_safe::is_readable(np, 64) {
                    let mut len = 0usize;
                    while len < 128 && *np.add(len) != 0 {
                        len += 1;
                    }
                    let slice = std::slice::from_raw_parts(np, len);
                    if let Ok(dll_name) = std::str::from_utf8(slice) {
                        if dll_name.to_ascii_lowercase().starts_with("waveslib1_") {
                            let h = GetModuleHandleA(np);
                            if !h.is_null() {
                                return Some(h);
                            }
                        }
                    }
                }
            }
            desc = desc.add(20);
        }
        None
    }

    pub fn resolve_update_param_real_world(
        alg: usize,
        log: fn(&str),
    ) -> Option<UpdateParamRealWorldFn> {
        const PREFIX: &str = "?UpdateParamRealWorld@cALGORITHM@wvWavesV";
        const SUFFIX: &str = "@@QEAAPEAUBUFFER_HEADER@WPAPI_PROCESS_MEMORY@@_KN@Z";
        unsafe {
            if let Some(vtable) = safe_read_usize(alg) {
                let mut hmod: *mut c_void = std::ptr::null_mut();
                if GetModuleHandleExW(
                    GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                        | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                    vtable as *const c_void,
                    &mut hmod,
                ) != 0
                    && !hmod.is_null()
                {
                    if let Some(p) = find_pe_export(hmod, PREFIX, SUFFIX) {
                        return Some(std::mem::transmute::<*mut c_void, UpdateParamRealWorldFn>(p));
                    }
                    if let Some(wl) = find_imported_waveslib(hmod) {
                        if let Some(p) = find_pe_export(wl, PREFIX, SUFFIX) {
                            return Some(std::mem::transmute::<
                                *mut c_void,
                                UpdateParamRealWorldFn,
                            >(p));
                        }
                    }
                }
            }
            let proc = GetCurrentProcess();
            let mut mods = vec![std::ptr::null_mut::<c_void>(); 512];
            let mut needed = 0u32;
            if K32EnumProcessModules(
                proc,
                mods.as_mut_ptr(),
                (mods.len() * std::mem::size_of::<*mut c_void>()) as u32,
                &mut needed,
            ) != 0
            {
                let count = (needed as usize / std::mem::size_of::<*mut c_void>()).min(mods.len());
                let mut name_buf = [0u8; 256];
                for &h in &mods[..count] {
                    let n = K32GetModuleBaseNameA(
                        proc,
                        h,
                        name_buf.as_mut_ptr(),
                        name_buf.len() as u32,
                    ) as usize;
                    if n > 0 {
                        let nm = String::from_utf8_lossy(&name_buf[..n]);
                        if nm.to_ascii_lowercase().starts_with("waveslib1_") {
                            if let Some(p) = find_pe_export(h, PREFIX, SUFFIX) {
                                log(&format!(
                                    "Resolved cALGORITHM::UpdateParamRealWorld fallback from {nm}"
                                ));
                                return Some(std::mem::transmute::<
                                    *mut c_void,
                                    UpdateParamRealWorldFn,
                                >(p));
                            }
                        }
                    }
                }
            }
            None
        }
    }
}

#[cfg(not(windows))]
pub(super) mod win_interop {
    use super::*;
    pub type UpdateParamRealWorldFn =
        unsafe extern "C" fn(*mut c_void, usize, f64) -> *mut c_void;
    pub fn ucrt_free(_ptr: *mut c_void) {}
    pub fn resolve_update_param_real_world(
        _alg: usize,
        _log: fn(&str),
    ) -> Option<UpdateParamRealWorldFn> {
        None
    }
}
