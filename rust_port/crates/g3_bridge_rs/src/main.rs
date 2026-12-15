//! Native Rust replacement for `g3_bridge.py`: RFC 6455 WebSocket hub + DJI Goggles 3 streamer.

pub mod protocol;
pub mod streamer;
pub mod ws;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use protocol::{decode_pose_pkt, decode_rc3_pkt, inject_jps, pack_g3vf, FMT_H264, FMT_JPEG, H, W};
use streamer::{find_ffmpeg, probe_available_encoders, stream_to_goggles, BridgeConfig};
use ws::{ws_accept_key, WsHub};

const VERSION: &str = "0.1.0";

pub fn run_selftest() -> Result<(), String> {
    // 1. RFC 6455 Sec-WebSocket-Accept canonical test vector
    let accept = ws_accept_key("dGhlIHNhbXBsZSBub25jZQ==");
    if accept != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
        return Err(format!("RFC 6455 accept mismatch: got {accept}"));
    }

    // 2. G3VF header packing (H264 & JPEG)
    let hdr_h = pack_g3vf(12345, FMT_H264, W, H);
    if &hdr_h[0..4] != b"G3VF"
        || u16::from_le_bytes([hdr_h[4], hdr_h[5]]) != 1920
        || u16::from_le_bytes([hdr_h[6], hdr_h[7]]) != 1080
        || u32::from_le_bytes([hdr_h[8], hdr_h[9], hdr_h[10], hdr_h[11]]) != FMT_H264
        || u32::from_le_bytes([hdr_h[12], hdr_h[13], hdr_h[14], hdr_h[15]]) != 12345
    {
        return Err("pack_g3vf H264 failed".into());
    }

    // 3. inject_jps APP3 marker injection & idempotency
    let dummy_jpg = b"\xFF\xD8\xFF\xE0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xFF\xD9";
    let jps = inject_jps(dummy_jpg).map_err(|e| e.to_string())?;
    if &jps[..4] != b"\xFF\xD8\xFF\xE3" || &jps[6..14] != b"_JPSJPS_" {
        return Err("inject_jps header mismatch".into());
    }
    if inject_jps(&jps).map_err(|e| e.to_string())? != jps {
        return Err("inject_jps idempotency failed".into());
    }
    let hdr_j = pack_g3vf(jps.len() as u32, FMT_JPEG, W, H);
    if u32::from_le_bytes([hdr_j[8], hdr_j[9], hdr_j[10], hdr_j[11]]) != FMT_JPEG
        || u32::from_le_bytes([hdr_j[12], hdr_j[13], hdr_j[14], hdr_j[15]]) as usize != jps.len()
    {
        return Err("pack_g3vf JPEG failed".into());
    }

    // 4. decode_rc3_pkt 4x 11-bit channel unpacking + clamping + b10/b12
    let mut pkt = [0u8; 13];
    let v: u64 = 992 | (992 << 11) | (192 << 22) | (992 << 33);
    pkt[1..7].copy_from_slice(&v.to_le_bytes()[..6]);
    pkt[10] = 0x10;
    pkt[12] = 0x20;
    let decoded = decode_rc3_pkt(&pkt).map_err(|e| e.to_string())?;
    if decoded.ch != [992, 992, 192, 992] || decoded.b10 != 0x10 || decoded.b12 != 0x20 {
        return Err(format!("decode_rc3_pkt mismatch: {:?}", decoded));
    }

    // 5. decode_pose_pkt 20-byte G3PO body decoding
    let mut pose_body = [0u8; 20];
    pose_body[0..4].copy_from_slice(&42u32.to_le_bytes());
    pose_body[4..12].copy_from_slice(&1234567u64.to_le_bytes());
    pose_body[12..14].copy_from_slice(&(-1250i16).to_le_bytes());
    pose_body[14..16].copy_from_slice(&350i16.to_le_bytes());
    pose_body[16..18].copy_from_slice(&(-75i16).to_le_bytes());
    pose_body[18..20].copy_from_slice(&1u16.to_le_bytes());
    let pose = decode_pose_pkt(&pose_body).map_err(|e| e.to_string())?;
    if pose.seq != 42 || (pose.yaw_deg + 12.5).abs() > 0.02 || (pose.pitch_deg - 3.5).abs() > 0.02 {
        return Err(format!("decode_pose_pkt mismatch: {:?}", pose));
    }

    Ok(())
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
enum Action {
    Run,
    Selftest,
    ProbeEncoders,
    Version,
}

fn parse_args() -> Result<(BridgeConfig, Action), String> {
    let mut cfg = BridgeConfig {
        ws_port: 8756,
        g3_port: 5820,
        serial: String::new(),
        adb_path: None,
        ffmpeg_path: None,
        goggles: false,
        stereo_default: true,
        stereo_codec: "h264".into(),
        fps: 60,
        mbps: 28,
        quality: 92,
        stream_w: 2560,
        stream_h: 720,
        monitor: 0,
        encoder: "auto".into(),
        capture: "ddagrab".into(),
        pix_fmt: "yuvj420p".into(),
        pattern: false,
        seconds: 0.0,
    };
    let mut action = Action::Run;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--version" => action = Action::Version,
            "--probe-encoders" => action = Action::ProbeEncoders,
            "--ws-port" => cfg.ws_port = args.next().ok_or("missing --ws-port")?.parse().map_err(|e| format!("{e}"))?,
            "--g3-port" => cfg.g3_port = args.next().ok_or("missing --g3-port")?.parse().map_err(|e| format!("{e}"))?,
            "--serial" => cfg.serial = args.next().ok_or("missing --serial")?,
            "--adb" => cfg.adb_path = Some(PathBuf::from(args.next().ok_or("missing --adb")?)),
            "--ffmpeg" => cfg.ffmpeg_path = Some(PathBuf::from(args.next().ok_or("missing --ffmpeg")?)),
            "--goggles" => cfg.goggles = true,
            "--stereo" => cfg.stereo_default = true,
            "--h264" => cfg.stereo_default = false,
            "--stereo-codec" => {
                let v = args.next().ok_or("missing --stereo-codec")?;
                if v != "h264" && v != "mjpeg" {
                    return Err(format!("invalid --stereo-codec: {v}"));
                }
                cfg.stereo_codec = v;
            }
            "--fps" => cfg.fps = args.next().ok_or("missing --fps")?.parse().map_err(|e| format!("{e}"))?,
            "--mbps" => cfg.mbps = args.next().ok_or("missing --mbps")?.parse().map_err(|e| format!("{e}"))?,
            "--quality" => cfg.quality = args.next().ok_or("missing --quality")?.parse().map_err(|e| format!("{e}"))?,
            "--stream-res" => {
                let v = args.next().ok_or("missing --stream-res")?;
                let (ws, hs) = v.split_once('x').ok_or_else(|| format!("invalid --stream-res: {v}"))?;
                cfg.stream_w = ws.parse().map_err(|e| format!("{e}"))?;
                cfg.stream_h = hs.parse().map_err(|e| format!("{e}"))?;
            }
            "--monitor" => cfg.monitor = args.next().ok_or("missing --monitor")?.parse().map_err(|e| format!("{e}"))?,
            "--encoder" => {
                let v = args.next().ok_or("missing --encoder")?;
                if !matches!(v.as_str(), "auto" | "nvenc" | "amf" | "qsv" | "x264") {
                    return Err(format!("invalid --encoder: {v}"));
                }
                cfg.encoder = v;
            }
            "--capture" => {
                let v = args.next().ok_or("missing --capture")?;
                if v != "gdigrab" && v != "ddagrab" {
                    return Err(format!("invalid --capture: {v}"));
                }
                cfg.capture = v;
            }
            "--pix-fmt" => {
                let v = args.next().ok_or("missing --pix-fmt")?;
                if v != "yuvj420p" && v != "yuvj422p" {
                    return Err(format!("invalid --pix-fmt: {v}"));
                }
                cfg.pix_fmt = v;
            }
            "--pattern" => cfg.pattern = true,
            "--seconds" => cfg.seconds = args.next().ok_or("missing --seconds")?.parse().map_err(|e| format!("{e}"))?,
            "--selftest" => action = Action::Selftest,
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok((cfg, action))
}

fn main() {
    let (cfg, action) = match parse_args() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("Argument error: {e}");
            std::process::exit(2);
        }
    };

    match action {
        Action::Version => {
            println!("g3_bridge_rs {VERSION}");
            return;
        }
        Action::Selftest => {
            match run_selftest() {
                Ok(()) => {
                    println!("G3_BRIDGE_SELFTEST_OK");
                    return;
                }
                Err(e) => {
                    eprintln!("SELFTEST FAILED: {e}");
                    std::process::exit(1);
                }
            }
        }
        Action::ProbeEncoders => {
            match find_ffmpeg(cfg.ffmpeg_path.as_deref()) {
                Some(ff) => {
                    let encs = probe_available_encoders(&ff);
                    let rec = encs.first().map(|s| s.as_str()).unwrap_or("");
                    let enc_json: Vec<String> = encs.iter().map(|s| format!("\"{}\"", json_escape(s))).collect();
                    let ff_str = ff.to_string_lossy();
                    println!(
                        "{{\"ffmpeg\":\"{}\",\"encoders\":[{}],\"recommended\":\"{}\"}}",
                        json_escape(&ff_str),
                        enc_json.join(","),
                        json_escape(rec)
                    );
                    return;
                }
                None => {
                    println!("{{\"ffmpeg\":\"\",\"encoders\":[],\"recommended\":\"\"}}");
                    return;
                }
            }
        }
        Action::Run => {}
    }

    let want_stereo = Arc::new(AtomicBool::new(cfg.stereo_default));
    let exit_ev = Arc::new(AtomicBool::new(false));
    let stereo_cb_ref = Arc::clone(&want_stereo);

    let hub = match WsHub::start(
        cfg.ws_port,
        Arc::new(move |en| {
            stereo_cb_ref.store(en, Ordering::Relaxed);
        }),
    ) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("[bridge] failed to bind WebSocket port {}: {e}", cfg.ws_port);
            std::process::exit(1);
        }
    };

    if cfg.goggles {
        if let Err(e) = stream_to_goggles(&cfg, &hub, &want_stereo, &exit_ev) {
            eprintln!("[stream] error: {e}");
            std::process::exit(1);
        }
    } else {
        println!("[bridge] Running in PC-only WebSocket mode (Ctrl+C to stop)");
        loop {
            thread::sleep(Duration::from_secs(1));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::streamer::FlvH264Parser;
    use crate::ws::{encode_ws_frame, parse_stereo_control, read_ws_frame};
    use std::io::Cursor;

    #[test]
    fn selftest_passes() {
        run_selftest().expect("g3_bridge selftest must pass");
    }

    #[test]
    fn reject_bad_jpeg_soi() {
        assert!(inject_jps(b"\x00\x00\x00\x00").is_err());
        assert!(inject_jps(b"\xFF\xD8").is_err());
    }

    #[test]
    fn ws_frame_roundtrip_and_stereo_json() {
        let msg = br#"{"type":"stereo","enabled":false}"#;
        let encoded = encode_ws_frame(0x1, msg);
        let mut cursor = Cursor::new(encoded);
        let frame = read_ws_frame(&mut cursor).unwrap();
        assert!(frame.fin);
        assert_eq!(frame.opcode, 0x1);
        let txt = std::str::from_utf8(&frame.payload).unwrap();
        assert_eq!(parse_stereo_control(txt), Some(false));
        assert_eq!(parse_stereo_control(r#"{"type": "stereo", "enabled": true}"#), Some(true));
        assert_eq!(parse_stereo_control(r#"{"type":"ping"}"#), None);
    }

    #[test]
    fn flv_h264_avcc_to_annexb() {
        let mut parser = FlvH264Parser::new();
        // Sequence header: SPS = [0x67, 0x42, 0x00, 0x1E], PPS = [0x68, 0xCE, 0x3C, 0x80]
        let mut seq_body = vec![0x17, 0x00, 0x00, 0x00, 0x00];
        seq_body.extend_from_slice(&[
            0x01, 0x42, 0x00, 0x1E, 0xFF, // version, profile, compat, level, lengthSizeMinusOne=3 (4B)
            0xE1, 0x00, 0x04, 0x67, 0x42, 0x00, 0x1E, // 1 SPS
            0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80, // 1 PPS
        ]);
        seq_body.extend_from_slice(&[0, 0, 0, 0]); // prev tag size
        assert!(parser.feed_tag(9, &seq_body).is_none());

        // Keyframe with 1 IDR NALU (type 5) and 1 SEI NALU (type 6, skipped)
        let mut idr_body = vec![0x17, 0x01, 0x00, 0x00, 0x00];
        idr_body.extend_from_slice(&2u32.to_be_bytes());
        idr_body.extend_from_slice(&[0x06, 0x05]); // SEI -> skipped
        idr_body.extend_from_slice(&3u32.to_be_bytes());
        idr_body.extend_from_slice(&[0x65, 0x88, 0x84]); // IDR -> kept
        idr_body.extend_from_slice(&[0, 0, 0, 0]);

        let au = parser.feed_tag(9, &idr_body).expect("must emit AU");
        // Should contain start+SPS + start+PPS + start+IDR
        assert_eq!(
            au,
            vec![
                0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1E,
                0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80,
                0, 0, 0, 1, 0x65, 0x88, 0x84
            ]
        );
    }
}
