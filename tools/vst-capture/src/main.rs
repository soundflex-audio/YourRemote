//! Automated Windows VST3 plugin GUI screenshot + initial parameter snapshot tool.
//!
//! Reuses `soundflex-vst3` to load `WaveShell1-VST3 17.9_x64.vst3` (or any `.vst3`),
//! instantiate Waves plugins, attach `IPlugView` to a Win32 `HWND`, pump paint/timer
//! messages, capture the exact client area via `PrintWindow(PW_RENDERFULLCONTENT | PW_CLIENTONLY)`
//! (with screen `BitBlt` fallback for OpenGL-only frames), write lossless `.png`, and export
//! initial parameter state `.json` for automated 1:1 visual comparison against YourRemote.
//!
//! Usage:
//!   yourremote-vst-capture --list
//!   yourremote-vst-capture --names "EMO-Q4 Stereo,H-Delay Stereo,Sub Align Stereo" --out ./captures
//!   yourremote-vst-capture --filter "EMO-" --out ./captures
//!   yourremote-vst-capture --all-stereo --out ./captures

#[cfg(not(windows))]
fn main() {
    eprintln!("yourremote-vst-capture requires Windows.");
}

#[cfg(windows)]
mod win_app {
    use core::ffi::c_void;
    use core::ptr;
    use soundflex_vst3::{EditorWindow, ProcessConfig, ProcessMode, Vst3Module};
    use std::collections::BTreeSet;
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::thread;
    use std::time::{Duration, Instant};

    const DEFAULT_WAVESHELL_VST3: &str =
        r"C:\Program Files\Common Files\VST3\WaveShell1-VST3 17.9_x64.vst3";

    const PW_CLIENTONLY: u32 = 0x0000_0001;
    const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;
    const SRCCOPY: u32 = 0x00CC_0020;

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BitmapInfo {
        bmi_header: BitmapInfoHeader,
        bmi_colors: [u32; 1],
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetClientRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn ClientToScreen(hwnd: *mut c_void, lp_point: *mut Point) -> i32;
        fn GetDC(hwnd: *mut c_void) -> *mut c_void;
        fn ReleaseDC(hwnd: *mut c_void, hdc: *mut c_void) -> i32;
        fn PrintWindow(hwnd: *mut c_void, hdc_blt: *mut c_void, n_flags: u32) -> i32;
        fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
        fn RedrawWindow(
            hwnd: *mut c_void,
            lprc_update: *const Rect,
            hrgn_update: *mut c_void,
            flags: u32,
        ) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> i32;
        fn CreateDIBSection(
            hdc: *mut c_void,
            pbmi: *const BitmapInfo,
            usage: u32,
            ppv_bits: *mut *mut c_void,
            h_section: *mut c_void,
            offset: u32,
        ) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> i32;
        fn BitBlt(
            hdc: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: *mut c_void,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> i32;
    }

    fn capture_hwnd_client_rgb(hwnd: *mut c_void) -> Result<(u32, u32, Vec<u8>), String> {
        let mut cr = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if unsafe { GetClientRect(hwnd, &mut cr) } == 0 {
            return Err("GetClientRect failed".to_string());
        }
        let w = (cr.right - cr.left).max(0) as u32;
        let h = (cr.bottom - cr.top).max(0) as u32;
        if w == 0 || h == 0 {
            return Err("empty client rect".to_string());
        }

        let screen_dc = unsafe { GetDC(ptr::null_mut()) };
        if screen_dc.is_null() {
            return Err("GetDC(NULL) failed".to_string());
        }
        let mem_dc = unsafe { CreateCompatibleDC(screen_dc) };
        if mem_dc.is_null() {
            unsafe { ReleaseDC(ptr::null_mut(), screen_dc) };
            return Err("CreateCompatibleDC failed".to_string());
        }

        let bmi = BitmapInfo {
            bmi_header: BitmapInfoHeader {
                bi_size: core::mem::size_of::<BitmapInfoHeader>() as u32,
                bi_width: w as i32,
                bi_height: -(h as i32), // top-down DIB
                bi_planes: 1,
                bi_bit_count: 32,
                bi_compression: BI_RGB,
                bi_size_image: 0,
                bi_x_pels_per_meter: 0,
                bi_y_pels_per_meter: 0,
                bi_clr_used: 0,
                bi_clr_important: 0,
            },
            bmi_colors: [0],
        };

        let mut bits: *mut c_void = ptr::null_mut();
        let hbmp = unsafe {
            CreateDIBSection(
                screen_dc,
                &bmi,
                DIB_RGB_COLORS,
                &mut bits,
                ptr::null_mut(),
                0,
            )
        };
        if hbmp.is_null() || bits.is_null() {
            unsafe {
                DeleteDC(mem_dc);
                ReleaseDC(ptr::null_mut(), screen_dc);
            }
            return Err("CreateDIBSection failed".to_string());
        }

        let old = unsafe { SelectObject(mem_dc, hbmp) };
        let pw_ok = unsafe { PrintWindow(hwnd, mem_dc, PW_CLIENTONLY | PW_RENDERFULLCONTENT) } != 0;

        let byte_len = (w as usize) * (h as usize) * 4;
        let mut bgra = unsafe { core::slice::from_raw_parts(bits as *const u8, byte_len).to_vec() };

        // Check if PrintWindow produced an all-black/uniform frame (common on some OpenGL surfaces)
        let has_variance = bgra
            .chunks_exact(4)
            .step_by(17)
            .any(|px| px[0] > 8 || px[1] > 8 || px[2] > 8);

        if !pw_ok || !has_variance {
            let mut origin = Point { x: 0, y: 0 };
            if unsafe { ClientToScreen(hwnd, &mut origin) } != 0 {
                let _ = unsafe {
                    BitBlt(
                        mem_dc,
                        0,
                        0,
                        w as i32,
                        h as i32,
                        screen_dc,
                        origin.x,
                        origin.y,
                        SRCCOPY,
                    )
                };
                bgra = unsafe { core::slice::from_raw_parts(bits as *const u8, byte_len).to_vec() };
            }
        }

        unsafe {
            SelectObject(mem_dc, old);
            DeleteObject(hbmp);
            DeleteDC(mem_dc);
            ReleaseDC(ptr::null_mut(), screen_dc);
        }

        let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
        for px in bgra.chunks_exact(4) {
            rgb.push(px[2]); // R
            rgb.push(px[1]); // G
            rgb.push(px[0]); // B
        }
        Ok((w, h, rgb))
    }

    // Minimal zero-dependency RFC 2083 + RFC 1950 stored-block lossless PNG writer.
    fn crc32(data: &[u8]) -> u32 {
        let mut c: u32 = 0xFFFF_FFFF;
        for &b in data {
            c ^= b as u32;
            for _ in 0..8 {
                c = if (c & 1) != 0 {
                    0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
            }
        }
        !c
    }

    fn adler32(data: &[u8]) -> u32 {
        let mut s1: u32 = 1;
        let mut s2: u32 = 0;
        for &b in data {
            s1 = (s1 + b as u32) % 65521;
            s2 = (s2 + s1) % 65521;
        }
        (s2 << 16) | s1
    }

    fn push_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        let crc_start = out.len();
        out.extend_from_slice(tag);
        out.extend_from_slice(payload);
        let c = crc32(&out[crc_start..]);
        out.extend_from_slice(&c.to_be_bytes());
    }

    fn write_png_rgb(path: &Path, w: u32, h: u32, rgb: &[u8]) -> Result<(), String> {
        let row_bytes = (w as usize) * 3;
        let mut raw = Vec::with_capacity((row_bytes + 1) * (h as usize));
        for y in 0..(h as usize) {
            raw.push(0); // filter type 0 (None)
            raw.extend_from_slice(&rgb[y * row_bytes..(y + 1) * row_bytes]);
        }

        // Wrap raw scanlines in valid zlib stored blocks (max 65535 bytes per block)
        let mut z = Vec::with_capacity(raw.len() + 64);
        z.push(0x78);
        z.push(0x01);
        let mut offset = 0usize;
        while offset < raw.len() {
            let chunk_len = (raw.len() - offset).min(65535);
            let is_final = offset + chunk_len >= raw.len();
            z.push(if is_final { 1 } else { 0 });
            let len16 = chunk_len as u16;
            let nlen16 = !len16;
            z.extend_from_slice(&len16.to_le_bytes());
            z.extend_from_slice(&nlen16.to_le_bytes());
            z.extend_from_slice(&raw[offset..offset + chunk_len]);
            offset += chunk_len;
        }
        z.extend_from_slice(&adler32(&raw).to_be_bytes());

        let mut png = Vec::with_capacity(z.len() + 128);
        png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&w.to_be_bytes());
        ihdr.extend_from_slice(&h.to_be_bytes());
        ihdr.push(8); // bit depth
        ihdr.push(2); // color type: RGB
        ihdr.push(0); // compression
        ihdr.push(0); // filter
        ihdr.push(0); // interlace
        push_png_chunk(&mut png, b"IHDR", &ihdr);
        push_png_chunk(&mut png, b"IDAT", &z);
        push_png_chunk(&mut png, b"IEND", &[]);

        fs::write(path, png).map_err(|e| format!("write png failed: {e}"))
    }

    fn sanitize_filename(name: &str) -> String {
        name.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    }

    fn escape_json(s: &str) -> String {
        let mut out = String::with_capacity(s.len() + 4);
        for c in s.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                c => out.push(c),
            }
        }
        out
    }

    pub fn run() -> Result<(), Box<dyn std::error::Error>> {
        let args: Vec<String> = env::args().skip(1).collect();
        let mut vst3_path = PathBuf::from(DEFAULT_WAVESHELL_VST3);
        let mut out_dir = PathBuf::from("captures");
        let mut list_only = false;
        let mut all_stereo = false;
        let mut filter_sub: Option<String> = None;
        let mut exact_names: Vec<String> = Vec::new();
        let mut wait_ms: u64 = 650;
        let mut limit: Option<usize> = None;
        let mut skip_existing = false;

        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--vst3" => {
                    i += 1;
                    vst3_path = PathBuf::from(args.get(i).ok_or("--vst3 requires a path")?);
                }
                "--out" => {
                    i += 1;
                    out_dir = PathBuf::from(args.get(i).ok_or("--out requires a path")?);
                }
                "--list" => list_only = true,
                "--all-stereo" => all_stereo = true,
                "--skip-existing" => skip_existing = true,
                "--filter" => {
                    i += 1;
                    filter_sub = Some(args.get(i).ok_or("--filter requires a substring")?.clone());
                }
                "--names" => {
                    i += 1;
                    let raw = args.get(i).ok_or("--names requires comma-separated list")?;
                    for part in raw.split(',') {
                        let t = part.trim();
                        if !t.is_empty() {
                            exact_names.push(t.to_string());
                        }
                    }
                }
                "--wait-ms" => {
                    i += 1;
                    wait_ms = args.get(i).ok_or("--wait-ms requires ms")?.parse()?;
                }
                "--limit" => {
                    i += 1;
                    limit = Some(args.get(i).ok_or("--limit requires N")?.parse()?);
                }
                "-h" | "--help" => {
                    println!("Usage: yourremote-vst-capture [--vst3 PATH] [--list] [--names A,B] [--filter SUB] [--all-stereo] [--limit N] [--wait-ms 650] [--out DIR]");
                    return Ok(());
                }
                other => return Err(format!("unknown arg: {other}").into()),
            }
            i += 1;
        }

        let module = Vst3Module::load(&vst3_path)?;
        let audio_mods = module.audio_modules();

        if list_only {
            println!(
                "Loaded {} ({} audio plugin classes):",
                vst3_path.display(),
                audio_mods.len()
            );
            for (idx, c) in audio_mods.iter().enumerate() {
                println!("  [{idx:3}] {} ({})", c.name, c.sub_categories);
            }
            return Ok(());
        }

        fs::create_dir_all(&out_dir)?;

        // Pick target indices
        let mut selected_indices: Vec<usize> = Vec::new();
        if !exact_names.is_empty() {
            for wanted in &exact_names {
                let wl = wanted.to_lowercase();
                if let Some((idx, _)) = audio_mods
                    .iter()
                    .enumerate()
                    .find(|(_, c)| c.name.to_lowercase() == wl)
                    .or_else(|| {
                        audio_mods
                            .iter()
                            .enumerate()
                            .find(|(_, c)| c.name.to_lowercase().contains(&wl))
                    })
                {
                    if !selected_indices.contains(&idx) {
                        selected_indices.push(idx);
                    }
                } else {
                    eprintln!("[skip] not found in VST3 factory: {wanted}");
                }
            }
        } else if let Some(ref sub) = filter_sub {
            let sl = sub.to_lowercase();
            for (idx, c) in audio_mods.iter().enumerate() {
                if c.name.to_lowercase().contains(&sl) {
                    selected_indices.push(idx);
                }
            }
        } else if all_stereo {
            let mut seen_base = BTreeSet::new();
            for (idx, c) in audio_mods.iter().enumerate() {
                if c.name.ends_with(" Stereo") {
                    let base = c.name.trim_end_matches(" Stereo").to_string();
                    if seen_base.insert(base) {
                        selected_indices.push(idx);
                    }
                }
            }
            // Also include mono-only or non-suffixed plugins that have no Stereo counterpart.
            for (idx, c) in audio_mods.iter().enumerate() {
                if c.name.ends_with(" Stereo") || c.name.ends_with(" Mono/Stereo") {
                    continue;
                }
                let base = c.name.trim_end_matches(" Mono").to_string();
                if seen_base.insert(base) {
                    selected_indices.push(idx);
                }
            }
        } else {
            return Err("specify --list, --names, --filter, or --all-stereo".into());
        }

        if let Some(lim) = limit {
            selected_indices.truncate(lim);
        }

        println!(
            "Capturing {} plugins into {} ...",
            selected_indices.len(),
            out_dir.display()
        );

        let mut ok_count = 0usize;
        let mut skip_count = 0usize;
        let mut fail_count = 0usize;

        for idx in selected_indices {
            let cls = &audio_mods[idx];
            let safe = sanitize_filename(&cls.name);
            let png_path = out_dir.join(format!("{safe}.png"));
            let json_path = out_dir.join(format!("{safe}.json"));

            if skip_existing && png_path.exists() && json_path.exists() {
                skip_count += 1;
                continue;
            }

            let t0 = Instant::now();
            match module.instantiate_audio_module_index(idx) {
                Ok(mut plugin) => {
                    let ch = if cls.name.ends_with(" Mono") { 1 } else { 2 };
                    let _ = plugin.prepare(ProcessConfig {
                        sample_rate: 48_000.0,
                        max_block_size: 256,
                        input_channels: ch,
                        output_channels: ch,
                        mode: ProcessMode::Realtime,
                    });
                    // Process 2 silent blocks so Waves alg finishes initializing meters/graphs
                    let in_buf = vec![vec![0.0f32; 256]; ch];
                    let mut out_buf = vec![vec![0.0f32; 256]; ch];
                    let in_refs: Vec<&[f32]> = in_buf.iter().map(|v| v.as_slice()).collect();
                    let mut out_refs: Vec<&mut [f32]> =
                        out_buf.iter_mut().map(|v| v.as_mut_slice()).collect();
                    let _ = plugin.process_planar(&in_refs, &mut out_refs, 256);

                    match EditorWindow::open(&plugin, &format!("Capture - {}", cls.name)) {
                        Ok(mut editor) => {
                            let hwnd = editor.hwnd();
                            unsafe {
                                let _ = SetForegroundWindow(hwnd);
                                let _ = RedrawWindow(hwnd, ptr::null(), ptr::null_mut(), 0x0185);
                            }
                            let deadline = Instant::now() + Duration::from_millis(wait_ms);
                            while Instant::now() < deadline && editor.is_open() {
                                editor.pump_events();
                                thread::sleep(Duration::from_millis(16));
                            }
                            match capture_hwnd_client_rgb(hwnd) {
                                Ok((w, h, rgb)) => {
                                    if let Err(e) = write_png_rgb(&png_path, w, h, &rgb) {
                                        eprintln!("[fail] {} png write: {e}", cls.name);
                                        fail_count += 1;
                                    } else {
                                        // Dump parameter snapshot JSON
                                        let pcount = plugin.parameter_count();
                                        let mut json = format!(
                                            "{{\n  \"name\": \"{}\",\n  \"cid\": \"{}\",\n  \"width\": {},\n  \"height\": {},\n  \"param_count\": {},\n  \"params\": [\n",
                                            escape_json(&cls.name),
                                            cls.cid_hex(),
                                            w,
                                            h,
                                            pcount
                                        );
                                        for pi in 0..pcount {
                                            if let Some(info) = plugin.parameter_info(pi) {
                                                let cur = plugin
                                                    .get_parameter(info.id)
                                                    .unwrap_or(info.default_normalized_value);
                                                let comma = if pi + 1 < pcount { "," } else { "" };
                                                json.push_str(&format!(
                                                    "    {{\"id\":{},\"title\":\"{}\",\"units\":\"{}\",\"steps\":{},\"default\":{:.6},\"value\":{:.6}}}{}\n",
                                                    info.id,
                                                    escape_json(&info.title),
                                                    escape_json(&info.units),
                                                    info.step_count,
                                                    info.default_normalized_value,
                                                    cur,
                                                    comma
                                                ));
                                            }
                                        }
                                        json.push_str("  ]\n}\n");
                                        let _ = fs::write(&json_path, json);
                                        println!(
                                            "[ok] {} -> {}x{} ({} params, {} ms)",
                                            cls.name,
                                            w,
                                            h,
                                            pcount,
                                            t0.elapsed().as_millis()
                                        );
                                        ok_count += 1;
                                    }
                                }
                                Err(e) => {
                                    eprintln!("[fail] {} capture: {e}", cls.name);
                                    fail_count += 1;
                                }
                            }
                            drop(editor);
                        }
                        Err(e) => {
                            eprintln!("[fail] {} open editor: {e}", cls.name);
                            fail_count += 1;
                        }
                    }
                    plugin.stop();
                }
                Err(e) => {
                    eprintln!("[fail] {} instantiate: {e}", cls.name);
                    fail_count += 1;
                }
            }
        }

        println!("Done: {ok_count} captured, {skip_count} skipped, {fail_count} failed.");
        Ok(())
    }
}

#[cfg(windows)]
fn main() {
    if let Err(e) = win_app::run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}
