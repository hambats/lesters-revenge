//! Stick normalization (symmetric & asymmetric spans), Mode 1/2 mapping, and DJI RC3 helpers.

use crate::math::{apply_deadzone, clamp};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AxisCfg {
    pub axis: usize,
    pub min: f64,
    pub center: f64,
    pub max: f64,
    pub invert: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StickValues {
    pub t: f64,
    pub y: f64,
    pub p: f64,
    pub r: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rc3Profile {
    pub id: &'static str,
    pub name: &'static str,
    pub calibrated: bool,
    pub deadzone: f64,
    pub t: AxisCfg,
    pub y: AxisCfg,
    pub p: AxisCfg,
    pub r: AxisCfg,
}

pub fn default_rc3_profile() -> Rc3Profile {
    Rc3Profile {
        id: "g3_rc3_wireless",
        name: "Goggles 3 Wireless RC3",
        calibrated: false,
        deadzone: 0.04,
        t: AxisCfg { axis: 2, min: 192.0, center: 992.0, max: 1792.0, invert: false },
        y: AxisCfg { axis: 3, min: 192.0, center: 992.0, max: 1792.0, invert: false },
        p: AxisCfg { axis: 1, min: 192.0, center: 992.0, max: 1792.0, invert: false },
        r: AxisCfg { axis: 0, min: 192.0, center: 992.0, max: 1792.0, invert: false },
    }
}

/// Normalize a signed axis (`yaw`, `pitch`, `roll`) supporting asymmetric `min..center..max` spans.
#[inline]
pub fn norm_signed_axis(raw: f64, ax_cfg: &AxisCfg, dz: f64) -> f64 {
    let span_pos = (ax_cfg.max - ax_cfg.center).max(0.05);
    let span_neg = (ax_cfg.center - ax_cfg.min).max(0.05);
    let mut v = if raw >= ax_cfg.center {
        (raw - ax_cfg.center) / span_pos
    } else {
        (raw - ax_cfg.center) / span_neg
    };
    v = clamp(v, -1.0, 1.0);
    if ax_cfg.invert {
        v = -v;
    }
    apply_deadzone(v, dz)
}

/// Normalize throttle axis `[min..max]` -> `[0.0..1.0]` with endpoint snap (`<0.015` -> `0`, `>0.99` -> `1`).
#[inline]
pub fn norm_throttle_axis(raw: f64, ax_cfg: &AxisCfg) -> f64 {
    let span = (ax_cfg.max - ax_cfg.min).max(0.05);
    let mut v = clamp((raw - ax_cfg.min) / span, 0.0, 1.0);
    if ax_cfg.invert {
        v = 1.0 - v;
    }
    if v < 0.015 {
        0.0
    } else if v > 0.99 {
        1.0
    } else {
        v
    }
}

/// Apply Stick Mode rotation (`1` = Mode 1, `0`/`2` = Mode 2) when profile is uncalibrated preset.
#[inline]
pub fn apply_stick_mode(vals: StickValues, stick_mode: u8, profile_calibrated: bool) -> StickValues {
    if profile_calibrated || stick_mode != 1 {
        return vals;
    }
    StickValues {
        t: clamp((vals.p + 1.0) * 0.5, 0.0, 1.0),
        y: vals.y,
        p: vals.t * 2.0 - 1.0,
        r: vals.r,
    }
}

/// Decode 4 RC3 sticks (`ch0..ch3` in `[192..1792]`, center `992`) into Mode-2 (`stick_mode != 1`) or Mode-1 (`stick_mode == 1`).
#[inline]
pub fn normalize_rc3(
    ch0: f64,
    ch1: f64,
    ch2: f64,
    ch3: f64,
    stick_mode: u8,
    dz: f64,
) -> StickValues {
    let s0 = apply_deadzone(clamp((ch0 - 992.0) / 800.0, -1.0, 1.0), dz);
    let s1 = apply_deadzone(clamp((ch1 - 992.0) / 800.0, -1.0, 1.0), dz);
    let s2 = clamp((ch2 - 192.0) / 1600.0, 0.0, 1.0);
    let s3 = apply_deadzone(clamp((ch3 - 992.0) / 800.0, -1.0, 1.0), dz);
    if stick_mode == 1 {
        let s1_01 = clamp((ch1 - 192.0) / 1600.0, 0.0, 1.0);
        let s2_pm = apply_deadzone(clamp((ch2 - 992.0) / 800.0, -1.0, 1.0), dz);
        return StickValues { t: s1_01, y: s3, p: s2_pm, r: s0 };
    }
    StickValues { t: s2, y: s3, p: s1, r: s0 }
}
