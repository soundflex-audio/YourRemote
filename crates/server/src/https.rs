use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoBuilder;
use serde::Serialize;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::time::{interval, Duration, MissedTickBehavior};
use tokio_rustls::TlsAcceptor;
use tower::Service;

use yourremote_core::{
    encode_meter_datagram, encode_meter_datagram_v2, encode_plugin_graph_datagram,
    ClientReliableMsg,
};

use crate::session::{AppState, ClientSessionState, Requests, Updates};

const EMBEDDED_UI_HTML: &str = include_str!("../../../web/dist/index.html");

#[derive(Serialize)]
struct TransportInfo {
    port: u16,
    wt_path: &'static str,
    ws_path: &'static str,
    cert_sha256_b64: String,
    cert_sha256_hex: String,
    cert_valid_days: i64,
    san_entries: Vec<String>,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(index_page))
        .route("/api/status", get(api_status))
        .route("/api/transport", get(api_transport))
        .route("/api/lv1-skin", get(api_lv1_skin))
        .route("/lv1-assets/catalog", get(lv1_assets_catalog))
        .route("/lv1-assets/raw/{scope}/{bundle}/{file}", get(lv1_raw_asset))
        .route("/lv1-assets/font/{file}", get(lv1_font))
        .route("/lv1-assets/splash", get(lv1_splash))
        .route("/ws", get(ws_upgrade))
        .with_state(state)
}

#[cfg(feature = "dev-local-ui")]
const DEV_LOCAL_UI_FILENAMES: &[&str] = &["YourRemote.html", "index.html"];

fn resolve_index_html(ui_override_dir: Option<&std::path::Path>) -> (String, bool) {
    if let Ok(path) = std::env::var("YOURREMOTE_UI_FILE") {
        if let Ok(html) = std::fs::read_to_string(&path) {
            return (html, true);
        }
    }
    #[cfg(feature = "dev-local-ui")]
    if let Some(dir) = ui_override_dir {
        for fname in DEV_LOCAL_UI_FILENAMES {
            let candidate = dir.join(fname);
            if let Ok(html) = std::fs::read_to_string(&candidate) {
                return (html, true);
            }
        }
    }
    #[cfg(not(feature = "dev-local-ui"))]
    let _ = ui_override_dir;
    (EMBEDDED_UI_HTML.to_string(), false)
}

async fn index_page(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (html, from_disk) = resolve_index_html(state.ui_override_dir.as_deref());
    let mut resp = Html(html).into_response();
    if from_disk {
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store, must-revalidate"),
        );
    }
    resp
}

#[cfg(all(test, feature = "dev-local-ui"))]
mod dev_local_ui_tests {
    use super::*;

    #[test]
    fn prefers_yourremote_html_then_index_html_and_reloads_live() {
        let dir = std::env::temp_dir().join(format!(
            "yr_dev_ui_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // No file present -> falls back to embedded HTML
        let (_html0, from_disk0) = resolve_index_html(Some(&dir));
        assert!(!from_disk0);

        // index.html present -> served from disk
        let index_path = dir.join("index.html");
        std::fs::write(&index_path, "<html>v1</html>").unwrap();
        let (html1, from_disk1) = resolve_index_html(Some(&dir));
        assert!(from_disk1);
        assert_eq!(html1, "<html>v1</html>");

        // YourRemote.html takes precedence over index.html and reflects immediate updates
        let yr_path = dir.join("YourRemote.html");
        std::fs::write(&yr_path, "<html>yr-v2</html>").unwrap();
        let (html2, from_disk2) = resolve_index_html(Some(&dir));
        assert!(from_disk2);
        assert_eq!(html2, "<html>yr-v2</html>");

        std::fs::write(&yr_path, "<html>yr-v3</html>").unwrap();
        let (html3, _) = resolve_index_html(Some(&dir));
        assert_eq!(html3, "<html>yr-v3</html>");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

async fn api_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.probe.snapshot())
}

async fn api_lv1_skin(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.lv1_assets.manifest())
}

async fn lv1_assets_catalog(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.lv1_assets.catalog().clone())
}

/// Zero-repack direct passthrough of untouched LV1 / Waves `.zip` and `.xml` files from disk.
async fn lv1_raw_asset(
    Path((scope, bundle, file)): Path<(String, String, String)>,
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let Some(target) = state.lv1_assets.resolve_raw_file(&scope, &bundle, &file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if inm.trim() == target.etag {
            let mut resp = StatusCode::NOT_MODIFIED.into_response();
            if let Ok(val) = HeaderValue::from_str(&target.etag) {
                resp.headers_mut().insert(header::ETAG, val);
            }
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=86400, immutable"),
            );
            return resp;
        }
    }
    match tokio::fs::read(&target.path).await {
        Ok(bytes) => {
            let mut resp = (StatusCode::OK, bytes).into_response();
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(target.content_type),
            );
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=86400, immutable"),
            );
            if let Ok(val) = HeaderValue::from_str(&target.etag) {
                resp.headers_mut().insert(header::ETAG, val);
            }
            resp
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn lv1_font(
    Path(file): Path<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    match state.lv1_assets.get_font(&file) {
        Some(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "font/ttf"),
                (header::CACHE_CONTROL, "public, max-age=86400, immutable"),
            ],
            bytes,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn lv1_splash(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.lv1_assets.get_splash_png() {
        Some(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "public, max-age=86400"),
            ],
            bytes.to_vec(),
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn api_transport(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(TransportInfo {
        port: state.port,
        wt_path: "/wt",
        ws_path: "/ws",
        cert_sha256_b64: state.cert.sha256_b64.clone(),
        cert_sha256_hex: state.cert.sha256_hex.clone(),
        cert_valid_days: state.cert.valid_days,
        san_entries: state.cert.san_entries.clone(),
    })
}

async fn ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_client(socket, state))
}

async fn handle_ws_client(socket: WebSocket, state: Arc<AppState>) {
    let client_id = state.next_client_id();
    let (mut sink, mut stream) = socket.split();

    let hello = state.make_hello("websocket");
    if let Ok(txt) = serde_json::to_string(&hello) {
        if sink.send(Message::Text(txt.into())).await.is_err() {
            state.remove_client_meters(client_id);
            return;
        }
    }
    let (mut updates, snap) = Updates::new(&state);
    if let Ok(txt) = serde_json::to_string(&snap) {
        if sink.send(Message::Text(txt.into())).await.is_err() {
            state.remove_client_meters(client_id);
            return;
        }
    }

    let (requests, replies) = Requests::new(state.clone(), client_id);
    tokio::pin!(replies);
    let mut session = ClientSessionState::default();
    let mut meter_seq: u32 = 0;
    let mut graph_seq: u32 = 0;
    let mut meter_tick = interval(Duration::from_millis(33));
    meter_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut graph_tick = interval(Duration::from_millis(50));
    graph_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);

    'connection: loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(msg) = serde_json::from_str::<ClientReliableMsg>(&text) {
                            if !requests.submit(&state, msg) { break; }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            result = replies.next() => {
                let Some((messages, next)) = result else { break };
                session = next;
                for reply in messages {
                    updates.observe(&reply);
                    let Ok(txt) = serde_json::to_string(&reply) else { break 'connection };
                    if sink.send(Message::Text(txt.into())).await.is_err() { break 'connection; }
                }
            }
            delta = updates.next(&state, &session.wmsd_subs) => {
                let Some(msg) = delta else { break };
                let Ok(txt) = serde_json::to_string(&msg) else { break };
                if sink.send(Message::Text(txt.into())).await.is_err() { break; }
            }
            _ = meter_tick.tick() => {
                let bin = if session.use_ext_meters {
                    let samples = state.read_ext_meters_for(&session.subscribed_tracks);
                    if samples.is_empty() {
                        None
                    } else {
                        meter_seq = meter_seq.wrapping_add(1);
                        Some(encode_meter_datagram_v2(meter_seq, &samples))
                    }
                } else {
                    let samples = state.read_meters_for(&session.subscribed_tracks);
                    if samples.is_empty() {
                        None
                    } else {
                        meter_seq = meter_seq.wrapping_add(1);
                        Some(encode_meter_datagram(meter_seq, &samples))
                    }
                };
                if let Some(bin) = bin {
                    if sink.send(Message::Binary(bin.into())).await.is_err() {
                        break;
                    }
                }
            }
            _ = graph_tick.tick() => {
                if let Some((track, slot)) = session.plugin_graph_sub {
                    let backend = Arc::clone(&state.backend);
                    let frame = tokio::task::spawn_blocking(move || {
                        backend.read_plugin_graph(track, slot)
                    })
                    .await
                    .ok()
                    .flatten();
                    if let Some(frame) = frame {
                        if !frame.primitives.is_empty() {
                            graph_seq = graph_seq.wrapping_add(1);
                            let bin = encode_plugin_graph_datagram(graph_seq, &frame);
                            if sink.send(Message::Binary(bin.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    state.remove_client_meters(client_id);
}

pub async fn run_https_server(
    listener: TcpListener,
    tls_acceptor: TlsAcceptor,
    state: Arc<AppState>,
    mut shutdown: watch::Receiver<bool>,
) {
    let app = build_router(state);

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let (tcp_stream, _peer) = match accepted {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let _ = tcp_stream.set_nodelay(true);
                let acceptor = tls_acceptor.clone();
                let app_clone = app.clone();
                let mut conn_shutdown = shutdown.clone();

                tokio::spawn(async move {
                    let tls_stream = match acceptor.accept(tcp_stream).await {
                        Ok(s) => s,
                        Err(_) => return,
                    };
                    let io = TokioIo::new(tls_stream);
                    let hyper_service = hyper::service::service_fn(move |req| {
                        let mut svc = app_clone.clone();
                        async move { svc.call(req).await }
                    });
                    let builder = AutoBuilder::new(TokioExecutor::new());
                    let conn = builder.serve_connection_with_upgrades(io, hyper_service);
                    tokio::pin!(conn);
                    tokio::select! {
                        _ = conn.as_mut() => {}
                        _ = conn_shutdown.changed() => {
                            if *conn_shutdown.borrow() {
                                conn.as_mut().graceful_shutdown();
                            }
                        }
                    }
                });
            }
        }
    }
}
