//! Goggles 3 wire protocol helpers: G3VF header packing, JPS APP3 injection, RC3 decoding.

pub const W: u16 = 1920;
pub const H: u16 = 1080;
pub const FMT_H264: u32 = 0x3436_3248; // "H264"
pub const FMT_HEVC: u32 = 0x4356_4548; // "HEVC"
pub const FMT_JPEG: u32 = 0x4745_504A; // "JPEG"

pub const JPS_APP3: [u8; 18] = [
    0xFF, 0xE3, 0x00, 0x10,
    b'_', b'J', b'P', b'S',
    b'J', b'P', b'S', b'_',
    0x00, 0x04, 0x01, 0x02, 0x00, 0x00,
];

/// Injects `_JPSJPS_` APP3 stereo marker immediately after JPEG SOI (`FF D8`), idempotently.
pub fn inject_jps(jpg: &[u8]) -> Result<Vec<u8>, &'static str> {
    if jpg.len() < 4 || jpg[0] != 0xFF || jpg[1] != 0xD8 {
        return Err("Invalid JPEG SOI");
    }
    if jpg.len() > 16 && jpg[2] == 0xFF && jpg[3] == 0xE3 && &jpg[6..14] == b"_JPSJPS_" {
        return Ok(jpg.to_vec());
    }
    let mut out = Vec::with_capacity(jpg.len() + JPS_APP3.len());
    out.extend_from_slice(&jpg[..2]);
    out.extend_from_slice(&JPS_APP3);
    out.extend_from_slice(&jpg[2..]);
    Ok(out)
}

/// Packs a 16-byte `G3VF` frame header (`<4sHHII`: magic, width, height, fmt, payload_len).
#[inline]
pub fn pack_g3vf(payload_len: u32, fmt: u32, w: u16, h: u16) -> [u8; 16] {
    let mut hdr = [0u8; 16];
    hdr[0..4].copy_from_slice(b"G3VF");
    hdr[4..6].copy_from_slice(&w.to_le_bytes());
    hdr[6..8].copy_from_slice(&h.to_le_bytes());
    hdr[8..12].copy_from_slice(&fmt.to_le_bytes());
    hdr[12..16].copy_from_slice(&payload_len.to_le_bytes());
    hdr
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rc3Packet {
    pub ch: [u16; 4],
    pub b10: u8,
    pub b12: u8,
}

impl Rc3Packet {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"type\":\"rc3\",\"ch\":[{},{},{},{}],\"b10\":{},\"b12\":{}}}",
            self.ch[0], self.ch[1], self.ch[2], self.ch[3], self.b10, self.b12
        )
    }
}

/// Decodes a 13-byte RC3 packet into 4x 11-bit channels clamped to `[192, 1792]` plus flags `b10`/`b12`.
pub fn decode_rc3_pkt(pkt: &[u8]) -> Result<Rc3Packet, &'static str> {
    if pkt.len() < 13 {
        return Err("RC3 packet shorter than 13 bytes");
    }
    let mut buf = [0u8; 8];
    buf[..6].copy_from_slice(&pkt[1..7]);
    let v = u64::from_le_bytes(buf);
    let mut ch = [0u16; 4];
    for (i, slot) in ch.iter_mut().enumerate() {
        let raw = ((v >> (11 * i)) & 0x7FF) as u16;
        *slot = raw.clamp(192, 1792);
    }
    Ok(Rc3Packet {
        ch,
        b10: pkt[10],
        b12: pkt[12],
    })
}

pub fn format_key_json(code: u32) -> String {
    format!("{{\"type\":\"key\",\"code\":{code}}}")
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PosePacket {
    pub seq: u32,
    pub t_us: u64,
    pub yaw_deg: f32,
    pub pitch_deg: f32,
    pub roll_deg: f32,
    pub flags: u16,
}

impl PosePacket {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"type\":\"pose\",\"seq\":{},\"yaw\":{:.2},\"pitch\":{:.2},\"roll\":{:.2},\"flags\":{}}}",
            self.seq, self.yaw_deg, self.pitch_deg, self.roll_deg, self.flags
        )
    }
}

/// Decodes a 20-byte `G3PO` body (`seq u32, t_us u64, yaw/pitch/roll i16 cdeg, flags u16`).
pub fn decode_pose_pkt(body: &[u8]) -> Result<PosePacket, &'static str> {
    if body.len() < 20 {
        return Err("G3PO body shorter than 20 bytes");
    }
    let seq = u32::from_le_bytes([body[0], body[1], body[2], body[3]]);
    let t_us = u64::from_le_bytes([
        body[4], body[5], body[6], body[7], body[8], body[9], body[10], body[11],
    ]);
    let yaw_c = i16::from_le_bytes([body[12], body[13]]);
    let pitch_c = i16::from_le_bytes([body[14], body[15]]);
    let roll_c = i16::from_le_bytes([body[16], body[17]]);
    let flags = u16::from_le_bytes([body[18], body[19]]);
    Ok(PosePacket {
        seq,
        t_us,
        yaw_deg: (yaw_c as f32) * 0.01,
        pitch_deg: (pitch_c as f32) * 0.01,
        roll_deg: (roll_c as f32) * 0.01,
        flags,
    })
}
