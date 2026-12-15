//! Native Rust replacement for `serve_fpv.py` (COOP/COEP/CORP, Byte Ranges, `/data/batch`, overrides & API).

pub mod batch;
pub mod http;
pub mod patch;
pub mod wasm_patch;

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;

use batch::{gzip_stored, parse_batch_runs, sanitize_rel_path, validate_json};
use http::{
    format_security_headers, handle_connection, mime_type, parse_byte_range, percent_decode,
    resolve_mirror_root, ServerPaths,
};
use patch::{patch_game_js, patch_wgpu_worker};

const VERSION: &str = "0.1.0";

fn detect_base_dir() -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    let candidates = [
        exe_dir.clone(),
        exe_dir.as_ref().and_then(|p| p.parent().map(Path::to_path_buf)),
        exe_dir
            .as_ref()
            .and_then(|p| p.parent().and_then(|q| q.parent()).map(Path::to_path_buf)),
        cwd.clone(),
        cwd.as_ref().and_then(|p| p.parent().map(Path::to_path_buf)),
        cwd.as_ref()
            .and_then(|p| p.parent().and_then(|q| q.parent()).map(Path::to_path_buf)),
    ];
    for cand in candidates.into_iter().flatten() {
        if cand.join("web").join("fpv_index.html").is_file() || resolve_mirror_root(&cand).is_some() {
            return cand;
        }
    }
    exe_dir.or(cwd).unwrap_or_else(|| PathBuf::from("."))
}

pub fn run_selftest() -> Result<(), String> {
    // 1. MIME type mapping
    if mime_type(Path::new("game.wasm")) != "application/wasm" {
        return Err("wasm MIME failed".into());
    }
    if mime_type(Path::new("loader.js")) != "text/javascript; charset=utf-8" {
        return Err("js MIME failed".into());
    }
    if mime_type(Path::new("fpv_index.html")) != "text/html; charset=utf-8" {
        return Err("html MIME failed".into());
    }
    if mime_type(Path::new("chunk.bin")) != "application/octet-stream" {
        return Err("fallback MIME failed".into());
    }

    // 2. Byte Range parser math
    if parse_byte_range("bytes=0-99", 1000) != Ok((0, 99)) {
        return Err("range 0-99 failed".into());
    }
    if parse_byte_range("bytes=500-", 1000) != Ok((500, 999)) {
        return Err("range open-end failed".into());
    }
    if parse_byte_range("bytes=-128", 1000) != Ok((872, 999)) {
        return Err("range suffix failed".into());
    }
    if parse_byte_range("bytes=500-2000", 1000) != Ok((500, 999)) {
        return Err("range clamp failed".into());
    }
    if parse_byte_range("bytes=1000-1010", 1000).is_ok() {
        return Err("range past EOF should fail".into());
    }
    if parse_byte_range("bytes=500-400", 1000).is_ok() {
        return Err("inverted range should fail".into());
    }

    // 3. COOP/COEP/CORP + Accept-Ranges header generation
    let hdr = format_security_headers(&[("Content-Type", "application/wasm")], 42, true);
    for req in [
        "Cross-Origin-Opener-Policy: same-origin",
        "Cross-Origin-Embedder-Policy: require-corp",
        "Cross-Origin-Resource-Policy: same-origin",
        "Accept-Ranges: bytes",
        "Content-Length: 42",
    ] {
        if !hdr.contains(req) {
            return Err(format!("missing header: {req}"));
        }
    }

    // 4. Path traversal guard
    for bad in [
        "/../secret.txt",
        "/data/../../windows/win.ini",
        "/%2e%2e/secret",
        "/C:/Windows/System32",
        "/data\x00.bin",
        "/a%00b",
    ] {
        if percent_decode(bad).and_then(|d| sanitize_rel_path(&d)).is_some() {
            return Err(format!("traversal should have been rejected: {bad}"));
        }
    }
    if percent_decode("/b/8b0b5899ed/game.wasm")
        .and_then(|d| sanitize_rel_path(&d))
        != Some(PathBuf::from("b").join("8b0b5899ed").join("game.wasm"))
    {
        return Err("valid path rejected".into());
    }

    // 5. Batch JSON + stored gzip framing + game.js guard
    validate_json(br#"{"ok":true,"profiles":[1,2,3]}"#)?;
    let runs = parse_batch_runs(br#"[["pack0.bin",0,1023],["pack1.bin",100,199]]"#)?;
    if runs.len() != 2 || runs[0].start != 0 || runs[0].end != 1023 {
        return Err("parse_batch_runs failed".into());
    }
    let gz = gzip_stored(b"hello gta5 fpv");
    if gz.len() < 18 || gz[0] != 0x1F || gz[1] != 0x8B || gz[2] != 0x08 {
        return Err("gzip_stored header invalid".into());
    }
    let patched_js = patch_game_js(b"function wasm_module_int_js(name,defaultValue){return 1;}");
    if !String::from_utf8_lossy(&patched_js).contains("defaultValue===1179670064") {
        return Err("patch_game_js failed".into());
    }

    // 6. wgpu_worker.js synthetic 6-anchor stereo patch
    let sample_wgpu = "let canvas = null, canvasCtx = null, canvasFormat = null, blit = null, canvasConfigured = false;\n\
function clearDS(id, mip, slice, flags, depth, stencil) {\n\tconst t = objs.get(id);\n\tif (!t || t.kind !== 'texture') return;\n}\n\
function makeBlit() {}\n\
\t\tif (!canvasConfigured || canvas.width !== t.desc.size.width || canvas.height !== t.desc.size.height) {\n\
\t\t\tcanvas.width = t.desc.size.width; canvas.height = t.desc.size.height;\n\
\t\t\tcanvasCtx.configure({ device, format: canvasFormat, alphaMode: 'opaque' });\n\
\t\t\tcanvasConfigured = true;\n\
\t\t}\n\
\t\tif (!blit) makeBlit();\n\
\t\tconst pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });\n\
\t\tpass2.setPipeline(blit);\n\
\t\tif (!t.blitBG) t.blitBG = device.createBindGroup({ layout: blit.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) }] });\n\
\t\tpass2.setBindGroup(0, t.blitBG);\n\
\t\tpass2.draw(3);\n\
\t\tpass2.end();\n\
\t\t\tconst q = p + 32, d = S.ds; d.tex = u32[q]; d.mip = u32[q + 1]; d.slice = u32[q + 2]; d.fmt = u32[q + 3]; d.flags = u32[q + 4];\n";
    let patched_wgpu = patch_wgpu_worker(sample_wgpu).map_err(|e| e.to_string())?;
    if !patched_wgpu.contains("makeStereoBlit") || !patched_wgpu.contains("fpvMainDepthId") {
        return Err("patch_wgpu_worker missing stereo hooks".into());
    }

    Ok(())
}

fn main() {
    let mut host = "127.0.0.1".to_string();
    let mut port: u16 = 8755;
    let mut base_dir: Option<PathBuf> = None;
    let mut game_dir: Option<PathBuf> = None;
    let mut data_dir: Option<PathBuf> = None;
    let mut web_dir: Option<PathBuf> = None;
    let mut use_rust_engine = true;
    let mut patch_only = false;
    let mut selftest = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--version" => {
                println!("serve_fpv_rs {VERSION}");
                return;
            }
            "--host" => host = args.next().unwrap_or_else(|| "127.0.0.1".into()),
            "--port" => {
                port = args
                    .next()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or_else(|| {
                        eprintln!("Invalid --port");
                        std::process::exit(2);
                    });
            }
            "--base-dir" => {
                base_dir = Some(PathBuf::from(args.next().unwrap_or_default()));
            }
            "--game-dir" => {
                game_dir = Some(PathBuf::from(args.next().unwrap_or_default()));
            }
            "--data-dir" => {
                data_dir = Some(PathBuf::from(args.next().unwrap_or_default()));
            }
            "--web-dir" => {
                web_dir = Some(PathBuf::from(args.next().unwrap_or_default()));
            }
            "--patch-wasm" => patch_only = true,
            "--rust-engine" => use_rust_engine = true,
            "--orig-engine" => use_rust_engine = false,
            "--selftest" => selftest = true,
            other => {
                eprintln!("Unknown argument: {other}");
                std::process::exit(2);
            }
        }
    }

    if selftest {
        match run_selftest() {
            Ok(()) => {
                println!("SERVE_FPV_SELFTEST_OK");
                return;
            }
            Err(e) => {
                eprintln!("SELFTEST FAILED: {e}");
                std::process::exit(1);
            }
        }
    }

    let base = base_dir.unwrap_or_else(detect_base_dir);
    let data = data_dir.unwrap_or_else(|| base.clone());
    let web = web_dir.unwrap_or_else(|| base.join("web"));
    let mirror = if let Some(ref gd) = game_dir {
        resolve_mirror_root(gd).unwrap_or_else(|| {
            eprintln!("ERROR: Invalid --game-dir (missing b/8b0b5899ed/game.wasm): {:?}", gd);
            std::process::exit(1);
        })
    } else {
        resolve_mirror_root(&base).unwrap_or_else(|| {
            base.join("playgta5")
                .join("playgta5-offline")
                .join("mirror")
                .join("playgta5.com")
        })
    };

    if patch_only {
        let src_wasm = mirror.join("b").join("8b0b5899ed").join("game.wasm");
        let dst_wasm = data.join("patched").join("game.wasm");
        match wasm_patch::patch_game_wasm_file(&src_wasm, &dst_wasm) {
            Ok((src_len, dst_len)) => {
                println!(
                    "PATCHED_OK src={src_len} dst={dst_len} delta=+{} -> {:?}",
                    dst_len.saturating_sub(src_len),
                    dst_wasm
                );
                return;
            }
            Err(e) => {
                eprintln!("ERROR: WASM patch failed: {e}");
                std::process::exit(1);
            }
        }
    }

    let paths = Arc::new(ServerPaths::from_dirs(
        base,
        mirror,
        web,
        data,
        use_rust_engine,
    ));
    if !paths.mirror_root.is_dir() {
        eprintln!("ERROR: Missing extracted mirror dir: {:?}", paths.mirror_root);
        std::process::exit(1);
    }
    if paths.rust_wasm.is_none() && !paths.patched_wasm.is_file() {
        let src_wasm = paths.mirror_root.join("b").join("8b0b5899ed").join("game.wasm");
        if src_wasm.is_file() {
            println!("[serve_fpv_rs] Auto-patching {:?} -> {:?} ...", src_wasm, paths.patched_wasm);
            match wasm_patch::patch_game_wasm_file(&src_wasm, &paths.patched_wasm) {
                Ok((sl, dl)) => {
                    println!("PATCHED_OK src={sl} dst={dl} delta=+{}", dl.saturating_sub(sl));
                }
                Err(e) => {
                    eprintln!("ERROR: Auto-patch failed: {e}");
                    std::process::exit(1);
                }
            }
        } else {
            eprintln!("ERROR: Missing patched WASM and source WASM: {:?}", paths.patched_wasm);
            std::process::exit(1);
        }
    }
    let engine_label = if paths.rust_wasm.is_some() { "playgta5-to-rust (wasm64)" } else { "patched original" };
    println!("[serve_fpv_rs] engine={engine_label}");

    let listener = match TcpListener::bind((host.as_str(), port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("ERROR: Failed to bind {host}:{port}: {e}");
            std::process::exit(1);
        }
    };
    let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("GTA5_FPV_SERVER http://{host}:{actual_port}/?mode=sandbox&res=1920x1080&fixed=1");

    for stream in listener.incoming() {
        let Ok(s) = stream else { continue };
        let paths_c = Arc::clone(&paths);
        thread::spawn(move || handle_connection(s, paths_c));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selftest_passes() {
        run_selftest().expect("serve_fpv_rs selftest must pass");
    }

    #[test]
    fn gzip_stored_crc_and_isize_verified() {
        let payload = b"0123456789abcdef".repeat(5000); // > 64 KiB, spans 2 DEFLATE blocks
        let gz = gzip_stored(&payload);
        assert_eq!(&gz[0..2], &[0x1F, 0x8B]);
        let n = gz.len();
        let crc = u32::from_le_bytes([gz[n - 8], gz[n - 7], gz[n - 6], gz[n - 5]]);
        let isize_val = u32::from_le_bytes([gz[n - 4], gz[n - 3], gz[n - 2], gz[n - 1]]);
        assert_eq!(crc, batch::crc32(&payload));
        assert_eq!(isize_val, payload.len() as u32);
    }

    #[test]
    fn real_wgpu_worker_patches_cleanly_if_present() {
        let base = detect_base_dir();
        let wgpu = base
            .join("playgta5")
            .join("playgta5-offline")
            .join("mirror")
            .join("playgta5.com")
            .join("b")
            .join("8b0b5899ed")
            .join("wgpu_worker.js");
        if wgpu.is_file() {
            let src = std::fs::read_to_string(&wgpu).unwrap();
            let patched = patch_wgpu_worker(&src).expect("real wgpu_worker.js must patch");
            assert!(patched.contains("makeStereoBlit"));
            assert!(patched.contains("fpvMainDepthId"));
        }
    }
}
