use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use futures_util::stream::FuturesUnordered;
use futures_util::Stream;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc};

use yourremote_core::{
    filter_wmsd_events, is_wmsd_write_allowed, ClientReliableMsg, MeterExtSample, MeterSample,
    MixerBackend, MixerOp, MixerStore, ProbeState, ServerReliableMsg, TrackId, WmsdAddr,
    WmsdSubscription, MAX_WMSD_BATCH,
};

use crate::cert::EphemeralTlsCert;
use crate::lv1_assets::Lv1AssetStore;

/// Per-connection client subscription state for meters, live WMSD events, and plugin RTA graph.
#[derive(Debug, Default, Clone)]
pub struct ClientSessionState {
    pub subscribed_tracks: Vec<TrackId>,
    pub use_ext_meters: bool,
    pub wmsd_subs: Vec<WmsdSubscription>,
    pub plugin_graph_sub: Option<(TrackId, u8)>,
}

/// Filter an outgoing broadcast message for a specific client's live WMSD subscriptions.
/// Returns `None` if a `WmsdChanged` batch has zero events matching this client.
pub fn filter_broadcast_for_client(
    msg: ServerReliableMsg,
    wmsd_subs: &[WmsdSubscription],
) -> Option<ServerReliableMsg> {
    match msg {
        ServerReliableMsg::WmsdChanged { events } => {
            let filtered = filter_wmsd_events(wmsd_subs, &events);
            if filtered.is_empty() {
                None
            } else {
                Some(ServerReliableMsg::WmsdChanged { events: filtered })
            }
        }
        other => Some(other),
    }
}

const MAX_CONCURRENT_REQUESTS_PER_CLIENT: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum RequestLane {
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
    TrackDiscrete(TrackId),
    GlobalControl,
    WmsdWrite(WmsdAddr),
    PluginSlot(TrackId, u8),
}

fn request_lane(msg: &ClientReliableMsg) -> Option<RequestLane> {
    match msg {
        ClientReliableMsg::Command { op, .. } => Some(match op {
            MixerOp::SetFader { track, .. } => RequestLane::Fader(*track),
            MixerOp::SetInputFader { track, .. } => RequestLane::InputFader(*track),
            MixerOp::SetPan { track, .. } => RequestLane::Pan(*track),
            MixerOp::SetPanWidth { track, .. } => RequestLane::PanWidth(*track),
            MixerOp::SetPanRotate { track, .. } => RequestLane::PanRotate(*track),
            MixerOp::SetPreampGain { track, leg, .. } => RequestLane::PreampGain(*track, *leg),
            MixerOp::SetTrim { track, leg, .. } => RequestLane::Trim(*track, *leg),
            MixerOp::SetSendLevel {
                track, aux_index, ..
            } => RequestLane::SendLevel(*track, *aux_index),
            MixerOp::SetSendPan {
                track, aux_index, ..
            } => RequestLane::SendPan(*track, *aux_index),
            MixerOp::SetMatrixInputGain { track, slot, .. } => {
                RequestLane::MatrixInputGain(*track, *slot)
            }
            other => match other.track() {
                Some(track) => RequestLane::TrackDiscrete(track),
                None => RequestLane::GlobalControl,
            },
        }),
        ClientReliableMsg::WmsdSet { addr, .. } => Some(RequestLane::WmsdWrite(*addr)),
        ClientReliableMsg::WmsdSetPluginAlgParam { track, slot, .. }
        | ClientReliableMsg::WmsdPluginPresetAction { track, slot, .. }
        | ClientReliableMsg::WmsdLoadPlugin { track, slot, .. }
        | ClientReliableMsg::WmsdRemovePlugin { track, slot, .. } => {
            Some(RequestLane::PluginSlot(*track, *slot))
        }
        _ => None,
    }
}

fn is_instant_session_msg(msg: &ClientReliableMsg) -> bool {
    matches!(
        msg,
        ClientReliableMsg::Sync { .. }
            | ClientReliableMsg::SubscribeMeters { .. }
            | ClientReliableMsg::SubscribeExtMeters { .. }
            | ClientReliableMsg::Ping { .. }
            | ClientReliableMsg::WmsdSubscribe { .. }
            | ClientReliableMsg::SubscribePluginGraph { .. }
            | ClientReliableMsg::DialogReply { .. }
    )
}

type InFlightFuture =
    Pin<Box<dyn Future<Output = (Option<RequestLane>, Vec<ServerReliableMsg>)> + Send>>;

pub struct RequestStream {
    state: Arc<AppState>,
    client: u64,
    rx: mpsc::Receiver<(Instant, ClientReliableMsg)>,
    rx_closed: bool,
    session: ClientSessionState,
    deferred: VecDeque<(Instant, ClientReliableMsg)>,
    active_lanes: HashSet<RequestLane>,
    in_flight: FuturesUnordered<InFlightFuture>,
}

impl RequestStream {
    fn handle_instant_msg(&mut self, msg: ClientReliableMsg) -> Vec<ServerReliableMsg> {
        match msg {
            ClientReliableMsg::Sync { last_rev: _ } => {
                self.state.backend.request_resync();
                vec![self.state.make_snapshot()]
            }
            ClientReliableMsg::SubscribeMeters { tracks } => {
                self.session.subscribed_tracks = tracks.clone();
                self.session.use_ext_meters = false;
                self.state.update_client_meters(self.client, tracks);
                Vec::new()
            }
            ClientReliableMsg::SubscribeExtMeters { tracks } => {
                self.session.subscribed_tracks = tracks.clone();
                self.session.use_ext_meters = true;
                self.state.update_client_meters(self.client, tracks);
                Vec::new()
            }
            ClientReliableMsg::Ping { ts_ms } => vec![ServerReliableMsg::Pong {
                ts_ms,
                server_rev: self.state.store.rev(),
            }],
            ClientReliableMsg::WmsdSubscribe { mut subs } => {
                subs.truncate(64);
                self.session.wmsd_subs = subs.clone();
                self.state.update_client_wmsd_subs(self.client, subs);
                Vec::new()
            }
            ClientReliableMsg::SubscribePluginGraph { track, slot } => {
                self.session.plugin_graph_sub = match (track, slot) {
                    (Some(t), Some(s)) if s < 8 => Some((t, s)),
                    _ => None,
                };
                Vec::new()
            }
            ClientReliableMsg::DialogReply { dialog_id, result } => {
                let _ = self.state.backend.reply_dialog(dialog_id, result);
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn dispatch_ready(&mut self) -> Option<Vec<ServerReliableMsg>> {
        let mut idx = 0;
        while idx < self.deferred.len()
            && self.in_flight.len() < MAX_CONCURRENT_REQUESTS_PER_CLIENT
        {
            let lane = request_lane(&self.deferred[idx].1);
            if lane.as_ref().is_some_and(|l| self.active_lanes.contains(l)) {
                idx += 1;
                continue;
            }
            let (at, msg) = self.deferred.remove(idx).expect("checked bounds");
            // Do not replay a backlog of old controls after a long modal wait or plugin load.
            // Reply with an explicit expiration error so the client resyncs without dropping the socket.
            if at.elapsed() >= Duration::from_secs(2) {
                if let Some(reply) = expired_write_reply(&msg, self.state.store.rev()) {
                    return Some(vec![reply]);
                }
            }
            if let Some(ref l) = lane {
                self.active_lanes.insert(l.clone());
            }
            let state = Arc::clone(&self.state);
            let client = self.client;
            let mut session_copy = self.session.clone();
            self.in_flight.push(Box::pin(async move {
                let replies = state.handle_client_msg(client, msg, &mut session_copy).await;
                (lane, replies)
            }));
        }
        None
    }
}

impl Stream for RequestStream {
    type Item = (Vec<ServerReliableMsg>, ClientSessionState);

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        // 1. Drain incoming messages (handling instant session/subscription/ping/sync immediately).
        while !self.rx_closed && self.deferred.len() < 128 {
            match self.rx.poll_recv(cx) {
                Poll::Ready(Some((at, msg))) => {
                    if is_instant_session_msg(&msg) {
                        let replies = self.handle_instant_msg(msg);
                        return Poll::Ready(Some((replies, self.session.clone())));
                    }
                    self.deferred.push_back((at, msg));
                }
                Poll::Ready(None) => {
                    self.rx_closed = true;
                    break;
                }
                Poll::Pending => break,
            }
        }

        // 2. Launch all non-conflicting deferred RPCs concurrently (up to per-client cap).
        if let Some(expired_replies) = self.dispatch_ready() {
            return Poll::Ready(Some((expired_replies, self.session.clone())));
        }

        // 3. Poll in-flight backend futures; releasing a lane immediately dispatches its next queued op.
        if !self.in_flight.is_empty() {
            match Pin::new(&mut self.in_flight).poll_next(cx) {
                Poll::Ready(Some((lane, replies))) => {
                    if let Some(l) = lane {
                        self.active_lanes.remove(&l);
                    }
                    return Poll::Ready(Some((replies, self.session.clone())));
                }
                Poll::Ready(None) | Poll::Pending => {}
            }
        }

        if self.rx_closed && self.deferred.is_empty() && self.in_flight.is_empty() {
            return Poll::Ready(None);
        }

        Poll::Pending
    }
}

// Per-connection concurrent RPC dispatcher, polled alongside socket input and broadcasts.
// Independent controls/faders/reads run concurrently up to MAX_CONCURRENT_REQUESTS_PER_CLIENT,
// while operations on the same control or plugin slot remain strictly FIFO-ordered.
// Dropping the connection drops queued and in-flight work, with no detached worker.
pub struct Requests {
    tx: mpsc::Sender<(Instant, ClientReliableMsg)>,
}

impl Requests {
    pub fn new(state: Arc<AppState>, client: u64) -> (Self, RequestStream) {
        let (tx, rx) = mpsc::channel::<(Instant, ClientReliableMsg)>(128);
        let stream = RequestStream {
            state,
            client,
            rx,
            rx_closed: false,
            session: ClientSessionState::default(),
            deferred: VecDeque::new(),
            active_lanes: HashSet::new(),
            in_flight: FuturesUnordered::new(),
        };
        (Self { tx }, stream)
    }

    pub fn submit(&self, state: &AppState, msg: ClientReliableMsg) -> bool {
        if let ClientReliableMsg::DialogReply { dialog_id, result } = msg {
            state.backend.reply_dialog(dialog_id, result);
            return true;
        }
        self.tx.try_send((Instant::now(), msg)).is_ok()
    }
}

fn expired_write_reply(msg: &ClientReliableMsg, rev: u64) -> Option<ServerReliableMsg> {
    let err = Some("Command timed out.".to_string());
    match *msg {
        ClientReliableMsg::Command { cmd_id, .. } => Some(ServerReliableMsg::Ack {
            cmd_id,
            ok: false,
            rev,
            error: err,
        }),
        ClientReliableMsg::WmsdSet { req_id, .. } => Some(ServerReliableMsg::WmsdSetResult {
            req_id,
            ok: false,
            error: err,
            entry: None,
        }),
        ClientReliableMsg::WmsdPluginPresetAction {
            req_id,
            track,
            slot,
            ..
        } => Some(ServerReliableMsg::WmsdPluginPresetActionResult {
            req_id,
            track,
            slot,
            ok: false,
            error: err,
            state: None,
        }),
        ClientReliableMsg::WmsdSetPluginAlgParam {
            req_id,
            track,
            slot,
            ..
        } => Some(ServerReliableMsg::WmsdPluginDisabledParams {
            req_id,
            track,
            slot,
            supported: false,
            disabled_params: Vec::new(),
            param_sub_seq: Default::default(),
            param_alg_states: Default::default(),
            param_image_idx: Default::default(),
        }),
        ClientReliableMsg::WmsdLoadPlugin {
            req_id,
            track,
            slot,
            ..
        }
        | ClientReliableMsg::WmsdRemovePlugin {
            req_id,
            track,
            slot,
        } => Some(ServerReliableMsg::WmsdRackOpResult {
            req_id,
            track,
            slot,
            ok: false,
            error: err,
        }),
        _ => None,
    }
}

// Subscribe before reading the snapshot. A snapshot supersedes already
// buffered deltas, but several distinct patches may share a newer revision.
pub struct Updates {
    rx: broadcast::Receiver<ServerReliableMsg>,
    snapshot_rev: u64,
}

impl Updates {
    pub fn new(state: &AppState) -> (Self, ServerReliableMsg) {
        let mut feed = Self {
            rx: state.delta_tx.subscribe(),
            snapshot_rev: 0,
        };
        let snapshot = state.make_snapshot();
        feed.observe(&snapshot);
        (feed, snapshot)
    }

    pub fn observe(&mut self, msg: &ServerReliableMsg) {
        if let ServerReliableMsg::Snapshot { rev, .. } = msg {
            self.snapshot_rev = *rev;
        }
    }

    pub async fn next(
        &mut self,
        state: &AppState,
        subs: &[WmsdSubscription],
    ) -> Option<ServerReliableMsg> {
        loop {
            let msg = match self.rx.recv().await {
                Ok(ServerReliableMsg::Delta { rev, .. }) if rev <= self.snapshot_rev => continue,
                Ok(ServerReliableMsg::Snapshot { rev, .. }) if rev < self.snapshot_rev => continue,
                Ok(msg) => msg,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    self.rx = self.rx.resubscribe();
                    state.make_snapshot()
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            };
            self.observe(&msg);
            if let Some(filtered) = filter_broadcast_for_client(msg, subs) {
                return Some(filtered);
            }
        }
    }
}

/// Shared server state accessed by both WebTransport and WebSocket sessions.
pub struct AppState {
    pub port: u16,
    pub cert: EphemeralTlsCert,
    pub probe: Arc<ProbeState>,
    pub store: Arc<MixerStore>,
    pub backend: Arc<dyn MixerBackend>,
    pub lv1_assets: Arc<Lv1AssetStore>,
    pub ui_override_dir: Option<PathBuf>,
    pub delta_tx: broadcast::Sender<ServerReliableMsg>,
    pub next_client_id: AtomicU64,
    pub subscription_lock: Mutex<()>,
    pub client_meters: Mutex<HashMap<u64, Vec<TrackId>>>,
}

impl AppState {
    pub fn next_client_id(&self) -> u64 {
        self.next_client_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn make_hello(&self, transport: &str) -> ServerReliableMsg {
        self.arm_wmsd_change_sink();
        ServerReliableMsg::Hello {
            protocol_version: 1,
            transport: transport.to_string(),
            rev: self.store.rev(),
            probe: self.probe.snapshot(),
        }
    }

    fn arm_wmsd_change_sink(&self) {
        let tx = self.delta_tx.clone();
        self.backend.set_wmsd_change_sink(Arc::new(move |events| {
            if !events.is_empty() {
                let _ = tx.send(ServerReliableMsg::WmsdChanged { events });
            }
        }));
    }

    pub fn make_snapshot(&self) -> ServerReliableMsg {
        let snap = self.store.full_snapshot();
        ServerReliableMsg::Snapshot {
            rev: snap.rev,
            lv1_ready: snap.lv1_ready,
            strips: snap.strips,
            mute_groups: snap.mute_groups,
            global: snap.global,
            scenes: snap.scenes,
            custom_layouts: snap.custom_layouts,
            spill_groups: snap.spill_groups,
            aux_buses: snap.aux_buses,
            routes: snap.routes,
            patch: snap.patch,
            session_plugins: snap.session_plugins,
            show_filters: snap.show_filters,
            session_info: snap.session_info,
            system_health: snap.system_health,
            mixer_settings: snap.mixer_settings,
            user_keys: snap.user_keys,
        }
    }

    pub fn update_client_meters(&self, client_id: u64, tracks: Vec<TrackId>) {
        let Ok(_guard) = self.subscription_lock.lock() else {
            return;
        };
        let union = {
            let Ok(mut map) = self.client_meters.lock() else {
                return;
            };
            if tracks.is_empty() {
                map.remove(&client_id);
            } else {
                map.insert(client_id, tracks);
            }
            let mut set = BTreeSet::new();
            for list in map.values() {
                for &id in list {
                    set.insert(id);
                }
            }
            set.into_iter().collect::<Vec<_>>()
        };
        self.backend.set_meter_subscriptions(&union);
    }

    pub fn update_client_wmsd_subs(&self, client_id: u64, subs: Vec<WmsdSubscription>) {
        let Ok(_guard) = self.subscription_lock.lock() else {
            return;
        };
        let union = self.store.update_client_wmsd_subs(client_id, subs);
        self.backend.set_wmsd_subscriptions(&union);
    }

    pub fn remove_client_meters(&self, client_id: u64) {
        self.update_client_meters(client_id, Vec::new());
        self.update_client_wmsd_subs(client_id, Vec::new());
    }

    pub async fn handle_client_msg(
        &self,
        client_id: u64,
        msg: ClientReliableMsg,
        session: &mut ClientSessionState,
    ) -> Vec<ServerReliableMsg> {
        match msg {
            ClientReliableMsg::Sync { last_rev: _ } => {
                self.backend.request_resync();
                vec![self.make_snapshot()]
            }
            ClientReliableMsg::SubscribeMeters { tracks } => {
                session.subscribed_tracks = tracks.clone();
                session.use_ext_meters = false;
                self.update_client_meters(client_id, tracks);
                Vec::new()
            }
            ClientReliableMsg::SubscribeExtMeters { tracks } => {
                session.subscribed_tracks = tracks.clone();
                session.use_ext_meters = true;
                self.update_client_meters(client_id, tracks);
                Vec::new()
            }
            ClientReliableMsg::Ping { ts_ms } => {
                vec![ServerReliableMsg::Pong {
                    ts_ms,
                    server_rev: self.store.rev(),
                }]
            }
            ClientReliableMsg::Command { cmd_id, op } => {
                let backend = Arc::clone(&self.backend);
                let result = tokio::task::spawn_blocking(move || backend.apply_op(&op))
                    .await
                    .unwrap_or_else(|e| Err(format!("backend task failed: {e}")));
                match result {
                    Ok(patches) => {
                        let rev = self.store.rev();
                        for patch in patches {
                            let _ = self.delta_tx.send(ServerReliableMsg::Delta { rev, patch });
                        }
                        vec![ServerReliableMsg::Ack {
                            cmd_id,
                            ok: true,
                            rev,
                            error: None,
                        }]
                    }
                    Err(err) => vec![ServerReliableMsg::Ack {
                        cmd_id,
                        ok: false,
                        rev: self.store.rev(),
                        error: Some(err),
                    }],
                }
            }
            ClientReliableMsg::WmsdBatchGet { req_id, mut items } => {
                items.truncate(MAX_WMSD_BATCH);
                let backend = Arc::clone(&self.backend);
                let entries = tokio::task::spawn_blocking(move || backend.wmsd_batch_get(&items))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                vec![ServerReliableMsg::WmsdBatchResult { req_id, entries }]
            }
            ClientReliableMsg::WmsdBatchGetProps { req_id, mut addrs } => {
                addrs.truncate(MAX_WMSD_BATCH);
                let backend = Arc::clone(&self.backend);
                let entries =
                    tokio::task::spawn_blocking(move || backend.wmsd_batch_get_props(&addrs))
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or_default();
                vec![ServerReliableMsg::WmsdPropsResult { req_id, entries }]
            }
            ClientReliableMsg::WmsdEnumPluginParams {
                req_id,
                track,
                slot,
            } => {
                let backend = Arc::clone(&self.backend);
                let snap = tokio::task::spawn_blocking(move || {
                    backend.wmsd_enum_plugin_params(track, slot)
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
                vec![ServerReliableMsg::WmsdPluginParams {
                    req_id,
                    track,
                    slot,
                    plugin_name: snap.plugin_name,
                    subcomp: snap.subcomp,
                    params: snap.params,
                    disabled_params: snap.disabled_params,
                    param_sub_seq: snap.param_sub_seq,
                    param_alg_states: snap.param_alg_states,
                    param_image_idx: snap.param_image_idx,
                }]
            }
            ClientReliableMsg::WmsdGetPluginDisabledParams {
                req_id,
                track,
                slot,
            } => {
                let backend = Arc::clone(&self.backend);
                let snap = tokio::task::spawn_blocking(move || {
                    backend.wmsd_get_plugin_disabled_params(track, slot)
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
                vec![ServerReliableMsg::WmsdPluginDisabledParams {
                    req_id,
                    track,
                    slot,
                    supported: snap.supported,
                    disabled_params: snap.disabled_params,
                    param_sub_seq: snap.param_sub_seq,
                    param_alg_states: snap.param_alg_states,
                    param_image_idx: snap.param_image_idx,
                }]
            }
            ClientReliableMsg::WmsdSetPluginAlgParam {
                req_id,
                track,
                slot,
                param_name,
                real_world,
            } => {
                let backend = Arc::clone(&self.backend);
                let snap = tokio::task::spawn_blocking(move || {
                    backend.wmsd_set_plugin_alg_param(track, slot, &param_name, real_world)
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
                vec![ServerReliableMsg::WmsdPluginDisabledParams {
                    req_id,
                    track,
                    slot,
                    supported: snap.supported,
                    disabled_params: snap.disabled_params,
                    param_sub_seq: snap.param_sub_seq,
                    param_alg_states: snap.param_alg_states,
                    param_image_idx: snap.param_image_idx,
                }]
            }
            ClientReliableMsg::WmsdGetPluginGraphData {
                req_id,
                track,
                slot,
            } => {
                let backend = Arc::clone(&self.backend);
                let gd = tokio::task::spawn_blocking(move || {
                    backend.wmsd_get_plugin_graph_data(track, slot)
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
                vec![ServerReliableMsg::WmsdPluginGraphData {
                    req_id,
                    track,
                    slot,
                    supported: gd.supported,
                    sample_rate: gd.sample_rate,
                    curves: gd.curves,
                }]
            }
            ClientReliableMsg::WmsdGetPluginPresets {
                req_id,
                track,
                slot,
            } => {
                let backend = Arc::clone(&self.backend);
                let state = tokio::task::spawn_blocking(move || {
                    backend.wmsd_get_plugin_presets(track, slot)
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
                vec![ServerReliableMsg::WmsdPluginPresets {
                    req_id,
                    track,
                    slot,
                    state,
                }]
            }
            ClientReliableMsg::WmsdPluginPresetAction {
                req_id,
                track,
                slot,
                action,
            } => {
                let backend = Arc::clone(&self.backend);
                let res = tokio::task::spawn_blocking(move || {
                    backend.wmsd_plugin_preset_action(track, slot, action)
                })
                .await
                .map_err(|e| format!("preset action task failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok(state) => vec![ServerReliableMsg::WmsdPluginPresetActionResult {
                        req_id,
                        track,
                        slot,
                        ok: true,
                        error: None,
                        state: Some(state),
                    }],
                    Err(err) => vec![ServerReliableMsg::WmsdPluginPresetActionResult {
                        req_id,
                        track,
                        slot,
                        ok: false,
                        error: Some(err),
                        state: None,
                    }],
                }
            }
            ClientReliableMsg::WmsdSet {
                req_id,
                addr,
                mode,
                value,
                text,
            } => {
                if !is_wmsd_write_allowed(&addr) {
                    return vec![ServerReliableMsg::WmsdSetResult {
                        req_id,
                        ok: false,
                        error: Some(format!(
                            "WMSD write rejected by server guard (group={}, cid={})",
                            addr.group, addr.cid
                        )),
                        entry: None,
                    }];
                }
                if let Some(v) = value {
                    if !v.is_finite() {
                        return vec![ServerReliableMsg::WmsdSetResult {
                            req_id,
                            ok: false,
                            error: Some("Invalid parameter value.".into()),
                            entry: None,
                        }];
                    }
                }
                if value.is_none() && text.is_none() {
                    return vec![ServerReliableMsg::WmsdSetResult {
                        req_id,
                        ok: false,
                        error: Some("Missing parameter value.".into()),
                        entry: None,
                    }];
                }
                let backend = Arc::clone(&self.backend);
                let res = tokio::task::spawn_blocking(move || {
                    backend.wmsd_set(&addr, mode, value, text.as_deref())
                })
                .await
                .unwrap_or_else(|e| Err(format!("backend task failed: {e}")));
                match res {
                    Ok(entry) => {
                        let _ = self.delta_tx.send(ServerReliableMsg::WmsdChanged {
                            events: vec![entry.clone()],
                        });
                        vec![ServerReliableMsg::WmsdSetResult {
                            req_id,
                            ok: true,
                            error: None,
                            entry: Some(entry),
                        }]
                    }
                    Err(err) => vec![ServerReliableMsg::WmsdSetResult {
                        req_id,
                        ok: false,
                        error: Some(err),
                        entry: None,
                    }],
                }
            }
            ClientReliableMsg::WmsdSubscribe { mut subs } => {
                subs.truncate(64);
                session.wmsd_subs = subs.clone();
                self.update_client_wmsd_subs(client_id, subs);
                Vec::new()
            }
            ClientReliableMsg::WmsdListAvailablePlugins {
                req_id,
                track,
                slot,
            } => {
                let backend = Arc::clone(&self.backend);
                let plugins = tokio::task::spawn_blocking(move || {
                    backend.wmsd_list_available_plugins(track, slot)
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
                vec![ServerReliableMsg::WmsdAvailablePlugins {
                    req_id,
                    track,
                    slot,
                    plugins,
                }]
            }
            ClientReliableMsg::WmsdLoadPlugin {
                req_id,
                track,
                slot,
                plugin_index,
                plugin_name,
            } => {
                let backend = Arc::clone(&self.backend);
                let res = tokio::task::spawn_blocking(move || {
                    backend.wmsd_load_plugin(track, slot, plugin_index, &plugin_name)
                })
                .await
                .unwrap_or_else(|e| Err(format!("backend task failed: {e}")));
                match res {
                    Ok(()) => vec![ServerReliableMsg::WmsdRackOpResult {
                        req_id,
                        track,
                        slot,
                        ok: true,
                        error: None,
                    }],
                    Err(err) => vec![ServerReliableMsg::WmsdRackOpResult {
                        req_id,
                        track,
                        slot,
                        ok: false,
                        error: Some(err),
                    }],
                }
            }
            ClientReliableMsg::WmsdRemovePlugin {
                req_id,
                track,
                slot,
            } => {
                let backend = Arc::clone(&self.backend);
                let res =
                    tokio::task::spawn_blocking(move || backend.wmsd_remove_plugin(track, slot))
                        .await
                        .unwrap_or_else(|e| Err(format!("backend task failed: {e}")));
                match res {
                    Ok(()) => vec![ServerReliableMsg::WmsdRackOpResult {
                        req_id,
                        track,
                        slot,
                        ok: true,
                        error: None,
                    }],
                    Err(err) => vec![ServerReliableMsg::WmsdRackOpResult {
                        req_id,
                        track,
                        slot,
                        ok: false,
                        error: Some(err),
                    }],
                }
            }
            ClientReliableMsg::SubscribePluginGraph { track, slot } => {
                session.plugin_graph_sub = match (track, slot) {
                    (Some(t), Some(s)) if s < 8 => Some((t, s)),
                    _ => None,
                };
                Vec::new()
            }
            ClientReliableMsg::DialogReply { dialog_id, result } => {
                // Deliver directly on the Tokio thread — never queue onto LV1's driver thread
                // because LV1 is synchronously waiting inside the intercepted MessageBoxW hook.
                let _ = self.backend.reply_dialog(dialog_id, result);
                Vec::new()
            }
        }
    }

    pub fn read_meters_for(&self, subscribed_tracks: &[TrackId]) -> Vec<MeterSample> {
        if subscribed_tracks.is_empty() {
            return Vec::new();
        }
        self.store.read_meters(Some(subscribed_tracks))
    }

    pub fn read_ext_meters_for(&self, subscribed_tracks: &[TrackId]) -> Vec<MeterExtSample> {
        if subscribed_tracks.is_empty() {
            return Vec::new();
        }
        self.store.read_ext_meters(Some(subscribed_tracks))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yourremote_core::{
        StoreOnlyBackend, StripState, WmsdAddr, WmsdPropsEntry, WmsdQueryItem,
    };

    fn make_test_state() -> (Arc<AppState>, Arc<MixerStore>) {
        let cert = EphemeralTlsCert::generate().expect("cert");
        let probe = Arc::new(ProbeState::new("test.log"));
        let store = Arc::new(MixerStore::new());
        let ch0 = TrackId {
            track_type: 0,
            index: 0,
        };
        store.seed_strips(vec![StripState::basic(ch0, "Vox", -4.0, false, false, 0.0)]);
        let param0 = WmsdAddr {
            tt: 0,
            track: 0,
            group: 4,
            sec_type: 2,
            sec_idx: 0,
            cid: 11,
        };
        store.set_wmsd_value(
            WmsdAddr {
                sec_idx: -1,
                cid: 6,
                ..param0
            },
            0,
            1.0,
            "EMO-Q4",
        );
        store.set_wmsd_value(
            WmsdAddr {
                sec_idx: -1,
                cid: 1,
                ..param0
            },
            0,
            1.0,
            "MQ4S",
        );
        store.set_wmsd_value(param0, 0, 220.0, "92");
        store.set_wmsd_props(WmsdPropsEntry {
            addr: param0,
            ok: true,
            name: "Band1 Frq-L".into(),
            min: 16.0,
            max: 21357.0,
            step: 1.0,
            flags: 0,
            num_steps: 0,
        });

        let backend: Arc<dyn MixerBackend> = Arc::new(StoreOnlyBackend::new(Arc::clone(&store)));
        let (delta_tx, _) = broadcast::channel(64);
        let state = Arc::new(AppState {
            port: 0,
            cert,
            probe,
            store: Arc::clone(&store),
            backend,
            lv1_assets: Arc::new(Lv1AssetStore::discover()),
            ui_override_dir: None,
            delta_tx,
            next_client_id: AtomicU64::new(1),
            subscription_lock: Mutex::new(()),
            client_meters: Mutex::new(HashMap::new()),
        });
        (state, store)
    }

    #[test]
    fn concurrent_meter_clients_commit_the_union_and_disconnect_independently() {
        #[derive(Default)]
        struct Recorder(Mutex<Vec<TrackId>>);
        impl MixerBackend for Recorder {
            fn apply_op(
                &self,
                _: &yourremote_core::MixerOp,
            ) -> Result<Vec<yourremote_core::StatePatch>, String> {
                unreachable!()
            }

            fn set_meter_subscriptions(&self, tracks: &[TrackId]) {
                // Widen the interval between computing and committing the first union.
                if tracks.len() == 1 {
                    std::thread::sleep(Duration::from_millis(10));
                }
                *self.0.lock().unwrap() = tracks.to_vec();
            }
        }
        let (mut state, _) = make_test_state();
        let recorder = Arc::new(Recorder::default());
        Arc::get_mut(&mut state).unwrap().backend = recorder.clone();
        let tracks = [0, 1].map(|index| TrackId {
            track_type: 0,
            index,
        });
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for id in 0..2 {
                let (state, barrier) = (&state, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    state.update_client_meters(id, vec![tracks[id as usize]]);
                });
            }
        });
        assert_eq!(*recorder.0.lock().unwrap(), tracks);
        state.remove_client_meters(0);
        assert_eq!(*recorder.0.lock().unwrap(), [tracks[1]]);
    }

    #[tokio::test]
    async fn lag_replaces_stale_deltas_with_snapshot_and_keeps_newer_changes() {
        use yourremote_core::StatePatch;
        let (state, store) = make_test_state();
        let (mut updates, _) = Updates::new(&state);
        let old = store.rev();
        let publish = |rev, group| {
            state
                .delta_tx
                .send(ServerReliableMsg::Delta {
                    rev,
                    patch: StatePatch::MuteGroupUpdated { group, muted: true },
                })
                .unwrap();
        };
        for _ in 0..70 {
            publish(old, 0);
        }
        store.set_mute_group_force(1, true).unwrap();
        let rev = store.rev();
        assert!(matches!(updates.next(&state, &[]).await,
            Some(ServerReliableMsg::Snapshot { rev: r, mute_groups, .. }) if r == rev && mute_groups[1]));
        publish(rev, 1);
        publish(rev + 1, 2);
        publish(rev + 1, 3);
        for expected in [2, 3] {
            let msg = tokio::time::timeout(Duration::from_secs(1), updates.next(&state, &[]))
                .await
                .unwrap();
            assert!(matches!(msg, Some(ServerReliableMsg::Delta {
                patch: StatePatch::MuteGroupUpdated { group, .. }, ..
            }) if group == expected));
        }
    }

    #[test]
    fn expired_write_replies_with_error_without_dropping_session() {
        let rev = 42;
        let cmd_reply = expired_write_reply(
            &ClientReliableMsg::Command {
                cmd_id: 7,
                op: yourremote_core::MixerOp::ClearAllSolos,
            },
            rev,
        );
        assert!(matches!(
            cmd_reply,
            Some(ServerReliableMsg::Ack {
                cmd_id: 7,
                ok: false,
                rev: 42,
                error: Some(_),
            })
        ));
        let set_reply = expired_write_reply(
            &ClientReliableMsg::WmsdSet {
                req_id: 9,
                addr: WmsdAddr {
                    tt: 0,
                    track: 0,
                    group: 3,
                    sec_type: 0,
                    sec_idx: -1,
                    cid: 1,
                },
                mode: 0,
                value: Some(1.0),
                text: None,
            },
            rev,
        );
        assert!(matches!(
            set_reply,
            Some(ServerReliableMsg::WmsdSetResult {
                req_id: 9,
                ok: false,
                ..
            })
        ));
        assert!(expired_write_reply(&ClientReliableMsg::Sync { last_rev: None }, rev).is_none());
    }

    #[tokio::test]
    async fn requests_run_distinct_faders_concurrently_and_serialize_same_fader() {
        use futures_util::StreamExt;
        use std::sync::Barrier;

        struct BarrierBackend {
            barrier: Arc<Barrier>,
            order: Arc<Mutex<Vec<(u16, f32)>>>,
        }

        impl MixerBackend for BarrierBackend {
            fn set_meter_subscriptions(&self, _tracks: &[TrackId]) {}
            fn apply_op(&self, op: &MixerOp) -> Result<Vec<yourremote_core::StatePatch>, String> {
                if let MixerOp::SetFader { track, db } = op {
                    if *db < 0.0 {
                        // Two distinct tracks must enter concurrently to pass this barrier.
                        self.barrier.wait();
                    }
                    self.order.lock().unwrap().push((track.index, *db));
                }
                Ok(Vec::new())
            }
        }

        let order = Arc::new(Mutex::new(Vec::new()));
        let backend: Arc<dyn MixerBackend> = Arc::new(BarrierBackend {
            barrier: Arc::new(Barrier::new(2)),
            order: Arc::clone(&order),
        });
        let store = Arc::new(MixerStore::new());
        let (delta_tx, _) = broadcast::channel(64);
        let state = Arc::new(AppState {
            port: 0,
            cert: EphemeralTlsCert::generate().unwrap(),
            probe: Arc::new(ProbeState::new("test")),
            store,
            backend,
            lv1_assets: Arc::new(Lv1AssetStore::discover()),
            ui_override_dir: None,
            delta_tx,
            next_client_id: AtomicU64::new(1),
            subscription_lock: Mutex::new(()),
            client_meters: Mutex::new(HashMap::new()),
        });

        let (requests, mut replies) = Requests::new(Arc::clone(&state), 1);
        let ch0 = TrackId { track_type: 0, index: 0 };
        let ch1 = TrackId { track_type: 0, index: 1 };

        // Submit two distinct faders (must run concurrently to clear Barrier(2)),
        // plus a second write on ch0 (must wait strictly behind ch0's first write),
        // plus an instant Ping (must not wait behind anything).
        assert!(requests.submit(
            &state,
            ClientReliableMsg::Command {
                cmd_id: 1,
                op: MixerOp::SetFader { track: ch0, db: -10.0 },
            }
        ));
        assert!(requests.submit(
            &state,
            ClientReliableMsg::Command {
                cmd_id: 2,
                op: MixerOp::SetFader { track: ch0, db: 2.0 },
            }
        ));
        assert!(requests.submit(
            &state,
            ClientReliableMsg::Command {
                cmd_id: 3,
                op: MixerOp::SetFader { track: ch1, db: -5.0 },
            }
        ));
        assert!(requests.submit(&state, ClientReliableMsg::Ping { ts_ms: 99 }));
        drop(requests);

        let mut ack_ids = Vec::new();
        let mut got_pong = false;
        while let Some((msgs, _)) = tokio::time::timeout(Duration::from_secs(2), replies.next())
            .await
            .expect("concurrent requests must not deadlock")
        {
            for m in msgs {
                match m {
                    ServerReliableMsg::Ack { cmd_id, ok: true, .. } => ack_ids.push(cmd_id),
                    ServerReliableMsg::Pong { ts_ms: 99, .. } => got_pong = true,
                    other => panic!("unexpected reply: {other:?}"),
                }
            }
        }
        ack_ids.sort();
        assert_eq!(ack_ids, vec![1, 2, 3]);
        assert!(got_pong);

        let ch0_vals: Vec<f32> = order
            .lock()
            .unwrap()
            .iter()
            .filter(|(idx, _)| *idx == 0)
            .map(|(_, db)| *db)
            .collect();
        assert_eq!(ch0_vals, vec![-10.0, 2.0]);
    }

    #[tokio::test]
    async fn session_handles_wmsd_rpcs_guard_and_per_client_filtering() {
        let (state, _store) = make_test_state();
        let mut sess = ClientSessionState::default();
        let mut rx = state.delta_tx.subscribe();
        let ch0 = TrackId {
            track_type: 0,
            index: 0,
        };
        let param0 = WmsdAddr {
            tt: 0,
            track: 0,
            group: 4,
            sec_type: 2,
            sec_idx: 0,
            cid: 11,
        };

        // 1. WmsdBatchGet + WmsdBatchGetProps + WmsdEnumPluginParams
        let replies = state
            .handle_client_msg(
                1,
                ClientReliableMsg::WmsdBatchGet {
                    req_id: 10,
                    items: vec![WmsdQueryItem {
                        addr: param0,
                        mode: 0,
                    }],
                },
                &mut sess,
            )
            .await;
        match &replies[0] {
            ServerReliableMsg::WmsdBatchResult { req_id, entries } => {
                assert_eq!(*req_id, 10);
                assert_eq!(entries.len(), 1);
                assert!(entries[0].ok);
                assert_eq!(entries[0].text, "92");
            }
            other => panic!("unexpected reply: {other:?}"),
        }

        let props_replies = state
            .handle_client_msg(
                1,
                ClientReliableMsg::WmsdBatchGetProps {
                    req_id: 11,
                    addrs: vec![param0],
                },
                &mut sess,
            )
            .await;
        match &props_replies[0] {
            ServerReliableMsg::WmsdPropsResult { req_id, entries } => {
                assert_eq!(*req_id, 11);
                assert_eq!(entries[0].name, "Band1 Frq-L");
            }
            other => panic!("unexpected reply: {other:?}"),
        }

        let enum_replies = state
            .handle_client_msg(
                1,
                ClientReliableMsg::WmsdEnumPluginParams {
                    req_id: 12,
                    track: ch0,
                    slot: 2,
                },
                &mut sess,
            )
            .await;
        match &enum_replies[0] {
            ServerReliableMsg::WmsdPluginParams {
                req_id,
                plugin_name,
                subcomp,
                params,
                ..
            } => {
                assert_eq!(*req_id, 12);
                assert_eq!(plugin_name, "EMO-Q4");
                assert_eq!(subcomp, "MQ4S");
                assert_eq!(params.len(), 1);
            }
            other => panic!("unexpected reply: {other:?}"),
        }

        // 2. Write guard rejects group=0 cid=21 (Mix Buss) and UI group=6
        for (req_id, bad_addr) in [
            (
                20,
                WmsdAddr {
                    tt: 2,
                    track: 0,
                    group: 0,
                    sec_type: -1,
                    sec_idx: -1,
                    cid: 21,
                },
            ),
            (
                21,
                WmsdAddr {
                    tt: 0,
                    track: 0,
                    group: 6,
                    sec_type: -1,
                    sec_idx: -1,
                    cid: 0,
                },
            ),
        ] {
            let res = state
                .handle_client_msg(
                    1,
                    ClientReliableMsg::WmsdSet {
                        req_id,
                        addr: bad_addr,
                        mode: 0,
                        value: Some(1.0),
                        text: None,
                    },
                    &mut sess,
                )
                .await;
            match &res[0] {
                ServerReliableMsg::WmsdSetResult { ok, error, .. } => {
                    assert!(!ok);
                    assert!(error.is_some());
                }
                other => panic!("unexpected reply: {other:?}"),
            }
        }

        // 3. Valid WmsdSet succeeds, broadcasts WmsdChanged, and per-client filter enforces subscriptions
        let set_replies = state
            .handle_client_msg(
                1,
                ClientReliableMsg::WmsdSet {
                    req_id: 30,
                    addr: param0,
                    mode: 0,
                    value: Some(450.0),
                    text: None,
                },
                &mut sess,
            )
            .await;
        match &set_replies[0] {
            ServerReliableMsg::WmsdSetResult { ok, entry, .. } => {
                assert!(*ok);
                assert_eq!(entry.as_ref().unwrap().value, 450.0);
            }
            other => panic!("unexpected reply: {other:?}"),
        }
        let bcast = rx.recv().await.expect("broadcast WmsdChanged");
        // Unsubscribed client receives None
        assert!(filter_broadcast_for_client(bcast.clone(), &sess.wmsd_subs).is_none());
        // Subscribe to ch0 group 4
        let _ = state
            .handle_client_msg(
                1,
                ClientReliableMsg::WmsdSubscribe {
                    subs: vec![WmsdSubscription {
                        tracks: vec![ch0],
                        groups: vec![4],
                    }],
                },
                &mut sess,
            )
            .await;
        assert!(filter_broadcast_for_client(bcast, &sess.wmsd_subs).is_some());
    }

    #[tokio::test]
    async fn session_patch_snapshot_and_apply_changes_json_roundtrip() {
        use yourremote_core::{
            MixerOp, PatchAssignment, PatchChannelInfo, PatchDeviceGender, PatchDeviceInfo,
            PatchEndpoint, PatchSnapshot, StatePatch,
        };

        let (state, store) = make_test_state();
        let mut sess = ClientSessionState::default();
        let mut rx = state.delta_tx.subscribe();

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
        let ep_in0 = PatchEndpoint {
            track_type: 10,
            track_idx: 0,
            group: 0,
            sec_type: -1,
            sec_idx: 0,
            cid: -1,
            extra: 0,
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
        let asgn0 = PatchAssignment {
            src: ep_in0,
            dst: ep_ch0_a_l,
            flags: 0,
        };
        let asgn1 = PatchAssignment {
            src: PatchEndpoint {
                sec_idx: 1,
                ..ep_in0
            },
            dst: ep_ch0_a_l,
            flags: 0,
        };
        let initial = PatchSnapshot {
            devices: vec![dev],
            assignments: vec![asgn0],
        };
        store.set_patch(initial.clone());

        // PatchSnapshot JSON roundtrip matches frozen snake_case schema
        let snap_json = serde_json::to_string(&initial).expect("serialize PatchSnapshot");
        assert!(snap_json.contains("\"gender\":\"io\""));
        let snap_back: PatchSnapshot =
            serde_json::from_str(&snap_json).expect("deserialize PatchSnapshot");
        assert_eq!(snap_back, initial);

        // MixerOp::ApplyPatchChanges JSON roundtrip & end-to-end session command dispatch
        let op = MixerOp::ApplyPatchChanges {
            unassign: vec![asgn0],
            assign: vec![asgn1],
        };
        let op_json = serde_json::to_string(&op).expect("serialize ApplyPatchChanges");
        assert!(op_json.contains("\"op\":\"apply_patch_changes\""));
        let op_back: MixerOp =
            serde_json::from_str(&op_json).expect("deserialize ApplyPatchChanges");
        assert_eq!(op_back, op);

        let replies = state
            .handle_client_msg(
                1,
                ClientReliableMsg::Command { cmd_id: 99, op },
                &mut sess,
            )
            .await;
        match &replies[0] {
            ServerReliableMsg::Ack { cmd_id, ok, error, .. } => {
                assert_eq!(*cmd_id, 99);
                assert!(*ok, "expected ok ack, got error={error:?}");
            }
            other => panic!("unexpected reply: {other:?}"),
        }

        let bcast = rx.recv().await.expect("broadcast PatchUpdated delta");
        let bcast_json = serde_json::to_string(&bcast).expect("serialize Delta");
        assert!(bcast_json.contains("\"kind\":\"patch_updated\""));
        match bcast {
            ServerReliableMsg::Delta {
                patch: StatePatch::PatchUpdated { patch },
                ..
            } => {
                assert_eq!(patch.assignments, vec![asgn1]);
            }
            other => panic!("unexpected broadcast: {other:?}"),
        }
    }
}
