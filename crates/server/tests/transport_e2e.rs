use futures_util::{SinkExt, StreamExt};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;
use yourremote_core::{MixerBackend, StatePatch};
use yourremote_server::StatePublisher;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use wtransport::tls::Sha256Digest;
use wtransport::{ClientConfig, Endpoint};

use yourremote_core::{
    decode_meter_datagram, ClientReliableMsg, MeterSample, MixerOp, MixerStore, ProbeState,
    ServerReliableMsg, StoreOnlyBackend, StripState, TrackId,
};
use yourremote_server::YourRemoteServerHandle;

// Only the host call is faked. A real connection must deliver the prompt
// and process its answer while the original command is still blocked.
struct TestMixer {
    inner: StoreOnlyBackend,
    publisher: OnceLock<StatePublisher>,
    tx: mpsc::Sender<i32>,
    rx: Mutex<mpsc::Receiver<i32>>,
}

impl MixerBackend for TestMixer {
    fn set_meter_subscriptions(&self, tracks: &[TrackId]) {
        self.inner.set_meter_subscriptions(tracks);
    }

    fn apply_op(&self, op: &MixerOp) -> Result<Vec<StatePatch>, String> {
        if !matches!(op, MixerOp::StoreScene) {
            return self.inner.apply_op(op);
        }
        self.publisher
            .get()
            .unwrap()
            .publish_reliable(ServerReliableMsg::DialogPrompt {
                dialog_id: 42,
                caption: "Store".into(),
                text: "Confirm?".into(),
                style: 4,
            });
        match self.rx.lock().unwrap().recv_timeout(Duration::from_secs(3)) {
            Ok(6) => Ok(vec![]),
            _ => Err("Dialog was not confirmed".into()),
        }
    }

    fn reply_dialog(&self, dialog_id: u64, result: i32) -> bool {
        dialog_id == 42 && self.tx.send(result).is_ok()
    }
}

#[tokio::test]
async fn webtransport_and_https_ws_work_over_shared_ephemeral_cert() {
    let probe = Arc::new(ProbeState::new("test.log"));
    probe.set_controller_active(true);
    probe.set_host_api_slots(7);

    let store = Arc::new(MixerStore::new());
    let track0 = TrackId {
        track_type: 0,
        index: 0,
    };
    store.seed_strips(vec![StripState::basic(track0, "Kick", -3.0, false, false, 0.0)]);
    store.update_meters(&[MeterSample {
        track: track0,
        db_l: -9.5,
        db_r: -10.2,
        clip_l: false,
        clip_r: false,
    }]);

    let (tx, rx) = mpsc::channel();
    let backend = Arc::new(TestMixer {
        inner: StoreOnlyBackend::new(store.clone()),
        publisher: OnceLock::new(),
        tx,
        rx: Mutex::new(rx),
    });
    let server = YourRemoteServerHandle::start(
        0,
        Arc::clone(&probe),
        Arc::clone(&store),
        backend.clone(),
        || {},
    )
    .expect("server start");
    assert!(backend.publisher.set(server.publisher()).is_ok());
    let port = server.port();
    let sha256 = server.cert().sha256;
    let cert_der = server.cert().cert_der.clone();

    // 1. Verify WebTransport (QUIC) with serverCertificateHashes pinning
    let wt_cfg = ClientConfig::builder()
        .with_bind_default()
        .with_server_certificate_hashes([Sha256Digest::new(sha256)])
        .build();
    let client = Endpoint::client(wt_cfg).expect("wt client");
    let conn = client
        .connect(format!("https://127.0.0.1:{port}/wt"))
        .await
        .expect("wt connect with sha256 hash");

    let (mut send, recv) = conn
        .open_bi()
        .await
        .expect("open_bi")
        .await
        .expect("open_bi ready");
    let mut reader = BufReader::new(recv);

    let mut line = String::new();
    reader.read_line(&mut line).await.expect("read hello");
    let hello: ServerReliableMsg = serde_json::from_str(line.trim()).expect("parse hello");
    match hello {
        ServerReliableMsg::Hello { transport, .. } => assert_eq!(transport, "webtransport"),
        other => panic!("expected Hello, got {other:?}"),
    }

    line.clear();
    reader.read_line(&mut line).await.expect("read snapshot");
    let snap: ServerReliableMsg = serde_json::from_str(line.trim()).expect("parse snapshot");
    match snap {
        ServerReliableMsg::Snapshot { strips, .. } => {
            assert_eq!(strips.len(), 1);
            assert_eq!(strips[0].name, "Kick");
        }
        other => panic!("expected Snapshot, got {other:?}"),
    }

    // Subscribe to track0 meters
    let sub = ClientReliableMsg::SubscribeMeters {
        tracks: vec![track0],
    };
    let mut sub_bytes = serde_json::to_vec(&sub).unwrap();
    sub_bytes.push(b'\n');
    send.write_all(&sub_bytes).await.expect("write sub");

    // Send idempotent SetMute command on reliable bidirectional stream
    let cmd = ClientReliableMsg::Command {
        cmd_id: 77,
        op: MixerOp::SetMute {
            track: track0,
            muted: true,
        },
    };
    let mut cmd_bytes = serde_json::to_vec(&cmd).unwrap();
    cmd_bytes.push(b'\n');
    // Force a broadcast while the receiver has only part of the NDJSON line.
    send.write_all(&cmd_bytes[..8]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    server.publisher().publish_snapshot();
    line.clear();
    tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        serde_json::from_str(&line).unwrap(),
        ServerReliableMsg::Snapshot { .. }
    ));
    send.write_all(&cmd_bytes[8..]).await.unwrap();

    let mut saw_ack = false;
    let mut saw_delta = false;
    for _ in 0..4 {
        line.clear();
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
            .await
            .unwrap()
            .expect("read reply");
        match serde_json::from_str::<ServerReliableMsg>(line.trim()).expect("parse reply") {
            ServerReliableMsg::Ack { cmd_id, ok, .. } => {
                assert_eq!(cmd_id, 77);
                assert!(ok);
                saw_ack = true;
            }
            ServerReliableMsg::Delta { .. } => {
                saw_delta = true;
            }
            _ => {}
        }
        if saw_ack && saw_delta {
            break;
        }
    }
    assert!(saw_ack && saw_delta, "expected both Ack and Delta");

    // Verify MuteGroup idempotent command over the same reliable stream
    let mg_cmd = ClientReliableMsg::Command {
        cmd_id: 78,
        op: MixerOp::SetMuteGroup {
            group: 3,
            muted: true,
        },
    };
    let mut mg_bytes = serde_json::to_vec(&mg_cmd).unwrap();
    mg_bytes.push(b'\n');
    send.write_all(&mg_bytes).await.expect("write mg cmd");
    let mut saw_mg_ack = false;
    let mut saw_mg_delta = false;
    for _ in 0..4 {
        line.clear();
        reader.read_line(&mut line).await.expect("read mg reply");
        match serde_json::from_str::<ServerReliableMsg>(line.trim()).expect("parse mg reply") {
            ServerReliableMsg::Ack { cmd_id, ok, .. } if cmd_id == 78 => {
                assert!(ok);
                saw_mg_ack = true;
            }
            ServerReliableMsg::Delta {
                patch: yourremote_core::StatePatch::MuteGroupUpdated { group: 3, muted: true },
                ..
            } => {
                saw_mg_delta = true;
            }
            _ => {}
        }
        if saw_mg_ack && saw_mg_delta {
            break;
        }
    }
    assert!(saw_mg_ack && saw_mg_delta, "expected MuteGroup Ack and Delta");

    // Verify unreliable meter datagram arrives on the same QUIC connection
    let dgram = tokio::time::timeout(Duration::from_secs(2), conn.receive_datagram())
        .await
        .expect("meter datagram timeout")
        .expect("meter datagram recv");
    let (seq, meters) = decode_meter_datagram(&dgram).expect("decode meter datagram");
    assert!(seq >= 1);
    assert_eq!(meters.len(), 1);
    assert!((meters[0].db_l - (-9.5)).abs() < 0.1);

    conn.close(0u32.into(), b"done");

    // 2. Verify HTTPS /api/transport and WebSocket upgrade over the same ephemeral cert & port
    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(rustls::pki_types::CertificateDer::from(cert_der))
        .expect("add self-signed cert to test roots");
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_client_cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(tls_client_cfg));

    let tcp = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("tcp connect");
    let server_name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
    let mut tls = connector
        .connect(server_name.clone(), tcp)
        .await
        .expect("tls connect");
    tls.write_all(
        format!("GET /api/transport HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n")
            .as_bytes(),
    )
    .await
    .unwrap();
    let mut resp = Vec::new();
    tls.read_to_end(&mut resp).await.unwrap();
    let resp_text = String::from_utf8_lossy(&resp);
    assert!(
        resp_text.starts_with("HTTP/1.1 200 OK"),
        "unexpected HTTPS response: {resp_text}"
    );
    assert!(resp_text.contains(server.cert_sha256_b64()));

    let tcp_ws = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("tcp ws connect");
    let tls_ws = connector
        .connect(server_name, tcp_ws)
        .await
        .expect("tls ws connect");
    let (mut ws, response) =
        tokio_tungstenite::client_async(format!("wss://localhost:{port}/ws"), tls_ws)
            .await
            .unwrap();
    assert_eq!(response.status(), 101);
    tokio::time::timeout(Duration::from_secs(5), async {
        for expected in ["hello", "snapshot"] {
            let msg = ws.next().await.unwrap().unwrap();
            let json: serde_json::Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            assert_eq!(json["type"], expected);
        }
        let store = ClientReliableMsg::Command {
            cmd_id: 99,
            op: MixerOp::StoreScene,
        };
        ws.send(Message::text(serde_json::to_string(&store).unwrap()))
            .await
            .unwrap();
        let prompt = ws.next().await.unwrap().unwrap();
        assert!(matches!(
            serde_json::from_str(prompt.to_text().unwrap()).unwrap(),
            ServerReliableMsg::DialogPrompt { dialog_id: 42, .. }
        ));
        let answer = ClientReliableMsg::DialogReply {
            dialog_id: 42,
            result: 6,
        };
        ws.send(Message::text(serde_json::to_string(&answer).unwrap()))
            .await
            .unwrap();
        let ack = ws.next().await.unwrap().unwrap();
        assert!(matches!(
            serde_json::from_str(ack.to_text().unwrap()).unwrap(),
            ServerReliableMsg::Ack {
                cmd_id: 99,
                ok: true,
                ..
            }
        ));
    })
    .await
    .expect("WS dialog roundtrip timed out");
    ws.close(None).await.unwrap();

    server.stop();
}
