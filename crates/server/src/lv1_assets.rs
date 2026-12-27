//! Runtime read-only asset gateway for eMotion LV1 (`Overview.bundle`, `EMO-Track.bundle`),
//! installed Waves plugins (`Plug-Ins V17/*.bundle`), and local `Montserrat` fonts.
//!
//! Zero Waves assets are committed to the repository, and zero ZIP repacking is performed on
//! the LV1 console PC: raw `.zip` archives (`Webp.zip`, `PNG_.zip`) and `.xml` files are
//! streamed directly from disk with `ETag` + immutable caching so the browser unpacks them
//! lazily in memory via `JSZip`.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

const ALLOWED_FONTS: &[&str] = &[
    "Montserrat-Medium.ttf",
    "Montserrat-SemiBold.ttf",
    "Montserrat-Bold.ttf",
];

#[derive(Debug, Clone, Copy, Serialize)]
pub struct XmlRect {
    pub l: f32,
    pub t: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct Lv1LayoutMetrics {
    pub strip_w: f32,
    pub input_io_h: f32,
    pub input_h: f32,
    pub strip_panel_h: f32,
    pub fader_large_h: f32,
    pub pan: XmlRect,
    pub mute: XmlRect,
    pub fader_db: XmlRect,
    pub peak_db: XmlRect,
    pub meter_l: XmlRect,
    pub meter_r: XmlRect,
    pub meter_m: XmlRect,
    pub fader_slider: XmlRect,
    pub footer: XmlRect,
    pub cue: XmlRect,
}

impl Default for Lv1LayoutMetrics {
    fn default() -> Self {
        Self {
            strip_w: 94.0,
            input_io_h: 44.0,
            input_h: 276.0,
            strip_panel_h: 45.0,
            fader_large_h: 606.0,
            pan: XmlRect { l: 20.0, t: 5.0, w: 54.0, h: 54.0 },
            mute: XmlRect { l: 12.0, t: 65.0, w: 70.0, h: 22.0 },
            fader_db: XmlRect { l: 12.0, t: 92.0, w: 70.0, h: 20.0 },
            peak_db: XmlRect { l: 12.0, t: 116.0, w: 70.0, h: 20.0 },
            meter_l: XmlRect { l: 36.0, t: 152.0, w: 8.0, h: 393.0 },
            meter_r: XmlRect { l: 50.0, t: 152.0, w: 8.0, h: 393.0 },
            meter_m: XmlRect { l: 43.0, t: 152.0, w: 8.0, h: 393.0 },
            fader_slider: XmlRect { l: 16.0, t: 118.0, w: 62.0, h: 466.0 },
            footer: XmlRect { l: 0.0, t: 552.0, w: 94.0, h: 54.0 },
            cue: XmlRect { l: 12.0, t: 577.0, w: 70.0, h: 22.0 },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Lv1SkinManifest {
    pub available: bool,
    pub fonts_available: bool,
    pub layout: Lv1LayoutMetrics,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleAssetEntry {
    pub scope: String,
    pub name: String,
    pub has_webp_zip: bool,
    pub has_png_zip: bool,
    pub has_gui_xml: bool,
    pub has_param_xml: bool,
    #[serde(default)]
    pub has_skin_xml: bool,
    pub page_tables: Vec<String>,
    pub has_info_xml: bool,
    pub webp_bytes: u64,
    pub png_bytes: u64,
    #[serde(default)]
    pub subcomps: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssetCatalog {
    pub overview_available: bool,
    pub emo_track_available: bool,
    pub plugins_available: bool,
    pub bundles: Vec<BundleAssetEntry>,
}

#[derive(Debug, Clone)]
pub struct RawAssetTarget {
    pub path: PathBuf,
    pub content_type: &'static str,
    pub etag: String,
}

pub struct Lv1AssetStore {
    overview_dir: Option<PathBuf>,
    emo_track_dir: Option<PathBuf>,
    plugins_dir: Option<PathBuf>,
    fonts_dir: Option<PathBuf>,
    lv1_exe_path: Option<PathBuf>,
    layout: Lv1LayoutMetrics,
    /// Map `(scope, bundle_name)` -> absolute bundle root directory (e.g. `.../OVVInput.bundle`).
    bundle_dirs: BTreeMap<(String, String), PathBuf>,
    catalog: AssetCatalog,
    font_cache: RwLock<HashMap<String, Option<Vec<u8>>>>,
    splash_png: std::sync::OnceLock<Option<Vec<u8>>>,
}

impl Lv1AssetStore {
    pub fn discover() -> Self {
        let overview_dir = locate_overview_bundle();
        let emo_track_dir = locate_emo_track_bundle(overview_dir.as_deref());
        let plugins_dir = locate_waves_plugins_dir(overview_dir.as_deref());
        let fonts_dir = locate_fonts_dir();
        let layout = overview_dir
            .as_deref()
            .map(parse_overview_layout)
            .unwrap_or_default();

        let mut bundle_dirs: BTreeMap<(String, String), PathBuf> = BTreeMap::new();
        let mut entries: Vec<BundleAssetEntry> = Vec::new();

        if let Some(ref ovv) = overview_dir {
            register_bundle("overview", "Overview", ovv, &mut bundle_dirs, &mut entries);
            let sub_dir = ovv.join("Contents").join("PlugIns");
            if let Ok(rd) = std::fs::read_dir(sub_dir) {
                let mut subs: Vec<(String, PathBuf)> = rd
                    .flatten()
                    .filter_map(|e| {
                        let p = e.path();
                        if !p.is_dir() {
                            return None;
                        }
                        let fname = e.file_name().to_string_lossy().into_owned();
                        let name = fname.strip_suffix(".bundle")?.to_string();
                        if is_safe_bundle_name(&name) {
                            Some((name, p))
                        } else {
                            None
                        }
                    })
                    .collect();
                subs.sort_by(|a, b| a.0.cmp(&b.0));
                for (name, p) in subs {
                    register_bundle("overview", &name, &p, &mut bundle_dirs, &mut entries);
                }
            }
        }

        if let Some(ref emo) = emo_track_dir {
            register_bundle("emo-track", "EMO-Track", emo, &mut bundle_dirs, &mut entries);
        }

        if let Some(ref plg_root) = plugins_dir {
            if let Ok(rd) = std::fs::read_dir(plg_root) {
                let mut plgs: Vec<(String, PathBuf)> = rd
                    .flatten()
                    .filter_map(|e| {
                        let p = e.path();
                        if !p.is_dir() {
                            return None;
                        }
                        let fname = e.file_name().to_string_lossy().into_owned();
                        let name = fname.strip_suffix(".bundle")?.to_string();
                        if is_safe_bundle_name(&name) {
                            Some((name, p))
                        } else {
                            None
                        }
                    })
                    .collect();
                plgs.sort_by(|a, b| a.0.cmp(&b.0));
                for (name, p) in plgs {
                    register_bundle("plugins", &name, &p, &mut bundle_dirs, &mut entries);
                }
            }
        }

        let catalog = AssetCatalog {
            overview_available: overview_dir.is_some(),
            emo_track_available: emo_track_dir.is_some(),
            plugins_available: plugins_dir.is_some(),
            bundles: entries,
        };

        let lv1_exe_path = locate_lv1_exe(overview_dir.as_deref());
        Self {
            overview_dir,
            emo_track_dir,
            plugins_dir,
            fonts_dir,
            lv1_exe_path,
            layout,
            bundle_dirs,
            catalog,
            font_cache: RwLock::new(HashMap::new()),
            splash_png: std::sync::OnceLock::new(),
        }
    }

    pub fn manifest(&self) -> Lv1SkinManifest {
        Lv1SkinManifest {
            available: self.overview_dir.is_some(),
            fonts_available: self.fonts_dir.is_some(),
            layout: self.layout.clone(),
        }
    }

    pub fn catalog(&self) -> &AssetCatalog {
        &self.catalog
    }

    /// Lazily extract the native `800×427` eMotion LV1 splash PNG directly from `eMotion LV1.exe`.
    pub fn get_splash_png(&self) -> Option<&[u8]> {
        self.splash_png
            .get_or_init(|| {
                let exe = self.lv1_exe_path.as_deref()?;
                extract_embedded_png(exe, 800, 427)
            })
            .as_deref()
    }

    /// Resolve a raw untouched disk file for direct passthrough (`Webp.zip`, `PNG_.zip`, or XML).
    /// Zero decompression or repacking happens on the LV1 console PC.
    pub fn resolve_raw_file(
        &self,
        scope: &str,
        bundle: &str,
        file: &str,
    ) -> Option<RawAssetTarget> {
        if !matches!(scope, "overview" | "emo-track" | "plugins") {
            return None;
        }
        let bundle_root = self
            .bundle_dirs
            .get(&(scope.to_string(), bundle.to_string()))?;
        let contents = bundle_root.join("Contents");
        let (path, content_type) = match file {
            "Webp.zip" => (contents.join("Webp.zip"), "application/zip"),
            "PNG_.zip" => (contents.join("PNG_.zip"), "application/zip"),
            "GUIXML.xml" => (
                contents.join("Resources").join("GUIXML").join("1000.xml"),
                "application/xml; charset=utf-8",
            ),
            "ParamXML.xml" => (
                contents.join("Resources").join("ParamXML").join("1000.xml"),
                "application/xml; charset=utf-8",
            ),
            "Skin.xml" => (
                contents.join("Resources").join("Skin").join("1001"),
                "application/xml; charset=utf-8",
            ),
            "PageTable-3950.xml" => (
                contents.join("Resources").join("PageTable").join("3950.xml"),
                "application/xml; charset=utf-8",
            ),
            "PageTable-1000.xml" => (
                contents.join("Resources").join("PageTable").join("1000.xml"),
                "application/xml; charset=utf-8",
            ),
            "Info.xml" => (contents.join("Info.xml"), "application/xml; charset=utf-8"),
            _ => return None,
        };
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() {
            return None;
        }
        let mtime_secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let etag = format!("\"{:x}-{:x}\"", meta.len(), mtime_secs);
        Some(RawAssetTarget {
            path,
            content_type,
            etag,
        })
    }

    pub fn get_font(&self, file: &str) -> Option<Vec<u8>> {
        let fonts = self.fonts_dir.as_ref()?;
        if !ALLOWED_FONTS.contains(&file) {
            return None;
        }
        if let Ok(guard) = self.font_cache.read() {
            if let Some(hit) = guard.get(file) {
                return hit.clone();
            }
        }
        let data = std::fs::read(fonts.join(file)).ok();
        if let Ok(mut guard) = self.font_cache.write() {
            guard.insert(file.to_string(), data.clone());
        }
        data
    }

    #[allow(dead_code)]
    pub fn has_emo_track(&self) -> bool {
        self.emo_track_dir.is_some()
    }

    #[allow(dead_code)]
    pub fn has_plugins(&self) -> bool {
        self.plugins_dir.is_some()
    }
}

fn is_safe_bundle_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 96
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.bytes().any(|b| b == 0 || b < 0x20)
}

fn register_bundle(
    scope: &str,
    name: &str,
    root: &Path,
    map: &mut BTreeMap<(String, String), PathBuf>,
    entries: &mut Vec<BundleAssetEntry>,
) {
    let contents = root.join("Contents");
    let webp_path = contents.join("Webp.zip");
    let png_path = contents.join("PNG_.zip");
    let gui_path = contents.join("Resources").join("GUIXML").join("1000.xml");
    let param_path = contents.join("Resources").join("ParamXML").join("1000.xml");
    let skin_path = contents.join("Resources").join("Skin").join("1001");
    let process_xml_path = contents.join("Resources").join("ProcessXML").join("1001.xml");
    let pt_dir = contents.join("Resources").join("PageTable");
    let info_path = contents.join("Info.xml");

    let webp_bytes = std::fs::metadata(&webp_path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .unwrap_or(0);
    let png_bytes = std::fs::metadata(&png_path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .unwrap_or(0);

    let mut page_tables = Vec::new();
    for pt_file in ["3950.xml", "1000.xml"] {
        if pt_dir.join(pt_file).is_file() {
            page_tables.push(pt_file.to_string());
        }
    }

    let (subcomps, aliases) = std::fs::read_to_string(&process_xml_path)
        .ok()
        .map(|xml| parse_process_xml(&xml))
        .unwrap_or_default();

    map.insert((scope.to_string(), name.to_string()), root.to_path_buf());
    entries.push(BundleAssetEntry {
        scope: scope.to_string(),
        name: name.to_string(),
        has_webp_zip: webp_bytes > 0,
        has_png_zip: png_bytes > 0,
        has_gui_xml: gui_path.is_file(),
        has_param_xml: param_path.is_file(),
        has_skin_xml: skin_path.is_file(),
        page_tables,
        has_info_xml: info_path.is_file(),
        webp_bytes,
        png_bytes,
        subcomps,
        aliases,
    });
}

fn strip_xml_comments(xml: &str) -> Cow<'_, str> {
    if !xml.contains("<!--") {
        return Cow::Borrowed(xml);
    }
    let mut out = String::with_capacity(xml.len());
    let mut rest = xml;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn decode_xml_entities(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn extract_name_attr(attrs: &str) -> Option<String> {
    let mut rest = attrs;
    while let Some(idx) = rest.find("Name") {
        let before_ok = idx == 0
            || rest.as_bytes()[idx - 1].is_ascii_whitespace();
        let after = &rest[idx + 4..];
        if before_ok {
            let trimmed = after.trim_start();
            if let Some(after_eq) = trimmed.strip_prefix('=') {
                let val_part = after_eq.trim_start();
                if let Some(quote) = val_part.chars().next().filter(|&c| c == '"' || c == '\'') {
                    let inner = &val_part[1..];
                    if let Some(end) = inner.find(quote) {
                        let name = decode_xml_entities(inner[..end].trim());
                        if !name.is_empty() {
                            return Some(name);
                        }
                    }
                }
            }
        }
        rest = after;
    }
    None
}

/// Extract deduplicated 4-char SubComp codes and component display aliases from
/// `<bundle>/Contents/Resources/ProcessXML/1001.xml`.
fn parse_process_xml(xml: &str) -> (Vec<String>, Vec<String>) {
    const OPEN_TAG: &str = "<SubComponentType";
    const CLOSE_TAG: &str = "</SubComponentType>";

    let cleaned = strip_xml_comments(xml);
    let mut rest = cleaned.as_ref();
    let mut subcomps: Vec<String> = Vec::new();
    let mut aliases: Vec<String> = Vec::new();

    while let Some(tag_start) = rest.find(OPEN_TAG) {
        let after_name = &rest[tag_start + OPEN_TAG.len()..];
        let next_byte = after_name.as_bytes().first().copied();
        if !matches!(next_byte, Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')) {
            rest = after_name;
            continue;
        }
        let Some(gt_idx) = after_name.find('>') else {
            break;
        };
        let attrs = &after_name[..gt_idx];
        let after_gt = &after_name[gt_idx + 1..];
        if attrs.trim_end().ends_with('/') {
            rest = after_gt;
            continue;
        }
        let Some(close_idx) = after_gt.find(CLOSE_TAG) else {
            break;
        };
        let body = &after_gt[..close_idx];
        rest = &after_gt[close_idx + CLOSE_TAG.len()..];

        if let Some(alias) = extract_name_attr(attrs) {
            if !aliases.iter().any(|existing| existing == &alias) {
                aliases.push(alias);
            }
        }

        let code = body.trim().trim_matches('\'').trim();
        if code.len() == 4
            && code.is_ascii()
            && !code.bytes().any(|b| b.is_ascii_whitespace())
            && !subcomps.iter().any(|existing| existing.eq_ignore_ascii_case(code))
        {
            subcomps.push(code.to_string());
        }
    }

    (subcomps, aliases)
}

fn locate_overview_bundle() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_dir) = std::env::var("YOURREMOTE_LV1_DIR") {
        let p = PathBuf::from(env_dir);
        candidates.push(p.clone());
        candidates.push(p.join("Modules").join("Overview.bundle"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("Modules").join("Overview.bundle"));
            candidates.push(dir.join("Overview.bundle"));
        }
    }
    candidates.push(PathBuf::from(
        r"C:\Program Files (x86)\Waves\eMotion LV1\Modules\Overview.bundle",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files\Waves\eMotion LV1\Modules\Overview.bundle",
    ));

    for cand in candidates {
        let marker = cand
            .join("Contents")
            .join("PlugIns")
            .join("OVVFaderLarge.bundle")
            .join("Contents")
            .join("Webp.zip");
        if marker.is_file() {
            return Some(cand);
        }
    }
    None
}

fn locate_emo_track_bundle(overview: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(ovv) = overview {
        if let Some(modules_dir) = ovv.parent() {
            candidates.push(modules_dir.join("EMO-Track.bundle"));
        }
    }
    if let Ok(env_dir) = std::env::var("YOURREMOTE_LV1_DIR") {
        let p = PathBuf::from(env_dir);
        candidates.push(p.join("Modules").join("EMO-Track.bundle"));
        candidates.push(p.join("EMO-Track.bundle"));
    }
    candidates.push(PathBuf::from(
        r"C:\Program Files (x86)\Waves\eMotion LV1\Modules\EMO-Track.bundle",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files\Waves\eMotion LV1\Modules\EMO-Track.bundle",
    ));
    for cand in candidates {
        if cand.join("Contents").join("Webp.zip").is_file() {
            return Some(cand);
        }
    }
    None
}

fn locate_lv1_exe(overview: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if exe
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("eMotion LV1.exe"))
        {
            candidates.push(exe);
        }
    }
    if let Some(ovv) = overview {
        if let Some(lv1_root) = ovv.parent().and_then(|p| p.parent()) {
            candidates.push(lv1_root.join("eMotion LV1.exe"));
        }
    }
    candidates.push(PathBuf::from(
        r"C:\Program Files (x86)\Waves\eMotion LV1\eMotion LV1.exe",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files\Waves\eMotion LV1\eMotion LV1.exe",
    ));
    candidates.into_iter().find(|p| p.is_file())
}

fn extract_embedded_png(path: &Path, want_w: u32, want_h: u32) -> Option<Vec<u8>> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    const IEND_CHUNK: &[u8; 12] = b"\x00\x00\x00\x00IEND\xae\x42\x60\x82";
    let bytes = std::fs::read(path).ok()?;
    let mut pos = 0usize;
    while pos + 24 <= bytes.len() {
        let rel = bytes[pos..]
            .windows(PNG_SIG.len())
            .position(|w| w == PNG_SIG)?;
        let start = pos + rel;
        if start + 24 <= bytes.len() && &bytes[start + 12..start + 16] == b"IHDR" {
            let w = u32::from_be_bytes([
                bytes[start + 16],
                bytes[start + 17],
                bytes[start + 18],
                bytes[start + 19],
            ]);
            let h = u32::from_be_bytes([
                bytes[start + 20],
                bytes[start + 21],
                bytes[start + 22],
                bytes[start + 23],
            ]);
            if w == want_w && h == want_h {
                if let Some(end_rel) = bytes[start..]
                    .windows(IEND_CHUNK.len())
                    .position(|w| w == IEND_CHUNK)
                {
                    let end = start + end_rel + IEND_CHUNK.len();
                    return Some(bytes[start..end].to_vec());
                }
            }
        }
        pos = start + PNG_SIG.len();
    }
    None
}

fn locate_waves_plugins_dir(overview: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_dir) = std::env::var("YOURREMOTE_WAVES_PLUGINS_DIR") {
        candidates.push(PathBuf::from(env_dir));
    }
    if let Some(ovv) = overview {
        // .../Waves/eMotion LV1/Modules/Overview.bundle -> .../Waves/Plug-Ins V17
        if let Some(waves_root) = ovv
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
        {
            for ver in ["Plug-Ins V17", "Plug-Ins V16", "Plug-Ins V15"] {
                candidates.push(waves_root.join(ver));
            }
        }
    }
    for base in [r"C:\Program Files (x86)\Waves", r"C:\Program Files\Waves"] {
        for ver in ["Plug-Ins V17", "Plug-Ins V16", "Plug-Ins V15"] {
            candidates.push(PathBuf::from(base).join(ver));
        }
    }
    for cand in candidates {
        if cand.is_dir() {
            return Some(cand);
        }
    }
    None
}

fn locate_fonts_dir() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_dir) = std::env::var("YOURREMOTE_LV1_FONTS_DIR") {
        candidates.push(PathBuf::from(env_dir));
    }
    candidates.push(PathBuf::from(
        r"C:\ProgramData\Waves Audio\Fonts\Montserrat\static",
    ));
    for cand in candidates {
        if cand.join("Montserrat-Bold.ttf").is_file() {
            return Some(cand);
        }
    }
    None
}

/// Parse key geometry rects directly from LV1's local `GUIXML/1000.xml` files at runtime.
fn parse_overview_layout(overview: &Path) -> Lv1LayoutMetrics {
    let mut m = Lv1LayoutMetrics::default();
    let plugins = overview.join("Contents").join("PlugIns");

    if let Ok(xml) = std::fs::read_to_string(
        plugins.join("OVVFaderLarge.bundle/Contents/Resources/GUIXML/1000.xml"),
    ) {
        if let Some(r) = find_view_rect(&xml) {
            m.strip_w = r.w;
            m.fader_large_h = r.h;
        }
        if let Some(r) = find_controller_rect(&xml, "Ovv Pan") {
            m.pan = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Mute") {
            m.mute = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Meter L") {
            m.meter_l = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Meter R") {
            m.meter_r = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Meter M") {
            m.meter_m = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Fader") {
            m.fader_slider = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Channel Number bg") {
            m.footer = r;
        }
        if let Some(r) = find_controller_rect(&xml, "Cue") {
            m.cue = r;
        }
        if let Some(r) = find_controller_pos_rect(&xml, "Fader") {
            m.fader_db = r;
        }
        if let Some(r) = find_controller_pos_rect(&xml, "Meter L") {
            m.peak_db = r;
        }
    }
    if let Ok(xml) = std::fs::read_to_string(
        plugins.join("OVVInput.bundle/Contents/Resources/GUIXML/1000.xml"),
    ) {
        if let Some(r) = find_view_rect(&xml) {
            m.input_h = r.h;
        }
    }
    if let Ok(xml) = std::fs::read_to_string(
        plugins.join("OVVInputIO.bundle/Contents/Resources/GUIXML/1000.xml"),
    ) {
        if let Some(r) = find_view_rect(&xml) {
            m.input_io_h = r.h;
        }
    }
    if let Ok(xml) = std::fs::read_to_string(
        plugins.join("OVVStripPanel.bundle/Contents/Resources/GUIXML/1000.xml"),
    ) {
        if let Some(r) = find_view_rect(&xml) {
            m.strip_panel_h = r.h;
        }
    }
    m
}

fn find_view_rect(xml: &str) -> Option<XmlRect> {
    let start = xml.find("<ViewRect_List>")?;
    let sub = &xml[start..];
    let rect_idx = sub.find("<Rect ")?;
    let end = sub[rect_idx..].find("/>")?;
    parse_rect_attrs(&sub[rect_idx..rect_idx + end])
}

fn find_controller_rect(xml: &str, name: &str) -> Option<XmlRect> {
    let needle = format!("Name=\"{name}\"");
    let start = xml.find(&needle)?;
    let chunk_end = xml[start..].find("</cCONTROLLER>")?;
    let chunk = &xml[start..start + chunk_end];
    let r_start = chunk.find("<ControlRect ")?;
    let r_end = chunk[r_start..].find("/>")?;
    parse_rect_attrs(&chunk[r_start..r_start + r_end])
}

fn find_controller_pos_rect(xml: &str, name: &str) -> Option<XmlRect> {
    let needle = format!("Name=\"{name}\"");
    let start = xml.find(&needle)?;
    let chunk_end = xml[start..].find("</cCONTROLLER>")?;
    let chunk = &xml[start..start + chunk_end];
    let r_start = chunk.find("<PositionRect ")?;
    let r_end = chunk[r_start..].find("/>")?;
    parse_rect_attrs(&chunk[r_start..r_start + r_end])
}

fn parse_rect_attrs(tag: &str) -> Option<XmlRect> {
    let attr = |key: &str| -> Option<f32> {
        let pat = format!(" {key}=\"");
        let idx = tag.find(&pat)?;
        let rest = &tag[idx + pat.len()..];
        let end = rest.find('"')?;
        rest[..end].parse::<f32>().ok()
    };
    let w = attr("w")?;
    let h = attr("h")?;
    Some(XmlRect {
        l: attr("l").unwrap_or(0.0),
        t: attr("t").unwrap_or(0.0),
        w,
        h,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires local LV1 resource bundles"]
    fn discovers_local_lv1_assets_catalog_and_raw_passthrough() {
        let store = Lv1AssetStore::discover();
        let manifest = store.manifest();
        assert!(manifest.available, "LV1 resource bundles not found");
        assert_eq!(manifest.layout.strip_w as i32, 94);
        assert_eq!(manifest.layout.fader_large_h as i32, 606);

        let cat = store.catalog();
        assert!(cat.overview_available);
        assert!(cat.emo_track_available);
        assert!(cat.bundles.iter().any(|b| b.scope == "overview" && b.name == "OVVFaderDim" && b.has_webp_zip && b.has_gui_xml));
        assert!(cat.bundles.iter().any(|b| b.scope == "emo-track" && b.name == "EMO-Track" && b.has_webp_zip && b.has_gui_xml));

        // Raw zero-repack passthrough resolves untouched ZIPs & XMLs with ETag
        let raw_ovv = store
            .resolve_raw_file("overview", "OVVFaderLarge", "Webp.zip")
            .expect("OVVFaderLarge Webp.zip");
        assert_eq!(raw_ovv.content_type, "application/zip");
        assert!(raw_ovv.path.is_file());
        assert!(!raw_ovv.etag.is_empty());

        let raw_emo_xml = store
            .resolve_raw_file("emo-track", "EMO-Track", "GUIXML.xml")
            .expect("EMO-Track GUIXML.xml");
        assert_eq!(raw_emo_xml.content_type, "application/xml; charset=utf-8");
        assert!(raw_emo_xml.path.is_file());

        if cat.plugins_available {
            assert!(cat.bundles.iter().any(|b| b.scope == "plugins" && b.name == "EMO-Q4" && b.has_png_zip && b.has_gui_xml));
            let q4_pt = store
                .resolve_raw_file("plugins", "EMO-Q4", "PageTable-3950.xml")
                .expect("EMO-Q4 PageTable 3950");
            assert!(q4_pt.path.is_file());

            if let Some(f6) = cat.bundles.iter().find(|b| b.scope == "plugins" && b.name == "F6") {
                assert!(f6.aliases.iter().any(|a| a == "F6"));
                assert!(f6.aliases.iter().any(|a| a == "F6-RTA"));
                for code in ["QD5M", "QD5S", "QDZM", "QDZS"] {
                    assert!(f6.subcomps.iter().any(|c| c == code), "missing {code} in F6");
                }
            }
            if let Some(tract_spl) = cat
                .bundles
                .iter()
                .find(|b| b.scope == "plugins" && b.name == "TRACT SPL Meter")
            {
                assert!(tract_spl.aliases.iter().any(|a| a == "TRACT SPL Meter"));
                assert!(tract_spl.subcomps.iter().any(|c| c == "WLPM"));
            }
        }

        // Reject traversal / unknown scope / unknown file
        assert!(store.resolve_raw_file("../evil", "OVVInput", "Webp.zip").is_none());
        assert!(store.resolve_raw_file("overview", "../evil", "Webp.zip").is_none());
        assert!(store.resolve_raw_file("overview", "OVVInput", "../secret").is_none());
    }

    #[test]
    fn parses_process_xml_subcomps_and_aliases() {
        let f6_xml = r#"<?xml version='1.0' encoding='UTF-8'?>
<ComponentDefinitions>
    <!-- <SubComponentType Name="CommentedOut"> 'NOPE' </SubComponentType> -->
    <SubComponent>
        <SubComponentType Name="F6"> 'QD5S' </SubComponentType>
    </SubComponent>
    <SubComponent>
        <SubComponentType Name="F6"> 'QD5M' </SubComponentType>
    </SubComponent>
    <SubComponent>
        <SubComponentType Name="F6-RTA"> 'QDZS' </SubComponentType>
    </SubComponent>
    <SubComponent>
        <SubComponentType Name="F6-RTA"> 'QDZM' </SubComponentType>
    </SubComponent>
    <SubComponent>
        <SubComponentType Name="F6-RTA"> 'QDZM' </SubComponentType>
    </SubComponent>
</ComponentDefinitions>"#;

        let (f6_subcomps, f6_aliases) = parse_process_xml(f6_xml);
        assert_eq!(f6_aliases, vec!["F6", "F6-RTA"]);
        assert_eq!(f6_subcomps, vec!["QD5S", "QD5M", "QDZS", "QDZM"]);

        let tract_spl_xml = r#"<?xml version='1.0' encoding='UTF-8'?>
<ComponentDefinitions>
    <SubComponent>
        <SubComponentType Name="TRACT SPL Meter"> WLPM </SubComponentType>
    </SubComponent>
    <SubComponent>
        <SubComponentType Name="IgnoredShort"> AB </SubComponentType>
    </SubComponent>
    <SubComponent>
        <SubComponentType Name="IgnoredLong"> TOOLONG </SubComponentType>
    </SubComponent>
</ComponentDefinitions>"#;

        let (tract_subcomps, tract_aliases) = parse_process_xml(tract_spl_xml);
        assert_eq!(tract_subcomps, vec!["WLPM"]);
        assert!(tract_aliases.contains(&"TRACT SPL Meter".to_string()));
    }
}
