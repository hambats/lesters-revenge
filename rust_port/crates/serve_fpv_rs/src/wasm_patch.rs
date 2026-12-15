//! Surgical WASM hook & world-control export patcher for GTA5Webport `game.wasm`.
//! Byte-for-byte equivalent to `patch_wasm.py`.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

const HOOK_FUNC_IDX: usize = 27080;
const EXPECTED_IMP_COUNT: usize = 85;
const EXPECTED_LOCALS_HDR: &[u8] = &[0x04, 0x03, 0x7e, 0x02, 0x7f, 0x01, 0x7d, 0x01, 0x7b];
const FPV_MAGIC: i64 = 0x46505630; // 'FPV0' = 1179670064

const EXTRA_EXPORTS: &[(&str, u32)] = &[
    ("fpv_set_time", 37676),
    ("fpv_set_weather", 37945),
    ("fpv_hide_hud", 35044),
    ("fpv_find_ground_z", 42817),
    ("fpv_add_explosion", 50437),
    ("fpv_start_fire", 50428),
    ("fpv_los_probe", 59402),
    ("fpv_shape_result", 59409),
    ("fpv_mgr_add_explosion", 82028),
    ("fpv_mgr_dtor_explosion_args", 41589),
    ("fpv_mgr_start_fire", 81469),
    ("fpv_get_archetype", 4634),
    ("fpv_request_assets", 37661),
    ("fpv_have_assets_loaded", 37662),
    ("fpv_create_vehicle", 80019),
    ("fpv_world_add", 46438),
    ("fpv_activate_physics", 47060),
    ("fpv_add_veh_crew", 79794),
    ("fpv_closest_veh_node", 56979),
    ("fpv_set_vehicle_siren", 61359),
    ("fpv_create_guid", 8689),
    ("fpv_give_weapon", 62910),
    ("fpv_alloc_task", 2945),
    ("fpv_ai_target_ctor", 19293),
    ("fpv_task_gun_ctor", 76746),
    ("fpv_task_flee_ctor", 70913),
    ("fpv_ev_script_cmd_ctor", 31055),
    ("fpv_ev_script_cmd_dtor", 31056),
    ("fpv_ev_group_add", 30722),
    ("fpv_set_wanted_level", 37657),
    ("fpv_find_player_ped", 41056),
    ("fpv_regdref_reset", 4785),
];

pub fn read_uleb(buf: &[u8], mut p: usize) -> Result<(usize, usize), String> {
    let mut v: usize = 0;
    let mut s: u32 = 0;
    loop {
        if p >= buf.len() {
            return Err("Unexpected EOF reading ULEB128".into());
        }
        let b = buf[p];
        p += 1;
        v |= ((b & 0x7F) as usize) << s;
        s += 7;
        if (b & 0x80) == 0 {
            return Ok((v, p));
        }
        if s > 56 {
            return Err("ULEB128 overflow".into());
        }
    }
}

pub fn encode_uleb(mut v: usize) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let b = (v & 0x7F) as u8;
        v >>= 7;
        if v != 0 {
            out.push(b | 0x80);
        } else {
            out.push(b);
            return out;
        }
    }
}

pub fn encode_sleb(mut v: i64) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let b = (v & 0x7F) as u8;
        v >>= 7;
        let done = (v == 0 && (b & 0x40) == 0) || (v == -1 && (b & 0x40) != 0);
        if !done {
            out.push(b | 0x80);
        } else {
            out.push(b);
            return out;
        }
    }
}

pub fn build_hook_sequence() -> Vec<u8> {
    let mut hook = Vec::with_capacity(11);
    hook.extend_from_slice(&[0x20, 0x01, 0x41]);
    hook.extend_from_slice(&encode_sleb(FPV_MAGIC));
    hook.extend_from_slice(&[0x10, 0x0b, 0x1a]);
    hook
}

fn parse_sections(wasm: &[u8]) -> Result<Vec<(u8, &[u8])>, String> {
    if wasm.len() < 8 || &wasm[..8] != b"\x00asm\x01\x00\x00\x00" {
        return Err("Invalid WASM magic/version".into());
    }
    let mut secs = Vec::new();
    let mut pos = 8usize;
    while pos < wasm.len() {
        let sec_id = wasm[pos];
        pos += 1;
        let (sz, next_pos) = read_uleb(wasm, pos)?;
        let end = next_pos + sz;
        if end > wasm.len() {
            return Err("Truncated WASM section".into());
        }
        secs.push((sec_id, &wasm[next_pos..end]));
        pos = end;
    }
    Ok(secs)
}

pub fn patch_export_section(sec: &[u8]) -> Result<Vec<u8>, String> {
    let (cnt, p) = read_uleb(sec, 0)?;
    let rest = &sec[p..];
    let mut existing = HashSet::with_capacity(cnt);
    let mut q = 0usize;
    for _ in 0..cnt {
        let (nl, next_q) = read_uleb(rest, q)?;
        if next_q + nl + 1 > rest.len() {
            return Err("Truncated export entry".into());
        }
        let nm = String::from_utf8_lossy(&rest[next_q..next_q + nl]).into_owned();
        q = next_q + nl + 1; // skip kind byte
        let (_, next_idx) = read_uleb(rest, q)?;
        q = next_idx;
        existing.insert(nm);
    }

    let mut added = Vec::new();
    let mut add_cnt = 0usize;
    for &(name, fidx) in EXTRA_EXPORTS {
        if existing.contains(name) {
            continue;
        }
        let nb = name.as_bytes();
        added.extend_from_slice(&encode_uleb(nb.len()));
        added.extend_from_slice(nb);
        added.push(0x00);
        added.extend_from_slice(&encode_uleb(fidx as usize));
        add_cnt += 1;
    }

    let mut out = encode_uleb(cnt + add_cnt);
    out.extend_from_slice(rest);
    out.extend_from_slice(&added);
    Ok(out)
}

fn patch_code_section(sec: &[u8], imp_count: usize) -> Result<Vec<u8>, String> {
    let (cnt, mut pos) = read_uleb(sec, 0)?;
    if HOOK_FUNC_IDX < imp_count {
        return Err("Invalid import count for hook".into());
    }
    let target_local_idx = HOOK_FUNC_IDX - imp_count;
    if target_local_idx >= cnt {
        return Err(format!("Target func index {target_local_idx} out of range (cnt={cnt})"));
    }

    let hook = build_hook_sequence();
    if hook.len() != 11 {
        return Err(format!("Unexpected hook length {}", hook.len()));
    }

    let mut out = encode_uleb(cnt);
    for i in 0..cnt {
        let (bsz, body_start) = read_uleb(sec, pos)?;
        let body_end = body_start + bsz;
        if body_end > sec.len() {
            return Err("Truncated code body".into());
        }
        let body = &sec[body_start..body_end];
        pos = body_end;

        if i == target_local_idx {
            if !body.starts_with(EXPECTED_LOCALS_HDR) {
                return Err(format!(
                    "Unexpected locals header in func {HOOK_FUNC_IDX}: {:02x?}",
                    &body[..body.len().min(12)]
                ));
            }
            let hdr_len = EXPECTED_LOCALS_HDR.len();
            if body[hdr_len..].starts_with(&hook) {
                // Already hooked
                out.extend_from_slice(&encode_uleb(bsz));
                out.extend_from_slice(body);
            } else {
                let mut patched_body = Vec::with_capacity(body.len() + hook.len());
                patched_body.extend_from_slice(EXPECTED_LOCALS_HDR);
                patched_body.extend_from_slice(&hook);
                patched_body.extend_from_slice(&body[hdr_len..]);
                out.extend_from_slice(&encode_uleb(patched_body.len()));
                out.extend_from_slice(&patched_body);
            }
        } else {
            out.extend_from_slice(&encode_uleb(bsz));
            out.extend_from_slice(body);
        }
    }
    if pos != sec.len() {
        return Err("Code section parse mismatch".into());
    }
    Ok(out)
}

pub fn patch_game_wasm_bytes(wasm: &[u8]) -> Result<Vec<u8>, String> {
    let secs = parse_sections(wasm)?;
    let mut imp_count = 0usize;
    for &(sid, payload) in &secs {
        if sid == 2 {
            let (cnt, mut q) = read_uleb(payload, 0)?;
            for _ in 0..cnt {
                let (ml, q1) = read_uleb(payload, q)?;
                q = q1 + ml;
                let (nl, q2) = read_uleb(payload, q)?;
                q = q2 + nl;
                if q >= payload.len() {
                    return Err("Truncated import section".into());
                }
                let k = payload[q];
                q += 1;
                match k {
                    0 => {
                        let (_, qn) = read_uleb(payload, q)?;
                        q = qn;
                        imp_count += 1;
                    }
                    1 => {
                        q += 1;
                        if q >= payload.len() {
                            return Err("Truncated table import".into());
                        }
                        let f = payload[q];
                        q += 1;
                        let (_, qn) = read_uleb(payload, q)?;
                        q = qn;
                        if (f & 1) != 0 {
                            let (_, qn2) = read_uleb(payload, q)?;
                            q = qn2;
                        }
                    }
                    2 => {
                        if q >= payload.len() {
                            return Err("Truncated memory import".into());
                        }
                        let f = payload[q];
                        q += 1;
                        let (_, qn) = read_uleb(payload, q)?;
                        q = qn;
                        if (f & 1) != 0 {
                            let (_, qn2) = read_uleb(payload, q)?;
                            q = qn2;
                        }
                    }
                    3 => {
                        q += 2;
                    }
                    _ => return Err(format!("Unknown import kind {k}")),
                }
            }
        }
    }

    if imp_count != EXPECTED_IMP_COUNT {
        return Err(format!("Expected {EXPECTED_IMP_COUNT} imports, got {imp_count}"));
    }

    let mut rebuilt = Vec::with_capacity(wasm.len() + 2048);
    rebuilt.extend_from_slice(b"\x00asm\x01\x00\x00\x00");
    for &(sid, payload) in &secs {
        let new_payload: Vec<u8>;
        let p_slice = if sid == 7 {
            new_payload = patch_export_section(payload)?;
            &new_payload
        } else if sid == 10 {
            new_payload = patch_code_section(payload, imp_count)?;
            &new_payload
        } else {
            payload
        };
        rebuilt.push(sid);
        rebuilt.extend_from_slice(&encode_uleb(p_slice.len()));
        rebuilt.extend_from_slice(p_slice);
    }
    Ok(rebuilt)
}

pub fn patch_game_wasm_file(src: &Path, dst: &Path) -> Result<(usize, usize), String> {
    let wasm = fs::read(src).map_err(|e| format!("Failed reading {:?}: {e}", src))?;
    let src_len = wasm.len();
    let rebuilt = patch_game_wasm_bytes(&wasm)?;
    let dst_len = rebuilt.len();
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating {:?}: {e}", parent))?;
    }
    let tmp = dst.with_extension("wasm.tmp");
    fs::write(&tmp, &rebuilt).map_err(|e| format!("Failed writing {:?}: {e}", tmp))?;
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    fs::rename(&tmp, dst).map_err(|e| format!("Failed renaming {:?} -> {:?}: {e}", tmp, dst))?;
    Ok((src_len, dst_len))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uleb_and_sleb_and_hook_match_expected() {
        assert_eq!(encode_uleb(0), vec![0]);
        assert_eq!(encode_uleb(127), vec![0x7F]);
        assert_eq!(encode_uleb(128), vec![0x80, 0x01]);
        let sleb = encode_sleb(FPV_MAGIC);
        assert_eq!(sleb.len(), 5);
        let hook = build_hook_sequence();
        assert_eq!(hook.len(), 11);
        assert_eq!(&hook[..3], &[0x20, 0x01, 0x41]);
        assert_eq!(&hook[8..], &[0x10, 0x0b, 0x1a]);
    }

    #[test]
    fn export_patching_is_idempotent() {
        let mut sec = vec![1u8]; // 1 export
        sec.extend_from_slice(&encode_uleb(4));
        sec.extend_from_slice(b"main");
        sec.push(0x00);
        sec.extend_from_slice(&encode_uleb(100));

        let once = patch_export_section(&sec).unwrap();
        let (cnt1, _) = read_uleb(&once, 0).unwrap();
        assert_eq!(cnt1, 1 + EXTRA_EXPORTS.len());

        let twice = patch_export_section(&once).unwrap();
        assert_eq!(once, twice);
    }
}
