use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{watch, Mutex};
use tokio::time::{interval, MissedTickBehavior};
use wtransport::{Endpoint, Identity, ServerConfig};

use yourremote_core::{
    encode_meter_datagram, encode_meter_datagram_v2, encode_plugin_graph_datagram,
    ClientReliableMsg, TrackId,
};

use crate::session::{filter_broadcast_for_client, AppState, ClientSessionState};

pub fn bind_wt_endpoint(
    bind_addr: SocketAddr,
    identity: Identity,
) -> Result<Endpoint<wtransport::endpoint::endpoint_side::Server>, String> {
    let config = ServerConfig::builder()
        .with_bind_address(bind_addr)
        .with_identity(identity)
        .keep_alive_interval(Some(Duration::from_secs(3)))
        .max_idle_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| format!("wtransport idle timeout config error: {e:?}"))?
        .allow_migration(true)
        .build();

    Endpoint::server(config).map_err(|e| format!("wtransport UDP bind {bind_addr} failed: {e}"))
}

pub async fn run_wt_server(
    endpoint: Endpoint<wtransport::endpoint::endpoint_side::Server>,
    state: Arc<AppState>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            incoming = endpoint.accept() => {
                let state_clone = Arc::clone(&state);
                let shutdown_clone = shutdown.clone();
                tokio::spawn(async move {
                    let req = match incoming.await {
                        Ok(r) => r,
                        Err(_) => return,
                    };
                    if !req.path().starts_with("/wt") {
                        req.forbidden().await;
                        return;
                    }
                    let conn = match req.accept().await {
                        Ok(c) => c,
                        Err(_) => return,
                    };
                    handle_wt_connection(conn, state_clone, shutdown_clone).await;
                });
            }
        }
    }
}

async fn handle_wt_connection(
    conn: wtransport::Connection,
    state: Arc<AppState>,
    mut shutdown: watch::Receiver<bool>,
) {
    let client_id = state.next_client_id();

    let (mut send_stream, recv_stream) = tokio::select! {
        res = conn.accept_bi() => match res {
            Ok(pair) => pair,
            Err(_) => return,
        },
        _ = shutdown.changed() => return,
    };

    let hello = state.make_hello("webtransport");
    if write_ndjson(&mut send_stream, &hello).await.is_err() {
        return;
    }
    let snap = state.make_snapshot();
    if write_ndjson(&mut send_stream, &snap).await.is_err() {
        return;
    }

    let subscribed_tracks: Arc<Mutex<Vec<TrackId>>> = Arc::new(Mutex::new(Vec::new()));
    let use_ext_meters = Arc::new(AtomicBool::new(false));
    let plugin_graph_sub: Arc<Mutex<Option<(TrackId, u8)>>> = Arc::new(Mutex::new(None));
    let mut session = ClientSessionState::default();

    let dgram_conn = conn.clone();
    let dgram_state = Arc::clone(&state);
    let dgram_tracks = Arc::clone(&subscribed_tracks);
    let dgram_ext = Arc::clone(&use_ext_meters);
    let dgram_graph = Arc::clone(&plugin_graph_sub);
    let mut dgram_shutdown = shutdown.clone();
    let dgram_task = tokio::spawn(async move {
        let mut seq: u32 = 0;
        let mut graph_seq: u32 = 0;
        let mut tick = interval(Duration::from_millis(33));
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut graph_tick = interval(Duration::from_millis(50));
        graph_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = dgram_shutdown.changed() => {
                    if *dgram_shutdown.borrow() {
                        break;
                    }
                }
                _ = dgram_conn.closed() => break,
                _ = tick.tick() => {
                    let tracks = dgram_tracks.lock().await.clone();
                    let payload = if dgram_ext.load(Ordering::Relaxed) {
                        let samples = dgram_state.read_ext_meters_for(&tracks);
                        if samples.is_empty() {
                            None
                        } else {
                            seq = seq.wrapping_add(1);
                            Some(encode_meter_datagram_v2(seq, &samples))
                        }
                    } else {
                        let samples = dgram_state.read_meters_for(&tracks);
                        if samples.is_empty() {
                            None
                        } else {
                            seq = seq.wrapping_add(1);
                            Some(encode_meter_datagram(seq, &samples))
                        }
                    };
                    if let Some(payload) = payload {
                        let _ = dgram_conn.send_datagram(&payload);
                    }
                }
                _ = graph_tick.tick() => {
                    let target = *dgram_graph.lock().await;
                    if let Some((track, slot)) = target {
                        let backend = Arc::clone(&dgram_state.backend);
                        let frame = tokio::task::spawn_blocking(move || {
                            backend.read_plugin_graph(track, slot)
                        })
                        .await
                        .ok()
                        .flatten();
                        if let Some(frame) = frame {
                            if !frame.primitives.is_empty() {
                                graph_seq = graph_seq.wrapping_add(1);
                                let payload = encode_plugin_graph_datagram(graph_seq, &frame);
                                let _ = dgram_conn.send_datagram(&payload);
                            }
                        }
                    }
                }
            }
        }
    });

    let mut reader = BufReader::new(recv_stream);
    let mut line = String::new();
    let mut delta_rx = state.delta_tx.subscribe();

    loop {
        line.clear();
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            delta = delta_rx.recv() => {
                if let Ok(msg) = delta {
                    if let Some(filtered) = filter_broadcast_for_client(msg, &session.wmsd_subs) {
                        if write_ndjson(&mut send_stream, &filtered).await.is_err() {
                            break;
                        }
                    }
                }
            }
            read_res = reader.read_line(&mut line) => {
                match read_res {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(msg) = serde_json::from_str::<ClientReliableMsg>(trimmed) {
                            let replies = state
                                .handle_client_msg(client_id, msg, &mut session)
                                .await;
                            *subscribed_tracks.lock().await = session.subscribed_tracks.clone();
                            use_ext_meters.store(session.use_ext_meters, Ordering::Relaxed);
                            *plugin_graph_sub.lock().await = session.plugin_graph_sub;
                            for reply in replies {
                                if write_ndjson(&mut send_stream, &reply).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    dgram_task.abort();
    state.remove_client_meters(client_id);
}

async fn write_ndjson<T: serde::Serialize>(
    stream: &mut wtransport::SendStream,
    msg: &T,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    stream
        .write_all(&bytes)
        .await
        .map_err(|e| format!("wt stream write failed: {e}"))
}
