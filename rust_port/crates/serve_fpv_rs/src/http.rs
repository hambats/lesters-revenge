//! HTTP/1.1 multi-threaded request handler, Byte Range parser, MIME lookup, and path traversal guard.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use crate::batch::{build_batch_payload, gzip_stored, parse_batch_runs, sanitize_rel_path, validate_json};
use crate::patch::{patch_game_js, patch_wgpu_worker};

#[derive(Clone)]
pub struct ServerPaths {
    pub base_dir: PathBuf,
    pub mirror_root: PathBuf,
    pub web_dir: PathBuf,
    pub patched_wasm: PathBuf,
    pub rust_wasm: Option<PathBuf>,
    pub rust_game_js: Option<PathBuf>,
    pub rust_io_worker: Option<PathBuf>,
    pub profiles_path: PathBuf,
    pub liftoff_profiles_path: PathBuf,
    pub bomb_profiles_path: PathBuf,
    pub calibration_path: PathBuf,
    pub wgpu_worker_cache: Arc<OnceLock<Vec<u8>>>,
    pub game_js_cache: Arc<OnceLock<Vec<u8>>>,
}

/// Resolves the extracted `playgta5.com` mirror root from any user-supplied directory
/// (`<root>`, `<root>\playgta5`, `<root>\playgta5-offline`, `mirror\playgta5.com`, or direct).
pub fn resolve_mirror_root(cand: &Path) -> Option<PathBuf> {
    let candidates = [
        cand.to_path_buf(),
        cand.join("playgta5.com"),
        cand.join("mirror").join("playgta5.com"),
        cand.join("playgta5-offline").join("mirror").join("playgta5.com"),
        cand.join("playgta5")
            .join("playgta5-offline")
            .join("mirror")
            .join("playgta5.com"),
    ];
    for c in candidates {
        let marker_wasm = c.join("b").join("8b0b5899ed").join("game.wasm");
        let marker_wgpu = c.join("b").join("8b0b5899ed").join("wgpu_worker.js");
        if marker_wasm.is_file() || marker_wgpu.is_file() {
            return Some(c);
        }
    }
    None
}

impl ServerPaths {
    pub fn from_base_dir(base_dir: PathBuf) -> Self {
        Self::from_base_dir_with_mode(base_dir, true)
    }

    pub fn from_base_dir_with_mode(base_dir: PathBuf, use_rust_engine: bool) -> Self {
        let mirror_root = resolve_mirror_root(&base_dir).unwrap_or_else(|| {
            base_dir
                .join("playgta5")
                .join("playgta5-offline")
                .join("mirror")
                .join("playgta5.com")
        });
        let web_dir = base_dir.join("web");
        let data_dir = base_dir.clone();
        Self::from_dirs(base_dir, mirror_root, web_dir, data_dir, use_rust_engine)
    }

    pub fn from_dirs(
        base_dir: PathBuf,
        mirror_root: PathBuf,
        web_dir: PathBuf,
        data_dir: PathBuf,
        use_rust_engine: bool,
    ) -> Self {
        let rust_root = base_dir.parent().map(|p| p.join("playgta5-to-rust"));
        let (rust_wasm, rust_game_js, rust_io_worker) = if use_rust_engine {
            if let Some(ref rr) = rust_root {
                let rw = rr.join("linked").join("browser").join("game.wasm");
                let rg = rr.join("linked").join("browser").join("game.js");
                let ri = rr.join("browser").join("io_worker.js");
                (
                    rw.is_file().then_some(rw),
                    rg.is_file().then_some(rg),
                    ri.is_file().then_some(ri),
                )
            } else {
                (None, None, None)
            }
        } else {
            (None, None, None)
        };
        let patched_in_data = data_dir.join("patched").join("game.wasm");
        let patched_in_base = base_dir.join("patched").join("game.wasm");
        let patched_wasm = if patched_in_data.is_file() || !patched_in_base.is_file() {
            patched_in_data
        } else {
            patched_in_base
        };
        Self {
            mirror_root,
            web_dir,
            patched_wasm,
            rust_wasm,
            rust_game_js,
            rust_io_worker,
            profiles_path: data_dir.join("profiles.json"),
            liftoff_profiles_path: data_dir.join("profiles_liftoff.json"),
            bomb_profiles_path: data_dir.join("profiles_bomb.json"),
            calibration_path: data_dir.join("calibration.json"),
            base_dir,
            wgpu_worker_cache: Arc::new(OnceLock::new()),
            game_js_cache: Arc::new(OnceLock::new()),
        }
    }
}

pub fn mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("json") => "application/json",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Parses an HTTP `Range: bytes=...` header into inclusive `(start, end)` offsets.
pub fn parse_byte_range(header: &str, size: u64) -> Result<(u64, u64), ()> {
    let spec = header.trim().strip_prefix("bytes=").ok_or(())?;
    if spec.contains(',') {
        return Err(());
    }
    let (left, right) = spec.split_once('-').ok_or(())?;
    if left.is_empty() && right.is_empty() {
        return Err(());
    }
    if size == 0 {
        return Err(());
    }
    let (start, end) = if left.is_empty() {
        let suffix: u64 = right.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        (size.saturating_sub(suffix), size - 1)
    } else if right.is_empty() {
        let s: u64 = left.parse().map_err(|_| ())?;
        (s, size - 1)
    } else {
        let s: u64 = left.parse().map_err(|_| ())?;
        let e: u64 = right.parse().map_err(|_| ())?;
        (s, e.min(size - 1))
    };

    if start >= size || end < start {
        return Err(());
    }
    Ok((start, end))
}

/// Percent-decodes a URL path component, rejecting malformed sequences and NUL bytes.
pub fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let val = u8::from_str_radix(hex, 16).ok()?;
            if val == 0 {
                return None;
            }
            out.push(val);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Resolves a URL path safely within `root`, blocking `..`, NUL, and symlink/prefix escapes.
pub fn safe_resolve_under(root: &Path, url_path: &str) -> Option<PathBuf> {
    let decoded = percent_decode(url_path)?;
    let rel = sanitize_rel_path(&decoded)?;
    let joined = root.join(rel);
    let canon_root = root.canonicalize().ok()?;
    let canon_target = joined.canonicalize().ok()?;
    if canon_target.starts_with(&canon_root) {
        Some(canon_target)
    } else {
        None
    }
}

pub fn format_security_headers(extra: &[(&str, &str)], content_len: usize, keep_alive: bool) -> String {
    let mut out = String::with_capacity(512);
    for (k, v) in extra {
        out.push_str(k);
        out.push_str(": ");
        out.push_str(v);
        out.push_str("\r\n");
    }
    out.push_str("Cross-Origin-Opener-Policy: same-origin\r\n");
    out.push_str("Cross-Origin-Embedder-Policy: require-corp\r\n");
    out.push_str("Cross-Origin-Resource-Policy: same-origin\r\n");
    out.push_str("Accept-Ranges: bytes\r\n");
    out.push_str(&format!("Content-Length: {content_len}\r\n"));
    out.push_str(if keep_alive {
        "Connection: keep-alive\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
    });
    out
}

fn write_response_bytes(
    w: &mut BufWriter<TcpStream>,
    status: &str,
    ctype: &str,
    data: &[u8],
    extra: &[(&str, &str)],
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<()> {
    let mut headers = Vec::with_capacity(extra.len() + 2);
    headers.push(("Content-Type", ctype));
    headers.extend_from_slice(extra);
    let hdr_block = format_security_headers(&headers, data.len(), keep_alive);
    w.write_all(format!("HTTP/1.1 {status}\r\n").as_bytes())?;
    w.write_all(hdr_block.as_bytes())?;
    if !head_only && !data.is_empty() {
        w.write_all(data)?;
    }
    w.flush()
}

fn write_error(
    w: &mut BufWriter<TcpStream>,
    code: u16,
    reason: &str,
    msg: &str,
    keep_alive: bool,
) -> std::io::Result<()> {
    let body = format!("{code} {reason}: {msg}\n");
    write_response_bytes(
        w,
        &format!("{code} {reason}"),
        "text/plain; charset=utf-8",
        body.as_bytes(),
        &[],
        false,
        keep_alive,
    )
}

fn serve_file_with_range(
    w: &mut BufWriter<TcpStream>,
    fpath: &Path,
    ctype: &str,
    range_hdr: Option<&str>,
    no_store: bool,
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<()> {
    let Ok(meta) = fpath.metadata() else {
        return write_error(w, 404, "Not Found", "Missing file", keep_alive);
    };
    if !meta.is_file() {
        return write_error(w, 404, "Not Found", "Not a file", keep_alive);
    }
    let size = meta.len();

    if let Some(rh) = range_hdr {
        let Ok((start, end)) = parse_byte_range(rh, size) else {
            let cr = format!("bytes */{size}");
            let hdr_block = format_security_headers(&[("Content-Range", &cr)], 0, keep_alive);
            w.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\n")?;
            w.write_all(hdr_block.as_bytes())?;
            return w.flush();
        };
        let len = (end - start + 1) as usize;
        let cr = format!("bytes {start}-{end}/{size}");
        let hdr_block = format_security_headers(
            &[("Content-Type", ctype), ("Content-Range", &cr)],
            len,
            keep_alive,
        );
        w.write_all(b"HTTP/1.1 206 Partial Content\r\n")?;
        w.write_all(hdr_block.as_bytes())?;
        if !head_only {
            let mut f = File::open(fpath)?;
            f.seek(SeekFrom::Start(start))?;
            stream_n_bytes(&mut f, w, len)?;
        }
        return w.flush();
    }

    let mut extra = vec![("Content-Type", ctype)];
    if no_store {
        extra.push(("Cache-Control", "no-store"));
    }
    let hdr_block = format_security_headers(&extra, size as usize, keep_alive);
    w.write_all(b"HTTP/1.1 200 OK\r\n")?;
    w.write_all(hdr_block.as_bytes())?;
    if !head_only {
        let mut f = File::open(fpath)?;
        stream_n_bytes(&mut f, w, size as usize)?;
    }
    w.flush()
}

fn stream_n_bytes(f: &mut File, w: &mut BufWriter<TcpStream>, mut rem: usize) -> std::io::Result<()> {
    let mut buf = vec![0u8; 256 * 1024];
    while rem > 0 {
        let to_read = rem.min(buf.len());
        let n = f.read(&mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        w.write_all(&buf[..n])?;
        rem -= n;
    }
    Ok(())
}

fn split_target(target: &str) -> (&str, &str) {
    let no_frag = target.split('#').next().unwrap_or(target);
    match no_frag.split_once('?') {
        Some((p, q)) => (p, q),
        None => (no_frag, ""),
    }
}

fn query_has(query: &str, key: &str, val: &str) -> bool {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key && v == val {
                return true;
            }
        }
    }
    false
}

pub fn handle_connection(stream: TcpStream, paths: Arc<ServerPaths>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let Ok(write_stream) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);
    let mut writer = BufWriter::new(write_stream);

    loop {
        let mut req_line = String::new();
        match reader.read_line(&mut req_line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let req_line_trimmed = req_line.trim_end_matches(&['\r', '\n'][..]);
        if req_line_trimmed.is_empty() {
            continue;
        }

        let mut parts = req_line_trimmed.split_whitespace();
        let Some(method) = parts.next() else { break };
        let Some(target) = parts.next() else { break };
        let version = parts.next().unwrap_or("HTTP/1.1");

        let mut headers: HashMap<String, String> = HashMap::new();
        let mut line = String::new();
        let mut bad_hdrs = false;
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => {
                    bad_hdrs = true;
                    break;
                }
                Ok(_) => {}
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
            if headers.len() > 128 {
                bad_hdrs = true;
                break;
            }
        }
        if bad_hdrs {
            break;
        }

        let conn_hdr = headers.get("connection").map(|s| s.to_ascii_lowercase());
        let keep_alive = match conn_hdr.as_deref() {
            Some("close") => false,
            Some("keep-alive") => true,
            _ => version != "HTTP/1.0",
        };

        let content_len: usize = headers
            .get("content-length")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);

        let (path, query) = split_target(target);
        let range_hdr = headers.get("range").map(|s| s.as_str());

        let res = match method {
            "GET" | "HEAD" => {
                let head_only = method == "HEAD";
                handle_get_or_head(&mut writer, &paths, path, query, range_hdr, head_only, keep_alive)
            }
            "POST" => handle_post(&mut reader, &mut writer, &paths, path, query, content_len, keep_alive),
            _ => write_error(&mut writer, 405, "Method Not Allowed", method, keep_alive),
        };

        if res.is_err() || !keep_alive {
            break;
        }
    }
}

fn handle_get_or_head(
    w: &mut BufWriter<TcpStream>,
    paths: &ServerPaths,
    path: &str,
    query: &str,
    range_hdr: Option<&str>,
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<()> {
    match path {
        "/" | "/index.html" => serve_file_with_range(
            w,
            &paths.web_dir.join("fpv_index.html"),
            "text/html; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/b/8b0b5899ed/loader.js" => serve_file_with_range(
            w,
            &paths.web_dir.join("fpv_loader.js"),
            "text/javascript; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/b/8b0b5899ed/wgpu_worker.js" => {
            let bytes = paths.wgpu_worker_cache.get_or_init(|| {
                let src_path = paths.mirror_root.join("b").join("8b0b5899ed").join("wgpu_worker.js");
                let raw = std::fs::read_to_string(&src_path).unwrap_or_default();
                patch_wgpu_worker(&raw)
                    .map(|s| s.into_bytes())
                    .unwrap_or_else(|e| {
                        eprintln!("[serve_fpv_rs] wgpu_worker patch error: {e}");
                        raw.into_bytes()
                    })
            });
            write_response_bytes(
                w,
                "200 OK",
                "text/javascript; charset=utf-8",
                bytes,
                &[("Cache-Control", "no-store")],
                head_only,
                keep_alive,
            )
        }
        "/b/8b0b5899ed/game.wasm" => serve_file_with_range(
            w,
            paths.rust_wasm.as_deref().unwrap_or(&paths.patched_wasm),
            "application/wasm",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/b/8b0b5899ed/io_worker.js" => {
            if let Some(ref io_path) = paths.rust_io_worker {
                serve_file_with_range(
                    w,
                    io_path,
                    "text/javascript; charset=utf-8",
                    range_hdr,
                    true,
                    head_only,
                    keep_alive,
                )
            } else {
                let fallback = paths.mirror_root.join("b").join("8b0b5899ed").join("io_worker.js");
                serve_file_with_range(
                    w,
                    &fallback,
                    "text/javascript; charset=utf-8",
                    range_hdr,
                    false,
                    head_only,
                    keep_alive,
                )
            }
        }
        "/b/8b0b5899ed/game.js" => {
            let bytes = paths.game_js_cache.get_or_init(|| {
                let default_js = paths.mirror_root.join("b").join("8b0b5899ed").join("game.js");
                let src_path = paths.rust_game_js.as_deref().unwrap_or(&default_js);
                match std::fs::read(src_path) {
                    Ok(raw) => patch_game_js(&raw),
                    Err(_) => Vec::new(),
                }
            });
            if bytes.is_empty() {
                write_error(w, 404, "Not Found", "Missing game.js", keep_alive)
            } else {
                write_response_bytes(
                    w,
                    "200 OK",
                    "text/javascript; charset=utf-8",
                    bytes,
                    &[("Cache-Control", "no-store")],
                    head_only,
                    keep_alive,
                )
            }
        }
        "/fpv/fpv_physics.js" => serve_file_with_range(
            w,
            &paths.web_dir.join("fpv_physics.js"),
            "text/javascript; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/fpv/liftoff_physics.js" => serve_file_with_range(
            w,
            &paths.web_dir.join("liftoff_physics.js"),
            "text/javascript; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/fpv/fpv_calibration.js" => serve_file_with_range(
            w,
            &paths.web_dir.join("fpv_calibration.js"),
            "text/javascript; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/fpv/fpv_osd.js" => serve_file_with_range(
            w,
            &paths.web_dir.join("fpv_osd.js"),
            "text/javascript; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        "/fpv/fpv_invasion.js" => serve_file_with_range(
            w,
            &paths.web_dir.join("fpv_invasion.js"),
            "text/javascript; charset=utf-8",
            range_hdr,
            true,
            head_only,
            keep_alive,
        ),
        p if p.starts_with("/fpv/art/") => {
            let rel = &p["/fpv/".len()..];
            let Some(resolved) = safe_resolve_under(&paths.web_dir, rel) else {
                return write_error(w, 404, "Not Found", path, keep_alive);
            };
            if !resolved.is_file() {
                return write_error(w, 404, "Not Found", path, keep_alive);
            }
            let ctype = mime_type(&resolved);
            serve_file_with_range(w, &resolved, ctype, range_hdr, true, head_only, keep_alive)
        }
        "/api/profiles" => {
            let pp = if query_has(query, "engine", "bomb") {
                &paths.bomb_profiles_path
            } else if query_has(query, "engine", "liftoff") {
                &paths.liftoff_profiles_path
            } else {
                &paths.profiles_path
            };
            let data = std::fs::read(pp).unwrap_or_else(|_| b"{}".to_vec());
            write_response_bytes(
                w,
                "200 OK",
                "application/json",
                &data,
                &[("Cache-Control", "no-store")],
                head_only,
                keep_alive,
            )
        }
        "/api/calibration" => {
            let data = std::fs::read(&paths.calibration_path).unwrap_or_else(|_| b"{}".to_vec());
            write_response_bytes(
                w,
                "200 OK",
                "application/json",
                &data,
                &[("Cache-Control", "no-store")],
                head_only,
                keep_alive,
            )
        }
        "/api/capabilities" => {
            let has_custom_loading = paths.web_dir.join("art").join("lester_l0_sky.webp").is_file();
            let json = format!(
                "{{\"hasCustomLoadingArt\":{}}}",
                has_custom_loading
            );
            write_response_bytes(
                w,
                "200 OK",
                "application/json",
                json.as_bytes(),
                &[("Cache-Control", "no-store")],
                head_only,
                keep_alive,
            )
        }
        _ => {
            let Some(mut resolved) = safe_resolve_under(&paths.mirror_root, path) else {
                return write_error(w, 404, "Not Found", path, keep_alive);
            };
            if resolved.is_dir() {
                resolved = resolved.join("index.html");
            }
            if !resolved.is_file() {
                return write_error(w, 404, "Not Found", path, keep_alive);
            }
            let ctype = mime_type(&resolved);
            serve_file_with_range(w, &resolved, ctype, range_hdr, false, head_only, keep_alive)
        }
    }
}

fn handle_post(
    reader: &mut BufReader<TcpStream>,
    w: &mut BufWriter<TcpStream>,
    paths: &ServerPaths,
    path: &str,
    query: &str,
    content_len: usize,
    keep_alive: bool,
) -> std::io::Result<()> {
    match path {
        "/api/profiles" | "/api/calibration" => {
            if content_len > 256 * 1024 {
                return write_error(w, 413, "Payload Too Large", "Max 256 KiB", false);
            }
            let mut body = vec![0u8; content_len];
            reader.read_exact(&mut body)?;
            if let Err(e) = validate_json(&body) {
                return write_error(w, 400, "Bad Request", e, keep_alive);
            }
            let target_path = if path == "/api/calibration" {
                &paths.calibration_path
            } else if query_has(query, "engine", "bomb") {
                &paths.bomb_profiles_path
            } else if query_has(query, "engine", "liftoff") {
                &paths.liftoff_profiles_path
            } else {
                &paths.profiles_path
            };
            if let Some(parent) = target_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Err(e) = std::fs::write(target_path, &body) {
                return write_error(w, 500, "Internal Server Error", &e.to_string(), keep_alive);
            }
            write_response_bytes(
                w,
                "200 OK",
                "application/json",
                br#"{"ok":true}"#,
                &[("Cache-Control", "no-store")],
                false,
                keep_alive,
            )
        }
        "/log" => {
            let to_read = content_len.min(256 * 1024);
            let mut sink = vec![0u8; to_read];
            reader.read_exact(&mut sink)?;
            if content_len > to_read {
                return write_error(w, 413, "Payload Too Large", "Max 256 KiB", false);
            }
            write_response_bytes(
                w,
                "200 OK",
                "text/plain",
                b"",
                &[("Cache-Control", "no-store")],
                false,
                keep_alive,
            )
        }
        "/data/batch" => {
            if content_len > 1024 * 1024 {
                return write_error(w, 413, "Payload Too Large", "Max 1 MiB", false);
            }
            let mut body = vec![0u8; content_len];
            reader.read_exact(&mut body)?;
            let items = match parse_batch_runs(&body) {
                Ok(v) => v,
                Err(e) => return write_error(w, 400, "Bad Request", e, keep_alive),
            };
            let data_root = paths.mirror_root.join("data");
            let (raw_payload, run_lengths) = match build_batch_payload(&data_root, &items) {
                Ok(v) => v,
                Err(e) => return write_error(w, 400, "Bad Request", &e, keep_alive),
            };
            let compressed = query_has(query, "gz", "1");
            if compressed {
                let gz = gzip_stored(&raw_payload);
                write_response_bytes(
                    w,
                    "200 OK",
                    "application/octet-stream",
                    &gz,
                    &[("X-Run-Lengths", &run_lengths), ("Content-Encoding", "gzip")],
                    false,
                    keep_alive,
                )
            } else {
                write_response_bytes(
                    w,
                    "200 OK",
                    "application/octet-stream",
                    &raw_payload,
                    &[("X-Run-Lengths", &run_lengths)],
                    false,
                    keep_alive,
                )
            }
        }
        _ => {
            let mut sink = vec![0u8; content_len.min(64 * 1024)];
            if content_len <= sink.len() {
                let _ = reader.read_exact(&mut sink[..content_len]);
            }
            write_error(w, 404, "Not Found", path, keep_alive)
        }
    }
}
