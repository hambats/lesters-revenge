//! Low-latency DJI Goggles 3 TCP streamer (`ffmpeg` capture + `G3VF` framing + `G3AK`/`G3KY`/`G3RC` reader).

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::protocol::{
    decode_pose_pkt, decode_rc3_pkt, format_key_json, inject_jps, pack_g3vf, FMT_H264, FMT_JPEG, H, W,
};
use crate::ws::WsHub;

#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub ws_port: u16,
    pub g3_port: u16,
    pub serial: String,
    pub adb_path: Option<PathBuf>,
    pub ffmpeg_path: Option<PathBuf>,
    pub goggles: bool,
    pub stereo_default: bool,
    pub stereo_codec: String,
    pub fps: u32,
    pub mbps: u32,
    pub quality: u32,
    pub stream_w: u16,
    pub stream_h: u16,
    pub monitor: u32,
    pub encoder: String,
    pub capture: String,
    pub pix_fmt: String,
    pub pattern: bool,
    pub seconds: f64,
}

fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn exe_dir_candidates() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            dirs.push(d.to_path_buf());
            dirs.push(d.join("tools"));
            if let Some(p) = d.parent() {
                dirs.push(p.to_path_buf());
                dirs.push(p.join("tools"));
                dirs.push(p.join("bin"));
                dirs.push(p.join("platform-tools"));
                if let Some(gp) = p.parent() {
                    dirs.push(gp.join("tools"));
                    dirs.push(gp.join("platform-tools"));
                    if let Some(ggp) = gp.parent() {
                        dirs.push(ggp.join("platform-tools"));
                    }
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd.clone());
        dirs.push(cwd.join("tools"));
        dirs.push(cwd.join("platform-tools"));
    }
    dirs
}

fn scan_winget_for_ffmpeg() -> Option<PathBuf> {
    let local_app = std::env::var_os("LOCALAPPDATA")?;
    let pkg_dir = PathBuf::from(local_app).join("Microsoft").join("WinGet").join("Packages");
    let entries = std::fs::read_dir(pkg_dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if !name.contains("ffmpeg") {
            continue;
        }
        let root = entry.path();
        if root.join("ffmpeg.exe").is_file() {
            return Some(root.join("ffmpeg.exe"));
        }
        if let Ok(sub1) = std::fs::read_dir(&root) {
            for s1 in sub1.flatten() {
                let p1 = s1.path();
                if p1.join("ffmpeg.exe").is_file() {
                    return Some(p1.join("ffmpeg.exe"));
                }
                if p1.join("bin").join("ffmpeg.exe").is_file() {
                    return Some(p1.join("bin").join("ffmpeg.exe"));
                }
            }
        }
    }
    None
}

pub fn find_ffmpeg(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    for dir in exe_dir_candidates() {
        let c = dir.join("ffmpeg.exe");
        if c.is_file() {
            return Some(c);
        }
    }
    if let Some(p) = find_in_path("ffmpeg.exe").or_else(|| find_in_path("ffmpeg")) {
        return Some(p);
    }
    scan_winget_for_ffmpeg()
}

pub fn find_adb(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    for dir in exe_dir_candidates() {
        let c = dir.join("adb.exe");
        if c.is_file() {
            return Some(c);
        }
    }
    find_in_path("adb.exe").or_else(|| find_in_path("adb"))
}

fn test_ffmpeg_encoder(ffmpeg: &Path, codec_name: &str) -> bool {
    Command::new(ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=256x256:r=25",
            "-frames:v",
            "1",
            "-c:v",
            codec_name,
            "-f",
            "null",
            "-",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn probe_available_encoders(ffmpeg: &Path) -> Vec<String> {
    let Ok(out) = Command::new(ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .output()
    else {
        return Vec::new();
    };
    let txt = String::from_utf8_lossy(&out.stdout);
    let mut found = Vec::new();
    for (short, codec) in [
        ("nvenc", "h264_nvenc"),
        ("amf", "h264_amf"),
        ("qsv", "h264_qsv"),
    ] {
        if txt.contains(codec) && test_ffmpeg_encoder(ffmpeg, codec) {
            found.push(short.to_string());
        }
    }
    if txt.contains("libx264") {
        found.push("x264".to_string());
    }
    found
}

struct LatestSlot {
    item: Mutex<(Option<Vec<u8>>, bool)>, // (latest payload, closed)
    cv: Condvar,
}

impl LatestSlot {
    fn new() -> Self {
        Self {
            item: Mutex::new((None, false)),
            cv: Condvar::new(),
        }
    }

    fn push_latest(&self, data: Vec<u8>) {
        let mut g = self.item.lock().unwrap();
        g.0 = Some(data);
        self.cv.notify_one();
    }

    fn close(&self) {
        let mut g = self.item.lock().unwrap();
        g.1 = true;
        self.cv.notify_all();
    }

    fn pop_wait(&self, stop: &AtomicBool) -> Option<Vec<u8>> {
        let mut g = self.item.lock().unwrap();
        loop {
            if let Some(v) = g.0.take() {
                return Some(v);
            }
            if g.1 || stop.load(Ordering::Relaxed) {
                return None;
            }
            let (guard, _) = self.cv.wait_timeout(g, Duration::from_millis(50)).unwrap();
            g = guard;
        }
    }
}

struct FifoQueue {
    state: Mutex<(VecDeque<Vec<u8>>, bool)>,
    cv: Condvar,
}

impl FifoQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new((VecDeque::new(), false)),
            cv: Condvar::new(),
        }
    }

    fn push(&self, data: Vec<u8>) {
        let mut g = self.state.lock().unwrap();
        // Bound backlog to avoid runaway latency if USB drops briefly
        if g.0.len() >= 12 {
            g.0.pop_front();
        }
        g.0.push_back(data);
        self.cv.notify_one();
    }

    fn close(&self) {
        let mut g = self.state.lock().unwrap();
        g.1 = true;
        self.cv.notify_all();
    }

    fn pop_wait(&self, stop: &AtomicBool) -> Option<Vec<u8>> {
        let mut g = self.state.lock().unwrap();
        loop {
            if let Some(v) = g.0.pop_front() {
                return Some(v);
            }
            if g.1 || stop.load(Ordering::Relaxed) {
                return None;
            }
            let (guard, _) = self.cv.wait_timeout(g, Duration::from_millis(50)).unwrap();
            g = guard;
        }
    }
}

struct RxStats {
    acks: AtomicU64,
    rc3: AtomicU64,
}

impl RxStats {
    fn new() -> Self {
        Self {
            acks: AtomicU64::new(0),
            rc3: AtomicU64::new(0),
        }
    }
}

fn spawn_stderr_logger(stderr: std::process::ChildStderr, stop: Arc<AtomicBool>) {
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            eprintln!("[ffmpeg] {line}");
        }
    });
}

fn build_video_input_args(
    cfg: &BridgeConfig,
    sw: u16,
    sh: u16,
    fps: u32,
    pix_fmt: &str,
    gpu_cuda_scale: bool,
) -> Vec<String> {
    if cfg.pattern {
        vec![
            "-re".into(),
            "-f".into(),
            "lavfi".into(),
            "-i".into(),
            format!("testsrc2=size={sw}x{sh}:rate={fps}"),
            "-vf".into(),
            format!("format={pix_fmt}"),
        ]
    } else if cfg.capture == "ddagrab" && gpu_cuda_scale {
        vec![
            "-probesize".into(),
            "32".into(),
            "-analyzeduration".into(),
            "0".into(),
            "-f".into(),
            "lavfi".into(),
            "-i".into(),
            format!("ddagrab=output_idx={}:framerate={fps}:draw_mouse=0", cfg.monitor),
            "-vf".into(),
            format!("hwmap=derive_device=cuda,scale_cuda={sw}:{sh}:format=nv12"),
        ]
    } else if cfg.capture == "ddagrab" {
        vec![
            "-probesize".into(),
            "32".into(),
            "-analyzeduration".into(),
            "0".into(),
            "-f".into(),
            "lavfi".into(),
            "-i".into(),
            format!("ddagrab=output_idx={}:framerate={fps}:draw_mouse=0", cfg.monitor),
            "-vf".into(),
            format!("hwdownload,format=bgra,scale={sw}:{sh}:flags=bilinear,format={pix_fmt}"),
        ]
    } else {
        vec![
            "-f".into(),
            "gdigrab".into(),
            "-framerate".into(),
            fps.to_string(),
            "-i".into(),
            "desktop".into(),
            "-vf".into(),
            format!("scale={sw}:{sh}:flags=bilinear,format={pix_fmt}"),
        ]
    }
}

fn find_marker(haystack: &[u8], marker: [u8; 2]) -> Option<usize> {
    haystack.windows(2).position(|w| w[0] == marker[0] && w[1] == marker[1])
}

fn mjpeg_jps_producer(slot: Arc<LatestSlot>, stop: Arc<AtomicBool>, cfg: BridgeConfig) {
    let Some(ff) = find_ffmpeg(cfg.ffmpeg_path.as_deref()) else {
        eprintln!("[ffmpeg] ffmpeg.exe not found");
        slot.close();
        return;
    };
    let fps = cfg.fps.min(60).max(1);
    let q_scale = ((2.0 + (100.0 - (cfg.quality as f64)) * 0.25).round() as i32).clamp(2, 31);

    let mut args = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];
    if !cfg.pattern && cfg.capture == "ddagrab" {
        args.extend(["-probesize".into(), "32".into(), "-analyzeduration".into(), "0".into()]);
    }
    args.extend(build_video_input_args(&cfg, cfg.stream_w, cfg.stream_h, fps, &cfg.pix_fmt, false));
    args.extend([
        "-c:v".into(),
        "mjpeg".into(),
        "-q:v".into(),
        q_scale.to_string(),
        "-thread_type".into(),
        "slice".into(),
        "-threads".into(),
        "4".into(),
        "-fflags".into(),
        "nobuffer".into(),
        "-flush_packets".into(),
        "1".into(),
        "-f".into(),
        "mjpeg".into(),
        "-".into(),
    ]);

    let mut child = match Command::new(&ff)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[ffmpeg] failed to spawn {:?}: {e}", ff);
            slot.close();
            return;
        }
    };

    if let Some(err) = child.stderr.take() {
        spawn_stderr_logger(err, Arc::clone(&stop));
    }

    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = Vec::with_capacity(256 * 1024);
        let mut chunk = [0u8; 65536];
        while !stop.load(Ordering::Relaxed) {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    while let Some(end) = find_marker(&buf, [0xFF, 0xD9]) {
                        if let Some(start) = find_marker(&buf[..end], [0xFF, 0xD8]) {
                            if let Ok(jps) = inject_jps(&buf[start..end + 2]) {
                                slot.push_latest(jps);
                            }
                        }
                        buf.drain(..end + 2);
                    }
                }
            }
        }
    }

    let _ = child.kill();
    let _ = child.wait();
    slot.close();
}

/// Converts FLV video tags (AVCDecoderConfigurationRecord + AVCC NALU packets) to Annex-B access units.
pub struct FlvH264Parser {
    params: Vec<u8>,
    nal_len: usize,
}

impl Default for FlvH264Parser {
    fn default() -> Self {
        Self::new()
    }
}

impl FlvH264Parser {
    pub fn new() -> Self {
        Self {
            params: Vec::new(),
            nal_len: 4,
        }
    }

    pub fn feed_tag(&mut self, tag_type: u8, body_with_prev: &[u8]) -> Option<Vec<u8>> {
        if tag_type != 9 || body_with_prev.len() < 9 {
            return None;
        }
        let b0 = body_with_prev[0];
        let b1 = body_with_prev[1];
        if (b0 & 0x0F) != 7 {
            return None;
        }
        let d = &body_with_prev[5..body_with_prev.len() - 4];
        const START_CODE: [u8; 4] = [0x00, 0x00, 0x00, 0x01];

        if b1 == 0 {
            if d.len() < 7 {
                return None;
            }
            self.nal_len = ((d[4] & 3) + 1) as usize;
            self.params.clear();
            let nsps = (d[5] & 31) as usize;
            let mut i = 6usize;
            for _ in 0..nsps {
                if i + 2 > d.len() {
                    return None;
                }
                let n = u16::from_be_bytes([d[i], d[i + 1]]) as usize;
                i += 2;
                if i + n > d.len() {
                    return None;
                }
                self.params.extend_from_slice(&START_CODE);
                self.params.extend_from_slice(&d[i..i + n]);
                i += n;
            }
            if i >= d.len() {
                return None;
            }
            let npps = d[i] as usize;
            i += 1;
            for _ in 0..npps {
                if i + 2 > d.len() {
                    return None;
                }
                let n = u16::from_be_bytes([d[i], d[i + 1]]) as usize;
                i += 2;
                if i + n > d.len() {
                    return None;
                }
                self.params.extend_from_slice(&START_CODE);
                self.params.extend_from_slice(&d[i..i + n]);
                i += n;
            }
            return None;
        }

        if b1 != 1 {
            return None;
        }

        let mut au = Vec::with_capacity(d.len() + self.params.len());
        if (b0 >> 4) == 1 {
            au.extend_from_slice(&self.params);
        }
        let mut i = 0usize;
        while i + self.nal_len <= d.len() {
            let mut n = 0usize;
            for &byte in &d[i..i + self.nal_len] {
                n = (n << 8) | (byte as usize);
            }
            if n == 0 || i + self.nal_len + n > d.len() {
                break;
            }
            let nal_type = d[i + self.nal_len] & 31;
            if nal_type != 6 && nal_type != 9 {
                au.extend_from_slice(&START_CODE);
                au.extend_from_slice(&d[i + self.nal_len..i + self.nal_len + n]);
            }
            i += self.nal_len + n;
        }
        if au.is_empty() {
            None
        } else {
            Some(au)
        }
    }
}

fn encoder_codec_args(enc: &str) -> Vec<String> {
    match enc {
        "nvenc" => vec![
            "-c:v".into(), "h264_nvenc".into(),
            "-preset".into(), "p1".into(),
            "-tune".into(), "ull".into(),
            "-rc".into(), "vbr".into(),
            "-cq".into(), "18".into(),
            "-zerolatency".into(), "1".into(),
            "-delay".into(), "0".into(),
            "-profile:v".into(), "high".into(),
        ],
        "amf" => vec![
            "-c:v".into(), "h264_amf".into(),
            "-usage".into(), "ultralowlatency".into(),
            "-quality".into(), "speed".into(),
            "-rc".into(), "vbr_latency".into(),
            "-profile:v".into(), "high".into(),
        ],
        "qsv" => vec![
            "-c:v".into(), "h264_qsv".into(),
            "-preset".into(), "veryfast".into(),
            "-profile:v".into(), "high".into(),
        ],
        _ => vec![
            "-c:v".into(), "libx264".into(),
            "-preset".into(), "ultrafast".into(),
            "-tune".into(), "zerolatency".into(),
            "-profile:v".into(), "high".into(),
            "-pix_fmt".into(), "yuv420p".into(),
        ],
    }
}

fn run_h264_ffmpeg(
    ff: &Path,
    q: &Arc<FifoQueue>,
    stop: &Arc<AtomicBool>,
    cfg: &BridgeConfig,
    sw: u16,
    sh: u16,
    fps: u32,
    enc: &str,
    gpu_cuda_scale: bool,
) -> usize {
    let max_mbps = (cfg.mbps * 3 / 2).max(cfg.mbps + 8);
    let buf_mb = (max_mbps / 4).max(2);

    let mut args = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];
    args.extend(build_video_input_args(cfg, sw, sh, fps, "nv12", gpu_cuda_scale));
    args.extend(encoder_codec_args(enc));
    args.extend([
        "-b:v".into(), format!("{}M", cfg.mbps),
        "-maxrate".into(), format!("{max_mbps}M"),
        "-bufsize".into(), format!("{buf_mb}M"),
        "-bf".into(), "0".into(),
        "-g".into(), fps.to_string(),
        "-fflags".into(), "nobuffer".into(),
        "-flush_packets".into(), "1".into(),
        "-flvflags".into(), "no_duration_filesize".into(),
        "-f".into(), "flv".into(),
        "-".into(),
    ]);

    let mut child = match Command::new(ff)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[ffmpeg] failed to spawn {:?}: {e}", ff);
            return 0;
        }
    };

    if let Some(err) = child.stderr.take() {
        spawn_stderr_logger(err, Arc::clone(stop));
    }

    let mut emitted = 0usize;
    if let Some(mut stdout) = child.stdout.take() {
        let mut flv_hdr = [0u8; 13];
        if stdout.read_exact(&mut flv_hdr).is_ok() {
            let mut parser = FlvH264Parser::new();
            let mut th = [0u8; 11];
            while !stop.load(Ordering::Relaxed) {
                if stdout.read_exact(&mut th).is_err() {
                    break;
                }
                let data_size = ((th[1] as usize) << 16) | ((th[2] as usize) << 8) | (th[3] as usize);
                let mut body = vec![0u8; data_size + 4];
                if stdout.read_exact(&mut body).is_err() {
                    break;
                }
                if let Some(au) = parser.feed_tag(th[0], &body) {
                    emitted += 1;
                    q.push(au);
                }
            }
        }
    }

    let _ = child.kill();
    let _ = child.wait();
    emitted
}

fn h264_producer(q: Arc<FifoQueue>, stop: Arc<AtomicBool>, cfg: BridgeConfig, sw: u16, sh: u16, fps: u32) {
    let Some(ff) = find_ffmpeg(cfg.ffmpeg_path.as_deref()) else {
        eprintln!("[ffmpeg] ffmpeg.exe not found");
        q.close();
        return;
    };

    let order: Vec<&str> = match cfg.encoder.as_str() {
        "nvenc" => vec!["nvenc", "amf", "qsv", "x264"],
        "amf" => vec!["amf", "qsv", "x264"],
        "qsv" => vec!["qsv", "x264"],
        "x264" => vec!["x264"],
        _ => vec!["nvenc", "amf", "qsv", "x264"],
    };

    let usable = if cfg.encoder == "auto" {
        probe_available_encoders(&ff)
    } else {
        Vec::new()
    };

    for enc in order {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        if cfg.encoder == "auto" && !usable.is_empty() && !usable.iter().any(|u| u == enc) {
            continue;
        }
        let try_gpu = enc == "nvenc" && !cfg.pattern && cfg.capture == "ddagrab";
        let emitted = run_h264_ffmpeg(&ff, &q, &stop, &cfg, sw, sh, fps, enc, try_gpu);
        if emitted > 0 || stop.load(Ordering::Relaxed) {
            break;
        }
        if try_gpu {
            eprintln!("[ffmpeg] {enc} scale_cuda failed, retrying CPU bilinear scale...");
            let emitted2 = run_h264_ffmpeg(&ff, &q, &stop, &cfg, sw, sh, fps, enc, false);
            if emitted2 > 0 || stop.load(Ordering::Relaxed) {
                break;
            }
        }
        eprintln!("[ffmpeg] encoder '{enc}' emitted 0 frames, trying next fallback...");
    }
    q.close();
}

fn rx_reader_thread(mut sock: TcpStream, hub: WsHub, stats: Arc<RxStats>, stop: Arc<AtomicBool>) {
    let _ = sock.set_read_timeout(Some(Duration::from_millis(500)));
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];

    while !stop.load(Ordering::Relaxed) {
        match sock.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => break,
        }

        while buf.len() >= 12 {
            match &buf[..4] {
                b"G3AK" => {
                    stats.acks.fetch_add(1, Ordering::Relaxed);
                    buf.drain(..12);
                }
                b"G3KY" => {
                    let code = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
                    hub.broadcast_json(&format_key_json(code));
                    buf.drain(..12);
                }
                b"G3RC" => {
                    if buf.len() < 20 {
                        break;
                    }
                    if let Ok(pkt) = decode_rc3_pkt(&buf[4..17]) {
                        hub.broadcast_json(&pkt.to_json());
                        stats.rc3.fetch_add(1, Ordering::Relaxed);
                    }
                    buf.drain(..20);
                }
                b"G3PO" => {
                    if buf.len() < 24 {
                        break;
                    }
                    if let Ok(pose) = decode_pose_pkt(&buf[4..24]) {
                        hub.broadcast_json(&pose.to_json());
                    }
                    buf.drain(..24);
                }
                _ => {
                    buf.remove(0);
                }
            }
        }
    }
}

pub fn stream_to_goggles(
    cfg: &BridgeConfig,
    hub: &WsHub,
    want_stereo: &Arc<AtomicBool>,
    exit_ev: &Arc<AtomicBool>,
) -> std::io::Result<()> {
    let adb = find_adb(cfg.adb_path.as_deref()).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "adb.exe not found (pass --adb or place in tools/adb.exe)",
        )
    })?;
    let fwd = format!("tcp:{}", cfg.g3_port);
    let mut cmd = Command::new(&adb);
    if !cfg.serial.is_empty() && cfg.serial != "auto" {
        cmd.args(["-s", cfg.serial.as_str()]);
    }
    let status = cmd.args(["forward", &fwd, &fwd]).status()?;
    if !status.success() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            format!("adb forward failed with status {status}"),
        ));
    }

    let t_total0 = Instant::now();
    let addr: SocketAddr = ([127, 0, 0, 1], cfg.g3_port).into();

    while !exit_ev.load(Ordering::Relaxed) {
        let use_stereo = want_stereo.load(Ordering::Relaxed);
        let use_mjpeg = use_stereo && cfg.stereo_codec == "mjpeg";
        let fmt = if use_mjpeg { FMT_JPEG } else { FMT_H264 };
        let (out_w, out_h) = if use_stereo { (cfg.stream_w, cfg.stream_h) } else { (W, H) };
        let prod_fps = if use_stereo { cfg.fps.min(60).max(1) } else { cfg.fps.max(1) };

        let mut sock = match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[stream] connect {addr} failed: {e}");
                thread::sleep(Duration::from_millis(500));
                continue;
            }
        };
        let _ = sock.set_nodelay(true);

        let stop = Arc::new(AtomicBool::new(false));
        let stats = Arc::new(RxStats::new());

        let reader_sock = sock.try_clone()?;
        let hub_c = hub.clone();
        let stats_c = Arc::clone(&stats);
        let stop_r = Arc::clone(&stop);
        let rt = thread::spawn(move || rx_reader_thread(reader_sock, hub_c, stats_c, stop_r));

        let stereo_slot = if use_mjpeg { Some(Arc::new(LatestSlot::new())) } else { None };
        let h264_queue = if use_mjpeg { None } else { Some(Arc::new(FifoQueue::new())) };

        let pt = if let Some(ref slot) = stereo_slot {
            let slot_c = Arc::clone(slot);
            let stop_p = Arc::clone(&stop);
            let cfg_c = cfg.clone();
            thread::spawn(move || mjpeg_jps_producer(slot_c, stop_p, cfg_c))
        } else {
            let q_c = Arc::clone(h264_queue.as_ref().unwrap());
            let stop_p = Arc::clone(&stop);
            let cfg_c = cfg.clone();
            thread::spawn(move || h264_producer(q_c, stop_p, cfg_c, out_w, out_h, prod_fps))
        };

        println!(
            "[stream] connected in {} ({}x{} @ {}fps)",
            if use_mjpeg {
                "3D JPS MJPEG (VIC 1901)"
            } else if use_stereo {
                "3D HW H.264 Crop (VIC 1901)"
            } else {
                "2D H.264 (Plane 4)"
            },
            out_w, out_h, prod_fps
        );
        let mut last_log = Instant::now();
        let mut sent = 0u64;
        let mut total_bytes = 0u64;

        while !exit_ev.load(Ordering::Relaxed) && want_stereo.load(Ordering::Relaxed) == use_stereo {
            let payload_opt = if let Some(ref slot) = stereo_slot {
                slot.pop_wait(&stop)
            } else {
                h264_queue.as_ref().unwrap().pop_wait(&stop)
            };
            let Some(payload) = payload_opt else { break };

            let hdr = pack_g3vf(payload.len() as u32, fmt, out_w, out_h);
            if sock.write_all(&hdr).is_err() || sock.write_all(&payload).is_err() {
                break;
            }
            sent += 1;
            total_bytes += payload.len() as u64;

            if cfg.seconds > 0.0 && t_total0.elapsed().as_secs_f64() >= cfg.seconds {
                exit_ev.store(true, Ordering::Relaxed);
                break;
            }
            let dt = last_log.elapsed().as_secs_f64();
            if dt >= 2.0 {
                let acks = stats.acks.swap(0, Ordering::Relaxed);
                let rc3 = stats.rc3.swap(0, Ordering::Relaxed);
                println!(
                    "[stream {}] tx={:.1} fps  {:.1} Mbit/s  acks={}  rc3={}",
                    if use_stereo { "3D" } else { "2D" },
                    (sent as f64) / dt,
                    (total_bytes as f64) * 8.0 / 1e6 / dt,
                    acks,
                    rc3
                );
                sent = 0;
                total_bytes = 0;
                last_log = Instant::now();
            }
        }

        stop.store(true, Ordering::Relaxed);
        let _ = sock.shutdown(std::net::Shutdown::Both);
        drop(sock);
        let _ = pt.join();
        let _ = rt.join();

        if !exit_ev.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(250));
        }
    }

    Ok(())
}
