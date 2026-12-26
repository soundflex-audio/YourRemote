//! Official eMotion LV1 WMSD v6 protocol & mixer IPC layer.
//!
//! Contains all interactions that go through LV1's documented host function table
//! (`api[0..7]` — `SetMixerControl`, `GetMixerControl`, `GetMixerParam`,
//! `SendMixerMessage`, `GetAllInternalAsgn`, `SetInternalAsgn`, and `0x1b7a` meter
//! tables), struct parsers, and the server write safety guard.
//!
//! Any direct memory/vtable access for data missing from the protocol lives in
//! `super::native_abi`.

use std::collections::BTreeSet;
use std::ffi::c_void;

use yourremote_core::{
    default_strip_color, is_wmsd_write_allowed, AuxBusInfo, CustomLayerDef, InputSectionState,
    InternalRoute, MatrixInputState, PatchAssignment, PatchChannelInfo, PatchDeviceGender,
    PatchDeviceInfo, PatchEndpoint, SceneInfo, SendState, StripState, TrackId, WmsdAddr,
    WmsdPropsEntry, WmsdValueEntry,
};

use super::native_abi;
use super::native_abi::win_interop::{self, ucrt_free};
use super::STRIP_TRACK_TYPES;
use crate::win_safe;

pub(super) const CTL_SIZE: usize = 0x1d8;
pub(super) const CTL_QUERY_SIZE: usize = 0x1e0;
pub(super) const CTL_PROPS_SIZE: usize = 0x2fd;
pub(super) const CTL_BUF_LEN: usize = CTL_QUERY_SIZE + 64;
pub(super) const METER_KEY: u64 = 0x5952_4D54; // "YRMT" unique meter registration key
pub(super) const METER_OUT_MASK: u64 = (1u64 << 16) | (1u64 << 17); // output L/mono (16) + R (17)
/// Extended 0x1b7a meter mask (verified rc=0 on live LV1): Output L/R (16,17) + Input L/R (0,1) + GR/AutoMix (32..40).
pub(super) const METER_EXT_MASK: u64 = METER_OUT_MASK | 0x3 | (0x1FFu64 << 32);
pub(super) const METER_TABLE_INDEX_OFFSET: usize = 0x9ed000;
pub(super) const METER_ENTRY_STRIDE: usize = 0x4f68;
pub(super) const METER_SLOT_STRIDE: usize = 0x1e4;
pub(super) const MUTE_GROUP_TT: u8 = 13;
pub(super) const CUE_TRACK: TrackId = TrackId {
    track_type: 7,
    index: 0,
};
pub(super) const TALK_TRACK: TrackId = TrackId {
    track_type: 8,
    index: 0,
};
pub(super) const MUTE_ALL_TRACK: TrackId = TrackId {
    track_type: 16,
    index: 1,
};
pub(super) const LAYOUT_REC_BYTES: usize = 388;
pub(super) const CUSTOM_LAYER_COUNT: usize = 8;
pub(super) const ROUTE_SIZE: usize = 0xb0;
pub(super) const ROUTE_ENTRY_STRIDE: usize = 0x61;

// Patch ABI constants (`MixerCoreSG.dll`)
pub(super) const SG_INVENTORY_PARAM_ID: u32 = 0x2329; // 9001 = eMixerParamType_AssignedInventory
pub(super) const SG_INVENTORY_SIZE: usize = 0x71A54; // 465,492 bytes
pub(super) const SG_DEVICE_STRIDE: usize = 2424; // 0x978 bytes
pub(super) const SG_INVENTORY_IO_COUNT_OFF: usize = 53;
pub(super) const SG_INVENTORY_IO_DATA_OFF: usize = 57;
pub(super) const SG_INVENTORY_IO_MAX: usize = 64;
pub(super) const SG_INVENTORY_DRV_COUNT_OFF: usize = 155_193; // 53 + 155140
pub(super) const SG_INVENTORY_DRV_DATA_OFF: usize = 155_197;
pub(super) const SG_INVENTORY_DRV_MAX: usize = 32;
pub(super) const SG_INVENTORY_TRAILER_OFF: usize = 465_491;

pub(super) const DEV_CH_INFO_PARAM_ID: u32 = 0x232B; // 9003 = eMixerParamType_DeviceChannelsInfo
pub(super) const DEV_CH_INFO_SIZE: usize = 0x1BE6D; // 114,285 bytes
pub(super) const DEV_CH_REC_STRIDE: usize = 221;
pub(super) const DEV_CH_MAX_CHANNELS: usize = 256;
pub(super) const DEV_CH_IN_OFFSET: usize = 1133;
pub(super) const DEV_CH_OUT_OFFSET: usize = 57_709; // 1133 + 256 * 221

pub(super) const PATCH_ENDPOINT_SIZE: u32 = 0x24; // 36 bytes
pub(super) const PATCH_MAX_ASSIGNMENTS: usize = 16_384;

pub(super) type HostFn = unsafe extern "C" fn(*mut c_void, *mut u8) -> isize;

fn build_ctl_buf(
    id: TrackId,
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
    mode: i32,
    value: f64,
) -> [u8; CTL_BUF_LEN] {
    let mut buf = [0u8; CTL_BUF_LEN];
    unsafe {
        *(buf.as_mut_ptr().add(0x00) as *mut u32) = CTL_SIZE as u32;
        *(buf.as_mut_ptr().add(0x24) as *mut u32) = 0x20;
        *(buf.as_mut_ptr().add(0x2c) as *mut i32) = id.track_type as i32;
        *(buf.as_mut_ptr().add(0x30) as *mut i32) = id.index as i32;
        *(buf.as_mut_ptr().add(0x34) as *mut i32) = group;
        *(buf.as_mut_ptr().add(0x38) as *mut i32) = sec_type;
        *(buf.as_mut_ptr().add(0x3c) as *mut i32) = sec_idx;
        *(buf.as_mut_ptr().add(0x40) as *mut i32) = cid;
        *(buf.as_mut_ptr().add(0x44) as *mut i32) = mode;
        *(buf.as_mut_ptr().add(0x48) as *mut f64) = value;
    }
    buf
}

fn call_host(core: usize, fn_addr: usize, ctl_buf: &mut [u8; CTL_BUF_LEN]) -> isize {
    if core == 0 || fn_addr == 0 {
        return -1;
    }
    unsafe {
        let f: HostFn = std::mem::transmute(fn_addr);
        f(core as *mut c_void, ctl_buf.as_mut_ptr())
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn call_ctl_set_ex(
    core: usize,
    api_set: usize,
    id: TrackId,
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
    mode: i32,
    val: f64,
) -> isize {
    let mut buf = build_ctl_buf(id, group, sec_type, sec_idx, cid, mode, val);
    call_host(core, api_set, &mut buf)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn call_ctl_set_text(
    core: usize,
    api_set: usize,
    id: TrackId,
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
    text: &str,
) -> isize {
    let mut buf = build_ctl_buf(id, group, sec_type, sec_idx, cid, 0, 0.0);
    let bytes = text.as_bytes();
    let copy_len = bytes.len().min(0x7f);
    buf[0x50..0x50 + copy_len].copy_from_slice(&bytes[..copy_len]);
    buf[0x50 + copy_len] = 0;
    call_host(core, api_set, &mut buf)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn call_ctl_get_ex(
    core: usize,
    api_get: usize,
    id: TrackId,
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
    mode: i32,
) -> Result<f64, (isize, f64)> {
    let mut buf = build_ctl_buf(id, group, sec_type, sec_idx, cid, mode, -12345.0);
    let rc = call_host(core, api_get, &mut buf);
    let v = unsafe { *(buf.as_ptr().add(0x48) as *const f64) };
    if rc == 0 && v.is_finite() && (v - (-12345.0)).abs() > 1e-6 {
        Ok(v)
    } else {
        Err((rc, v))
    }
}

pub(super) fn call_ctl_get(
    core: usize,
    api_get: usize,
    id: TrackId,
    group: i32,
    cid: i32,
    mode: i32,
) -> Result<f64, (isize, f64)> {
    call_ctl_get_ex(core, api_get, id, group, -1, -1, cid, mode)
}

/// Query LV1's channel width (1 = mono, 2 = stereo) via WSMixerControl kind=2 (`0x1e0`).
pub(super) fn call_query_channels(core: usize, api_get: usize, id: TrackId) -> Option<u8> {
    let mut buf = [0u8; CTL_BUF_LEN];
    unsafe {
        *(buf.as_mut_ptr().add(0x00) as *mut u32) = CTL_QUERY_SIZE as u32;
        *(buf.as_mut_ptr().add(0x04) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x20) as *mut u32) = 2;
        *(buf.as_mut_ptr().add(0x24) as *mut u32) = 0x20;
        *(buf.as_mut_ptr().add(0x2c) as *mut i32) = id.track_type as i32;
        *(buf.as_mut_ptr().add(0x30) as *mut i32) = id.index as i32;
        *(buf.as_mut_ptr().add(0x34) as *mut i32) = 0; // input group
        *(buf.as_mut_ptr().add(0x38) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x3c) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x40) as *mut i32) = 8; // digital trim chain position
        *(buf.as_mut_ptr().add(0x1d0) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x1d4) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x1d8) as *mut i32) = 1;
    }
    let rc = call_host(core, api_get, &mut buf);
    let v = unsafe { *(buf.as_ptr().add(0x48) as *const f64) };
    if rc == 0 && v.is_finite() && (1.0..=8.0).contains(&v) {
        Some((v.round() as u8).clamp(1, 2))
    } else {
        None
    }
}

pub(super) fn call_ctl_get_name_debug(
    core: usize,
    api_get: usize,
    id: TrackId,
) -> Result<String, (isize, f64, String)> {
    let mut buf = build_ctl_buf(id, 8, -1, -1, -1, 0, -12345.0);
    let rc = call_host(core, api_get, &mut buf);
    let v = unsafe { *(buf.as_ptr().add(0x48) as *const f64) };
    let text = extract_ctl_text(buf.as_ptr());
    if rc == 0 && !text.is_empty() {
        Ok(text)
    } else {
        Err((rc, v, text))
    }
}

/// Query one generic WMSD value + display text via `api[1]` (`CTL_SIZE = 0x1d8`).
pub(super) fn call_ctl_get_value_entry(
    core: usize,
    api_get: usize,
    addr: WmsdAddr,
    mode: i32,
) -> WmsdValueEntry {
    let id = TrackId {
        track_type: addr.tt,
        index: addr.track,
    };
    let mut buf = build_ctl_buf(
        id,
        addr.group,
        addr.sec_type,
        addr.sec_idx,
        addr.cid,
        mode,
        -12345.0,
    );
    let rc = call_host(core, api_get, &mut buf);
    let v = unsafe { std::ptr::read_unaligned(buf.as_ptr().add(0x48) as *const f64) };
    let text = extract_ctl_text(buf.as_ptr());
    let val_changed = v.is_finite() && (v - (-12345.0)).abs() > 1e-6;
    let ok = rc == 0 && (val_changed || !text.is_empty());
    let value = if val_changed { v } else { 0.0 };

    let mut entry = WmsdValueEntry {
        addr,
        mode,
        ok,
        value,
        text,
    };
    native_abi::overlay_live_plugin_param_text(core, &mut entry);
    entry
}

#[repr(C, align(8))]
struct AlignedPropsBuf([u8; CTL_PROPS_SIZE + 64]);

/// Query full `0x2fd`-byte WSMixerControl property record (`name`, `min`, `max`, `step`, `flags`, `num_steps`).
pub(super) fn call_ctl_get_props_entry(core: usize, api_get: usize, addr: WmsdAddr) -> WmsdPropsEntry {
    let empty = WmsdPropsEntry {
        addr,
        ok: false,
        name: String::new(),
        min: 0.0,
        max: 0.0,
        step: 0.0,
        flags: 0,
        num_steps: 0,
    };
    if core == 0 || api_get == 0 {
        return empty;
    }
    let mut aligned = AlignedPropsBuf([0u8; CTL_PROPS_SIZE + 64]);
    let buf = &mut aligned.0;
    unsafe {
        let p = buf.as_mut_ptr();
        std::ptr::write_unaligned(p.add(0x00) as *mut u32, CTL_PROPS_SIZE as u32);
        std::ptr::write_unaligned(p.add(0x20) as *mut u32, 4);
        std::ptr::write_unaligned(p.add(0x24) as *mut u32, 0x20);
        std::ptr::write_unaligned(p.add(0x28) as *mut u32, 4);
        std::ptr::write_unaligned(p.add(0x2c) as *mut i32, addr.tt as i32);
        std::ptr::write_unaligned(p.add(0x30) as *mut i32, addr.track as i32);
        std::ptr::write_unaligned(p.add(0x34) as *mut i32, addr.group);
        std::ptr::write_unaligned(p.add(0x38) as *mut i32, addr.sec_type);
        std::ptr::write_unaligned(p.add(0x3c) as *mut i32, addr.sec_idx);
        std::ptr::write_unaligned(p.add(0x40) as *mut i32, addr.cid);
        // Sentinel values so an untouched buffer with rc==0 is never mistaken for valid props.
        std::ptr::write_unaligned(p.add(0x1d8) as *mut f64, -12345.0);
        std::ptr::write_unaligned(p.add(0x1e0) as *mut f64, -12345.0);
        std::ptr::write_unaligned(p.add(0x1e8) as *mut f64, -12345.0);
        let f: HostFn = std::mem::transmute(api_get);
        let rc = f(core as *mut c_void, p);
        if rc != 0 {
            return empty;
        }
        // GUIXML control name at +0xd0 (bounded to 0x80 bytes, strictly < 0x1d8).
        let name = read_cstr_bounded_slice(&buf[0xd0..0x150]);
        let min_raw = std::ptr::read_unaligned(p.add(0x1d8) as *const f64);
        let max_raw = std::ptr::read_unaligned(p.add(0x1e0) as *const f64);
        let step_raw = std::ptr::read_unaligned(p.add(0x1e8) as *const f64);
        let flags = std::ptr::read_unaligned(p.add(0x1f0) as *const u32);
        let num_steps = std::ptr::read_unaligned(p.add(0x1f8) as *const i32);
        let min_ok = min_raw.is_finite() && (min_raw - (-12345.0)).abs() > 1e-6;
        let max_ok = max_raw.is_finite() && (max_raw - (-12345.0)).abs() > 1e-6;
        let step_ok = step_raw.is_finite() && (step_raw - (-12345.0)).abs() > 1e-6;
        let ok = !name.is_empty() || (min_ok && max_ok);
        WmsdPropsEntry {
            addr,
            ok,
            name,
            min: if min_ok { min_raw } else { 0.0 },
            max: if max_ok { max_raw } else { 0.0 },
            step: if step_ok { step_raw } else { 0.0 },
            flags,
            num_steps,
        }
    }
}

pub(super) fn read_cstr_bounded_slice(slice: &[u8]) -> String {
    let mut bytes = Vec::with_capacity(slice.len().min(64));
    for &b in slice {
        if b == 0 {
            break;
        }
        if b < 32 || b == 127 {
            bytes.push(b' ');
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8_lossy(&bytes).trim().to_string()
}

pub(super) fn is_valid_plugin_param(val_entry: &WmsdValueEntry, props_entry: &WmsdPropsEntry) -> bool {
    let has_name = props_entry.ok && !props_entry.name.is_empty();
    let has_display = val_entry.ok && !val_entry.text.is_empty();
    has_name || has_display
}

/// Write one allowed generic WMSD control value or text on the driver thread and read back.
pub(super) fn exec_wmsd_set(
    core: usize,
    api_set: usize,
    api_get: usize,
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
    let id = TrackId {
        track_type: addr.tt,
        index: addr.track,
    };
    let rc = if let Some(t) = text {
        call_ctl_set_text(
            core,
            api_set,
            id,
            addr.group,
            addr.sec_type,
            addr.sec_idx,
            addr.cid,
            t,
        )
    } else if let Some(v) = value {
        if !v.is_finite() {
            return Err("WMSD write rejected: non-finite value".into());
        }
        call_ctl_set_ex(
            core,
            api_set,
            id,
            addr.group,
            addr.sec_type,
            addr.sec_idx,
            addr.cid,
            mode,
            v,
        )
    } else {
        return Err("WMSD write requires either value or text".into());
    };
    if rc != 0 {
        return Err(format!("LV1 host set returned rc={rc}"));
    }

    let readback = call_ctl_get_value_entry(core, api_get, *addr, mode);
    if readback.ok {
        Ok(readback)
    } else {
        Ok(WmsdValueEntry {
            addr: *addr,
            mode,
            ok: true,
            value: value.unwrap_or(0.0),
            text: text.unwrap_or("").to_string(),
        })
    }
}

/// Query WSMixerControl properties (`0x2fd`-byte GetCtrlProps) to obtain `(min, max, step)`.
/// Used to detect whether a real hardware stagebox preamp is patched on an input leg.
#[allow(clippy::too_many_arguments)]
pub(super) fn call_ctl_get_props_range(
    core: usize,
    api_get: usize,
    id: TrackId,
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
) -> Option<(f64, f64, f64)> {
    let entry = call_ctl_get_props_entry(
        core,
        api_get,
        WmsdAddr {
            tt: id.track_type,
            track: id.index,
            group,
            sec_type,
            sec_idx,
            cid,
        },
    );
    if entry.ok {
        Some((entry.min, entry.max, entry.step))
    } else {
        None
    }
}

fn has_live_preamp(core: usize, api_get: usize, id: TrackId, bank: i32, leg: i32) -> bool {
    match call_ctl_get_props_range(core, api_get, id, 0, bank, leg, 0) {
        Some((min, max, _step)) => (max - min) > 0.5,
        None => false,
    }
}

pub(super) fn read_input_section(core: usize, api_get: usize, id: TrackId, channels: u8) -> Option<InputSectionState> {
    if id.track_type == 12 || id.track_type == 7 {
        // Link/DCA and Cue strips have no audio input stage.
        return None;
    }
    let mut section = InputSectionState::default();
    if id.track_type == 0 {
        let bank = call_ctl_get_ex(core, api_get, id, 0, -1, -1, 5, 3)
            .or_else(|_| call_ctl_get_ex(core, api_get, id, 0, -1, -1, 5, 0))
            .ok()
            .map(|v| if v >= 0.5 { 1u8 } else { 0u8 });
        section.bank = bank;
        let active_bank = bank.unwrap_or(0) as i32;

        if has_live_preamp(core, api_get, id, active_bank, 0) {
            if let Ok(gain_l) = call_ctl_get_ex(core, api_get, id, 0, active_bank, 0, 0, 3) {
                section.preamp_gain_l = Some(gain_l as f32);
                section.phantom_l = call_ctl_get_ex(core, api_get, id, 0, active_bank, 0, 2, 3)
                    .or_else(|_| call_ctl_get_ex(core, api_get, id, 0, active_bank, 0, 2, 0))
                    .ok()
                    .map(|v| v >= 0.5);
            }
        }
        if channels >= 2 && has_live_preamp(core, api_get, id, active_bank, 1) {
            if let Ok(gain_r) = call_ctl_get_ex(core, api_get, id, 0, active_bank, 1, 0, 3) {
                section.preamp_gain_r = Some(gain_r as f32);
                section.phantom_r = call_ctl_get_ex(core, api_get, id, 0, active_bank, 1, 2, 3)
                    .or_else(|_| call_ctl_get_ex(core, api_get, id, 0, active_bank, 1, 2, 0))
                    .ok()
                    .map(|v| v >= 0.5);
            }
        }
        section.polarity_l = call_ctl_get_ex(core, api_get, id, 0, -1, 0, 7, 3)
            .or_else(|_| call_ctl_get_ex(core, api_get, id, 0, -1, 0, 7, 0))
            .ok()
            .map(|v| v >= 0.5);
        if channels >= 2 {
            section.polarity_r = call_ctl_get_ex(core, api_get, id, 0, -1, 1, 7, 3)
                .or_else(|_| call_ctl_get_ex(core, api_get, id, 0, -1, 1, 7, 0))
                .ok()
                .map(|v| v >= 0.5);
        }
    }

    // Digital trim (group 0, cid 8) exists on inputs and buses such as LR Master.
    section.trim_l = call_ctl_get_ex(core, api_get, id, 0, -1, 0, 8, 3)
        .ok()
        .map(|v| (v as f32).clamp(-144.0, 10.0));
    if channels >= 2 {
        section.trim_r = call_ctl_get_ex(core, api_get, id, 0, -1, 1, 8, 3)
            .ok()
            .map(|v| (v as f32).clamp(-144.0, 10.0));
    }

    if section.is_empty() {
        None
    } else {
        Some(section)
    }
}

pub(super) fn strip_supports_sends(id: TrackId) -> bool {
    matches!(id.track_type, 0 | 1 | 2)
}

pub(super) fn call_ctl_get_text(
    core: usize,
    api_get: usize,
    id: TrackId,
    group: i32,
    sec_type: i32,
    cid: i32,
) -> String {
    let mut buf = build_ctl_buf(id, group, sec_type, -1, cid, 0, -12345.0);
    if call_host(core, api_get, &mut buf) == 0 {
        extract_ctl_text(buf.as_ptr())
    } else {
        String::new()
    }
}

/// Detect LV1's combined aux index layout (FX first, then Monitors at LV1's probed offset).
pub(super) fn detect_aux_buses(
    core: usize,
    api_get: usize,
    strips: &[StripState],
    log: fn(&str),
) -> Vec<AuxBusInfo> {
    let mut fx_strips: Vec<&StripState> = strips.iter().filter(|s| s.id.track_type == 2).collect();
    fx_strips.sort_by_key(|s| s.id.index);
    let mut mon_strips: Vec<&StripState> =
        strips.iter().filter(|s| s.id.track_type == 25).collect();
    mon_strips.sort_by_key(|s| s.id.index);

    let mut buses = Vec::with_capacity(fx_strips.len() + mon_strips.len());
    for s in &fx_strips {
        buses.push(AuxBusInfo {
            aux_index: s.id.index,
            track: s.id,
            name: s.name.clone(),
            channels: s.channels,
            color_index: s.color_index,
        });
    }

    if !mon_strips.is_empty() {
        let probe_n = mon_strips.len().min(3);
        let mon_names: Vec<String> = mon_strips
            .iter()
            .take(probe_n)
            .map(|s| {
                let live = call_ctl_get_text(core, api_get, s.id, 8, -1, -1);
                if live.is_empty() {
                    s.name.clone()
                } else {
                    live
                }
            })
            .collect();
        let probe_src = strips
            .iter()
            .find(|s| s.id.track_type == 0)
            .map(|s| s.id)
            .unwrap_or(TrackId {
                track_type: 0,
                index: 0,
            });
        let mut mon_base: Option<u16> = None;
        if !mon_names[0].is_empty() {
            for k in 0..64i32 {
                let t0 = call_ctl_get_text(core, api_get, probe_src, 5, k, 0);
                if t0 != mon_names[0] || (k as usize) + probe_n > 64 {
                    continue;
                }
                let mut all_match = true;
                for i in 1..probe_n {
                    let ti = call_ctl_get_text(core, api_get, probe_src, 5, k + i as i32, 0);
                    if ti != mon_names[i] {
                        all_match = false;
                        break;
                    }
                }
                if all_match {
                    mon_base = Some(k as u16);
                    log(&format!(
                        "Detected LV1 Monitor combined aux offset: {} (FX count={}, first Mon='{}')",
                        k,
                        fx_strips.len(),
                        mon_names[0]
                    ));
                    break;
                }
            }
        }
        let base = mon_base.unwrap_or(fx_strips.len() as u16);
        for s in &mon_strips {
            buses.push(AuxBusInfo {
                aux_index: base.saturating_add(s.id.index),
                track: s.id,
                name: s.name.clone(),
                channels: s.channels,
                color_index: s.color_index,
            });
        }
    }
    buses
}

pub(super) fn read_single_send(
    core: usize,
    api_get: usize,
    id: TrackId,
    bus: &AuxBusInfo,
) -> Option<SendState> {
    if !strip_supports_sends(id) || id == bus.track {
        return None;
    }
    let aux = bus.aux_index as i32;
    let on_res = call_ctl_get_ex(core, api_get, id, 5, aux, -1, 0, 3)
        .or_else(|_| call_ctl_get_ex(core, api_get, id, 5, aux, -1, 0, 0));
    let lvl_res = call_ctl_get_ex(core, api_get, id, 5, aux, -1, 2, 3);
    if on_res.is_err() && lvl_res.is_err() {
        return None;
    }
    let on = on_res.map(|v| v >= 0.5).unwrap_or(false);
    let level_db = lvl_res
        .map(|v| (v as f32).clamp(-144.0, 10.0))
        .unwrap_or(-144.0);
    let pan = if bus.channels >= 2 {
        call_ctl_get_ex(core, api_get, id, 5, aux, -1, 7, 3)
            .ok()
            .map(|v| (v as f32 / 45.0).clamp(-1.0, 1.0))
    } else {
        None
    };
    let src = call_ctl_get_ex(core, api_get, id, 5, aux, -1, 8, 0)
        .or_else(|_| call_ctl_get_ex(core, api_get, id, 5, aux, -1, 8, 3))
        .ok()
        .filter(|v| v.is_finite() && (0.0..=3.5).contains(v))
        .map(|v| (v.round() as u8).min(3));
    Some(SendState {
        aux_index: bus.aux_index,
        on,
        level_db,
        pan,
        src,
    })
}

pub(super) fn read_strip_sends(
    core: usize,
    api_get: usize,
    id: TrackId,
    aux_buses: &[AuxBusInfo],
) -> Vec<SendState> {
    if !strip_supports_sends(id) || aux_buses.is_empty() {
        return Vec::new();
    }
    let mut sends = Vec::with_capacity(aux_buses.len());
    for bus in aux_buses {
        if let Some(s) = read_single_send(core, api_get, id, bus) {
            sends.push(s);
        }
    }
    sends
}

pub(super) fn read_full_strip(
    core: usize,
    api_get: usize,
    id: TrackId,
    aux_buses: &[AuxBusInfo],
) -> Option<StripState> {
    let name_opt = call_ctl_get_name_debug(core, api_get, id).ok();
    let fader_opt = call_ctl_get(core, api_get, id, 7, 0, 3).ok();
    if name_opt.is_none() && fader_opt.is_none() {
        return None;
    }
    let name = name_opt.unwrap_or_else(|| default_track_name(id));
    let fader_db = fader_opt.unwrap_or(-144.0) as f32;
    let mute = call_ctl_get(core, api_get, id, 7, 11, 3)
        .or_else(|_| call_ctl_get(core, api_get, id, 7, 11, 0))
        .map(|v| v >= 0.5)
        .unwrap_or(false);
    let solo = call_ctl_get(core, api_get, id, 7, 10, 3)
        .or_else(|_| call_ctl_get(core, api_get, id, 7, 10, 0))
        .map(|v| v >= 0.5)
        .unwrap_or(false);
    let pan = call_ctl_get(core, api_get, id, 7, 6, 3)
        .map(|v| (v as f32 / 45.0).clamp(-1.0, 1.0))
        .unwrap_or(0.0);
    let color_index = call_ctl_get_ex(core, api_get, id, 18, -1, -1, -1, 0)
        .map(|v| (v.round() as i32).rem_euclid(32) as u8)
        .unwrap_or_else(|_| default_strip_color(id.track_type));
    let channels = call_query_channels(core, api_get, id).unwrap_or(2);
    let (pan_width, pan_rotate) =
        if channels >= 2 && !matches!(id.track_type, 12 | 3 | 7 | 8) {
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
    // Probe Mix Buss / Input Fader (group=0, cid=21 mode flag & cid=8 input fader dB) on FX/Monitor buses (MCAU/MCMO).
    let (mix_buss_mode, input_fader_db) = if matches!(id.track_type, 2 | 25) {
        if let Ok(mv) = call_ctl_get(core, api_get, id, 0, 21, 0)
            .or_else(|_| call_ctl_get(core, api_get, id, 0, 21, 3))
        {
            let inf = call_ctl_get(core, api_get, id, 0, 8, 3)
                .ok()
                .map(|v| (v as f32).clamp(-144.0, 10.0));
            (Some(mv >= 0.5), inf)
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    let input = read_input_section(core, api_get, id, channels);
    let sends = read_strip_sends(core, api_get, id, aux_buses);
    let matrix_inputs = if id.track_type == 6 {
        read_matrix_inputs(core, api_get, id)
    } else {
        Vec::new()
    };

    Some(StripState {
        id,
        name,
        fader_db: fader_db.clamp(-144.0, 10.0),
        mute,
        solo,
        pan,
        pan_width,
        pan_rotate,
        mix_buss_mode,
        input_fader_db,
        color_index,
        channels,
        input,
        sends,
        matrix_inputs,
    })
}

fn read_matrix_inputs(core: usize, api_get: usize, id: TrackId) -> Vec<MatrixInputState> {
    let mut out = Vec::with_capacity(12);
    for slot in 0..12u8 {
        let s = slot as i32;
        let byp_res = call_ctl_get_ex(core, api_get, id, 13, s, -1, 1, 0)
            .or_else(|_| call_ctl_get_ex(core, api_get, id, 13, s, -1, 1, 3));
        let gain_res = call_ctl_get_ex(core, api_get, id, 13, s, -1, 2, 3);
        if byp_res.is_ok() || gain_res.is_ok() {
            out.push(MatrixInputState {
                slot,
                bypass: byp_res.map(|v| v >= 0.5).unwrap_or(false),
                gain_db: gain_res
                    .map(|v| (v as f32).clamp(-144.0, 10.0))
                    .unwrap_or(-144.0),
            });
        }
    }
    out
}

fn default_track_name(id: TrackId) -> String {
    let n = id.index + 1;
    match id.track_type {
        0 => format!("Channel {n}"),
        1 => format!("Group {n}"),
        2 => format!("FX {n}"),
        3 => "LR".into(),
        4 => "Center".into(),
        5 => "Mono".into(),
        6 => format!("Mtx {n}"),
        7 => "Cue".into(),
        8 => "Talkback".into(),
        12 => format!("Link {n}"),
        25 => format!("Mon {n}"),
        _ => format!("T{}:{n}", id.track_type),
    }
}

pub(super) fn call_meters_register(core: usize, api_set: usize, id: TrackId, mask: u64) -> isize {
    let mut buf = [0u8; CTL_BUF_LEN];
    unsafe {
        *(buf.as_mut_ptr().add(0x00) as *mut u32) = CTL_SIZE as u32;
        *(buf.as_mut_ptr().add(0x0c) as *mut u64) = METER_KEY;
        *(buf.as_mut_ptr().add(0x20) as *mut u32) = 1; // meter registration kind
        *(buf.as_mut_ptr().add(0x24) as *mut u32) = 0x20;
        *(buf.as_mut_ptr().add(0x2c) as *mut i32) = id.track_type as i32;
        *(buf.as_mut_ptr().add(0x30) as *mut i32) = id.index as i32;
        *(buf.as_mut_ptr().add(0x34) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x38) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x3c) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x40) as *mut i32) = -1;
        *(buf.as_mut_ptr().add(0x44) as *mut i32) = 1;
        *(buf.as_mut_ptr().add(0x48) as *mut u64) = mask;
    }
    call_host(core, api_set, &mut buf)
}

pub(super) fn find_meter_entry(tbl: *const u8, tt: u32, track: u32) -> Option<*const u8> {
    if tt > 64 {
        return None;
    }
    let first = unsafe { *(tbl.add(METER_TABLE_INDEX_OFFSET + (tt as usize) * 4) as *const u32) };
    if first > 0x1ff {
        return None;
    }
    let guess = first.saturating_add(track);
    if guess <= 0x1ff {
        let e = unsafe { tbl.add((guess as usize) * METER_ENTRY_STRIDE) };
        if win_safe::is_readable(e, 0x34) {
            let e_tt = unsafe { *(e.add(0x2c) as *const u32) };
            let e_tr = unsafe { *(e.add(0x30) as *const u32) };
            if e_tt == tt && e_tr == track {
                return Some(e);
            }
        }
    }
    for i in first..=0x1ff {
        let e = unsafe { tbl.add((i as usize) * METER_ENTRY_STRIDE) };
        if !win_safe::is_readable(e, 0x34) {
            break;
        }
        let e_tt = unsafe { *(e.add(0x2c) as *const u32) };
        let e_tr = unsafe { *(e.add(0x30) as *const u32) };
        if e_tt == tt && e_tr == track {
            return Some(e);
        }
    }
    None
}

pub(super) fn read_meter_slot(entry: *const u8, slot: usize) -> (f32, bool) {
    let m = unsafe { entry.add(slot * METER_SLOT_STRIDE) };
    if !win_safe::is_readable(m, 0x1dc) {
        return (-144.0, false);
    }
    let lin = unsafe { std::ptr::read_unaligned(m.add(0x48) as *const f64) };
    let clip = unsafe { *m.add(0x1d8) } != 0;
    if !lin.is_finite() || lin <= 1e-7 {
        (-144.0, clip)
    } else {
        let db = (20.0 * lin.log10()) as f32;
        (db.clamp(-144.0, 24.0), clip)
    }
}

/// Read a Gain Reduction / attenuation slot (slots 33, 35, 36, 37, 39) from LV1's `0x1b7a` meter entry.
/// Unpopulated `0.0` or unity `1.0` returns `0.0` dB (no gain reduction); linear attenuation `(0, 1]`
/// converts via `20*log10(val)` to negative dB (`-60.0 ..= 0.0`).
pub(super) fn read_gr_meter_slot(entry: *const u8, slot: usize) -> f32 {
    let m = unsafe { entry.add(slot * METER_SLOT_STRIDE) };
    if !win_safe::is_readable(m, 0x50) {
        return 0.0;
    }
    let val = unsafe { std::ptr::read_unaligned(m.add(0x48) as *const f64) };
    if !val.is_finite() || val.abs() <= 1e-7 {
        return 0.0;
    }
    if val < 0.0 {
        (val as f32).clamp(-60.0, 0.0)
    } else if val <= 1.0 {
        ((20.0 * val.log10()) as f32).clamp(-60.0, 0.0)
    } else {
        ((20.0 * val.log10()) as f32).clamp(0.0, 24.0)
    }
}

pub(super) fn extract_ctl_text(ctl_ptr: *const u8) -> String {
    let mut bytes = Vec::with_capacity(64);
    for i in 0..0x80usize {
        let b = unsafe { *ctl_ptr.add(0x50 + i) };
        if b == 0 {
            break;
        }
        if b < 32 || b == 127 {
            bytes.push(b' ');
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8_lossy(&bytes).trim().to_string()
}

fn call_host_ptr(core: usize, fn_addr: usize, ptr: *mut u8) -> isize {
    if core == 0 || fn_addr == 0 || ptr.is_null() {
        return -1;
    }
    unsafe {
        let f: HostFn = std::mem::transmute(fn_addr);
        f(core as *mut c_void, ptr)
    }
}

pub(super) fn read_cstr_clean(ptr: *const u8, max_len: usize) -> String {
    if ptr.is_null() || max_len == 0 || !win_safe::is_readable(ptr, 1) {
        return String::new();
    }
    let mut bytes = Vec::with_capacity(max_len.min(64));
    for i in 0..max_len {
        let p = unsafe { ptr.add(i) };
        if !win_safe::is_readable(p, 1) {
            break;
        }
        let b = unsafe { *p };
        if b == 0 {
            break;
        }
        if b < 32 || b == 127 {
            bytes.push(b' ');
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8_lossy(&bytes).trim().to_string()
}

// ---------------------------------------------------------------------------
// Pure WMSD v6 Scenes (api[5] GetMixerParam & api[6] SendMixerMessage)
// ---------------------------------------------------------------------------

fn read_mixer_param_i32(core: usize, api_get_param: usize, param_id: u32) -> Option<i32> {
    if api_get_param == 0 {
        return None;
    }
    let mut buf = [0u8; 0x80];
    unsafe {
        *(buf.as_mut_ptr().add(0x04) as *mut u64) = 2; // struct type 2 = WSMixerParam
        *(buf.as_mut_ptr().add(0x28) as *mut u32) = param_id;
        *(buf.as_mut_ptr().add(0x2c) as *mut i32) = -1;
        *buf.as_mut_ptr().add(0x34) = 1;
    }
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        Some(unsafe { *(buf.as_ptr().add(0x2c) as *const i32) })
    } else {
        None
    }
}

pub(super) fn read_cur_scene_index(core: usize, api_get_param: usize) -> Option<u16> {
    let idx = read_mixer_param_i32(core, api_get_param, 1)?;
    if idx >= 0 && idx <= u16::MAX as i32 {
        Some(idx as u16)
    } else {
        None
    }
}

pub(super) fn is_scene_locked(core: usize, api_get_param: usize) -> bool {
    read_mixer_param_i32(core, api_get_param, 0x7e8).unwrap_or(0) != 0
}

pub(super) fn read_scene_list(core: usize, api_get_param: usize) -> Vec<SceneInfo> {
    const SCENES_SIZE: usize = 0x2907d;
    const SCENE_MAX: usize = 1000;
    const SCENE_REC: usize = 0xa8;
    if api_get_param == 0 {
        return Vec::new();
    }
    let mut sl = vec![0u8; SCENES_SIZE + 64];
    unsafe {
        let base = sl.as_mut_ptr();
        *(base.add(0x04) as *mut u64) = 2; // struct type 2 = WSMixerParam
        *(base.add(0x28) as *mut u32) = 0; // param 0 = scene list
        *(base.add(0x2c) as *mut i32) = -1;
        *base.add(0x34) = 1;
        for k in 0..SCENE_MAX {
            let e = base.add(0x39 + k * SCENE_REC);
            *(e.add(0x00) as *mut *mut u8) = e.add(0x18);
            *(e.add(0x08) as *mut u64) = 0x7f;
            *(e.add(0x10) as *mut *mut u8) = e.add(0x18);
            *(e.add(0x98) as *mut i64) = -1;
            *(e.add(0xa0) as *mut i64) = -1;
        }
        *(base.add(0x29079) as *mut i32) = -1;
    }
    let rc = call_host_ptr(core, api_get_param, sl.as_mut_ptr());
    if rc != 0 {
        return Vec::new();
    }
    let count = unsafe { *(sl.as_ptr().add(0x35) as *const i32) };
    if count <= 0 || count as usize > SCENE_MAX {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count as usize);
    for k in 0..(count as usize) {
        let e = unsafe { sl.as_ptr().add(0x39 + k * SCENE_REC) };
        let name_ptr = unsafe { *(e as *const *const u8) };
        let name = if !name_ptr.is_null() && win_safe::is_readable(name_ptr, 1) {
            read_cstr_clean(name_ptr, 0x80)
        } else {
            read_cstr_clean(unsafe { e.add(0x18) }, 0x80)
        };
        out.push(SceneInfo {
            index: k as u16,
            name: if name.is_empty() {
                format!("Scene {}", k + 1)
            } else {
                name
            },
        });
    }
    out
}

/// Official MyRemote pure-WMSD `SetCurSceneIndex` message (`0x1502` bytes, msg=2 via api[6]).
pub(super) fn send_recall_scene(core: usize, api_send_msg: usize, index: u16) -> isize {
    let mut buf = vec![0u8; 0x1502 + 64];
    unsafe {
        let p = buf.as_mut_ptr();
        *(p.add(0x00) as *mut u32) = 0x1502;
        *(p.add(0x04) as *mut u64) = 3; // struct type 3 = mixer message
        *(p.add(0x20) as *mut u32) = 2; // RecallScene
        *(p.add(0x34) as *mut u32) = 1;
        *(p.add(0x38) as *mut u16) = 0x100;
        *(p.add(0x3a) as *mut i32) = -1;
        *(p.add(0x3e) as *mut u16) = 0x100;
        *(p.add(0x40) as *mut i32) = index as i32;
        *(p.add(0x54b) as *mut i32) = -1;
    }
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Official MyRemote pure-WMSD `StoreSnapshot` message (`0x449` bytes, msg=0 via api[6]).
pub(super) fn send_store_snapshot(core: usize, api_send_msg: usize, scene_index: u16) -> isize {
    let mut buf = vec![0u8; 0x449 + 64];
    unsafe {
        let p = buf.as_mut_ptr();
        *(p.add(0x00) as *mut u32) = 0x449;
        *(p.add(0x04) as *mut u64) = 3; // struct type 3 = mixer message
        *(p.add(0x20) as *mut u32) = 0; // StoreSnapshot
        *(p.add(0x34) as *mut u32) = 1;
        *(p.add(0x38) as *mut u16) = 0x100;
        *(p.add(0x3a) as *mut i32) = -1;
        *(p.add(0x3e) as *mut u16) = 0x100;
        *(p.add(0x40) as *mut i32) = scene_index as i32;
    }
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

// ---------------------------------------------------------------------------
// Pure WMSD v6 Internal Routing / Spill Membership (api[3] GetAllInternalAsgn)
// ---------------------------------------------------------------------------

fn write_route_endpoint(e: *mut u8, tt: i32, track: i32, group: i32, cid: i32, extra: i32) {
    unsafe {
        std::ptr::write_unaligned(e.add(0x00) as *mut u32, 0x24);
        std::ptr::write_unaligned(e.add(0x04) as *mut u32, 2);
        std::ptr::write_unaligned(e.add(0x08) as *mut i32, tt);
        std::ptr::write_unaligned(e.add(0x0c) as *mut i32, track);
        std::ptr::write_unaligned(e.add(0x10) as *mut i32, group);
        std::ptr::write_unaligned(e.add(0x14) as *mut i32, -1);
        std::ptr::write_unaligned(e.add(0x18) as *mut i32, -1);
        std::ptr::write_unaligned(e.add(0x1c) as *mut i32, cid);
        std::ptr::write_unaligned(e.add(0x20) as *mut i32, extra);
    }
}

fn init_route_entry(e: *mut u8) {
    unsafe {
        std::ptr::write_bytes(e, 0, ROUTE_ENTRY_STRIDE);
        write_route_endpoint(e.add(0x00), -1, -1, -1, -1, -1);
        write_route_endpoint(e.add(0x24), -1, -1, 0, -1, 0);
        *e.add(0x4c) = 0;
        std::ptr::write_unaligned(e.add(0x4d) as *mut i64, -1);
    }
}

fn decode_matrix_tap_point(src_group: i32, src_cid: i32, src_extra: i32) -> Option<u8> {
    // Matches OVVInputMatrix WCOvvBypassHandler::GetMtxPosParamValue:
    // 1=INP (green), 2=PRE (purple), 3=POST (orange), 4=PSP (cyan).
    if src_group == 0 && src_cid == 8 && src_extra == 1 {
        Some(1)
    } else if src_group == 7 {
        match src_cid {
            0 => Some(if src_extra == 1 { 3 } else { 2 }),
            2 => Some(4),
            _ => None,
        }
    } else {
        None
    }
}

fn query_routes_for_dst_type(
    core: usize,
    api_get_asgn: usize,
    dst_tt: i32,
    dst_extra: i32,
) -> Vec<InternalRoute> {
    const CAP: usize = 0x800; // matches MyMon GetAllInternalAsgn pre-allocated capacity
    let mut entries_buf = vec![0u8; CAP * ROUTE_ENTRY_STRIDE];
    let orig_ptr = entries_buf.as_mut_ptr();
    for i in 0..CAP {
        init_route_entry(unsafe { orig_ptr.add(i * ROUTE_ENTRY_STRIDE) });
    }

    let mut r = [0u8; ROUTE_SIZE + 16];
    unsafe {
        let p = r.as_mut_ptr();
        std::ptr::write_unaligned(p.add(0x00) as *mut u32, ROUTE_SIZE as u32);
        std::ptr::write_unaligned(p.add(0x04) as *mut u64, 1); // struct type 1 = route
        write_route_endpoint(p.add(0x2a), -1, -1, -1, -1, -1);
        write_route_endpoint(p.add(0x4e), dst_tt, -1, 0, -1, dst_extra);
        std::ptr::write_unaligned(p.add(0x77) as *mut i64, -1);
        std::ptr::write_unaligned(p.add(0x8b) as *mut u32, 1);
        std::ptr::write_unaligned(p.add(0x90) as *mut i32, -1);
        std::ptr::write_unaligned(p.add(0x94) as *mut *mut u8, orig_ptr);
        std::ptr::write_unaligned(p.add(0x9c) as *mut i32, 0);
        std::ptr::write_unaligned(p.add(0xa0) as *mut u32, CAP as u32);
        std::ptr::write_unaligned(p.add(0xa4) as *mut i64, -1);
        std::ptr::write_unaligned(p.add(0xac) as *mut i32, -1);
    }
    let rc = call_host_ptr(core, api_get_asgn, r.as_mut_ptr());
    let arr_ptr = unsafe { std::ptr::read_unaligned(r.as_ptr().add(0x94) as *const *mut u8) };
    let count = unsafe { std::ptr::read_unaligned(r.as_ptr().add(0x9c) as *const i32) };

    let mut pairs = Vec::new();
    if rc == 0 && !arr_ptr.is_null() && count > 0 && count < 16384 {
        let total_bytes = (count as usize) * ROUTE_ENTRY_STRIDE;
        if win_safe::is_readable(arr_ptr, total_bytes) {
            for i in 0..(count as usize) {
                let e = unsafe { arr_ptr.add(i * ROUTE_ENTRY_STRIDE) };
                let s_tt = unsafe { std::ptr::read_unaligned(e.add(0x08) as *const i32) };
                let s_tr = unsafe { std::ptr::read_unaligned(e.add(0x0c) as *const i32) };
                let s_grp = unsafe { std::ptr::read_unaligned(e.add(0x10) as *const i32) };
                let s_cid = unsafe { std::ptr::read_unaligned(e.add(0x1c) as *const i32) };
                let s_ex = unsafe { std::ptr::read_unaligned(e.add(0x20) as *const i32) };
                let d_tt = unsafe { std::ptr::read_unaligned(e.add(0x2c) as *const i32) };
                let d_tr = unsafe { std::ptr::read_unaligned(e.add(0x30) as *const i32) };
                let d_st = unsafe { std::ptr::read_unaligned(e.add(0x38) as *const i32) };
                let d_ex = unsafe { std::ptr::read_unaligned(e.add(0x44) as *const i32) };
                if d_tt == dst_tt
                    && d_ex == dst_extra
                    && (0..=31).contains(&s_tt)
                    && (0..=255).contains(&s_tr)
                    && (0..=255).contains(&d_tr)
                    && STRIP_TRACK_TYPES.contains(&(s_tt as u8))
                {
                    let dst_slot = if d_tt == 6 && (0..12).contains(&d_st) {
                        Some(d_st as u8)
                    } else {
                        None
                    };
                    let tap_point = if d_tt == 6 {
                        decode_matrix_tap_point(s_grp, s_cid, s_ex)
                    } else {
                        None
                    };
                    pairs.push(InternalRoute {
                        src: TrackId {
                            track_type: s_tt as u8,
                            index: s_tr as u16,
                        },
                        dst: TrackId {
                            track_type: d_tt as u8,
                            index: d_tr as u16,
                        },
                        dst_slot,
                        tap_point,
                    });
                }
            }
        }
    }
    if !arr_ptr.is_null() && arr_ptr != orig_ptr {
        ucrt_free(arr_ptr as *mut c_void);
    }
    pairs
}

fn route_dst_extra(dst_tt: i32) -> i32 {
    match dst_tt {
        0x0c | 0x0d | 0x10 | 0x11 | 0x15 | 0x18 => 2,
        _ => 0,
    }
}

pub(super) fn read_all_routes(core: usize, api_get_asgn: usize) -> Vec<InternalRoute> {
    let mut set: BTreeSet<InternalRoute> = BTreeSet::new();
    for dst_tt in [1i32, 3, 4, 5, 6, 12, 13] {
        let extra = route_dst_extra(dst_tt);
        for route in query_routes_for_dst_type(core, api_get_asgn, dst_tt, extra) {
            if route.src != route.dst {
                set.insert(route);
            }
        }
    }
    set.into_iter().collect()
}

/// Pure WMSD v6 `api[2]` (`SetInternalAsgn`) matching LV1's internal pick-point table.
pub(super) fn call_route_set(
    core: usize,
    api_set_asgn: usize,
    src: TrackId,
    dst: TrackId,
    assigned: bool,
) -> isize {
    let src_tt = src.track_type as i32;
    let src_tr = src.index as i32;
    let dst_tt = dst.track_type as i32;
    let dst_tr = dst.index as i32;
    let (group, sub, flag) = match dst_tt {
        0x00 | 0x08 | 0x0a | 0x0e | 0x0f | 0x10 | 0x11 | 0x12 | 0x15 => (0, 8, 1),
        0x01 | 0x03 | 0x07 => (7, if src_tt == 4 || src_tt == 5 { 0 } else { 2 }, 1),
        0x02 | 0x19 => (
            7,
            if src_tt == 8 { 2 } else { 0 },
            if src_tt == 8 { 1 } else { 0 },
        ),
        0x04 | 0x05 | 0x06 | 0x0b | 0x16 => (7, 0, 1),
        0x13 => (0x10, -1, 1),
        0x17 => (7, 2, 1),
        _ => (-1, -1, -1),
    };

    let mut entry = [0u8; ROUTE_ENTRY_STRIDE];
    init_route_entry(entry.as_mut_ptr());
    write_route_endpoint(entry.as_mut_ptr(), src_tt, src_tr, group, sub, flag);
    write_route_endpoint(
        unsafe { entry.as_mut_ptr().add(0x24) },
        dst_tt,
        dst_tr,
        0,
        -1,
        route_dst_extra(dst_tt),
    );
    entry[0x4c] = if assigned { 1 } else { 0 };

    let mut r = [0u8; ROUTE_SIZE + 16];
    unsafe {
        let p = r.as_mut_ptr();
        std::ptr::write_unaligned(p.add(0x00) as *mut u32, ROUTE_SIZE as u32);
        std::ptr::write_unaligned(p.add(0x04) as *mut u64, 1); // struct type 1 = route
        write_route_endpoint(p.add(0x2a), -1, -1, -1, -1, -1);
        write_route_endpoint(p.add(0x4e), -1, -1, 0, -1, 0);
        std::ptr::write_unaligned(p.add(0x77) as *mut i64, -1);
        std::ptr::write_unaligned(p.add(0x8b) as *mut u32, 1);
        std::ptr::write_unaligned(p.add(0x90) as *mut i32, -1);
        std::ptr::write_unaligned(p.add(0x94) as *mut *mut u8, entry.as_mut_ptr());
        std::ptr::write_unaligned(p.add(0x9c) as *mut i32, 1);
        std::ptr::write_unaligned(p.add(0xa0) as *mut u32, 1);
        std::ptr::write_unaligned(p.add(0xa4) as *mut i64, -1);
        std::ptr::write_unaligned(p.add(0xac) as *mut i32, -1);
    }
    call_host_ptr(core, api_set_asgn, r.as_mut_ptr())
}

// ---------------------------------------------------------------------------
// Pure WMSD v6 Full Patch System (api[5] Inventory/Channels & api[2]/api[3] Assignments)
// ---------------------------------------------------------------------------

#[inline]
fn read_i32_le(buf: &[u8], off: usize) -> i32 {
    i32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

#[inline]
fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

#[inline]
fn write_i32_le(buf: &mut [u8], off: usize, v: i32) {
    buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_u32_le(buf: &mut [u8], off: usize, v: u32) {
    buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_u64_le(buf: &mut [u8], off: usize, v: u64) {
    buf[off..off + 8].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_i64_le(buf: &mut [u8], off: usize, v: i64) {
    buf[off..off + 8].copy_from_slice(&v.to_le_bytes());
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AssignedInventoryDevice {
    pub gender: PatchDeviceGender,
    pub assign_idx: i32,
    pub mac: String,
    pub name: String,
    pub model: String,
    pub host_name: String,
    pub online: bool,
    pub num_inputs: i32,
    pub num_outputs: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct DeviceChannelsInfo {
    pub in_track_type: i32,
    pub in_abs_assign_idx: i32,
    pub out_track_type: i32,
    pub out_abs_assign_idx: i32,
    pub num_inputs: i32,
    pub num_outputs: i32,
    pub in_channels: Vec<PatchChannelInfo>,
    pub out_channels: Vec<PatchChannelInfo>,
}

/// Initialize the `0x71A54`-byte `WSMixerParamSoundGridInventory` (`0x2329 = 9001`) header.
pub(super) fn init_inventory_param_buf(buf: &mut [u8]) {
    debug_assert!(buf.len() >= SG_INVENTORY_SIZE);
    buf[..SG_INVENTORY_SIZE].fill(0);
    write_u32_le(buf, 0, 0);
    write_u64_le(buf, 4, 2); // struct type 2 = WSMixerParam
    write_u32_le(buf, 40, SG_INVENTORY_PARAM_ID);
    write_i32_le(buf, 44, -1);
    write_u32_le(buf, 48, 0);
    buf[52] = 1;
    buf[SG_INVENTORY_TRAILER_OFF] = 1;
}

fn parse_sg_device_record(rec: &[u8], expected_gender: PatchDeviceGender) -> Option<AssignedInventoryDevice> {
    if rec.len() < SG_DEVICE_STRIDE {
        return None;
    }
    let assign_idx = read_i32_le(rec, 4);
    // WSSGDevice layout (2424 bytes):
    // +20..85 (65B): user-visible friendly display name (e.g. "SG4000-2", "DAW-1", "DN32-WSG-1")
    // +110..135 (25B): model
    // +135..153 (18B): MAC
    // +153..281 (128B): unique device id ("<mac>#<gender>")
    let display_name = read_cstr_bounded_slice(&rec[20..85]);
    let model = read_cstr_bounded_slice(&rec[110..135]);
    let mac = read_cstr_bounded_slice(&rec[135..153]);
    let uid_name = read_cstr_bounded_slice(&rec[153..281]);
    let online = rec[537] != 0;
    let host_name = read_cstr_bounded_slice(&rec[705..769]);
    let name = if !display_name.is_empty() {
        display_name
    } else if !host_name.is_empty() {
        host_name.clone()
    } else if !model.is_empty() {
        model.clone()
    } else {
        uid_name
    };
    let num_inputs = read_i32_le(rec, 1832).clamp(0, 128);
    let num_outputs = read_i32_le(rec, 1836).clamp(0, 128);
    if mac.is_empty() && name.is_empty() && model.is_empty() {
        return None;
    }
    Some(AssignedInventoryDevice {
        gender: expected_gender,
        assign_idx,
        mac,
        name,
        model,
        host_name,
        online,
        num_inputs,
        num_outputs,
    })
}

/// Parse IOBoxes (`gender=0`, `+53/+57`, max 64) and SG Drivers/DAWs (`gender=1`, `+155193/+155197`, max 32)
/// from a `0x71A54`-byte `WSMixerParamSoundGridInventory` response buffer.
pub(super) fn parse_assigned_inventory(buf: &[u8]) -> Vec<AssignedInventoryDevice> {
    if buf.len() < SG_INVENTORY_SIZE {
        return Vec::new();
    }
    let mut out = Vec::new();

    let io_count = (read_u32_le(buf, SG_INVENTORY_IO_COUNT_OFF) as usize).min(SG_INVENTORY_IO_MAX);
    for i in 0..io_count {
        let start = SG_INVENTORY_IO_DATA_OFF + i * SG_DEVICE_STRIDE;
        if start + SG_DEVICE_STRIDE > buf.len() {
            break;
        }
        if let Some(dev) =
            parse_sg_device_record(&buf[start..start + SG_DEVICE_STRIDE], PatchDeviceGender::Io)
        {
            out.push(dev);
        }
    }

    let drv_count =
        (read_u32_le(buf, SG_INVENTORY_DRV_COUNT_OFF) as usize).min(SG_INVENTORY_DRV_MAX);
    for i in 0..drv_count {
        let start = SG_INVENTORY_DRV_DATA_OFF + i * SG_DEVICE_STRIDE;
        if start + SG_DEVICE_STRIDE > buf.len() {
            break;
        }
        if let Some(dev) = parse_sg_device_record(
            &buf[start..start + SG_DEVICE_STRIDE],
            PatchDeviceGender::Driver,
        ) {
            out.push(dev);
        }
    }

    out
}

/// Call `api[5]` (`GetMixerParam`, `param_id = 0x2329 = 9001`) to read assigned SoundGrid IOBoxes & Drivers.
pub(super) fn read_assigned_inventory(
    core: usize,
    api_get_param: usize,
) -> Option<Vec<AssignedInventoryDevice>> {
    if core == 0 || api_get_param == 0 {
        return None;
    }
    let mut buf = vec![0u8; SG_INVENTORY_SIZE].into_boxed_slice();
    init_inventory_param_buf(&mut buf);
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc != 0 {
        return None;
    }
    Some(parse_assigned_inventory(&buf))
}

/// Initialize a pinned `0x1BE6D`-byte `WSMixerParamDeviceChannelsInfo` (`0x232B = 9003`) buffer.
///
/// The buffer's address MUST remain fixed after this call because `+53` and `+69` store raw pointers
/// into `&buf[77..]` (`WCFixedString`).
pub(super) fn init_device_channels_param_buf(buf: &mut [u8], gender: i32, mac: &str) {
    debug_assert!(buf.len() >= DEV_CH_INFO_SIZE);
    buf[..DEV_CH_INFO_SIZE].fill(0);
    write_u32_le(buf, 0, 0);
    write_u64_le(buf, 4, 2); // struct type 2 = WSMixerParam
    write_u32_le(buf, 40, DEV_CH_INFO_PARAM_ID);
    write_i32_le(buf, 44, gender);
    write_u32_le(buf, 48, 0);
    buf[52] = 1;

    let mac_bytes = mac.as_bytes();
    let mac_len = mac_bytes.len().min(1023);
    buf[77..77 + mac_len].copy_from_slice(&mac_bytes[..mac_len]);
    buf[77 + mac_len] = 0;

    let base_addr = buf.as_ptr() as u64;
    write_u64_le(buf, 53, base_addr + 77);
    write_u64_le(buf, 61, 1023);
    write_u64_le(buf, 69, base_addr + 77 + mac_len as u64);

    write_i32_le(buf, 1101, -1);
    write_i32_le(buf, 1105, -1);
    write_i32_le(buf, 1109, -1);
    write_i32_le(buf, 1113, -1);
    write_i32_le(buf, 1117, 0);
    write_i32_le(buf, 1121, 0);
    write_i32_le(buf, 1125, 0);
    write_i32_le(buf, 1129, 0);
}

fn abbreviate_connector(connector: &str, domain: &str) -> String {
    let c = connector.trim();
    if c.eq_ignore_ascii_case("Mic/Line") {
        return "ML".into();
    }
    if c.eq_ignore_ascii_case("Line") {
        return "LN".into();
    }
    if c.eq_ignore_ascii_case("Phones") {
        return "PH".into();
    }
    if !c.is_empty() {
        return c.to_string();
    }
    let d = domain.trim();
    if d.eq_ignore_ascii_case("Analog") {
        return "AN".into();
    }
    if d.eq_ignore_ascii_case("Digital") {
        return "DG".into();
    }
    String::new()
}

fn parse_device_channel_records(
    buf: &[u8],
    base_off: usize,
    count: i32,
    fallback_prefix: &str,
) -> Vec<PatchChannelInfo> {
    let n = count.clamp(0, DEV_CH_MAX_CHANNELS as i32) as usize;
    let mut channels = Vec::with_capacity(n);
    for i in 0..n {
        let start = base_off + i * DEV_CH_REC_STRIDE;
        if start + DEV_CH_REC_STRIDE > buf.len() {
            break;
        }
        let rec = &buf[start..start + DEV_CH_REC_STRIDE];
        let ch_id = read_i32_le(rec, 0);
        if ch_id < 0 || ch_id > u16::MAX as i32 {
            continue;
        }
        let index = ch_id as u16;
        // WSDeviceChannelInfo layout (221 bytes):
        // +117 (25B): domain ("Analog" / "Digital")
        // +142 (25B): connector ("Mic/Line" / "Line" / "ASIO" / "AES" / "Phones")
        // +167 (49B): label ("1", "2", ..., "32")
        let domain = read_cstr_bounded_slice(&rec[117..142]);
        let connector = read_cstr_bounded_slice(&rec[142..167]);
        let raw_label = read_cstr_bounded_slice(&rec[167..216]);
        let label = if !raw_label.is_empty() {
            raw_label
        } else {
            (index + 1).to_string()
        };
        let abbr = abbreviate_connector(&connector, &domain);
        let short_name = if !abbr.is_empty() {
            format!("{abbr} {label}")
        } else {
            format!("{fallback_prefix} {label}")
        };
        let friendly_name = if !connector.is_empty() {
            format!("{connector} {label}")
        } else if !domain.is_empty() {
            format!("{domain} {label}")
        } else {
            short_name.clone()
        };
        channels.push(PatchChannelInfo {
            index,
            short_name,
            friendly_name,
            domain,
            connector,
            label,
        });
    }
    channels
}

/// Parse a `0x1BE6D`-byte `WSMixerParamDeviceChannelsInfo` response buffer.
pub(super) fn parse_device_channels_info(buf: &[u8]) -> Option<DeviceChannelsInfo> {
    if buf.len() < DEV_CH_INFO_SIZE {
        return None;
    }
    let in_track_type = read_i32_le(buf, 1101);
    let in_abs_assign_idx = read_i32_le(buf, 1105);
    let out_track_type = read_i32_le(buf, 1109);
    let out_abs_assign_idx = read_i32_le(buf, 1113);
    let num_inputs = read_i32_le(buf, 1117).clamp(0, DEV_CH_MAX_CHANNELS as i32);
    let num_outputs = read_i32_le(buf, 1121).clamp(0, DEV_CH_MAX_CHANNELS as i32);

    let in_channels = parse_device_channel_records(buf, DEV_CH_IN_OFFSET, num_inputs, "In");
    let out_channels = parse_device_channel_records(buf, DEV_CH_OUT_OFFSET, num_outputs, "Out");

    Some(DeviceChannelsInfo {
        in_track_type,
        in_abs_assign_idx,
        out_track_type,
        out_abs_assign_idx,
        num_inputs,
        num_outputs,
        in_channels,
        out_channels,
    })
}

/// Call `api[5]` (`GetMixerParam`, `param_id = 0x232B = 9003`) to read a device's exact
/// `in_abs_assign_idx`, `out_abs_assign_idx`, and per-channel names.
pub(super) fn read_device_channels_info(
    core: usize,
    api_get_param: usize,
    gender: i32,
    mac: &str,
) -> Option<DeviceChannelsInfo> {
    if core == 0 || api_get_param == 0 || mac.is_empty() {
        return None;
    }
    let mut buf = vec![0u8; DEV_CH_INFO_SIZE].into_boxed_slice();
    init_device_channels_param_buf(&mut buf, gender, mac);
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc != 0 {
        return None;
    }
    parse_device_channels_info(&buf)
}

/// Read all assigned SoundGrid IOBoxes and SG Drivers/DAWs with their full channel lists.
pub(super) fn read_patch_devices(core: usize, api_get_param: usize) -> Option<Vec<PatchDeviceInfo>> {
    let inventory = read_assigned_inventory(core, api_get_param)?;
    let mut devices = Vec::with_capacity(inventory.len());

    for inv in inventory {
        let gender_i32 = match inv.gender {
            PatchDeviceGender::Io => 0,
            PatchDeviceGender::Driver => 1,
        };
        let ch_info = if !inv.mac.is_empty() {
            read_device_channels_info(core, api_get_param, gender_i32, &inv.mac)
        } else {
            None
        };
        let assign_idx = if let Some(ref ch) = ch_info {
            if ch.in_abs_assign_idx >= 0 {
                ch.in_abs_assign_idx
            } else if ch.out_abs_assign_idx >= 0 {
                ch.out_abs_assign_idx
            } else {
                inv.assign_idx
            }
        } else {
            inv.assign_idx
        };
        if assign_idx < 0 {
            continue;
        }
        let name = if !inv.name.is_empty() {
            inv.name
        } else if !inv.host_name.is_empty() {
            inv.host_name
        } else if !inv.model.is_empty() {
            inv.model.clone()
        } else {
            inv.mac.clone()
        };
        let (in_channels, out_channels) = if let Some(ch) = ch_info {
            (ch.in_channels, ch.out_channels)
        } else {
            let synth = |count: i32, prefix: &str| -> Vec<PatchChannelInfo> {
                (0..count.clamp(0, 128) as u16)
                    .map(|index| {
                        let num = (index + 1).to_string();
                        PatchChannelInfo {
                            index,
                            short_name: format!("{prefix} {num}"),
                            friendly_name: format!("{prefix} {num}"),
                            domain: String::new(),
                            connector: prefix.to_string(),
                            label: num,
                        }
                    })
                    .collect()
            };
            (
                synth(inv.num_inputs, "In"),
                synth(inv.num_outputs, "Out"),
            )
        };
        devices.push(PatchDeviceInfo {
            gender: inv.gender,
            assign_idx,
            mac: inv.mac,
            name,
            model: inv.model,
            online: inv.online,
            in_channels,
            out_channels,
        });
    }

    devices.sort_by(|a, b| {
        (a.assign_idx, a.gender, a.mac.as_str()).cmp(&(b.assign_idx, b.gender, b.mac.as_str()))
    });
    Some(devices)
}

const WILDCARD_ENDPOINT: PatchEndpoint = PatchEndpoint {
    track_type: -1,
    track_idx: -1,
    group: -1,
    sec_type: -1,
    sec_idx: -1,
    cid: -1,
    extra: -1,
};

/// Encode one 36-byte `WSMixerEndpoint` into `buf[0..36]`.
pub(super) fn encode_patch_endpoint(ep: &PatchEndpoint, buf: &mut [u8]) {
    debug_assert!(buf.len() >= PATCH_ENDPOINT_SIZE as usize);
    write_u32_le(buf, 0x00, PATCH_ENDPOINT_SIZE);
    write_u32_le(buf, 0x04, 2);
    write_i32_le(buf, 0x08, ep.track_type);
    write_i32_le(buf, 0x0c, ep.track_idx);
    write_i32_le(buf, 0x10, ep.group);
    write_i32_le(buf, 0x14, ep.sec_type);
    write_i32_le(buf, 0x18, ep.sec_idx);
    write_i32_le(buf, 0x1c, ep.cid);
    write_i32_le(buf, 0x20, ep.extra);
}

/// Decode one 36-byte `WSMixerEndpoint` from `buf[0..36]`.
pub(super) fn decode_patch_endpoint(buf: &[u8]) -> PatchEndpoint {
    debug_assert!(buf.len() >= PATCH_ENDPOINT_SIZE as usize);
    PatchEndpoint {
        track_type: read_i32_le(buf, 0x08),
        track_idx: read_i32_le(buf, 0x0c),
        group: read_i32_le(buf, 0x10),
        sec_type: read_i32_le(buf, 0x14),
        sec_idx: read_i32_le(buf, 0x18),
        cid: read_i32_le(buf, 0x1c),
        extra: read_i32_le(buf, 0x20),
    }
}

/// Encode one 97-byte `WSMixerAssignment` into `buf[0..0x61]`.
pub(super) fn encode_patch_assignment(asgn: &PatchAssignment, buf: &mut [u8]) {
    debug_assert!(buf.len() >= ROUTE_ENTRY_STRIDE);
    buf[..ROUTE_ENTRY_STRIDE].fill(0);
    encode_patch_endpoint(&asgn.src, &mut buf[0x00..0x24]);
    encode_patch_endpoint(&asgn.dst, &mut buf[0x24..0x48]);
    write_u32_le(buf, 0x48, asgn.flags);
    buf[0x4c] = 1; // active_entry
    write_i64_le(buf, 0x4d, -1);
}

/// Decode one 97-byte `WSMixerAssignment` from `buf[0..0x61]`.
pub(super) fn decode_patch_assignment(buf: &[u8]) -> PatchAssignment {
    debug_assert!(buf.len() >= ROUTE_ENTRY_STRIDE);
    PatchAssignment {
        src: decode_patch_endpoint(&buf[0x00..0x24]),
        dst: decode_patch_endpoint(&buf[0x24..0x48]),
        flags: read_u32_le(buf, 0x48),
    }
}

/// Initialize a `0xB0`-byte `WSMixerAssignmentsBatch` with wildcard filter (`-1` across all fields).
pub(super) fn init_patch_batch_buf(
    buf: &mut [u8],
    m_b_assign: bool,
    entries_ptr: *mut u8,
    count: u32,
    cap: u32,
) {
    debug_assert!(buf.len() >= ROUTE_SIZE);
    buf[..ROUTE_SIZE].fill(0);
    write_u32_le(buf, 0x00, ROUTE_SIZE as u32);
    write_u64_le(buf, 0x04, 1); // struct type = assignment batch
    buf[0x20] = u8::from(m_b_assign);
    write_i32_le(buf, 0x22, 0); // asgnType = 0 (NoOrdr)
    write_i32_le(buf, 0x26, 0); // valType = 0 (Absolute)
    encode_patch_endpoint(&WILDCARD_ENDPOINT, &mut buf[0x2a..0x4e]);
    encode_patch_endpoint(&WILDCARD_ENDPOINT, &mut buf[0x4e..0x72]);
    write_u32_le(buf, 0x72, 0); // filter flags
    buf[0x76] = 0; // filter active_entry
    write_i64_le(buf, 0x77, -1);
    write_i32_le(buf, 0x8b, 1); // 1 = active assignments (not allowed matrix)
    write_i32_le(buf, 0x90, -1);
    write_u64_le(buf, 0x94, entries_ptr as usize as u64);
    write_u32_le(buf, 0x9c, count);
    write_u32_le(buf, 0xa0, cap);
    write_i64_le(buf, 0xa4, -1);
    write_i32_le(buf, 0xac, -1);
}

fn init_wildcard_assignment_slot(slot: &mut [u8]) {
    slot[..ROUTE_ENTRY_STRIDE].fill(0);
    encode_patch_endpoint(&WILDCARD_ENDPOINT, &mut slot[0x00..0x24]);
    encode_patch_endpoint(&WILDCARD_ENDPOINT, &mut slot[0x24..0x48]);
    slot[0x4c] = 0;
    write_i64_le(slot, 0x4d, -1);
}

/// Wildcard query all active LV1 Patch assignments (`api[3]` with `batch+0x8b = 1` and all `-1` filter).
///
/// Two-step allocation: first call with `cap = 0` reads exact count at `+0x9c`, then allocates
/// `(count + 64).min(16384)` 97-byte entries to retrieve every active connection across all 6 views.
pub(super) fn read_all_patch_assignments(
    core: usize,
    api_get_asgn: usize,
) -> Option<Vec<PatchAssignment>> {
    if core == 0 || api_get_asgn == 0 {
        return None;
    }

    // Step 1: cap = 0 probe to obtain exact count at +0x9c.
    let mut probe_batch = [0u8; ROUTE_SIZE];
    init_patch_batch_buf(&mut probe_batch, false, std::ptr::null_mut(), 0, 0);
    let rc_probe = call_host_ptr(core, api_get_asgn, probe_batch.as_mut_ptr());
    let probe_ptr =
        unsafe { std::ptr::read_unaligned(probe_batch.as_ptr().add(0x94) as *const *mut u8) };
    if !probe_ptr.is_null() {
        ucrt_free(probe_ptr as *mut c_void);
    }
    if rc_probe != 0 {
        return None;
    }
    let exact_count = read_i32_le(&probe_batch, 0x9c);
    if exact_count <= 0 {
        return Some(Vec::new());
    }

    // Step 2: allocate (count + 64) capped safely at 16384 and read all active entries.
    let cap = (exact_count as usize)
        .saturating_add(64)
        .min(PATCH_MAX_ASSIGNMENTS);
    let mut entries_buf = vec![0u8; cap * ROUTE_ENTRY_STRIDE];
    for chunk in entries_buf.chunks_exact_mut(ROUTE_ENTRY_STRIDE) {
        init_wildcard_assignment_slot(chunk);
    }
    let orig_ptr = entries_buf.as_mut_ptr();

    let mut batch = [0u8; ROUTE_SIZE];
    init_patch_batch_buf(&mut batch, false, orig_ptr, 0, cap as u32);
    let rc = call_host_ptr(core, api_get_asgn, batch.as_mut_ptr());
    let arr_ptr = unsafe { std::ptr::read_unaligned(batch.as_ptr().add(0x94) as *const *mut u8) };
    let out_count = read_i32_le(&batch, 0x9c);

    let mut result = if rc == 0 { Some(Vec::new()) } else { None };
    if let Some(ref mut list) = result {
        if !arr_ptr.is_null() && out_count > 0 {
            let n = (out_count as usize).min(PATCH_MAX_ASSIGNMENTS);
            let total_bytes = n * ROUTE_ENTRY_STRIDE;
            if win_safe::is_readable(arr_ptr, total_bytes) {
                let raw = unsafe { std::slice::from_raw_parts(arr_ptr, total_bytes) };
                list.reserve(n);
                for chunk in raw.chunks_exact(ROUTE_ENTRY_STRIDE) {
                    let asgn = decode_patch_assignment(chunk);
                    if asgn.src.track_type >= 0 && asgn.dst.track_type >= 0 {
                        list.push(asgn);
                    }
                }
                list.sort();
                list.dedup();
            }
        }
    }

    if !arr_ptr.is_null() && arr_ptr != orig_ptr {
        ucrt_free(arr_ptr as *mut c_void);
    }
    result
}

/// Batch assign (`assign = true`) or unassign (`assign = false`) 97-byte `WSMixerAssignment` entries
/// via `api[2]` (`SetMixerAssignmentsWrapper`) with `asgnType = 0 (NoOrdr)`, `valType = 0 (Absolute)`,
/// `batch+0x8b = 1`.
pub(super) fn call_patch_assignments_batch(
    core: usize,
    api_set_asgn: usize,
    assign: bool,
    entries: &[PatchAssignment],
) -> isize {
    if entries.is_empty() {
        return 0;
    }
    if core == 0 || api_set_asgn == 0 {
        return -1;
    }
    let count = entries.len().min(PATCH_MAX_ASSIGNMENTS);
    let mut entries_buf = vec![0u8; count * ROUTE_ENTRY_STRIDE];
    for (entry, slot) in entries[..count]
        .iter()
        .zip(entries_buf.chunks_exact_mut(ROUTE_ENTRY_STRIDE))
    {
        encode_patch_assignment(entry, slot);
    }
    let orig_ptr = entries_buf.as_mut_ptr();

    let mut batch = [0u8; ROUTE_SIZE];
    init_patch_batch_buf(&mut batch, assign, orig_ptr, count as u32, count as u32);
    let rc = call_host_ptr(core, api_set_asgn, batch.as_mut_ptr());
    let arr_ptr = unsafe { std::ptr::read_unaligned(batch.as_ptr().add(0x94) as *const *mut u8) };
    if !arr_ptr.is_null() && arr_ptr != orig_ptr {
        ucrt_free(arr_ptr as *mut c_void);
    }
    rc
}

// ---------------------------------------------------------------------------
// Pure WMSD v6 InterMapper Custom Layers (0x3a AskForCstmLayersData)
// ---------------------------------------------------------------------------

pub(super) fn parse_ws_layers_block(data: *const u8, size: usize, max_layers: usize) -> Vec<CustomLayerDef> {
    let mut layers = Vec::with_capacity(max_layers);
    for l in 0..max_layers {
        let off = 0x9d + l * LAYOUT_REC_BYTES;
        if off + LAYOUT_REC_BYTES > size {
            break;
        }
        let rec = unsafe { data.add(off) };
        let raw_name = read_cstr_clean(rec, 128);
        let name = if raw_name.is_empty() {
            format!("Page-{}", l + 1)
        } else {
            raw_name
        };
        let mut slots: Vec<Option<TrackId>> = Vec::with_capacity(16);
        for i in 0..16usize {
            let tt = unsafe { *(rec.add(0x80 + i * 8) as *const i32) };
            let tr = unsafe { *(rec.add(0x84 + i * 8) as *const i32) };
            if (0..=31).contains(&tt)
                && (0..=255).contains(&tr)
                && STRIP_TRACK_TYPES.contains(&(tt as u8))
            {
                slots.push(Some(TrackId {
                    track_type: tt as u8,
                    index: tr as u16,
                }));
            } else {
                slots.push(None);
            }
        }
        layers.push(CustomLayerDef { name, slots });
    }
    layers
}

pub(super) fn send_ask_custom_layers(
    core: usize,
    api_send_msg: usize,
    view: i32,
    log: fn(&str),
) -> Result<isize, String> {
    #[cfg(windows)]
    {
        let fns = win_interop::resolve_memobj(log)
            .ok_or_else(|| "WCStMemObj exports not found in loaded Waves DLLs".to_string())?;
        let mut im = [0u8; 0x9d];
        unsafe {
            let p = im.as_mut_ptr();
            *(p.add(0x00) as *mut u32) = 0x9d;
            *(p.add(0x04) as *mut i32) = 0x3a; // AskForCstmLayersData
            *(p.add(0x08) as *mut i32) = 0x18; // MyRemote surface sender ID
            *(p.add(0x0c) as *mut i32) = view; // 0 = Mixer 1, 1 = Mixer 2
            *p.add(0x9c) = 1; // AskForSurfaceNotification flag (WCMixerConnector +0x9c)
        }
        let mut env = [0u8; 0x461 + 64];
        let rc = unsafe {
            let p = env.as_mut_ptr();
            *(p.add(0x00) as *mut u32) = 0x461;
            *(p.add(0x04) as *mut u32) = 3; // struct type 3 = mixer message
            *(p.add(0x20) as *mut u32) = 0xfbf; // InterMapper envelope
            *(p.add(0x34) as *mut u32) = 1;
            *(p.add(0x38) as *mut u16) = 0x100;
            *(p.add(0x3a) as *mut i32) = -1;
            *(p.add(0x3e) as *mut u16) = 0x100;
            *(p.add(0x40) as *mut i32) = -1;
            let mo = p.add(0x449) as *mut c_void;
            (fns.ctor)(mo);
            let _ = (fns.assign)(mo, im.as_ptr(), im.len());
            let r = call_host_ptr(core, api_send_msg, p);
            (fns.dtor)(mo);
            r
        };
        Ok(rc)
    }
    #[cfg(not(windows))]
    {
        let _ = (core, api_send_msg, view, log);
        Err("unsupported platform".into())
    }
}
