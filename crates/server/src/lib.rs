pub mod cert;
pub mod https;
pub mod lv1_assets;
pub mod session;
pub mod wt;

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};

use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsAcceptor;

use yourremote_core::{
    AuxBusInfo, CustomLayoutsState, GlobalControlsState, InternalRoute, MixerBackend, MixerStore,
    ProbeState, ScenesState, ServerReliableMsg, SpillGroup, StatePatch, StripState,
};

use crate::cert::EphemeralTlsCert;
use crate::session::AppState;

/// Cloneable publisher handle allowing the backend (e.g. LV1 callbacks) to push updates to all clients.
#[derive(Clone)]
pub struct StatePublisher {
    store: Arc<MixerStore>,
    delta_tx: broadcast::Sender<ServerReliableMsg>,
}

impl StatePublisher {
    pub fn publish_strip_delta(&self, rev: u64, strip: StripState) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::StripUpdated { strip },
        });
    }

    pub fn publish_mute_group_delta(&self, rev: u64, group: u8, muted: bool) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::MuteGroupUpdated { group, muted },
        });
    }

    pub fn publish_global_delta(&self, rev: u64, global: GlobalControlsState) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::GlobalUpdated { global },
        });
    }

    pub fn publish_scenes_delta(&self, rev: u64, scenes: ScenesState) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::ScenesUpdated { scenes },
        });
    }

    pub fn publish_custom_layouts_delta(&self, rev: u64, custom_layouts: CustomLayoutsState) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::CustomLayoutsUpdated { custom_layouts },
        });
    }

    pub fn publish_spill_groups_delta(&self, rev: u64, spill_groups: Vec<SpillGroup>) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::SpillGroupsUpdated { spill_groups },
        });
    }

    pub fn publish_aux_buses_delta(&self, rev: u64, aux_buses: Vec<AuxBusInfo>) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::AuxBusesUpdated { aux_buses },
        });
    }

    pub fn publish_routes_delta(&self, rev: u64, routes: Vec<InternalRoute>) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::RoutesUpdated { routes },
        });
    }

    pub fn publish_patch_delta(&self, rev: u64, patch: yourremote_core::PatchSnapshot) {
        let _ = self.delta_tx.send(ServerReliableMsg::Delta {
            rev,
            patch: StatePatch::PatchUpdated { patch },
        });
    }

    pub fn publish_snapshot(&self) {
        let snap = self.store.full_snapshot();
        let _ = self.delta_tx.send(ServerReliableMsg::Snapshot {
            rev: snap.rev,
            strips: snap.strips,
            mute_groups: snap.mute_groups,
            global: snap.global,
            scenes: snap.scenes,
            custom_layouts: snap.custom_layouts,
            spill_groups: snap.spill_groups,
            aux_buses: snap.aux_buses,
            routes: snap.routes,
            patch: snap.patch,
        });
    }

    /// Broadcast an arbitrary reliable message to all connected clients, returning the receiver count.
    pub fn publish_reliable(&self, msg: ServerReliableMsg) -> usize {
        self.delta_tx.send(msg).unwrap_or(0)
    }

    /// Returns true if at least one remote web client is subscribed to the reliable stream.
    pub fn has_active_clients(&self) -> bool {
        self.delta_tx.receiver_count() > 0
    }
}

/// Running HTTPS (TCP) + WebTransport (UDP) + WebSocket fallback server handle.
pub struct YourRemoteServerHandle {
    port: u16,
    cert: EphemeralTlsCert,
    publisher: StatePublisher,
    shutdown_tx: watch::Sender<bool>,
    thread: Option<JoinHandle<()>>,
}

impl YourRemoteServerHandle {
    pub fn start(
        port: u16,
        probe: Arc<ProbeState>,
        store: Arc<MixerStore>,
        backend: Arc<dyn MixerBackend>,
        on_worker_start: fn(),
    ) -> Result<Self, String> {
        Self::start_with_ui_dir(port, probe, store, backend, on_worker_start, None)
    }

    pub fn start_with_ui_dir(
        port: u16,
        probe: Arc<ProbeState>,
        store: Arc<MixerStore>,
        backend: Arc<dyn MixerBackend>,
        on_worker_start: fn(),
        ui_override_dir: Option<PathBuf>,
    ) -> Result<Self, String> {
        let cert = EphemeralTlsCert::generate()?;
        let cert_clone = cert.clone();
        let (delta_tx, _) = broadcast::channel(512);
        let publisher = StatePublisher {
            store: Arc::clone(&store),
            delta_tx: delta_tx.clone(),
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = mpsc::channel::<Result<u16, String>>();

        let thread = thread::Builder::new()
            .name("yourremote-runtime".into())
            .spawn(move || {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    on_worker_start();
                    let rt = match tokio::runtime::Builder::new_multi_thread()
                        .worker_threads(2)
                        .enable_all()
                        .on_thread_start(on_worker_start)
                        .thread_name("yourremote-tokio")
                        .build()
                    {
                        Ok(r) => r,
                        Err(e) => {
                            let _ = ready_tx.send(Err(format!("tokio runtime error: {e}")));
                            return;
                        }
                    };

                    rt.block_on(async move {
                        let tls_cfg = match cert_clone.build_rustls_server_config() {
                            Ok(c) => c,
                            Err(e) => {
                                let _ = ready_tx.send(Err(e));
                                return;
                            }
                        };
                        let tls_acceptor = TlsAcceptor::from(tls_cfg);

                        // When port == 0 (ephemeral), retry if the chosen TCP port falls inside a
                        // Windows Hyper-V / WSL excluded UDP range.
                        let max_attempts = if port == 0 { 16 } else { 1 };
                        let mut bound_pair = None;
                        let mut last_err = String::new();
                        for _ in 0..max_attempts {
                            let bind_addr =
                                SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port));
                            let tcp_listener = match TcpListener::bind(bind_addr).await {
                                Ok(l) => l,
                                Err(e) => {
                                    last_err = format!("TCP bind {bind_addr} failed: {e}");
                                    continue;
                                }
                            };
                            let bound_port = match tcp_listener.local_addr() {
                                Ok(a) => a.port(),
                                Err(e) => {
                                    last_err = format!("TCP local_addr failed: {e}");
                                    continue;
                                }
                            };
                            let wt_identity = match cert_clone.build_wtransport_identity() {
                                Ok(id) => id,
                                Err(e) => {
                                    last_err = e;
                                    break;
                                }
                            };
                            let wt_bind = SocketAddr::V4(SocketAddrV4::new(
                                Ipv4Addr::UNSPECIFIED,
                                bound_port,
                            ));
                            match wt::bind_wt_endpoint(wt_bind, wt_identity) {
                                Ok(ep) => {
                                    bound_pair = Some((tcp_listener, bound_port, ep));
                                    break;
                                }
                                Err(e) => {
                                    last_err = e;
                                }
                            }
                        }
                        let Some((tcp_listener, bound_port, wt_endpoint)) = bound_pair else {
                            let _ = ready_tx.send(Err(last_err));
                            return;
                        };

                        let lv1_assets = Arc::new(lv1_assets::Lv1AssetStore::discover());
                        let state = Arc::new(AppState {
                            port: bound_port,
                            cert: cert_clone,
                            probe,
                            store,
                            backend,
                            lv1_assets,
                            ui_override_dir,
                            delta_tx,
                            next_client_id: AtomicU64::new(1),
                            client_meters: Mutex::new(std::collections::HashMap::new()),
                        });

                        let _ = ready_tx.send(Ok(bound_port));

                        let https_task = https::run_https_server(
                            tcp_listener,
                            tls_acceptor,
                            Arc::clone(&state),
                            shutdown_rx.clone(),
                        );
                        let wt_task = wt::run_wt_server(wt_endpoint, state, shutdown_rx);

                        tokio::join!(https_task, wt_task);
                    });
                }));
            })
            .map_err(|e| format!("failed to spawn server thread: {e}"))?;

        let bound_port = ready_rx
            .recv()
            .map_err(|_| "server thread exited before ready".to_string())??;

        Ok(Self {
            port: bound_port,
            cert,
            publisher,
            shutdown_tx,
            thread: Some(thread),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn publisher(&self) -> StatePublisher {
        self.publisher.clone()
    }

    pub fn cert_sha256_b64(&self) -> &str {
        &self.cert.sha256_b64
    }

    pub fn cert_sha256_hex(&self) -> &str {
        &self.cert.sha256_hex
    }

    pub fn cert(&self) -> &EphemeralTlsCert {
        &self.cert
    }

    pub fn stop(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for YourRemoteServerHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}
