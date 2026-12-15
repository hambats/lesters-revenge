//! Multi-threaded RFC 6455 WebSocket server implemented cleanly in pure Rust `std`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// FIPS 180-4 SHA-1 implementation in pure `std`.
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for (i, word) in w[..16].iter_mut().enumerate() {
            let b = &chunk[i * 4..i * 4 + 4];
            *word = u32::from_be_bytes([b[0], b[1], b[2], b[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDCu32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

/// RFC 4648 Base64 encoder in pure `std`.
pub fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((data.len() + 2) / 3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3F) as usize] as char } else { '=' });
    }
    out
}

/// Computes `Sec-WebSocket-Accept` per RFC 6455 Section 1.3.
pub fn ws_accept_key(sec_websocket_key: &str) -> String {
    let mut combined = String::with_capacity(sec_websocket_key.trim().len() + WS_GUID.len());
    combined.push_str(sec_websocket_key.trim());
    combined.push_str(WS_GUID);
    base64_encode(&sha1_digest(combined.as_bytes()))
}

pub fn encode_ws_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | (opcode & 0x0F));
    let len = payload.len();
    if len <= 125 {
        frame.push(len as u8);
    } else if len <= 65535 {
        frame.push(126);
        frame.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(len as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    frame
}

#[derive(Debug)]
pub struct WsFrame {
    pub fin: bool,
    pub opcode: u8,
    pub payload: Vec<u8>,
}

pub fn read_ws_frame<R: Read>(reader: &mut R) -> std::io::Result<WsFrame> {
    let mut hdr = [0u8; 2];
    reader.read_exact(&mut hdr)?;
    let fin = (hdr[0] & 0x80) != 0;
    let opcode = hdr[0] & 0x0F;
    let masked = (hdr[1] & 0x80) != 0;
    let mut len = (hdr[1] & 0x7F) as u64;
    if len == 126 {
        let mut ext = [0u8; 2];
        reader.read_exact(&mut ext)?;
        len = u16::from_be_bytes(ext) as u64;
    } else if len == 127 {
        let mut ext = [0u8; 8];
        reader.read_exact(&mut ext)?;
        len = u64::from_be_bytes(ext);
    }
    if len > 1024 * 1024 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "WebSocket frame too large",
        ));
    }
    let mask = if masked {
        let mut m = [0u8; 4];
        reader.read_exact(&mut m)?;
        Some(m)
    } else {
        None
    };
    let mut payload = vec![0u8; len as usize];
    reader.read_exact(&mut payload)?;
    if let Some(m) = mask {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= m[i & 3];
        }
    }
    Ok(WsFrame { fin, opcode, payload })
}

/// Parses `{"type":"stereo","enabled":true|false}` without external JSON dependencies.
pub fn parse_stereo_control(text: &str) -> Option<bool> {
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if !compact.contains("\"type\":\"stereo\"") {
        return None;
    }
    if let Some(idx) = compact.find("\"enabled\":") {
        let rest = &compact[idx + "\"enabled\":".len()..];
        if rest.starts_with("true") {
            return Some(true);
        }
        if rest.starts_with("false") {
            return Some(false);
        }
    }
    None
}

struct ClientSlot {
    id: u64,
    writer: Arc<Mutex<TcpStream>>,
}

#[derive(Clone)]
pub struct WsHub {
    clients: Arc<Mutex<Vec<ClientSlot>>>,
}

impl WsHub {
    pub fn start(port: u16, on_stereo: Arc<dyn Fn(bool) + Send + Sync>) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        let clients: Arc<Mutex<Vec<ClientSlot>>> = Arc::new(Mutex::new(Vec::new()));
        let hub = Self { clients: Arc::clone(&clients) };

        thread::spawn(move || {
            println!("[bridge] WebSocket telemetry listening on ws://127.0.0.1:{port}");
            let mut next_id = 1u64;
            for conn in listener.incoming() {
                let Ok(stream) = conn else { continue };
                let id = next_id;
                next_id = next_id.wrapping_add(1);
                let clients_ref = Arc::clone(&clients);
                let cb = Arc::clone(&on_stereo);
                thread::spawn(move || handle_ws_client(id, stream, clients_ref, cb));
            }
        });

        Ok(hub)
    }

    pub fn broadcast_json(&self, msg: &str) {
        let frame = encode_ws_frame(0x1, msg.as_bytes());
        let mut guard = self.clients.lock().unwrap();
        guard.retain(|slot| {
            if let Ok(mut w) = slot.writer.lock() {
                w.write_all(&frame).is_ok()
            } else {
                false
            }
        });
    }
}

fn handle_ws_client(
    id: u64,
    stream: TcpStream,
    clients: Arc<Mutex<Vec<ClientSlot>>>,
    on_stereo: Arc<dyn Fn(bool) + Send + Sync>,
) {
    let _ = stream.set_nodelay(true);
    let Ok(writer_stream) = stream.try_clone() else { return };
    let writer = Arc::new(Mutex::new(writer_stream));
    let mut reader = BufReader::new(stream);

    // Read HTTP Upgrade request headers
    let mut sec_key: Option<String> = None;
    let mut line = String::new();
    let mut line_count = 0usize;
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, val)) = trimmed.split_once(':') {
            if name.trim().eq_ignore_ascii_case("sec-websocket-key") {
                sec_key = Some(val.trim().to_string());
            }
        }
        line_count += 1;
        if line_count > 128 {
            return;
        }
    }

    let Some(key) = sec_key else {
        if let Ok(mut w) = writer.lock() {
            let _ = w.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        }
        return;
    };

    let accept = ws_accept_key(&key);
    let handshake = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    {
        let Ok(mut w) = writer.lock() else { return };
        if w.write_all(handshake.as_bytes()).is_err() {
            return;
        }
    }

    clients.lock().unwrap().push(ClientSlot {
        id,
        writer: Arc::clone(&writer),
    });

    let mut text_accum = Vec::new();
    loop {
        let frame = match read_ws_frame(&mut reader) {
            Ok(f) => f,
            Err(_) => break,
        };
        match frame.opcode {
            0x1 => {
                if frame.fin {
                    if let Ok(s) = std::str::from_utf8(&frame.payload) {
                        if let Some(enabled) = parse_stereo_control(s) {
                            on_stereo(enabled);
                        }
                    }
                } else {
                    text_accum.clear();
                    text_accum.extend_from_slice(&frame.payload);
                }
            }
            0x0 => {
                text_accum.extend_from_slice(&frame.payload);
                if frame.fin {
                    if let Ok(s) = std::str::from_utf8(&text_accum) {
                        if let Some(enabled) = parse_stereo_control(s) {
                            on_stereo(enabled);
                        }
                    }
                    text_accum.clear();
                }
            }
            0x8 => {
                if let Ok(mut w) = writer.lock() {
                    let _ = w.write_all(&encode_ws_frame(0x8, &[]));
                }
                break;
            }
            0x9 => {
                if let Ok(mut w) = writer.lock() {
                    let _ = w.write_all(&encode_ws_frame(0xA, &frame.payload));
                }
            }
            0xA => {}
            _ => {}
        }
    }

    clients.lock().unwrap().retain(|c| c.id != id);
}
