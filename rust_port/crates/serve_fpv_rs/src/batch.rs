//! Zero-dependency JSON validation, `/data/batch` multi-range packer, and RFC 1952 stored-DEFLATE gzip.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Minimal strict RFC 8259 JSON validator in pure `std`.
pub fn validate_json(input: &[u8]) -> Result<(), &'static str> {
    let s = std::str::from_utf8(input).map_err(|_| "Invalid UTF-8 in JSON")?;
    let bytes = s.as_bytes();
    let mut pos = 0usize;
    skip_ws(bytes, &mut pos);
    parse_value(bytes, &mut pos, 0)?;
    skip_ws(bytes, &mut pos);
    if pos != bytes.len() {
        return Err("Trailing characters after JSON");
    }
    Ok(())
}

fn skip_ws(b: &[u8], pos: &mut usize) {
    while *pos < b.len() && matches!(b[*pos], b' ' | b'\t' | b'\r' | b'\n') {
        *pos += 1;
    }
}

fn parse_value(b: &[u8], pos: &mut usize, depth: usize) -> Result<(), &'static str> {
    if depth > 64 {
        return Err("JSON nesting too deep");
    }
    skip_ws(b, pos);
    if *pos >= b.len() {
        return Err("Unexpected EOF in JSON");
    }
    match b[*pos] {
        b'{' => parse_object(b, pos, depth + 1),
        b'[' => parse_array(b, pos, depth + 1),
        b'"' => parse_string(b, pos).map(|_| ()),
        b't' => expect_lit(b, pos, b"true"),
        b'f' => expect_lit(b, pos, b"false"),
        b'n' => expect_lit(b, pos, b"null"),
        b'-' | b'0'..=b'9' => parse_number(b, pos).map(|_| ()),
        _ => Err("Invalid JSON token"),
    }
}

fn expect_lit(b: &[u8], pos: &mut usize, lit: &[u8]) -> Result<(), &'static str> {
    if b[*pos..].starts_with(lit) {
        *pos += lit.len();
        Ok(())
    } else {
        Err("Invalid JSON literal")
    }
}

fn parse_string(b: &[u8], pos: &mut usize) -> Result<String, &'static str> {
    if b.get(*pos) != Some(&b'"') {
        return Err("Expected string");
    }
    *pos += 1;
    let mut out = String::new();
    while *pos < b.len() {
        let ch = b[*pos];
        *pos += 1;
        match ch {
            b'"' => return Ok(out),
            b'\\' => {
                if *pos >= b.len() {
                    return Err("Unterminated escape");
                }
                let esc = b[*pos];
                *pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0c'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        if *pos + 4 > b.len() {
                            return Err("Bad unicode escape");
                        }
                        let hex = std::str::from_utf8(&b[*pos..*pos + 4]).map_err(|_| "Bad hex")?;
                        let code = u32::from_str_radix(hex, 16).map_err(|_| "Bad hex")?;
                        *pos += 4;
                        if let Some(c) = char::from_u32(code) {
                            out.push(c);
                        }
                    }
                    _ => return Err("Invalid escape char"),
                }
            }
            0..=0x1F => return Err("Unescaped control char"),
            _ => out.push(ch as char),
        }
    }
    Err("Unterminated string")
}

fn parse_number(b: &[u8], pos: &mut usize) -> Result<i64, &'static str> {
    let start = *pos;
    if b[*pos] == b'-' {
        *pos += 1;
    }
    if *pos >= b.len() || !b[*pos].is_ascii_digit() {
        return Err("Invalid number");
    }
    if b[*pos] == b'0' {
        *pos += 1;
    } else {
        while *pos < b.len() && b[*pos].is_ascii_digit() {
            *pos += 1;
        }
    }
    let int_end = *pos;
    let mut is_float = false;
    if *pos < b.len() && b[*pos] == b'.' {
        is_float = true;
        *pos += 1;
        if *pos >= b.len() || !b[*pos].is_ascii_digit() {
            return Err("Invalid fraction");
        }
        while *pos < b.len() && b[*pos].is_ascii_digit() {
            *pos += 1;
        }
    }
    if *pos < b.len() && (b[*pos] == b'e' || b[*pos] == b'E') {
        is_float = true;
        *pos += 1;
        if *pos < b.len() && (b[*pos] == b'+' || b[*pos] == b'-') {
            *pos += 1;
        }
        if *pos >= b.len() || !b[*pos].is_ascii_digit() {
            return Err("Invalid exponent");
        }
        while *pos < b.len() && b[*pos].is_ascii_digit() {
            *pos += 1;
        }
    }
    if is_float {
        let s = std::str::from_utf8(&b[start..*pos]).map_err(|_| "Bad float")?;
        let f: f64 = s.parse().map_err(|_| "Bad float")?;
        Ok(f as i64)
    } else {
        let s = std::str::from_utf8(&b[start..int_end]).map_err(|_| "Bad int")?;
        s.parse::<i64>().map_err(|_| "Int overflow")
    }
}

fn parse_array(b: &[u8], pos: &mut usize, depth: usize) -> Result<(), &'static str> {
    *pos += 1;
    skip_ws(b, pos);
    if b.get(*pos) == Some(&b']') {
        *pos += 1;
        return Ok(());
    }
    loop {
        parse_value(b, pos, depth)?;
        skip_ws(b, pos);
        match b.get(*pos) {
            Some(b',') => *pos += 1,
            Some(b']') => {
                *pos += 1;
                return Ok(());
            }
            _ => return Err("Expected ',' or ']'"),
        }
    }
}

fn parse_object(b: &[u8], pos: &mut usize, depth: usize) -> Result<(), &'static str> {
    *pos += 1;
    skip_ws(b, pos);
    if b.get(*pos) == Some(&b'}') {
        *pos += 1;
        return Ok(());
    }
    loop {
        skip_ws(b, pos);
        parse_string(b, pos)?;
        skip_ws(b, pos);
        if b.get(*pos) != Some(&b':') {
            return Err("Expected ':'");
        }
        *pos += 1;
        parse_value(b, pos, depth)?;
        skip_ws(b, pos);
        match b.get(*pos) {
            Some(b',') => *pos += 1,
            Some(b'}') => {
                *pos += 1;
                return Ok(());
            }
            _ => return Err("Expected ',' or '}'"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchItem {
    pub name: String,
    pub start: u64,
    pub end: u64,
}

/// Parses `[["file", start, end], ...]` for `/data/batch`.
pub fn parse_batch_runs(input: &[u8]) -> Result<Vec<BatchItem>, &'static str> {
    let s = std::str::from_utf8(input).map_err(|_| "Invalid UTF-8")?;
    let b = s.as_bytes();
    let mut pos = 0usize;
    skip_ws(b, &mut pos);
    if b.get(pos) != Some(&b'[') {
        return Err("invalid batch");
    }
    pos += 1;
    skip_ws(b, &mut pos);
    let mut items = Vec::new();
    if b.get(pos) == Some(&b']') {
        pos += 1;
        skip_ws(b, &mut pos);
        if pos != b.len() {
            return Err("trailing data");
        }
        return Ok(items);
    }
    loop {
        if items.len() >= 1000 {
            return Err("invalid batch");
        }
        skip_ws(b, &mut pos);
        if b.get(pos) != Some(&b'[') {
            return Err("invalid batch entry");
        }
        pos += 1;
        skip_ws(b, &mut pos);
        let name = parse_string(b, &mut pos)?;
        skip_ws(b, &mut pos);
        if b.get(pos) != Some(&b',') {
            return Err("invalid batch entry");
        }
        pos += 1;
        skip_ws(b, &mut pos);
        let start = parse_number(b, &mut pos)?;
        skip_ws(b, &mut pos);
        if b.get(pos) != Some(&b',') {
            return Err("invalid batch entry");
        }
        pos += 1;
        skip_ws(b, &mut pos);
        let end = parse_number(b, &mut pos)?;
        skip_ws(b, &mut pos);
        if b.get(pos) != Some(&b']') {
            return Err("invalid batch entry");
        }
        pos += 1;
        if start < 0 || end < start {
            return Err("invalid file/range");
        }
        items.push(BatchItem {
            name,
            start: start as u64,
            end: end as u64,
        });
        skip_ws(b, &mut pos);
        match b.get(pos) {
            Some(b',') => pos += 1,
            Some(b']') => {
                pos += 1;
                break;
            }
            _ => return Err("invalid batch"),
        }
    }
    skip_ws(b, &mut pos);
    if pos != b.len() {
        return Err("trailing data");
    }
    Ok(items)
}

/// Validates a relative path safely without allowing `..`, NUL, or drive escapes.
pub fn sanitize_rel_path(rel: &str) -> Option<std::path::PathBuf> {
    if rel.contains('\0') {
        return None;
    }
    let mut pb = std::path::PathBuf::new();
    for seg in rel.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return None;
        }
        pb.push(seg);
    }
    Some(pb)
}

/// Packs `/data/batch` selections from `data_root` and returns `(body, run_lengths_header)`.
pub fn build_batch_payload(data_root: &Path, items: &[BatchItem]) -> Result<(Vec<u8>, String), String> {
    let canon_root = data_root
        .canonicalize()
        .map_err(|e| format!("missing data root: {e}"))?;

    let mut selected = Vec::with_capacity(items.len());
    let mut total_len: u64 = 0;

    for item in items {
        let rel = sanitize_rel_path(&item.name).ok_or_else(|| "invalid file/range".to_string())?;
        let candidate = canon_root.join(&rel);
        let canon_file = candidate
            .canonicalize()
            .map_err(|_| "invalid file/range".to_string())?;
        if !canon_file.starts_with(&canon_root) {
            return Err("invalid file/range".to_string());
        }
        let file_len = canon_file
            .metadata()
            .map_err(|_| "invalid file/range".to_string())?
            .len();
        let avail_end = (item.end.saturating_add(1)).min(file_len);
        let n = avail_end.saturating_sub(item.start);
        total_len = total_len.saturating_add(n);
        if total_len > 64 * 1024 * 1024 {
            return Err("batch exceeds 64 MiB".to_string());
        }
        selected.push((canon_file, item.start, n as usize));
    }

    let mut out = Vec::with_capacity(total_len as usize);
    let mut lengths = Vec::with_capacity(selected.len());
    for (path, start, n) in selected {
        lengths.push(n.to_string());
        if n > 0 {
            let mut f = File::open(&path).map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
            let old_len = out.len();
            out.resize(old_len + n, 0);
            f.read_exact(&mut out[old_len..]).map_err(|e| e.to_string())?;
        }
    }

    Ok((out, lengths.join(",")))
}

/// IEEE 802.3 CRC-32 checksum.
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

/// Wraps `data` in a valid RFC 1952 gzip stream using stored DEFLATE blocks (RFC 1951 BTYPE=00).
pub fn gzip_stored(data: &[u8]) -> Vec<u8> {
    let chunk_cap = 65535usize;
    let num_blocks = if data.is_empty() { 1 } else { (data.len() + chunk_cap - 1) / chunk_cap };
    let mut out = Vec::with_capacity(10 + data.len() + num_blocks * 5 + 8);

    // GZIP 10-byte header
    out.extend_from_slice(&[0x1F, 0x8B, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xFF]);

    if data.is_empty() {
        out.extend_from_slice(&[0x01, 0x00, 0x00, 0xFF, 0xFF]);
    } else {
        let mut offset = 0usize;
        while offset < data.len() {
            let rem = data.len() - offset;
            let n = rem.min(chunk_cap);
            let is_final = offset + n == data.len();
            out.push(if is_final { 0x01 } else { 0x00 });
            let len16 = n as u16;
            let nlen16 = !len16;
            out.extend_from_slice(&len16.to_le_bytes());
            out.extend_from_slice(&nlen16.to_le_bytes());
            out.extend_from_slice(&data[offset..offset + n]);
            offset += n;
        }
    }

    let crc = crc32(data);
    let isize_val = data.len() as u32;
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&isize_val.to_le_bytes());
    out
}
