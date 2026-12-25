use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use yourremote_core::{
    AuxBusInfo, CustomLayerDef, CustomLayoutsState, InputSectionState, InternalRoute,
    MatrixInputState, MeterExtSample, MixerStore, ProbeState, SceneInfo, ScenesState, SendState,
    StoreOnlyBackend, StripState, TrackGroupInfo, TrackId, WmsdAddr, WmsdPropsEntry,
};
use yourremote_server::YourRemoteServerHandle;

fn seed_rack_slot(
    store: &MixerStore,
    track: TrackId,
    slot: i32,
    name: &str,
    subcomp: &str,
    role: f64,
    bypassed: bool,
) {
    let mk = |cid| WmsdAddr {
        tt: track.track_type,
        track: track.index,
        group: 4,
        sec_type: slot,
        sec_idx: -1,
        cid,
    };
    store.set_wmsd_value(mk(0), 0, 1.0, name);
    store.set_wmsd_value(mk(1), 0, 1.0, subcomp);
    store.set_wmsd_value(mk(2), 0, 1.0, "On");
    store.set_wmsd_value(
        mk(3),
        0,
        if bypassed { 1.0 } else { 0.0 },
        if bypassed { "On" } else { "Off" },
    );
    store.set_wmsd_value(mk(4), 0, 0.0, "Off");
    store.set_wmsd_value(mk(5), 0, 0.0, "Off");
    store.set_wmsd_value(mk(6), 0, 1.0, name);
    store.set_wmsd_value(mk(21), 0, role, format!("{}", role as u8));
}

#[allow(clippy::too_many_arguments)]
fn seed_plugin_param(
    store: &MixerStore,
    track: TrackId,
    slot: i32,
    idx: i32,
    name: &str,
    value: f64,
    display: &str,
    min: f64,
    max: f64,
    step: f64,
    num_steps: i32,
) {
    let addr = WmsdAddr {
        tt: track.track_type,
        track: track.index,
        group: 4,
        sec_type: slot,
        sec_idx: idx,
        cid: 11,
    };
    store.set_wmsd_value(addr, 0, value, display);
    store.set_wmsd_props(WmsdPropsEntry {
        addr,
        ok: true,
        name: name.into(),
        min,
        max,
        step,
        flags: 0,
        num_steps,
    });
}

fn seed_track_dsp_and_rack(store: &MixerStore, track: TrackId, include_f6: bool) {
    // Rack slots 0..2: built-in eMo F2, eMo D5, eMo Q4
    seed_rack_slot(store, track, 0, "EMO-F2", "CFLS", 4.0, false);
    seed_rack_slot(store, track, 1, "EMO-D5", "CDYS", 1.0, false);
    seed_rack_slot(store, track, 2, "EMO-Q4", "MQ4S", 2.0, false);
    if include_f6 {
        seed_rack_slot(store, track, 3, "F6", "F6SS", 0.0, false);
    }

    // Slot 0: EMO-F2 universal plugin params (cid=11)
    seed_plugin_param(store, track, 0, 0, "HpfOn-L", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 0, 1, "HpfFreq-L", 210.0, "80", 16.0, 21357.0, 1.0, 0);
    seed_plugin_param(store, track, 0, 2, "HpfSlope-L", 2.0, "18", 0.0, 3.0, 1.0, 4);
    seed_plugin_param(store, track, 0, 3, "LpfOn-L", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 0, 4, "LpfFreq-L", 920.0, "16000", 16.0, 21357.0, 1.0, 0);
    seed_plugin_param(store, track, 0, 5, "LpfSlope-L", 1.0, "12", 0.0, 3.0, 1.0, 4);

    // Slot 1: EMO-D5 universal plugin params (cid=11)
    seed_plugin_param(store, track, 1, 0, "Gate On", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 1, 1, "Gate Mode", 0.0, "Gate", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 1, 2, "Gate Thresh", 300.0, "-42.0", -60.0, 0.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 3, "Gate Floor", 600.0, "-24.0", -60.0, 0.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 4, "Gate Attack", 120.0, "1.0", 0.1, 100.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 5, "Gate Release", 340.0, "120", 10.0, 2000.0, 1.0, 0);
    seed_plugin_param(store, track, 1, 6, "Comp On", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 1, 7, "Comp Thresh", 625.0, "-18.0", -48.0, 0.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 8, "Comp Ratio", 280.0, "3.5", 1.0, 20.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 9, "Comp Attack", 250.0, "10.0", 0.1, 100.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 10, "Comp Release", 380.0, "150", 10.0, 2000.0, 1.0, 0);
    seed_plugin_param(store, track, 1, 11, "Comp Knee", 1.0, "Soft", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 1, 12, "Lim On", 0.0, "Off", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 1, 13, "Lim Thresh", 916.0, "-2.0", -24.0, 0.0, 0.1, 0);
    seed_plugin_param(store, track, 1, 14, "Out Gain", 500.0, "0.0", -24.0, 24.0, 0.1, 0);

    // Slot 2: EMO-Q4 universal plugin params (cid=11)
    seed_plugin_param(store, track, 2, 0, "Band1 On-L", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 2, 1, "Band1 Frq-L", 220.0, "92", 16.0, 21357.0, 1.0, 0);
    seed_plugin_param(store, track, 2, 2, "Band1 Gain-L", 570.0, "2.5", -18.0, 18.0, 0.1, 0);
    seed_plugin_param(store, track, 2, 3, "Band1 Q-L", 260.0, "0.80", 0.26, 6.5, 0.01, 0);
    seed_plugin_param(store, track, 2, 4, "Band1 Type-L", 0.0, "Bell", 0.0, 3.0, 1.0, 4);
    seed_plugin_param(store, track, 2, 5, "Band2 On-L", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 2, 6, "Band2 Frq-L", 410.0, "320", 16.0, 21357.0, 1.0, 0);
    seed_plugin_param(store, track, 2, 7, "Band2 Gain-L", 417.0, "-3.0", -18.0, 18.0, 0.1, 0);
    seed_plugin_param(store, track, 2, 8, "Band2 Q-L", 410.0, "1.40", 0.26, 6.5, 0.01, 0);
    seed_plugin_param(store, track, 2, 9, "Band2 Type-L", 0.0, "Bell", 0.0, 3.0, 1.0, 4);
    seed_plugin_param(store, track, 2, 10, "Band3 On-L", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 2, 11, "Band3 Frq-L", 680.0, "2400", 16.0, 21357.0, 1.0, 0);
    seed_plugin_param(store, track, 2, 12, "Band3 Gain-L", 550.0, "1.8", -18.0, 18.0, 0.1, 0);
    seed_plugin_param(store, track, 2, 13, "Band3 Q-L", 340.0, "1.10", 0.26, 6.5, 0.01, 0);
    seed_plugin_param(store, track, 2, 14, "Band3 Type-L", 0.0, "Bell", 0.0, 3.0, 1.0, 4);
    seed_plugin_param(store, track, 2, 15, "Band4 On-L", 1.0, "In", 0.0, 1.0, 1.0, 2);
    seed_plugin_param(store, track, 2, 16, "Band4 Frq-L", 860.0, "9500", 16.0, 21357.0, 1.0, 0);
    seed_plugin_param(store, track, 2, 17, "Band4 Gain-L", 556.0, "2.0", -18.0, 18.0, 0.1, 0);
    seed_plugin_param(store, track, 2, 18, "Band4 Q-L", 220.0, "0.71", 0.26, 6.5, 0.01, 0);
    seed_plugin_param(store, track, 2, 19, "Band4 Type-L", 2.0, "HiShelf", 0.0, 3.0, 1.0, 4);

    if include_f6 {
        seed_plugin_param(store, track, 3, 0, "Band1 Freq", 310.0, "180", 16.0, 21357.0, 1.0, 0);
        seed_plugin_param(store, track, 3, 1, "Band1 Gain", 450.0, "-1.8", -18.0, 18.0, 0.1, 0);
        seed_plugin_param(store, track, 3, 2, "Band1 Q", 350.0, "1.50", 0.5, 16.0, 0.01, 0);
        seed_plugin_param(store, track, 3, 3, "Band1 Range", 380.0, "-4.0", -18.0, 18.0, 0.1, 0);
        seed_plugin_param(store, track, 3, 4, "Band1 Thresh", 600.0, "-20.0", -60.0, 0.0, 0.1, 0);
        seed_plugin_param(store, track, 3, 5, "Out Gain", 500.0, "0.0", -18.0, 18.0, 0.1, 0);
    }

    // Built-in Filter (group=1)
    let f_addr = |st, cid| WmsdAddr {
        tt: track.track_type,
        track: track.index,
        group: 1,
        sec_type: st,
        sec_idx: -1,
        cid,
    };
    store.set_wmsd_value(f_addr(0, 0), 0, 1.0, "On");
    store.set_wmsd_value(f_addr(0, 1), 0, 0.0, "Off");
    store.set_wmsd_value(f_addr(1, 1), 0, 1.0, "On");
    store.set_wmsd_value(f_addr(1, 2), 3, 16000.0, "16000");

    // Built-in Dynamics (group=2)
    let d_addr = |st, cid| WmsdAddr {
        tt: track.track_type,
        track: track.index,
        group: 2,
        sec_type: st,
        sec_idx: -1,
        cid,
    };
    store.set_wmsd_value(d_addr(0, 0), 0, 1.0, "On");
    store.set_wmsd_value(d_addr(0, 1), 0, 0.0, "Off");
    store.set_wmsd_value(d_addr(0, 10), 3, 0.0, "0.0");
    store.set_wmsd_value(d_addr(1, 1), 0, 1.0, "On");
    store.set_wmsd_value(d_addr(1, 2), 0, 0.0, "Gate");
    store.set_wmsd_value(d_addr(1, 3), 3, -42.0, "-42.0");
    store.set_wmsd_value(d_addr(1, 4), 3, -24.0, "-24.0");
    store.set_wmsd_value(d_addr(1, 5), 3, 1.0, "1.0");
    store.set_wmsd_value(d_addr(1, 6), 3, 120.0, "120");
    store.set_wmsd_value(d_addr(2, 1), 0, 1.0, "On");
    store.set_wmsd_value(d_addr(2, 3), 3, -18.0, "-18.0");
    store.set_wmsd_value(d_addr(2, 4), 3, 3.5, "3.5");
    store.set_wmsd_value(d_addr(2, 5), 3, 10.0, "10.0");
    store.set_wmsd_value(d_addr(2, 6), 3, 150.0, "150");
    store.set_wmsd_value(d_addr(2, 9), 0, 1.0, "Soft");
    store.set_wmsd_value(d_addr(3, 1), 0, 0.0, "Off");
    store.set_wmsd_value(d_addr(3, 3), 3, -2.0, "-2.0");
    store.set_wmsd_value(d_addr(4, 1), 0, 0.0, "Off");
    store.set_wmsd_value(d_addr(4, 3), 3, -20.0, "-20.0");
    store.set_wmsd_value(d_addr(5, 1), 0, 0.0, "Off");
    store.set_wmsd_value(d_addr(5, 3), 3, -24.0, "-24.0");
    store.set_wmsd_value(d_addr(5, 14), 3, 6500.0, "6500");
    store.set_wmsd_value(d_addr(5, 16), 0, 0.0, "Band");

    // Built-in EQ (group=3)
    let q_addr = |st, cid| WmsdAddr {
        tt: track.track_type,
        track: track.index,
        group: 3,
        sec_type: st,
        sec_idx: -1,
        cid,
    };
    store.set_wmsd_value(q_addr(0, 0), 0, 1.0, "On");
    store.set_wmsd_value(q_addr(0, 1), 0, 0.0, "Off");
    store.set_wmsd_value(q_addr(0, 7), 0, 1.0, "Link");
    let bands: [(i32, f64, f64, f64, f64, &str); 4] = [
        (1, 92.0, 2.5, 0.80, 0.0, "Bell"),
        (2, 320.0, -3.0, 1.40, 0.0, "Bell"),
        (3, 2400.0, 1.8, 1.10, 0.0, "Bell"),
        (4, 9500.0, 2.0, 0.71, 2.0, "HiShelf"),
    ];
    for (st, freq, gain, q, shape, shape_txt) in bands {
        store.set_wmsd_value(q_addr(st, 1), 0, 1.0, "On");
        store.set_wmsd_value(q_addr(st, 2), 3, freq, format!("{:.0}", freq));
        store.set_wmsd_value(q_addr(st, 3), 3, gain, format!("{:.1}", gain));
        store.set_wmsd_value(q_addr(st, 4), 3, q, format!("{:.2}", q));
        store.set_wmsd_value(q_addr(st, 5), 0, shape, shape_txt);
    }

    // Track latency readout (group=10, cid=4) & Stereo Link (group=0, cid=6)
    store.set_wmsd_value(
        WmsdAddr {
            tt: track.track_type,
            track: track.index,
            group: 10,
            sec_type: -1,
            sec_idx: -1,
            cid: 4,
        },
        0,
        1.8,
        "1.8 ms",
    );
    store.set_wmsd_value(
        WmsdAddr {
            tt: track.track_type,
            track: track.index,
            group: 0,
            sec_type: -1,
            sec_idx: -1,
            cid: 6,
        },
        0,
        if track.index < 2 || track.track_type == 3 {
            1.0
        } else {
            0.0
        },
        if track.index < 2 || track.track_type == 3 {
            "On"
        } else {
            "Off"
        },
    );
}

fn main() {
    let port: u16 = std::env::var("YOURREMOTE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(19460);

    let probe = Arc::new(ProbeState::new("(simulator mode, no LV1 log file)"));
    probe.set_controller_active(true);
    probe.set_host_api_slots(7);
    probe.set_topology(vec![
        TrackGroupInfo { track_type: 0, count: 64, tag: "MCCH".into() },
        TrackGroupInfo { track_type: 1, count: 16, tag: "MCGR".into() },
        TrackGroupInfo { track_type: 2, count: 8, tag: "MCAU".into() },
        TrackGroupInfo { track_type: 25, count: 24, tag: "MCMO".into() },
        TrackGroupInfo { track_type: 6, count: 8, tag: "MCMX".into() },
        TrackGroupInfo { track_type: 12, count: 16, tag: "MCDC".into() },
        TrackGroupInfo { track_type: 3, count: 1, tag: "MCLR".into() },
        TrackGroupInfo { track_type: 7, count: 1, tag: "MCCU".into() },
        TrackGroupInfo { track_type: 8, count: 1, tag: "MCTB".into() },
    ]);

    let store = Arc::new(MixerStore::new());
    let mut strips: Vec<StripState> = (0..64u16)
        .map(|i| {
            let stereo = i < 2;
            let has_preamp = i == 1 || i == 2;
            StripState {
                id: TrackId { track_type: 0, index: i },
                name: format!("Channel {}", i + 1),
                fader_db: match i {
                    0 => -16.0,
                    2 => -5.7,
                    _ => -144.0,
                },
                mute: false,
                solo: false,
                pan_width: if stereo { Some(1.0) } else { None },
                pan_rotate: if stereo { Some(0.0) } else { None },
                mix_buss_mode: None,
                input_fader_db: None,
                pan: 0.0,
                color_index: 13,
                channels: if stereo { 2 } else { 1 },
                input: Some(InputSectionState {
                    bank: Some(0),
                    preamp_gain_l: if has_preamp {
                        Some(if i == 1 { 20.0 } else { 0.0 })
                    } else {
                        None
                    },
                    preamp_gain_r: None,
                    phantom_l: if has_preamp { Some(false) } else { None },
                    phantom_r: None,
                    polarity_l: Some(false),
                    polarity_r: if stereo { Some(false) } else { None },
                    trim_l: Some(0.0),
                    trim_r: if stereo { Some(0.0) } else { None },
                }),
                sends: (0..8u16)
                    .map(|aux_index| SendState {
                        aux_index,
                        on: i < 3 && aux_index < 2,
                        level_db: if i < 3 && aux_index == 0 { -10.0 } else { -144.0 },
                        pan: Some(0.0),
                        src: Some(3),
                    })
                    .collect(),
                matrix_inputs: Vec::new(),
            }
        })
        .collect();
    for i in 0..8u16 {
        let mut s = StripState::basic(
            TrackId { track_type: 2, index: i },
            format!("FX {}", i + 1),
            -6.0,
            false,
            false,
            0.0,
        );
        s.mix_buss_mode = Some(false);
        s.input_fader_db = Some(0.0);
        strips.push(s);
    }
    for i in 0..8u16 {
        let mut s = StripState::basic(
            TrackId { track_type: 6, index: i },
            format!("Mtx {}", i + 1),
            -12.0,
            false,
            false,
            0.0,
        );
        s.matrix_inputs = (0..12u8)
            .map(|slot| MatrixInputState {
                slot,
                bypass: false,
                gain_db: if slot == 0 && i == 0 { 0.0 } else { -144.0 },
            })
            .collect();
        strips.push(s);
    }
    for i in 0..16u16 {
        strips.push(StripState::basic(
            TrackId { track_type: 12, index: i },
            format!("Link {}", i + 1),
            0.0,
            false,
            false,
            0.0,
        ));
    }
    strips.push(StripState {
        id: TrackId { track_type: 3, index: 0 },
        name: "LR".into(),
        fader_db: -7.0,
        mute: false,
        solo: false,
        pan: 0.0,
        pan_width: None,
        pan_rotate: None,
        mix_buss_mode: None,
        input_fader_db: None,
        color_index: 8,
        channels: 2,
        input: Some(InputSectionState {
            trim_l: Some(0.0),
            trim_r: Some(0.0),
            ..InputSectionState::default()
        }),
        sends: Vec::new(),
        matrix_inputs: Vec::new(),
    });
    // Cue (tt=7, idx=0) and Talkback (tt=8, idx=0) strips (cleanly separate from Mixer 1/2 layers)
    let mut cue_strip = StripState::basic(
        TrackId { track_type: 7, index: 0 },
        "Cue",
        0.0,
        false,
        false,
        0.0,
    );
    cue_strip.color_index = 10;
    strips.push(cue_strip);

    let mut tb_strip = StripState::basic(
        TrackId { track_type: 8, index: 0 },
        "Talkback",
        -6.0,
        true,
        false,
        0.0,
    );
    tb_strip.channels = 1;
    tb_strip.color_index = 24;
    strips.push(tb_strip);

    store.seed_strips(strips);

    // Pre-populate realistic Partial WMSD Rack, plugin params, Filter/Dyn/EQ, Cue & Talkback state
    seed_track_dsp_and_rack(&store, TrackId { track_type: 0, index: 0 }, true);
    seed_track_dsp_and_rack(&store, TrackId { track_type: 0, index: 1 }, false);
    seed_track_dsp_and_rack(&store, TrackId { track_type: 0, index: 2 }, false);
    seed_track_dsp_and_rack(&store, TrackId { track_type: 3, index: 0 }, false);

    // Cue Monitor/Cue mode controls (tt=7, group=11/12)
    store.set_wmsd_value(
        WmsdAddr { tt: 7, track: 0, group: 11, sec_type: -1, sec_idx: -1, cid: 0 },
        0,
        0.0,
        "Off",
    );
    store.set_wmsd_value(
        WmsdAddr { tt: 7, track: 0, group: 11, sec_type: -1, sec_idx: -1, cid: 1 },
        3,
        -20.0,
        "-20.0",
    );
    store.set_wmsd_value(
        WmsdAddr { tt: 7, track: 0, group: 12, sec_type: -1, sec_idx: -1, cid: 0 },
        0,
        0.0,
        "PFL",
    );
    // Talkback controls (tt=8, group=14)
    store.set_wmsd_value(
        WmsdAddr { tt: 8, track: 0, group: 14, sec_type: -1, sec_idx: -1, cid: 0 },
        0,
        0.0,
        "Off",
    );
    store.set_wmsd_value(
        WmsdAddr { tt: 8, track: 0, group: 14, sec_type: -1, sec_idx: -1, cid: 1 },
        0,
        0.0,
        "Preset 1",
    );
    store.set_aux_buses(
        (0..8u16)
            .map(|i| AuxBusInfo {
                aux_index: i,
                track: TrackId { track_type: 2, index: i },
                name: format!("FX {}", i + 1),
                channels: 2,
                color_index: 2,
            })
            .collect(),
    );
    store.set_scenes(ScenesState {
        list: vec![
            SceneInfo { index: 0, name: "01 Opening".into() },
            SceneInfo { index: 1, name: "02 Acoustic Set".into() },
            SceneInfo { index: 2, name: "03 Full Band".into() },
            SceneInfo { index: 3, name: "04 Encore".into() },
        ],
        current: Some(0),
    });
    let mut m1_page1 = vec![None; 16];
    m1_page1[0] = Some(TrackId { track_type: 0, index: 0 });
    m1_page1[1] = Some(TrackId { track_type: 0, index: 1 });
    m1_page1[2] = Some(TrackId { track_type: 0, index: 2 });
    m1_page1[14] = Some(TrackId { track_type: 2, index: 0 });
    m1_page1[15] = Some(TrackId { track_type: 12, index: 0 });
    let mut m2_page1 = vec![None; 16];
    m2_page1[0] = Some(TrackId { track_type: 2, index: 0 });
    m2_page1[1] = Some(TrackId { track_type: 2, index: 1 });
    m2_page1[8] = Some(TrackId { track_type: 6, index: 0 });
    m2_page1[9] = Some(TrackId { track_type: 6, index: 1 });
    store.set_custom_layouts(CustomLayoutsState {
        mixer1: vec![
            CustomLayerDef { name: "FOH Mains".into(), slots: m1_page1 },
            CustomLayerDef { name: "Page-2".into(), slots: vec![None; 16] },
        ],
        mixer2: vec![
            CustomLayerDef { name: "FX & Matrix".into(), slots: m2_page1 },
            CustomLayerDef { name: "Page-2".into(), slots: vec![None; 16] },
        ],
    });
    let mut sim_routes = Vec::new();
    for i in 0..16u16 {
        sim_routes.push(InternalRoute {
            src: TrackId { track_type: 0, index: i },
            dst: TrackId { track_type: 3, index: 0 },
            dst_slot: None,
            tap_point: None,
        });
    }
    for i in 0..3u16 {
        sim_routes.push(InternalRoute {
            src: TrackId { track_type: 0, index: i },
            dst: TrackId { track_type: 12, index: 0 },
            dst_slot: None,
            tap_point: None,
        });
    }
    for i in 3..5u16 {
        sim_routes.push(InternalRoute {
            src: TrackId { track_type: 0, index: i },
            dst: TrackId { track_type: 12, index: 1 },
            dst_slot: None,
            tap_point: None,
        });
    }
    sim_routes.push(InternalRoute {
        src: TrackId { track_type: 3, index: 0 },
        dst: TrackId { track_type: 6, index: 0 },
        dst_slot: Some(0),
        tap_point: Some(3),
    });
    store.set_routes(sim_routes);

    let backend = Arc::new(StoreOnlyBackend::new(Arc::clone(&store)));
    let server = YourRemoteServerHandle::start(
        port,
        Arc::clone(&probe),
        Arc::clone(&store),
        backend,
        || {},
    )
    .expect("failed to start YourRemote simulator server");

    println!(
        "YourRemote simulator listening on https://127.0.0.1:{} (WebTransport + WebSocket fallback)",
        server.port()
    );
    println!("Ephemeral ECDSA P-256 SHA-256: {}", server.cert_sha256_hex());

    let start = Instant::now();
    loop {
        let t = start.elapsed().as_secs_f32();
        let mut samples: Vec<MeterExtSample> = (0..64u16)
            .map(|i| {
                let phase = t * (2.2 + (i as f32) * 0.19) + (i as f32) * 0.7;
                let wave_l = (phase.sin() * 0.5 + 0.5).powf(1.6);
                let wave_r = ((phase + 0.35).sin() * 0.5 + 0.5).powf(1.6);
                let db_l = -58.0 + wave_l * 59.0;
                let db_r = -58.0 + wave_r * 59.0;
                let in_l = (db_l + 3.0).min(0.5);
                let in_r = (db_r + 3.0).min(0.5);
                let comp_gr = if db_l > -18.0 { -((db_l + 18.0) * 0.45) } else { 0.0 };
                let gate_gr = if db_l < -42.0 { -18.0 } else { 0.0 };
                let lim_gr = if db_l > -2.0 { -(db_l + 2.0) } else { 0.0 };
                let comb_gr = (comp_gr + gate_gr + lim_gr).clamp(-60.0, 0.0);
                MeterExtSample {
                    track: TrackId { track_type: 0, index: i },
                    db_l,
                    db_r,
                    clip_l: db_l >= -0.3,
                    clip_r: db_r >= -0.3,
                    in_l,
                    in_r,
                    in_clip_l: in_l >= -0.3,
                    in_clip_r: in_r >= -0.3,
                    gate_gr,
                    comp_gr,
                    lim_gr,
                    comb_gr,
                    automix_gr: if i < 4 { -(wave_l * 3.5) } else { 0.0 },
                }
            })
            .collect();
        samples.push(MeterExtSample {
            track: TrackId { track_type: 3, index: 0 },
            db_l: -12.0 + (t * 1.9).sin() * 10.0,
            db_r: -13.0 + (t * 1.9 + 0.3).sin() * 10.0,
            clip_l: false,
            clip_r: false,
            in_l: -10.0 + (t * 1.9).sin() * 9.0,
            in_r: -11.0 + (t * 1.9 + 0.3).sin() * 9.0,
            in_clip_l: false,
            in_clip_r: false,
            gate_gr: 0.0,
            comp_gr: -((t * 1.9).sin().max(0.0) * 3.2),
            lim_gr: -((t * 1.9).sin().max(0.0) * 0.8),
            comb_gr: -((t * 1.9).sin().max(0.0) * 4.0),
            automix_gr: 0.0,
        });
        samples.push(MeterExtSample {
            track: TrackId { track_type: 7, index: 0 },
            db_l: -18.0 + (t * 1.5).sin() * 6.0,
            db_r: -18.5 + (t * 1.5 + 0.2).sin() * 6.0,
            clip_l: false,
            clip_r: false,
            in_l: -144.0,
            in_r: -144.0,
            in_clip_l: false,
            in_clip_r: false,
            gate_gr: 0.0,
            comp_gr: 0.0,
            lim_gr: 0.0,
            comb_gr: 0.0,
            automix_gr: 0.0,
        });
        samples.push(MeterExtSample {
            track: TrackId { track_type: 8, index: 0 },
            db_l: -52.0,
            db_r: -52.0,
            clip_l: false,
            clip_r: false,
            in_l: -48.0,
            in_r: -144.0,
            in_clip_l: false,
            in_clip_r: false,
            gate_gr: 0.0,
            comp_gr: 0.0,
            lim_gr: 0.0,
            comb_gr: 0.0,
            automix_gr: 0.0,
        });
        store.update_ext_meters(&samples);
        probe.record_param_changed(Some(0x1b7a));
        thread::sleep(Duration::from_millis(33));
    }
}
