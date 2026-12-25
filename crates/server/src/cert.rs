use std::collections::BTreeSet;
use std::net::IpAddr;
use std::sync::Arc;

use base64::Engine;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime};

/// In-memory short-lived ECDSA P-256 self-signed certificate shared by HTTPS and WebTransport.
/// Browser WebTransport `serverCertificateHashes` requires:
/// 1) ECDSA P-256 key (not RSA),
/// 2) validity <= 14 days (we issue 10 days).
#[derive(Clone)]
pub struct EphemeralTlsCert {
    pub cert_der: Vec<u8>,
    pub key_pkcs8_der: Vec<u8>,
    pub sha256: [u8; 32],
    pub sha256_b64: String,
    pub sha256_hex: String,
    pub san_entries: Vec<String>,
    pub valid_days: i64,
}

impl EphemeralTlsCert {
    pub fn generate() -> Result<Self, String> {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();

        let san_entries = collect_san_entries();
        let mut params = CertificateParams::new(san_entries.clone())
            .map_err(|e| format!("rcgen params error: {e}"))?;

        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, "YourRemote Local Mixer");
        params.distinguished_name = dn;

        let now = OffsetDateTime::now_utc();
        params.not_before = now - Duration::hours(1);
        params.not_after = now + Duration::days(10);

        let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
            .map_err(|e| format!("rcgen keygen error: {e}"))?;
        let cert = params
            .self_signed(&key_pair)
            .map_err(|e| format!("rcgen self_signed error: {e}"))?;

        let cert_der = cert.der().to_vec();
        let key_pkcs8_der = key_pair.serialize_der();

        let digest = Sha256::digest(&cert_der);
        let mut sha256 = [0u8; 32];
        sha256.copy_from_slice(&digest);

        let sha256_b64 = base64::engine::general_purpose::STANDARD.encode(sha256);
        let sha256_hex = sha256
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<Vec<_>>()
            .join(":");

        Ok(Self {
            cert_der,
            key_pkcs8_der,
            sha256,
            sha256_b64,
            sha256_hex,
            san_entries,
            valid_days: 10,
        })
    }

    pub fn build_rustls_server_config(&self) -> Result<Arc<rustls::ServerConfig>, String> {
        let cert = CertificateDer::from(self.cert_der.clone());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key_pkcs8_der.clone()));
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("rustls protocol versions error: {e}"))?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .map_err(|e| format!("rustls config error: {e}"))?;
        // Keep HTTP/1.1 ALPN so WebSocket upgrades over TLS work seamlessly on every browser.
        cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(cfg))
    }

    pub fn build_wtransport_identity(&self) -> Result<wtransport::Identity, String> {
        let cert = wtransport::tls::Certificate::from_der(self.cert_der.clone())
            .map_err(|e| format!("wtransport cert error: {e:?}"))?;
        let chain = wtransport::tls::CertificateChain::single(cert);
        let key = wtransport::tls::PrivateKey::from_der_pkcs8(self.key_pkcs8_der.clone());
        Ok(wtransport::Identity::new(chain, key))
    }
}

fn collect_san_entries() -> Vec<String> {
    let mut set = BTreeSet::new();
    set.insert("localhost".to_string());
    set.insert("127.0.0.1".to_string());
    set.insert("::1".to_string());

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            let ip = iface.ip();
            match ip {
                IpAddr::V4(v4) if !v4.is_unspecified() && !v4.is_link_local() => {
                    set.insert(v4.to_string());
                }
                IpAddr::V6(v6) if !v6.is_unspecified() && !v6.is_unicast_link_local() => {
                    set.insert(v6.to_string());
                }
                _ => {}
            }
        }
    }
    set.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_valid_ephemeral_ecdsa_cert_for_both_stacks() {
        let cert = EphemeralTlsCert::generate().expect("cert generation");
        assert_eq!(cert.sha256.len(), 32);
        assert!(cert.valid_days <= 14);
        assert!(cert.san_entries.iter().any(|s| s == "127.0.0.1"));
        assert!(cert.build_rustls_server_config().is_ok());
        assert!(cert.build_wtransport_identity().is_ok());
    }
}
