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
    InternalRoute, MatrixInputState, MixerSettingsState, PatchAssignment, PatchChannelInfo,
    PatchDeviceGender, PatchDeviceInfo, PatchEndpoint, SceneInfo, SendState, ServerHealthInfo,
    SessionInfoState, ShowFiltersState, SnapshotFilterEntry, StripState, SystemHealthState,
    TrackId, UserKeyInfo, WmsdAddr, WmsdPropsEntry, WmsdValueEntry,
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
    write_u32_le(&mut buf, 0x00, CTL_SIZE as u32);
    write_u32_le(&mut buf, 0x24, 0x20);
    write_i32_le(&mut buf, 0x2c, id.track_type as i32);
    write_i32_le(&mut buf, 0x30, id.index as i32);
    write_i32_le(&mut buf, 0x34, group);
    write_i32_le(&mut buf, 0x38, sec_type);
    write_i32_le(&mut buf, 0x3c, sec_idx);
    write_i32_le(&mut buf, 0x40, cid);
    write_i32_le(&mut buf, 0x44, mode);
    write_f64_le(&mut buf, 0x48, value);
    buf
}

fn call_host(core: usize, fn_addr: usize, ctl_buf: &mut [u8; CTL_BUF_LEN]) -> isize {
    call_host_ptr(core, fn_addr, ctl_buf.as_mut_ptr())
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
    let v = f64::from_le_bytes(buf[0x48..0x50].try_into().unwrap());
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
    write_u32_le(&mut buf, 0x00, CTL_QUERY_SIZE as u32);
    write_i32_le(&mut buf, 0x04, -1);
    write_u32_le(&mut buf, 0x20, 2);
    write_u32_le(&mut buf, 0x24, 0x20);
    write_i32_le(&mut buf, 0x2c, id.track_type as i32);
    write_i32_le(&mut buf, 0x30, id.index as i32);
    write_i32_le(&mut buf, 0x34, 0); // input group
    write_i32_le(&mut buf, 0x38, -1);
    write_i32_le(&mut buf, 0x3c, -1);
    write_i32_le(&mut buf, 0x40, 8); // digital trim chain position
    write_i32_le(&mut buf, 0x1d0, -1);
    write_i32_le(&mut buf, 0x1d4, -1);
    write_i32_le(&mut buf, 0x1d8, 1);
    let rc = call_host(core, api_get, &mut buf);
    let v = f64::from_le_bytes(buf[0x48..0x50].try_into().unwrap());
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
    let v = f64::from_le_bytes(buf[0x48..0x50].try_into().unwrap());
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

pub(super) fn read_input_bank(core: usize, api_get: usize, id: TrackId) -> Option<u8> {
    call_ctl_get_ex(core, api_get, id, 0, -1, -1, 5, 3)
        .or_else(|_| call_ctl_get_ex(core, api_get, id, 0, -1, -1, 5, 0))
        .ok()
        .and_then(|v| match v {
            0.0 => Some(0),
            1.0 => Some(1),
            _ => None,
        })
}

pub(super) fn read_input_section(
    core: usize,
    api_get: usize,
    id: TrackId,
    channels: u8,
) -> Option<InputSectionState> {
    if id.track_type == 12 {
        // Link/DCA strips have no audio input stage.
        return None;
    }
    let mut section = InputSectionState::default();
    if matches!(id.track_type, 0 | 8) {
        let bank = read_input_bank(core, api_get, id);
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
    }

    // Polarity invert (group 0, cid 7) exists across input, talkback, cue, and bus strips.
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

    // Digital trim (group 0, cid 8) exists across input, talkback, cue, and bus strips.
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
    write_u32_le(&mut buf, 0x00, CTL_SIZE as u32);
    write_u64_le(&mut buf, 0x0c, METER_KEY);
    write_u32_le(&mut buf, 0x20, 1); // meter registration kind
    write_u32_le(&mut buf, 0x24, 0x20);
    write_i32_le(&mut buf, 0x2c, id.track_type as i32);
    write_i32_le(&mut buf, 0x30, id.index as i32);
    write_i32_le(&mut buf, 0x34, -1);
    write_i32_le(&mut buf, 0x38, -1);
    write_i32_le(&mut buf, 0x3c, -1);
    write_i32_le(&mut buf, 0x40, -1);
    write_i32_le(&mut buf, 0x44, 1);
    write_u64_le(&mut buf, 0x48, mask);
    call_host(core, api_set, &mut buf)
}

pub(super) fn find_meter_entry(tbl: *const u8, tt: u32, track: u32) -> Option<*const u8> {
    if tt >= 64 {
        return None;
    }
    let first = unsafe {
        std::ptr::read_unaligned(tbl.add(METER_TABLE_INDEX_OFFSET + (tt as usize) * 4) as *const u32)
    };
    if first > 0x1ff {
        return None;
    }
    let guess = first.saturating_add(track);
    if guess <= 0x1ff {
        let e = unsafe { tbl.add((guess as usize) * METER_ENTRY_STRIDE) };
        if win_safe::is_readable(e, 0x34) {
            let e_tt = unsafe { std::ptr::read_unaligned(e.add(0x2c) as *const u32) };
            let e_tr = unsafe { std::ptr::read_unaligned(e.add(0x30) as *const u32) };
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
        let e_tt = unsafe { std::ptr::read_unaligned(e.add(0x2c) as *const u32) };
        let e_tr = unsafe { std::ptr::read_unaligned(e.add(0x30) as *const u32) };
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
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, param_id);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        Some(read_i32_le(&buf, 0x2c))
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

pub(super) fn read_scene_count(core: usize, api_get_param: usize) -> Option<u16> {
    let count = read_mixer_param_i32(core, api_get_param, 2)?;
    if (0..=1000).contains(&count) {
        Some(count as u16)
    } else {
        None
    }
}

/// Map a 0-based `after_index` onto LV1's msg=1 insertion index (which inserts at `+0x40`, or appends on `-1`).
pub(super) fn resolve_new_scene_insert_index(
    after_index: Option<u16>,
    scene_count: Option<u16>,
) -> Option<u16> {
    let after = after_index?;
    let next = after.saturating_add(1);
    match scene_count {
        Some(count) if next >= count => None,
        _ => Some(next),
    }
}

pub(super) fn is_scene_locked(core: usize, api_get_param: usize) -> Result<bool, String> {
    read_mixer_param_i32(core, api_get_param, 0x7e8)
        .map(|v| v != 0)
        .ok_or_else(|| "Unable to verify LV1 scene lock".into())
}

// ---------------------------------------------------------------------------
// Cue Settings WSMixerParam (4014 Operation Mode, 4018 Alternate Source/Track)
// ---------------------------------------------------------------------------

const CUE_OPERATION_MODE_PARAM_ID: u32 = 4014;
const CUE_ALTERNATE_PARAM_ID: u32 = 4018;

fn build_mixer_param_buf(param_id: u32, value: i32) -> [u8; 0x80] {
    let mut buf = [0u8; 0x80];
    write_u64_le(&mut buf, 0x04, 2); // struct type 2 = WSMixerParam
    write_u32_le(&mut buf, 0x28, param_id);
    write_i32_le(&mut buf, 0x2c, value);
    buf[0x34] = 1;
    buf
}

fn build_cue_alternate_buf(tap: i32, track: Option<TrackId>) -> [u8; 0x80] {
    let mut buf = build_mixer_param_buf(CUE_ALTERNATE_PARAM_ID, tap);
    let (tt, idx) = match track {
        Some(t) => (t.track_type as i32, t.index as i32),
        None => (-1, -1),
    };
    write_i32_le(&mut buf, 0x35, tt);
    write_i32_le(&mut buf, 0x39, idx);
    buf
}

pub(super) fn decode_cue_alternate_buf(buf: &[u8]) -> (u8, Option<TrackId>) {
    let tap = read_i32_le(buf, 0x2c).clamp(0, 3) as u8;
    let tt = read_i32_le(buf, 0x35);
    let idx = read_i32_le(buf, 0x39);
    let track = if (0..=255).contains(&tt) && (0..=u16::MAX as i32).contains(&idx) {
        Some(TrackId {
            track_type: tt as u8,
            index: idx as u16,
        })
    } else {
        None
    };
    (tap, track)
}

pub(super) fn read_cue_operation_mode(core: usize, api_get_param: usize) -> Option<u8> {
    read_mixer_param_i32(core, api_get_param, CUE_OPERATION_MODE_PARAM_ID)
        .map(|v| if v != 0 { 1 } else { 0 })
}

pub(super) fn write_cue_operation_mode(core: usize, api_set_param: usize, mode: u8) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = build_mixer_param_buf(CUE_OPERATION_MODE_PARAM_ID, if mode != 0 { 1 } else { 0 });
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

pub(super) fn read_cue_alternate(core: usize, api_get_param: usize) -> Option<(u8, Option<TrackId>)> {
    if api_get_param == 0 {
        return None;
    }
    let mut buf = build_cue_alternate_buf(-1, None);
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        Some(decode_cue_alternate_buf(&buf))
    } else {
        None
    }
}

pub(super) fn write_cue_alternate(
    core: usize,
    api_set_param: usize,
    tap: u8,
    track: Option<TrackId>,
) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = build_cue_alternate_buf(tap.min(3) as i32, track);
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

// WSMixerParamControlsBatch (7033): batch control updates routed to dedicated host
// handlers such as Cue Source (group=12, cid=1). Allocated on the heap because the
// host expects the full 0x1E705D-byte fixed-capacity buffer.
const CONTROLS_BATCH_PARAM_ID: u32 = 7033;
const CONTROLS_BATCH_SIZE: usize = 0x1E705D;
const CONTROLS_BATCH_MAX_ENTRIES: usize = 0x800;
const CONTROLS_BATCH_ENTRIES_OFF: usize = 0x5d;

fn build_controls_batch_buf(
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
    entries: &[(TrackId, f64)],
) -> Vec<u8> {
    let mut buf = vec![0u8; CONTROLS_BATCH_SIZE];
    write_u64_le(&mut buf, 0x04, 2); // struct type 2 = WSMixerParam
    write_u32_le(&mut buf, 0x28, CONTROLS_BATCH_PARAM_ID);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    write_u64_le(&mut buf, 0x35, 0x20); // WSMixerControlDescriptor size
    write_i32_le(&mut buf, 0x3d, -1); // wildcard track_type
    write_i32_le(&mut buf, 0x41, -1); // wildcard track_idx
    write_i32_le(&mut buf, 0x45, group);
    write_i32_le(&mut buf, 0x49, sec_type);
    write_i32_le(&mut buf, 0x4d, sec_idx);
    write_i32_le(&mut buf, 0x51, cid);
    let count = entries.len().min(CONTROLS_BATCH_MAX_ENTRIES);
    write_u32_le(&mut buf, 0x55, count as u32);
    write_u32_le(&mut buf, 0x59, 0);
    for (idx, &(id, value)) in entries.iter().take(count).enumerate() {
        let base = CONTROLS_BATCH_ENTRIES_OFF + idx * CTL_SIZE;
        let ctl = build_ctl_buf(id, group, sec_type, sec_idx, cid, 0, value);
        buf[base..base + CTL_SIZE].copy_from_slice(&ctl[..CTL_SIZE]);
        // Trailing timestamp/sentinel field at +0x1d0 inside each 472-byte WSMixerControl.
        write_i32_le(&mut buf, base + 0x1d0, -1);
        write_i32_le(&mut buf, base + 0x1d4, -1);
    }
    buf
}

pub(super) fn write_controls_batch(
    core: usize,
    api_set_param: usize,
    group: i32,
    sec_type: i32,
    sec_idx: i32,
    cid: i32,
    entries: &[(TrackId, f64)],
) -> isize {
    if api_set_param == 0 || entries.is_empty() {
        return if entries.is_empty() { 0 } else { -1 };
    }
    let mut buf = build_controls_batch_buf(group, sec_type, sec_idx, cid, entries);
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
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
        std::ptr::write_unaligned(base.add(0x04) as *mut u64, 2); // struct type 2 = WSMixerParam
        std::ptr::write_unaligned(base.add(0x28) as *mut u32, 0); // param 0 = scene list
        std::ptr::write_unaligned(base.add(0x2c) as *mut i32, -1);
        *base.add(0x34) = 1;
        for k in 0..SCENE_MAX {
            let e = base.add(0x39 + k * SCENE_REC);
            std::ptr::write_unaligned(e.add(0x00) as *mut *mut u8, e.add(0x18));
            std::ptr::write_unaligned(e.add(0x08) as *mut u64, 0x7f);
            std::ptr::write_unaligned(e.add(0x10) as *mut *mut u8, e.add(0x18));
            std::ptr::write_unaligned(e.add(0x98) as *mut i64, -1);
            std::ptr::write_unaligned(e.add(0xa0) as *mut i64, -1);
        }
        std::ptr::write_unaligned(base.add(0x29079) as *mut i32, -1);
    }
    let rc = call_host_ptr(core, api_get_param, sl.as_mut_ptr());
    if rc != 0 {
        return Vec::new();
    }
    let count = unsafe { std::ptr::read_unaligned(sl.as_ptr().add(0x35) as *const i32) };
    if count <= 0 || count as usize > SCENE_MAX {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count as usize);
    for k in 0..(count as usize) {
        let e = unsafe { sl.as_ptr().add(0x39 + k * SCENE_REC) };
        let name_ptr = unsafe { std::ptr::read_unaligned(e as *const *const u8) };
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
            notes: String::new(),
            locked: false,
            hot: false,
        });
    }
    out
}

/// Official MyRemote pure-WMSD `SetCurSceneIndex` message (`0x1502` bytes, msg=2 via api[6]).
pub(super) fn send_recall_scene(core: usize, api_send_msg: usize, index: u16) -> isize {
    let mut buf = vec![0u8; 0x1502 + 64];
    write_u32_le(&mut buf, 0x00, 0x1502);
    write_u64_le(&mut buf, 0x04, 3); // struct type 3 = mixer message
    write_u32_le(&mut buf, 0x20, 2); // RecallScene
    write_u32_le(&mut buf, 0x34, 1);
    write_u16_le(&mut buf, 0x38, 0x100);
    write_i32_le(&mut buf, 0x3a, -1);
    write_u16_le(&mut buf, 0x3e, 0x100);
    write_i32_le(&mut buf, 0x40, index as i32);
    write_i32_le(&mut buf, 0x54b, -1);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Official MyRemote pure-WMSD `StoreSnapshot` message (`0x449` bytes, msg=0 via api[6]).
pub(super) fn send_store_snapshot(core: usize, api_send_msg: usize, scene_index: u16) -> isize {
    let mut buf = vec![0u8; 0x449 + 64];
    write_u32_le(&mut buf, 0x00, 0x449);
    write_u64_le(&mut buf, 0x04, 3); // struct type 3 = mixer message
    write_u32_le(&mut buf, 0x20, 0); // StoreSnapshot
    write_u32_le(&mut buf, 0x34, 1);
    write_u16_le(&mut buf, 0x38, 0x100);
    write_i32_le(&mut buf, 0x3a, -1);
    write_u16_le(&mut buf, 0x3e, 0x100);
    write_i32_le(&mut buf, 0x40, scene_index as i32);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

// ---------------------------------------------------------------------------
// Extended WSMixerParam & WSMixerCommand helpers (Tempo, Health, Show, Setup)
// ---------------------------------------------------------------------------

const SCENE_BATCH_CMD_SIZE: usize = 0x20BF9;
const SNAPSHOT_FILTER_SIZE: usize = 0x8C;
const ALL_SNAPSHOT_FILTERS_SIZE: usize = 0x1FCA;
const ALL_MEM_CPU_SIZE: usize = 0x241;

/// Initialize an inline Waves 24-byte FixedString header (`ptr`, `cap`, `end`) pointing to `base + off + 24`.
unsafe fn init_fixed_str(base: *mut u8, off: usize, cap: usize) {
    let inline = base.add(off + 24);
    std::ptr::write_unaligned(base.add(off) as *mut *mut u8, inline);
    std::ptr::write_unaligned(base.add(off + 8) as *mut u64, cap as u64);
    std::ptr::write_unaligned(base.add(off + 16) as *mut *mut u8, inline);
    *inline = 0;
}

/// Write a UTF-8/ASCII string into an initialized inline Waves FixedString buffer.
unsafe fn write_fixed_str(base: *mut u8, off: usize, cap: usize, text: &str) {
    init_fixed_str(base, off, cap);
    let inline = base.add(off + 24);
    let bytes = text.as_bytes();
    let n = bytes.len().min(cap);
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), inline, n);
    *inline.add(n) = 0;
    std::ptr::write_unaligned(base.add(off + 16) as *mut *mut u8, inline.add(n));
}

/// Read an initialized Waves FixedString back as a clean UTF-8 string.
unsafe fn read_fixed_str(base: *const u8, off: usize, max_len: usize) -> String {
    let ptr = std::ptr::read_unaligned(base.add(off) as *const *const u8);
    if !ptr.is_null() && win_safe::is_readable(ptr, 1) {
        read_cstr_clean(ptr, max_len)
    } else {
        read_cstr_clean(base.add(off + 24), max_len)
    }
}

fn init_mixer_msg_header(buf: &mut [u8], size: usize, msg_id: u32) {
    write_u32_le(buf, 0x00, size as u32);
    write_u64_le(buf, 0x04, 3); // struct type 3 = mixer message
    write_u32_le(buf, 0x20, msg_id);
    write_u32_le(buf, 0x34, 1);
    write_u16_le(buf, 0x38, 0x100);
    write_i32_le(buf, 0x3a, -1);
    write_u16_le(buf, 0x3e, 0x100);
}

/// Read a standard 0x35-byte scalar `WSMixerParam` (`+0x28 = param_id`, `+0x2c = i32 value`).
pub(super) fn read_i32_param(core: usize, api_get_param: usize, param_id: u32) -> Option<i32> {
    if api_get_param == 0 {
        return None;
    }
    let mut buf = [0u8; 0x35 + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, param_id);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        Some(read_i32_le(&buf, 0x2c))
    } else {
        None
    }
}

/// Write a standard 0x35-byte scalar `WSMixerParam` (`+0x28 = param_id`, `+0x2c = i32 value`).
pub(super) fn write_i32_param(
    core: usize,
    api_set_param: usize,
    param_id: u32,
    val: i32,
) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = [0u8; 0x35 + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, param_id);
    write_i32_le(&mut buf, 0x2c, val);
    buf[0x34] = 1;
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

/// Read global Tempo BPM via `WSMixerParam 4019` (`WSMixerParamDouble`, `0x3D` bytes, `f64` at `+0x35`).
pub(super) fn read_tempo_bpm(core: usize, api_get_param: usize) -> Option<f64> {
    if api_get_param == 0 {
        return None;
    }
    let mut buf = [0u8; 0x3D + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 4019);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        let bpm = f64::from_le_bytes(buf[0x35..0x3D].try_into().ok()?);
        if bpm.is_finite() && (20.0..=300.0).contains(&bpm) {
            return Some((bpm * 10.0).round() / 10.0);
        }
    }
    None
}

/// Build `WSMixerParam 4019` (`WSMixerParamDouble`, `0x3D` bytes) buffer.
pub(super) fn build_tempo_param_buf(bpm: f64) -> [u8; 0x3D + 32] {
    let mut buf = [0u8; 0x3D + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 4019);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    let clamped = (bpm.clamp(20.0, 300.0) * 10.0).round() / 10.0;
    buf[0x35..0x3D].copy_from_slice(&clamped.to_le_bytes());
    buf
}

/// Write global Tempo BPM via `WSMixerParam 4019`.
pub(super) fn write_tempo_bpm(core: usize, api_set_param: usize, bpm: f64) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = build_tempo_param_buf(bpm);
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

/// Read safe global mixer settings from LV1 (`4002/4003/4005/4015/4019/4027/7056`).
pub(super) fn read_mixer_settings(core: usize, api_get_param: usize) -> MixerSettingsState {
    let mut s = MixerSettingsState::default();
    if let Some(bpm) = read_tempo_bpm(core, api_get_param) {
        s.tempo_bpm = bpm;
    }
    if let Some(v) = read_i32_param(core, api_get_param, 4027) {
        s.sync_tempo = v != 0;
    }
    if let Some(v) = read_i32_param(core, api_get_param, 4003) {
        s.plugin_delay_comp = v != 0;
    }
    if let Some(v) = read_i32_param(core, api_get_param, 4002) {
        s.delay_group_scheme = v.clamp(0, 2) as u8;
    }
    if let Some(v) = read_i32_param(core, api_get_param, 4015) {
        s.mute_mode = v.clamp(0, 3) as u8;
    }
    if let Some(v) = read_i32_param(core, api_get_param, 4005) {
        s.auto_save_on_snapshot_edit = v != 0;
    }
    if let Some(mp) = read_mute_pos(core, api_get_param) {
        s.mute_pos = mp;
    }
    s
}

/// Read global Mute Position byte via `WSMixerParam 7056` (`0xB7` bytes).
fn read_mute_pos(core: usize, api_get_param: usize) -> Option<u8> {
    if api_get_param == 0 {
        return None;
    }
    let mut buf = [0u8; 0xB7 + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 7056);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        Some(buf[0x35].min(3))
    } else {
        None
    }
}

/// Write a named safe mixer setting to LV1.
pub(super) fn write_mixer_setting(
    core: usize,
    api_set_param: usize,
    api_get_param: usize,
    key: &str,
    value: i32,
) -> Result<isize, String> {
    match key {
        "plugin_delay_comp" => Ok(write_i32_param(
            core,
            api_set_param,
            4003,
            if value != 0 { 1 } else { 0 },
        )),
        "delay_group_scheme" => Ok(write_i32_param(core, api_set_param, 4002, value.clamp(0, 2))),
        "mute_mode" => Ok(write_i32_param(core, api_set_param, 4015, value.clamp(0, 3))),
        "auto_save_on_snapshot_edit" => Ok(write_i32_param(
            core,
            api_set_param,
            4005,
            if value != 0 { 1 } else { 0 },
        )),
        "mute_pos" => {
            let mut buf = [0u8; 0xB7 + 32];
            write_u64_le(&mut buf, 0x04, 2);
            write_u32_le(&mut buf, 0x28, 7056);
            write_i32_le(&mut buf, 0x2c, -1);
            buf[0x34] = 1;
            if api_get_param != 0 {
                let _ = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
            }
            buf[0x35] = value.clamp(0, 3) as u8;
            Ok(call_host_ptr(core, api_set_param, buf.as_mut_ptr()))
        }
        _ => Err(format!("Unknown mixer setting '{key}'")),
    }
}

/// Read SOE / Clock Master device name via `WSMixerParam 6001` (`0x452` bytes).
fn read_soe_master(core: usize, api_get_param: usize) -> String {
    if api_get_param == 0 {
        return String::new();
    }
    let mut buf = vec![0u8; 0x452 + 64];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 6001);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    unsafe {
        init_fixed_str(buf.as_mut_ptr(), 53, 1023);
    }
    write_u32_le(&mut buf, 1101, 0x0101_0101);
    buf[1105] = 1;
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc == 0 {
        unsafe { read_fixed_str(buf.as_ptr(), 53, 128) }
    } else {
        String::new()
    }
}

/// Read LV1 host lock state via `WSMixerParam 7030` (`0x44D` bytes).
fn read_host_lock_status(core: usize, api_get_param: usize) -> bool {
    if api_get_param == 0 {
        return false;
    }
    let mut buf = vec![0u8; 0x44D + 64];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 7030);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    unsafe {
        init_fixed_str(buf.as_mut_ptr(), 53, 1023);
    }
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    rc == 0 && read_i32_le(&buf, 0x2c) != 0
}

/// Read Server A..D CPU / memory telemetry via `WSMixerParam 6014` (`0x45`) and `6044` (`0x241`).
fn read_server_health(core: usize, api_get_param: usize, slot: u8) -> Option<ServerHealthInfo> {
    if api_get_param == 0 {
        return None;
    }
    let mut cpu_buf = [0u8; 0x45 + 32];
    write_u64_le(&mut cpu_buf, 0x04, 2);
    write_u32_le(&mut cpu_buf, 0x28, 6014);
    write_i32_le(&mut cpu_buf, 0x2c, -1);
    cpu_buf[0x34] = 1;
    write_i32_le(&mut cpu_buf, 53, -1);
    write_i32_le(&mut cpu_buf, 57, -1);
    write_i32_le(&mut cpu_buf, 61, -1);
    write_u32_le(&mut cpu_buf, 65, slot as u32);
    let rc_cpu = call_host_ptr(core, api_get_param, cpu_buf.as_mut_ptr());
    if rc_cpu != 0 {
        return None;
    }
    let raw_cpu = read_i32_le(&cpu_buf, 53);
    let raw_mem = read_i32_le(&cpu_buf, 61);

    let mut cores = Vec::new();
    let mut mem_from_all = raw_mem;
    let mut all_buf = vec![0u8; ALL_MEM_CPU_SIZE + 64];
    write_u64_le(&mut all_buf, 0x04, 2);
    write_u32_le(&mut all_buf, 0x28, 6044);
    write_i32_le(&mut all_buf, 0x2c, -1);
    all_buf[0x34] = 1;
    write_u32_le(&mut all_buf, 573, slot as u32);
    if call_host_ptr(core, api_get_param, all_buf.as_mut_ptr()) == 0 {
        let m = read_i32_le(&all_buf, 53);
        if (0..=100).contains(&m) {
            mem_from_all = m;
        }
        let n_cores = read_i32_le(&all_buf, 57).clamp(0, 32) as usize;
        for c in 0..n_cores {
            let v = read_i32_le(&all_buf, 61 + c * 4);
            if (0..=100).contains(&v) {
                cores.push(v as f32);
            }
        }
    }

    let online = (0..=100).contains(&raw_cpu) || !cores.is_empty();
    let letter = (b'A' + slot.min(3)) as char;
    Some(ServerHealthInfo {
        slot,
        name: format!("Server {letter}"),
        online,
        cpu_pct: if (0..=100).contains(&raw_cpu) {
            raw_cpu as f32
        } else {
            0.0
        },
        cpu_cores: cores,
        mem_used_pct: if (0..=100).contains(&mem_from_all) {
            mem_from_all as f32
        } else {
            0.0
        },
        temp_c: None,
        drop_count: 0,
    })
}

/// Read full SoundGrid system health snapshot for topbar and Setup -> System Inventory.
pub(super) fn read_system_health(core: usize, api_get_param: usize) -> SystemHealthState {
    let sample_rate_hz = read_i32_param(core, api_get_param, 6004)
        .filter(|&sr| sr > 0)
        .map(|sr| sr as u32)
        .unwrap_or(0);
    let soundgrid_status = read_i32_param(core, api_get_param, 7004).unwrap_or(0);
    let clock_master = read_soe_master(core, api_get_param);
    let host_locked = read_host_lock_status(core, api_get_param);
    // Actual offline rack devices come from patch device online flags rather than the hardware template catalog.
    let offline_devices = Vec::new();
    let mut servers = Vec::with_capacity(4);
    for slot in 0..4u8 {
        if let Some(s) = read_server_health(core, api_get_param, slot) {
            servers.push(s);
        }
    }
    SystemHealthState {
        sample_rate_hz,
        clock_master,
        soundgrid_status,
        host_locked,
        servers,
        offline_devices,
    }
}

/// Build `WSMixerParam 7012` (`IdentifyDevice`) buffer and send via `SetMixerParam`.
pub(super) fn write_identify_device(
    core: usize,
    api_set_param: usize,
    mac: &str,
    active: bool,
) -> isize {
    if api_set_param == 0 || mac.trim().is_empty() {
        return -1;
    }
    let mut buf = vec![0u8; 0x4B0 + 64];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 7012);
    write_i32_le(&mut buf, 0x2c, if active { 1 } else { 0 });
    buf[0x34] = 1;
    unsafe {
        write_fixed_str(buf.as_mut_ptr(), 53, 1023, mac.trim());
    }
    write_i32_le(&mut buf, 1157, 3); // SoundGrid I/O device kind
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

/// Read Hot Scene indices via `WSMixerParam 10` (`0x59` bytes).
pub(super) fn read_hot_scenes(core: usize, api_get_param: usize) -> Vec<u16> {
    if api_get_param == 0 {
        return Vec::new();
    }
    let mut buf = [0u8; 0x59 + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 10);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    for i in 0..8 {
        write_i32_le(&mut buf, 57 + i * 4, -1);
    }
    if call_host_ptr(core, api_get_param, buf.as_mut_ptr()) != 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for i in 0..8 {
        let idx = read_i32_le(&buf, 57 + i * 4);
        if (0..1000).contains(&idx) {
            out.push(idx as u16);
        }
    }
    out
}

/// Rename a scene via `WSMixerParam 3` (`WSMixerParamSceneName`, `0x44E` bytes).
pub(super) fn write_scene_name(
    core: usize,
    api_set_param: usize,
    index: u16,
    name: &str,
) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = vec![0u8; 0x44E + 64];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 3);
    write_i32_le(&mut buf, 0x2c, index as i32);
    buf[0x34] = 1;
    unsafe {
        write_fixed_str(buf.as_mut_ptr(), 53, 1023, name.trim());
    }
    buf[1101] = 0;
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

/// Write scene lock status via `WSMixerParam 5` (`0x35` bytes).
pub(super) fn write_scene_lock(
    core: usize,
    api_set_param: usize,
    _index: u16,
    locked: bool,
) -> isize {
    write_i32_param(core, api_set_param, 5, if locked { 1 } else { 0 })
}

/// Best-effort write scene notes via `WSMixerParam 4` (`0xE9` bytes).
pub(super) fn write_scene_notes(
    core: usize,
    api_set_param: usize,
    index: u16,
    notes: &str,
) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = vec![0u8; 0xE9 + 64];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 4);
    write_i32_le(&mut buf, 0x2c, index as i32);
    buf[0x34] = 1;
    write_i32_le(&mut buf, 77, index as i32);
    unsafe {
        write_fixed_str(buf.as_mut_ptr(), 81, 127, notes);
    }
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

/// Build `NewScene` command (`0x20BF9` bytes, msg=1 via `api[6]`).
pub(super) fn build_new_scene_cmd(after_index: Option<u16>, name: &str) -> Vec<u8> {
    let mut buf = vec![0u8; SCENE_BATCH_CMD_SIZE + 64];
    init_mixer_msg_header(&mut buf, SCENE_BATCH_CMD_SIZE, 1);
    write_i32_le(&mut buf, 0x40, after_index.map(|i| i as i32).unwrap_or(-1));
    let bytes = name.trim().as_bytes();
    let n = bytes.len().min(127);
    buf[0x48..0x48 + n].copy_from_slice(&bytes[..n]);
    buf[0x48 + n] = 0;
    buf
}

pub(super) fn send_new_scene(
    core: usize,
    api_send_msg: usize,
    after_index: Option<u16>,
    name: &str,
) -> isize {
    let mut buf = build_new_scene_cmd(after_index, name);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Build `PasteScenes` command (`0x20BF9` bytes, msg=6 via `api[6]`).
pub(super) fn build_duplicate_scene_cmd(
    source_index: u16,
    target_index: Option<u16>,
) -> Vec<u8> {
    let mut buf = vec![0u8; SCENE_BATCH_CMD_SIZE + 64];
    init_mixer_msg_header(&mut buf, SCENE_BATCH_CMD_SIZE, 6);
    write_u32_le(&mut buf, 1097, 1);
    write_u32_le(&mut buf, 1101, source_index as u32);
    write_i32_le(
        &mut buf,
        134101,
        target_index.map(|i| i as i32).unwrap_or(-1),
    );
    buf
}

pub(super) fn send_duplicate_scene(
    core: usize,
    api_send_msg: usize,
    source_index: u16,
    target_index: Option<u16>,
) -> isize {
    let mut buf = build_duplicate_scene_cmd(source_index, target_index);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Build `DeleteScenes` command (`0x20BF9` bytes, msg=7 via `api[6]`).
pub(super) fn build_delete_scene_cmd(index: u16) -> Vec<u8> {
    let mut buf = vec![0u8; SCENE_BATCH_CMD_SIZE + 64];
    init_mixer_msg_header(&mut buf, SCENE_BATCH_CMD_SIZE, 7);
    write_u32_le(&mut buf, 1097, 1);
    write_u32_le(&mut buf, 1101, index as u32);
    buf
}

pub(super) fn send_delete_scene(core: usize, api_send_msg: usize, index: u16) -> isize {
    let mut buf = build_delete_scene_cmd(index);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Send `UndoScene` command (`0x449` bytes, msg=5 via `api[6]`).
pub(super) fn send_undo_scene(core: usize, api_send_msg: usize) -> isize {
    let mut buf = vec![0u8; 0x449 + 64];
    init_mixer_msg_header(&mut buf, 0x449, 5);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Send `SaveSession` command (`0x449` bytes, msg=2001 via `api[6]`).
pub(super) fn send_save_session(core: usize, api_send_msg: usize) -> isize {
    let mut buf = vec![0u8; 0x449 + 64];
    init_mixer_msg_header(&mut buf, 0x449, 2001);
    call_host_ptr(core, api_send_msg, buf.as_mut_ptr())
}

/// Read current session name and dirty flag (`WSMixerParam 2001` & `2019`).
pub(super) fn read_session_info(core: usize, api_get_param: usize) -> SessionInfoState {
    let mut name = String::new();
    if api_get_param != 0 {
        let mut buf = vec![0u8; 0x865 + 64];
        write_u64_le(&mut buf, 0x04, 2);
        write_u32_le(&mut buf, 0x28, 2001);
        write_i32_le(&mut buf, 0x2c, -1);
        buf[0x34] = 1;
        unsafe {
            init_fixed_str(buf.as_mut_ptr(), 53, 1023);
            init_fixed_str(buf.as_mut_ptr(), 1101, 1023);
        }
        if call_host_ptr(core, api_get_param, buf.as_mut_ptr()) == 0 {
            name = unsafe { read_fixed_str(buf.as_ptr(), 53, 256) };
        }
    }
    let dirty = read_i32_param(core, api_get_param, 2019)
        .map(|v| v != 0)
        .unwrap_or(false);
    SessionInfoState {
        name,
        notes: String::new(),
        dirty,
        history: Vec::new(),
    }
}

/// Build `WSMixerParam 1003` (`WSMixerParamSnapshotSettingsFilter`, `0x8C` bytes).
pub(super) fn build_snapshot_filter_buf(
    is_track_state: bool,
    is_recall_safe: bool,
    scene_index: Option<u16>,
    track: Option<TrackId>,
    filter_id: u8,
    enabled: bool,
    use_global: bool,
) -> [u8; SNAPSHOT_FILTER_SIZE + 32] {
    let mut buf = [0u8; SNAPSHOT_FILTER_SIZE + 32];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 1003);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    buf[117] = if is_track_state { 1 } else { 0 };
    buf[118] = if is_recall_safe { 1 } else { 0 };
    write_i32_le(&mut buf, 119, scene_index.map(|i| i as i32).unwrap_or(-1));
    match track {
        Some(t) => {
            write_i32_le(&mut buf, 123, t.track_type as i32);
            write_i32_le(&mut buf, 127, t.index as i32);
        }
        None => {
            write_i32_le(&mut buf, 123, -1);
            write_i32_le(&mut buf, 127, -1);
        }
    }
    write_i32_le(&mut buf, 131, filter_id.min(63) as i32);
    buf[135] = if enabled { 1 } else { 0 };
    // Mode field at +136: 0 = Global filter set, 1 = Per-channel filter overrides.
    write_i32_le(&mut buf, 136, if use_global { 0 } else { 1 });
    buf
}

pub(super) fn write_snapshot_filter(
    core: usize,
    api_set_param: usize,
    is_recall_safe: bool,
    scene_index: Option<u16>,
    track: Option<TrackId>,
    filter_id: u8,
    enabled: bool,
) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = build_snapshot_filter_buf(
        false,
        is_recall_safe,
        scene_index,
        track,
        filter_id,
        enabled,
        track.is_none(),
    );
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

pub(super) fn write_snapshot_track_state(
    core: usize,
    api_set_param: usize,
    is_recall_safe: bool,
    scene_index: Option<u16>,
    track: TrackId,
    enabled: bool,
    use_global: bool,
) -> isize {
    if api_set_param == 0 {
        return -1;
    }
    let mut buf = build_snapshot_filter_buf(
        true,
        is_recall_safe,
        scene_index,
        Some(track),
        0,
        enabled,
        use_global,
    );
    call_host_ptr(core, api_set_param, buf.as_mut_ptr())
}

/// Query `WSMixerParam 1004` (`WSMixerParamAllSnapshotSettingsFilters`, `0x1FCA` bytes).
fn query_all_snapshot_filters(
    core: usize,
    api_get_param: usize,
    is_recall_safe: bool,
    scene_index: Option<u16>,
    tracks_for_flags: &[TrackId],
    query_track: Option<TrackId>,
) -> Option<(Vec<(TrackId, bool, bool)>, Vec<u8>)> {
    if api_get_param == 0 {
        return None;
    }
    let mut buf = vec![0u8; ALL_SNAPSHOT_FILTERS_SIZE + 64];
    write_u64_le(&mut buf, 0x04, 2);
    write_u32_le(&mut buf, 0x28, 1004);
    write_i32_le(&mut buf, 0x2c, -1);
    buf[0x34] = 1;
    let n_tracks = tracks_for_flags.len().min(256);
    for (i, t) in tracks_for_flags.iter().take(n_tracks).enumerate() {
        let off = 53 + i * 14;
        write_i32_le(&mut buf, off, t.track_type as i32);
        write_i32_le(&mut buf, off + 4, t.index as i32);
    }
    write_i32_le(&mut buf, 3637, n_tracks as i32);
    match query_track {
        Some(t) => {
            write_i32_le(&mut buf, 3641, t.track_type as i32);
            write_i32_le(&mut buf, 3645, t.index as i32);
        }
        None => {
            write_i32_le(&mut buf, 3641, -1);
            write_i32_le(&mut buf, 3645, -1);
        }
    }
    write_i32_le(&mut buf, 8129, 0);
    buf[8133] = if is_recall_safe { 1 } else { 0 };
    write_i32_le(&mut buf, 8134, scene_index.map(|i| i as i32).unwrap_or(-1));
    let rc = call_host_ptr(core, api_get_param, buf.as_mut_ptr());
    if rc != 0 {
        return None;
    }
    let mut track_flags = Vec::with_capacity(n_tracks);
    for (i, &t) in tracks_for_flags.iter().take(n_tracks).enumerate() {
        let off = 53 + i * 14;
        if buf[off + 8] != 0 {
            let enabled = buf[off + 9] != 0;
            let use_global = read_i32_le(&buf, off + 10) == 0;
            track_flags.push((t, enabled, use_global));
        }
    }
    let fcount = read_i32_le(&buf, 8129).clamp(0, 64) as usize;
    let mut checked = Vec::new();
    for i in 0..fcount {
        let off = 3649 + i * 70;
        let fid = read_i32_le(&buf, off);
        if (0..=63).contains(&fid) && buf[off + 69] != 0 {
            checked.push(fid as u8);
        }
    }
    checked.sort_unstable();
    Some((track_flags, checked))
}

/// Read Recall Safe and active Scene Scope matrices via `WSMixerParam 1004`.
pub(super) fn read_show_filters(
    core: usize,
    api_get_param: usize,
    tracks: &[TrackId],
    scope_scene: Option<u16>,
) -> ShowFiltersState {
    let mut out = ShowFiltersState {
        scope_scene_index: scope_scene,
        ..Default::default()
    };
    if let Some((flags, global)) =
        query_all_snapshot_filters(core, api_get_param, true, None, tracks, None)
    {
        out.recall_safe_global = global;
        for (tid, enabled, use_global) in flags {
            let filters = if use_global {
                Vec::new()
            } else {
                query_all_snapshot_filters(core, api_get_param, true, None, &[], Some(tid))
                    .map(|(_, f)| f)
                    .unwrap_or_default()
            };
            if enabled || !use_global || !filters.is_empty() {
                out.recall_safe_tracks.push(SnapshotFilterEntry {
                    track: tid,
                    enabled,
                    filters,
                    use_global,
                });
            }
        }
    }
    if let Some(sc_idx) = scope_scene {
        if let Some((flags, global)) =
            query_all_snapshot_filters(core, api_get_param, false, Some(sc_idx), tracks, None)
        {
            out.scope_global = global;
            for (tid, enabled, use_global) in flags {
                let filters = if use_global {
                    Vec::new()
                } else {
                    query_all_snapshot_filters(
                        core,
                        api_get_param,
                        false,
                        Some(sc_idx),
                        &[],
                        Some(tid),
                    )
                    .map(|(_, f)| f)
                    .unwrap_or_default()
                };
                if enabled || !use_global || !filters.is_empty() {
                    out.scope_tracks.push(SnapshotFilterEntry {
                        track: tid,
                        enabled,
                        filters,
                        use_global,
                    });
                }
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Pure WMSD v6 Internal Routing / Spill Membership (api[3] GetAllInternalAsgn)
// ---------------------------------------------------------------------------

fn write_route_endpoint(buf: &mut [u8], tt: i32, track: i32, group: i32, cid: i32, extra: i32) {
    encode_patch_endpoint(
        &PatchEndpoint {
            track_type: tt,
            track_idx: track,
            group,
            cid,
            extra,
            ..WILDCARD_ENDPOINT
        },
        buf,
    );
}

fn init_route_entry(entry: &mut [u8]) {
    init_wildcard_assignment_slot(entry);
    write_route_endpoint(&mut entry[0x24..], -1, -1, 0, -1, 0);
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

// A successful query may either fill the supplied buffer or replace it.
// The callback must consume the records before the host allocation is released.
fn read_assignments<T>(
    batch: &[u8],
    rc: isize,
    owned: &mut [u8],
    decode: impl FnOnce(&[u8]) -> T,
) -> Option<T> {
    let ptr = unsafe { std::ptr::read_unaligned(batch.as_ptr().add(0x94) as *const *mut u8) };
    let count = read_i32_le(batch, 0x9c);
    let replaced = !ptr.is_null() && ptr != owned.as_mut_ptr();
    let result = if rc != 0 || !(0..=PATCH_MAX_ASSIGNMENTS as i32).contains(&count) {
        None
    } else if count == 0 {
        Some(decode(&[]))
    } else {
        let len = count as usize * ROUTE_ENTRY_STRIDE;
        if replaced && win_safe::is_readable(ptr, len) {
            Some(decode(unsafe { std::slice::from_raw_parts(ptr, len) }))
        } else if ptr == owned.as_mut_ptr() {
            owned.get(..len).map(decode)
        } else {
            None
        }
    };
    if replaced {
        ucrt_free(ptr.cast());
    }
    result
}

fn init_route_batch(
    entries: *mut u8,
    count: u32,
    cap: u32,
    tt: i32,
    extra: i32,
) -> [u8; ROUTE_SIZE + 16] {
    let mut batch = [0; ROUTE_SIZE + 16];
    init_patch_batch_buf(&mut batch, false, entries, count, cap);
    write_route_endpoint(&mut batch[0x4e..], tt, -1, 0, -1, extra);
    write_i32_le(&mut batch, 0x90, -1);
    batch
}

fn query_routes_for_dst_type(
    core: usize,
    api_get_asgn: usize,
    dst_tt: i32,
    dst_extra: i32,
) -> Option<Vec<InternalRoute>> {
    const CAP: usize = 0x800;
    let mut entries = vec![0; CAP * ROUTE_ENTRY_STRIDE];
    for entry in entries.chunks_exact_mut(ROUTE_ENTRY_STRIDE) {
        init_route_entry(entry);
    }
    let mut batch = init_route_batch(entries.as_mut_ptr(), 0, CAP as u32, dst_tt, dst_extra);
    let rc = call_host_ptr(core, api_get_asgn, batch.as_mut_ptr());
    read_assignments(&batch, rc, &mut entries, |raw| {
        let mut pairs = Vec::new();
        for record in raw.chunks_exact(ROUTE_ENTRY_STRIDE) {
            let src = decode_patch_endpoint(record);
            let dst = decode_patch_endpoint(&record[0x24..]);
            let (s_tt, s_tr, s_grp, s_cid, s_ex) =
                (src.track_type, src.track_idx, src.group, src.cid, src.extra);
            let (d_tt, d_tr, d_st, d_ex) = (dst.track_type, dst.track_idx, dst.sec_type, dst.extra);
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
        pairs
    })
}

fn route_dst_extra(dst_tt: i32) -> i32 {
    match dst_tt {
        0x0c | 0x0d | 0x10 | 0x11 | 0x15 | 0x18 => 2,
        _ => 0,
    }
}

pub(super) fn read_all_routes(core: usize, api_get_asgn: usize) -> Option<Vec<InternalRoute>> {
    let mut set: BTreeSet<InternalRoute> = BTreeSet::new();
    let mut succeeded = 0usize;
    for dst_tt in [1i32, 3, 4, 5, 6, 12, 13] {
        let extra = route_dst_extra(dst_tt);
        // Absent bus types in the session (e.g. Center=4 / Mono=5 on a stereo-LR show)
        // return non-zero from LV1; skip them rather than discarding all valid routes.
        if let Some(routes) = query_routes_for_dst_type(core, api_get_asgn, dst_tt, extra) {
            succeeded += 1;
            for route in routes {
                if route.src != route.dst {
                    set.insert(route);
                }
            }
        }
    }
    if succeeded == 0 {
        return None;
    }
    Some(set.into_iter().collect())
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

    let entry = PatchAssignment {
        src: PatchEndpoint {
            track_type: src_tt,
            track_idx: src_tr,
            group,
            sec_type: -1,
            sec_idx: -1,
            cid: sub,
            extra: flag,
        },
        dst: PatchEndpoint {
            track_type: dst_tt,
            track_idx: dst_tr,
            group: 0,
            sec_type: -1,
            sec_idx: -1,
            cid: -1,
            extra: route_dst_extra(dst_tt),
        },
        flags: 0,
    };

    call_patch_assignments_batch(core, api_set_asgn, assigned, &[entry])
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

fn write_u16_le(buf: &mut [u8], off: usize, v: u16) {
    buf[off..off + size_of::<u16>()].copy_from_slice(&v.to_le_bytes());
}

fn write_f64_le(buf: &mut [u8], off: usize, v: f64) {
    buf[off..off + size_of::<f64>()].copy_from_slice(&v.to_le_bytes());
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
    if !(0..=PATCH_MAX_ASSIGNMENTS as i32).contains(&exact_count) {
        return None;
    }
    if exact_count == 0 {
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
    read_assignments(&batch, rc, &mut entries_buf, |raw| {
        let mut list: Vec<_> = raw
            .chunks_exact(ROUTE_ENTRY_STRIDE)
            .map(decode_patch_assignment)
            .filter(|a| a.src.track_type >= 0 && a.dst.track_type >= 0)
            .collect();
        list.sort();
        list.dedup();
        list
    })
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
    let count = entries.len();
    if count > PATCH_MAX_ASSIGNMENTS {
        return -1;
    }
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

pub(super) fn parse_ws_layers_block(data: &[u8], max_layers: usize) -> Vec<CustomLayerDef> {
    let mut layers = Vec::with_capacity(max_layers);
    let Some(data) = data.get(0x9d..) else {
        return layers;
    };
    for (l, rec) in data
        .chunks_exact(LAYOUT_REC_BYTES)
        .take(max_layers)
        .enumerate()
    {
        let raw_name = read_cstr_bounded_slice(&rec[..128]);
        let name = if raw_name.is_empty() {
            format!("Page-{}", l + 1)
        } else {
            raw_name
        };
        let mut slots: Vec<Option<TrackId>> = Vec::with_capacity(16);
        for i in 0..16usize {
            let tt = read_i32_le(rec, 0x80 + i * 8);
            let tr = read_i32_le(rec, 0x84 + i * 8);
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

pub(super) const USER_KEY_COUNT: usize = 16;
pub(super) const USER_KEY_REC_BYTES: usize = 151;
pub(super) const USER_KEY_IM_SIZE: usize = 0x9d + USER_KEY_REC_BYTES; // 308 (0x134)
pub(super) const CUSTOM_LAYERS_IM_SIZE: usize = 13656; // 0x3558
const CUSTOM_LAYER_TOTAL_RECS: usize = 32;
const INTERMAPPER_SRC_MYREMOTE: i32 = 0x18;
const INTERMAPPER_DST_SETUP: i32 = 5;

fn send_intermapper_payload(
    core: usize,
    api_send_msg: usize,
    payload: &[u8],
    log: fn(&str),
) -> Result<isize, String> {
    #[cfg(windows)]
    {
        let fns = win_interop::resolve_memobj(log)
            .ok_or_else(|| "WCStMemObj exports not found in loaded Waves DLLs".to_string())?;
        let mut env = [0u8; 0x461 + 64];
        let rc = unsafe {
            let p = env.as_mut_ptr();
            std::ptr::write_unaligned(p.add(0x00) as *mut u32, 0x461);
            std::ptr::write_unaligned(p.add(0x04) as *mut u32, 3); // struct type 3 = mixer message
            std::ptr::write_unaligned(p.add(0x20) as *mut u32, 0xfbf); // InterMapper envelope
            std::ptr::write_unaligned(p.add(0x34) as *mut u32, 1);
            std::ptr::write_unaligned(p.add(0x38) as *mut u16, 0x100);
            std::ptr::write_unaligned(p.add(0x3a) as *mut i32, -1);
            std::ptr::write_unaligned(p.add(0x3e) as *mut u16, 0x100);
            std::ptr::write_unaligned(p.add(0x40) as *mut i32, -1);
            let mo = p.add(0x449) as *mut c_void;
            (fns.ctor)(mo);
            let _ = (fns.assign)(mo, payload.as_ptr(), payload.len());
            let r = call_host_ptr(core, api_send_msg, p);
            (fns.dtor)(mo);
            r
        };
        Ok(rc)
    }
    #[cfg(not(windows))]
    {
        let _ = (core, api_send_msg, payload, log);
        Err("unsupported platform".into())
    }
}

pub(super) fn send_ask_custom_layers(
    core: usize,
    api_send_msg: usize,
    view: i32,
    log: fn(&str),
) -> Result<isize, String> {
    let mut im = [0u8; 0x9d];
    write_u32_le(&mut im, 0x00, 0x9d);
    write_i32_le(&mut im, 0x04, 0x3a); // AskForCstmLayersData
    write_i32_le(&mut im, 0x08, INTERMAPPER_SRC_MYREMOTE);
    write_i32_le(&mut im, 0x0c, view); // 0 = Mixer 1, 1 = Mixer 2
    im[0x9c] = 1; // AskForSurfaceNotification
    send_intermapper_payload(core, api_send_msg, &im, log)
}

/// Parse one 308-byte InterMapper User Defined Key notification (`msg_id == 7`).
pub(super) fn parse_ws_user_key(data: &[u8]) -> Option<(UserKeyInfo, [u8; USER_KEY_REC_BYTES])> {
    if data.len() < USER_KEY_IM_SIZE {
        return None;
    }
    let idx_f64 = f64::from_le_bytes(data[0x14..0x1c].try_into().ok()?);
    if !idx_f64.is_finite() {
        return None;
    }
    let idx_i32 = idx_f64.round() as i32;
    if !(0..USER_KEY_COUNT as i32).contains(&idx_i32) {
        return None;
    }
    let mut raw = [0u8; USER_KEY_REC_BYTES];
    raw.copy_from_slice(&data[0x9d..USER_KEY_IM_SIZE]);
    let action_type = read_i32_le(&raw, 0);
    let default_name = read_cstr_bounded_slice(&raw[16..81]);
    let custom_name = read_cstr_bounded_slice(&raw[81..146]);
    let raw_color = read_i32_le(&raw, 146);
    let color_index = if (0..=31).contains(&raw_color) {
        raw_color as i8
    } else {
        -1
    };
    let active = raw[150] != 0;
    let label = if !custom_name.is_empty() {
        custom_name.clone()
    } else {
        default_name.clone()
    };
    let assigned = action_type != 0 || !custom_name.is_empty();
    Some((
        UserKeyInfo {
            index: idx_i32 as u8,
            label,
            default_name,
            custom_name,
            action_type,
            color_index,
            assigned,
            active,
        },
        raw,
    ))
}

/// Build an InterMapper request asking LV1 Setup (`dst = 5`) to broadcast all 16 User Keys.
pub(super) fn build_ask_user_keys_im() -> [u8; 0x9d] {
    let mut im = [0u8; 0x9d];
    write_u32_le(&mut im, 0x00, 0x9d);
    write_i32_le(&mut im, 0x04, 7); // UserDefined
    write_i32_le(&mut im, 0x08, INTERMAPPER_SRC_MYREMOTE);
    write_i32_le(&mut im, 0x0c, INTERMAPPER_DST_SETUP);
    im[0x9c] = 1; // AskForSurfaceNotification
    im
}

/// Build an InterMapper `0x25` (`WSSurfaceUserKeyInfo_App`) trigger packet for LV1 Setup (`dst = 5`).
pub(super) fn build_trigger_user_key_im(
    index: u8,
    raw_rec: &[u8; USER_KEY_REC_BYTES],
) -> [u8; USER_KEY_IM_SIZE] {
    let mut im = [0u8; USER_KEY_IM_SIZE];
    write_u32_le(&mut im, 0x00, USER_KEY_IM_SIZE as u32);
    write_i32_le(&mut im, 0x04, 0x25); // Setup UserKey action
    write_i32_le(&mut im, 0x08, INTERMAPPER_SRC_MYREMOTE);
    write_i32_le(&mut im, 0x0c, INTERMAPPER_DST_SETUP);
    im[0x14..0x1c].copy_from_slice(&(f64::from(index)).to_le_bytes());
    im[0x9c] = 0;
    im[0x9d..USER_KEY_IM_SIZE].copy_from_slice(raw_rec);
    im
}

pub(super) fn send_ask_user_keys(
    core: usize,
    api_send_msg: usize,
    log: fn(&str),
) -> Result<isize, String> {
    let im = build_ask_user_keys_im();
    send_intermapper_payload(core, api_send_msg, &im, log)
}

pub(super) fn send_trigger_user_key(
    core: usize,
    api_send_msg: usize,
    index: u8,
    raw_rec: &[u8; USER_KEY_REC_BYTES],
    log: fn(&str),
) -> Result<isize, String> {
    let im = build_trigger_user_key_im(index, raw_rec);
    send_intermapper_payload(core, api_send_msg, &im, log)
}

fn init_custom_layers_im_buf() -> Vec<u8> {
    let mut buf = vec![0u8; CUSTOM_LAYERS_IM_SIZE];
    write_u32_le(&mut buf, 0x00, CUSTOM_LAYERS_IM_SIZE as u32);
    write_i32_le(&mut buf, 0x04, -1);
    write_i32_le(&mut buf, 0x08, -1);
    write_i32_le(&mut buf, 0x0c, -1);
    for r in 0..CUSTOM_LAYER_TOTAL_RECS {
        let base = 0x9d + r * LAYOUT_REC_BYTES;
        for s in 0..16usize {
            write_i32_le(&mut buf, base + 0x80 + s * 8, -1);
            write_i32_le(&mut buf, base + 0x84 + s * 8, -1);
        }
    }
    write_i32_le(&mut buf, 12581, -1);
    buf[12586..12594].copy_from_slice(&(-1i64).to_le_bytes());
    buf[12594..12602].copy_from_slice(&(-1i64).to_le_bytes());
    write_i32_le(&mut buf, 12614, -1);
    buf
}

/// Build a 13656-byte InterMapper `msg_id = 0` Custom Layers update packet for Mixer 1 (`0`) or Mixer 2 (`1`).
/// Preserves untouched trailing metadata and extra records from the cached `0x3a` reply when available.
pub(super) fn encode_custom_layers_push_im(
    base_raw: Option<&[u8]>,
    view: u8,
    active_page: u8,
    layers: &[CustomLayerDef],
) -> Vec<u8> {
    let mut buf = match base_raw {
        Some(raw) if raw.len() >= CUSTOM_LAYERS_IM_SIZE => raw[..CUSTOM_LAYERS_IM_SIZE].to_vec(),
        _ => init_custom_layers_im_buf(),
    };
    write_u32_le(&mut buf, 0x00, CUSTOM_LAYERS_IM_SIZE as u32);
    write_i32_le(&mut buf, 0x04, 0); // full custom layers state update
    write_i32_le(&mut buf, 0x08, INTERMAPPER_SRC_MYREMOTE);
    write_i32_le(&mut buf, 0x0c, i32::from(view));
    write_i32_le(&mut buf, 0x10, 0);
    buf[0x14..0x1c].copy_from_slice(&(f64::from(active_page)).to_le_bytes());
    buf[0x9c] = 0;

    for (idx, layer) in layers.iter().take(CUSTOM_LAYER_COUNT).enumerate() {
        let rec_off = 0x9d + idx * LAYOUT_REC_BYTES;
        buf[rec_off..rec_off + 128].fill(0);
        let bytes = layer.name.as_bytes();
        let copy_len = bytes.len().min(127);
        buf[rec_off..rec_off + copy_len].copy_from_slice(&bytes[..copy_len]);
        for s in 0..16usize {
            let (tt, tr) = match layer.slots.get(s).copied().flatten() {
                Some(tid) => (i32::from(tid.track_type), i32::from(tid.index)),
                None => (-1, -1),
            };
            write_i32_le(&mut buf, rec_off + 0x80 + s * 8, tt);
            write_i32_le(&mut buf, rec_off + 0x84 + s * 8, tr);
        }
    }
    // Commit flag checked by Overview InterMapper `case 0` before copying the 32 layer records.
    write_i32_le(&mut buf, 12577, 1);
    buf
}

pub(super) fn send_push_custom_layers(
    core: usize,
    api_send_msg: usize,
    base_raw: Option<&[u8]>,
    view: u8,
    active_page: u8,
    layers: &[CustomLayerDef],
    log: fn(&str),
) -> Result<(isize, Vec<u8>), String> {
    let payload = encode_custom_layers_push_im(base_raw, view, active_page, layers);
    let rc = send_intermapper_payload(core, api_send_msg, &payload, log)?;
    Ok((rc, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assignment_count_must_fit_supplied_buffer() {
        let mut entries = [0; ROUTE_ENTRY_STRIDE];
        let mut batch = [0; ROUTE_SIZE];
        init_patch_batch_buf(&mut batch, false, entries.as_mut_ptr(), 1, 1);
        for (count, expected) in [(-1, None), (0, Some(0)), (1, Some(97)), (2, None)] {
            write_i32_le(&mut batch, 0x9c, count);
            assert_eq!(
                read_assignments(&batch, 0, &mut entries, |r| r.len()),
                expected
            );
        }
    }

    #[test]
    fn packed_custom_layer_requires_a_complete_record() {
        let mut block = [0xff; 0x9d + 388];
        block[0x9d..0xa1].copy_from_slice(b"Vox\0");
        block[0x11d..0x125].copy_from_slice(&[0, 0, 0, 0, 9, 0, 0, 0]);
        assert!(parse_ws_layers_block(&block[..block.len() - 1], 8).is_empty());
        let layers = parse_ws_layers_block(&block, 8);
        assert_eq!(layers.len(), 1);
        assert_eq!(layers[0].name, "Vox");
        assert_eq!(
            layers[0].slots[0],
            Some(TrackId {
                track_type: 0,
                index: 9
            })
        );
        assert!(layers[0].slots[1].is_none());
    }

    #[test]
    fn scene_messages_preserve_packed_wire_offsets() {
        unsafe extern "C" fn capture(core: *mut c_void, msg: *mut u8) -> isize {
            std::ptr::copy_nonoverlapping(msg, core.cast::<u8>(), 0x44);
            0
        }
        let mut out = [0u8; 0x44];
        let core = out.as_mut_ptr() as usize;
        let send = capture as HostFn as usize;
        assert_eq!(send_recall_scene(core, send, 257), 0);
        assert_eq!(out[..12], [2, 21, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(out[0x20], 2);
        assert_eq!(out[0x38..], [0, 1, 255, 255, 255, 255, 0, 1, 1, 1, 0, 0]);
        assert_eq!(send_store_snapshot(core, send, 3), 0);
        assert_eq!(out[..4], [0x49, 4, 0, 0]);
        assert_eq!(out[0x20], 0);
        assert_eq!(out[0x40..], [3, 0, 0, 0]);
    }

    #[test]
    fn read_all_routes_keeps_valid_types_when_unused_bus_types_fail() {
        unsafe extern "C" fn get_asgn(_core: *mut c_void, batch_ptr: *mut u8) -> isize {
            let batch = std::slice::from_raw_parts_mut(batch_ptr, ROUTE_SIZE);
            let dst_tt = read_i32_le(batch, 0x4e + 0x08);
            // Simulate a stereo-LR LV1 session where Center (4) and Mono (5) return error.
            if dst_tt == 4 || dst_tt == 5 {
                return -1;
            }
            if dst_tt == 3 {
                let entries_ptr =
                    std::ptr::read_unaligned(batch.as_ptr().add(0x94) as *const *mut u8);
                let rec = std::slice::from_raw_parts_mut(entries_ptr, ROUTE_ENTRY_STRIDE);
                write_route_endpoint(rec, 0, 0, 7, 2, 1);
                write_route_endpoint(&mut rec[0x24..], 3, 0, 0, -1, 0);
                write_i32_le(batch, 0x9c, 1);
                return 0;
            }
            write_i32_le(batch, 0x9c, 0);
            0
        }
        let routes = read_all_routes(1, get_asgn as HostFn as usize).expect("routes");
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].src, TrackId { track_type: 0, index: 0 });
        assert_eq!(routes[0].dst, TrackId { track_type: 3, index: 0 });
    }

    #[test]
    fn call_route_set_sets_assign_flag_and_active_entry() {
        struct Captured {
            m_b_assign: u8,
            count: i32,
            entry_active: u8,
            assignment: PatchAssignment,
        }
        unsafe extern "C" fn capture_set(core: *mut c_void, batch_ptr: *mut u8) -> isize {
            let batch = std::slice::from_raw_parts(batch_ptr, ROUTE_SIZE);
            let entries_ptr =
                std::ptr::read_unaligned(batch.as_ptr().add(0x94) as *const *const u8);
            let rec = std::slice::from_raw_parts(entries_ptr, ROUTE_ENTRY_STRIDE);
            let out = &mut *(core as *mut Captured);
            out.m_b_assign = batch[0x20];
            out.count = read_i32_le(batch, 0x9c);
            out.entry_active = rec[0x4c];
            out.assignment = decode_patch_assignment(rec);
            0
        }

        let mut cap = Captured {
            m_b_assign: 0xff,
            count: -1,
            entry_active: 0xff,
            assignment: PatchAssignment {
                src: WILDCARD_ENDPOINT,
                dst: WILDCARD_ENDPOINT,
                flags: 0,
            },
        };
        let core = (&mut cap as *mut Captured) as usize;
        let set_fn = capture_set as HostFn as usize;
        let ch0 = TrackId { track_type: 0, index: 0 };
        let main_lr = TrackId { track_type: 3, index: 0 };

        assert_eq!(call_route_set(core, set_fn, ch0, main_lr, true), 0);
        assert_eq!(cap.m_b_assign, 1);
        assert_eq!(cap.count, 1);
        assert_eq!(cap.entry_active, 1);
        assert_eq!(cap.assignment.src.track_type, 0);
        assert_eq!(cap.assignment.src.group, 7);
        assert_eq!(cap.assignment.src.cid, 2);
        assert_eq!(cap.assignment.src.extra, 1);
        assert_eq!(cap.assignment.dst.track_type, 3);
        assert_eq!(cap.assignment.dst.extra, 0);

        let mute_gp0 = TrackId { track_type: 13, index: 0 };
        assert_eq!(call_route_set(core, set_fn, ch0, mute_gp0, false), 0);
        assert_eq!(cap.m_b_assign, 0);
        assert_eq!(cap.count, 1);
        assert_eq!(cap.entry_active, 1);
        assert_eq!(cap.assignment.src.group, -1);
        assert_eq!(cap.assignment.dst.track_type, 13);
        assert_eq!(cap.assignment.dst.extra, 2);
    }

    #[test]
    fn cue_param_4014_and_4018_buffers_preserve_wire_offsets() {
        let b4014 = build_mixer_param_buf(CUE_OPERATION_MODE_PARAM_ID, 1);
        assert_eq!(u64::from_le_bytes(b4014[0x04..0x0c].try_into().unwrap()), 2);
        assert_eq!(read_u32_le(&b4014, 0x28), 4014);
        assert_eq!(read_i32_le(&b4014, 0x2c), 1);
        assert_eq!(b4014[0x34], 1);

        let tr = TrackId { track_type: 0, index: 12 };
        let b4018 = build_cue_alternate_buf(2, Some(tr));
        assert_eq!(read_u32_le(&b4018, 0x28), 4018);
        assert_eq!(read_i32_le(&b4018, 0x2c), 2);
        assert_eq!(read_i32_le(&b4018, 0x35), 0);
        assert_eq!(read_i32_le(&b4018, 0x39), 12);
        assert_eq!(decode_cue_alternate_buf(&b4018), (2, Some(tr)));

        let unassigned = build_cue_alternate_buf(0, None);
        assert_eq!(decode_cue_alternate_buf(&unassigned), (0, None));
    }

    #[test]
    fn tempo_4019_and_snapshot_filter_1003_preserve_wire_offsets() {
        let tempo = build_tempo_param_buf(128.46);
        assert_eq!(read_i32_le(&tempo, 0x04), 2);
        assert_eq!(read_i32_le(&tempo, 0x28), 4019);
        assert_eq!(tempo[0x34], 1);
        let bpm = f64::from_le_bytes(tempo[0x35..0x3D].try_into().unwrap());
        assert!((bpm - 128.5).abs() < 1e-9);

        let rs = build_snapshot_filter_buf(
            false,
            true,
            None,
            Some(TrackId { track_type: 0, index: 3 }),
            17,
            true,
            false,
        );
        assert_eq!(read_i32_le(&rs, 0x28), 1003);
        assert_eq!(rs[117], 0);
        assert_eq!(rs[118], 1);
        assert_eq!(read_i32_le(&rs, 119), -1);
        assert_eq!(read_i32_le(&rs, 123), 0);
        assert_eq!(read_i32_le(&rs, 127), 3);
        assert_eq!(read_i32_le(&rs, 131), 17);
        assert_eq!(rs[135], 1);
        assert_eq!(read_i32_le(&rs, 136), 1);

        let sc = build_snapshot_filter_buf(
            true,
            false,
            Some(2),
            Some(TrackId { track_type: 1, index: 0 }),
            0,
            true,
            true,
        );
        assert_eq!(sc[117], 1);
        assert_eq!(sc[118], 0);
        assert_eq!(read_i32_le(&sc, 119), 2);
        assert_eq!(sc[135], 1);
        assert_eq!(read_i32_le(&sc, 123), 1);
        assert_eq!(read_i32_le(&sc, 136), 0);
    }

    #[test]
    fn scene_batch_commands_preserve_wire_offsets() {
        let new_cmd = build_new_scene_cmd(Some(4), "Chorus");
        assert_eq!(read_i32_le(&new_cmd, 0x00) as usize, SCENE_BATCH_CMD_SIZE);
        assert_eq!(read_i32_le(&new_cmd, 0x20), 1);
        assert_eq!(read_i32_le(&new_cmd, 0x40), 4);
        assert_eq!(&new_cmd[0x48..0x4E], b"Chorus");
        assert_eq!(resolve_new_scene_insert_index(None, Some(0)), None);
        assert_eq!(resolve_new_scene_insert_index(Some(0), Some(1)), None);
        assert_eq!(resolve_new_scene_insert_index(Some(0), Some(3)), Some(1));
        assert_eq!(resolve_new_scene_insert_index(Some(2), Some(3)), None);

        let dup_cmd = build_duplicate_scene_cmd(2, Some(5));
        assert_eq!(read_i32_le(&dup_cmd, 0x20), 6);
        assert_eq!(read_i32_le(&dup_cmd, 1097), 1);
        assert_eq!(read_i32_le(&dup_cmd, 1101), 2);
        assert_eq!(read_i32_le(&dup_cmd, 134101), 5);

        let del_cmd = build_delete_scene_cmd(3);
        assert_eq!(read_i32_le(&del_cmd, 0x20), 7);
        assert_eq!(read_i32_le(&del_cmd, 1097), 1);
        assert_eq!(read_i32_le(&del_cmd, 1101), 3);
    }

    #[test]
    fn controls_batch_7033_preserves_wire_offsets() {
        let entries = [
            (TrackId { track_type: 0, index: 0 }, 2.0),
            (TrackId { track_type: 0, index: 5 }, 2.0),
        ];
        let buf = build_controls_batch_buf(12, -1, -1, 1, &entries);
        assert_eq!(buf.len(), CONTROLS_BATCH_SIZE);
        assert_eq!(u64::from_le_bytes(buf[0x04..0x0c].try_into().unwrap()), 2);
        assert_eq!(read_u32_le(&buf, 0x28), 7033);
        assert_eq!(buf[0x34], 1);
        assert_eq!(u64::from_le_bytes(buf[0x35..0x3d].try_into().unwrap()), 0x20);
        assert_eq!(read_i32_le(&buf, 0x45), 12);
        assert_eq!(read_i32_le(&buf, 0x51), 1);
        assert_eq!(read_u32_le(&buf, 0x55), 2);
        let e1 = CONTROLS_BATCH_ENTRIES_OFF + CTL_SIZE;
        assert_eq!(read_u32_le(&buf, e1), CTL_SIZE as u32);
        assert_eq!(read_i32_le(&buf, e1 + 0x2c), 0);
        assert_eq!(read_i32_le(&buf, e1 + 0x30), 5);
        assert_eq!(read_i32_le(&buf, e1 + 0x34), 12);
        assert_eq!(read_i32_le(&buf, e1 + 0x40), 1);
        assert_eq!(f64::from_le_bytes(buf[e1 + 0x48..e1 + 0x50].try_into().unwrap()), 2.0);
        assert_eq!(read_i32_le(&buf, e1 + 0x1d0), -1);
    }

    #[test]
    fn user_key_308_wire_parse_and_trigger_preserve_offsets() {
        let mut msg = [0u8; USER_KEY_IM_SIZE];
        write_u32_le(&mut msg, 0x00, USER_KEY_IM_SIZE as u32);
        write_i32_le(&mut msg, 0x04, 7);
        write_i32_le(&mut msg, 0x08, 5);
        msg[0x14..0x1c].copy_from_slice(&3.0f64.to_le_bytes());
        write_i32_le(&mut msg, 0x9d, 4); // action_type
        msg[0x9d + 16..0x9d + 25].copy_from_slice(b"Tap Tempo");
        msg[0x9d + 81..0x9d + 88].copy_from_slice(b"My Tap!");
        write_i32_le(&mut msg, 0x9d + 146, 12); // color_index
        msg[0x9d + 150] = 1; // active

        let (info, raw) = parse_ws_user_key(&msg).expect("parsed user key");
        assert_eq!(info.index, 3);
        assert_eq!(info.default_name, "Tap Tempo");
        assert_eq!(info.custom_name, "My Tap!");
        assert_eq!(info.label, "My Tap!");
        assert_eq!(info.color_index, 12);
        assert!(info.assigned);
        assert!(info.active);

        let ask = build_ask_user_keys_im();
        assert_eq!(read_u32_le(&ask, 0x00), 0x9d);
        assert_eq!(read_i32_le(&ask, 0x04), 7);
        assert_eq!(read_i32_le(&ask, 0x08), 0x18);
        assert_eq!(read_i32_le(&ask, 0x0c), 5);
        assert_eq!(ask[0x9c], 1);

        let trig = build_trigger_user_key_im(3, &raw);
        assert_eq!(read_u32_le(&trig, 0x00), USER_KEY_IM_SIZE as u32);
        assert_eq!(read_i32_le(&trig, 0x04), 0x25);
        assert_eq!(read_i32_le(&trig, 0x08), 0x18);
        assert_eq!(read_i32_le(&trig, 0x0c), 5);
        assert_eq!(f64::from_le_bytes(trig[0x14..0x1c].try_into().unwrap()), 3.0);
        assert_eq!(trig[0x9c], 0);
        assert_eq!(&trig[0x9d..USER_KEY_IM_SIZE], &raw);
    }

    #[test]
    fn custom_layers_13656_push_preserves_wire_offsets_and_base_tail() {
        let mut base = vec![0u8; CUSTOM_LAYERS_IM_SIZE];
        write_i32_le(&mut base, 12573, 8);
        base[13000] = 0x5a;
        let layers = vec![CustomLayerDef {
            name: "Drums".into(),
            slots: vec![
                Some(TrackId {
                    track_type: 0,
                    index: 4,
                }),
                None,
            ],
        }];
        let out = encode_custom_layers_push_im(Some(&base), 1, 2, &layers);
        assert_eq!(out.len(), CUSTOM_LAYERS_IM_SIZE);
        assert_eq!(read_u32_le(&out, 0x00) as usize, CUSTOM_LAYERS_IM_SIZE);
        assert_eq!(read_i32_le(&out, 0x04), 0);
        assert_eq!(read_i32_le(&out, 0x08), 0x18);
        assert_eq!(read_i32_le(&out, 0x0c), 1);
        assert_eq!(f64::from_le_bytes(out[0x14..0x1c].try_into().unwrap()), 2.0);
        assert_eq!(out[0x9c], 0);
        assert_eq!(read_i32_le(&out, 12573), 8);
        assert_eq!(read_i32_le(&out, 12577), 1);
        assert_eq!(out[13000], 0x5a);
        let parsed = parse_ws_layers_block(&out, 1);
        assert_eq!(parsed[0].name, "Drums");
        assert_eq!(
            parsed[0].slots[0],
            Some(TrackId {
                track_type: 0,
                index: 4
            })
        );
        assert!(parsed[0].slots[1].is_none());
    }
}
