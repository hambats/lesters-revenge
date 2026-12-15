//! Vector, quaternion, Betaflight rate curve, and Los Santos spawn spot primitives.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Spot {
    pub name: &'static str,
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub yaw_deg: f64,
}

pub const SPOTS: [Spot; 8] = [
    Spot { name: "MAZE BANK ROOF",  x:   -75.0, y:  -818.0, z: 332.0, yaw_deg:   0.0 },
    Spot { name: "DOWNTOWN TOWERS", x:  -235.0, y:  -685.0, z: 145.0, yaw_deg:  25.0 },
    Spot { name: "MILE HIGH CRANE", x:  -145.0, y:  -990.0, z: 220.0, yaw_deg: -30.0 },
    Spot { name: "DEL PERRO PIER",  x: -1760.0, y: -1130.0, z:  42.0, yaw_deg:  50.0 },
    Spot { name: "VINEWOOD SIGN",   x:   730.0, y:  1190.0, z: 368.0, yaw_deg: 180.0 },
    Spot { name: "LSIA RUNWAYS",    x: -1150.0, y: -2850.0, z:  45.0, yaw_deg: -60.0 },
    Spot { name: "LS STORM DRAIN",  x:  1050.0, y:  -900.0, z:  52.0, yaw_deg: 180.0 },
    Spot { name: "MOUNT CHILIAD",   x:   490.0, y:  5580.0, z: 818.0, yaw_deg: 190.0 },
];

#[inline]
pub fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

#[inline]
pub fn apply_deadzone(v: f64, dz: f64) -> f64 {
    let av = v.abs();
    if av <= dz {
        return 0.0;
    }
    let denom = (1.0 - dz).max(1e-6);
    ((av - dz) / denom) * if v < 0.0 { -1.0 } else { 1.0 }
}

/// Betaflight "classic" rate curve returning deg/s.
#[inline]
pub fn betaflight_rate(x: f64, mut rc_rate: f64, super_rate: f64, expo: f64) -> f64 {
    let mut x = clamp(x, -1.0, 1.0);
    let ax = x.abs();
    if expo > 0.0 {
        x = x * ax * ax * ax * expo + x * (1.0 - expo);
    }
    if rc_rate > 2.0 {
        rc_rate += 14.54 * (rc_rate - 2.0);
    }
    let mut r = 200.0 * rc_rate * x;
    if super_rate > 0.0 {
        r *= 1.0 / clamp(1.0 - ax * super_rate, 0.01, 1.0);
    }
    clamp(r, -1998.0, 1998.0)
}

/// Quaternion `[x, y, z, w]` product.
#[inline]
pub fn q_mul(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let [ax, ay, az, aw] = a;
    let [bx, by, bz, bw] = b;
    [
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ]
}

#[inline]
pub fn q_norm(q: [f64; 4]) -> [f64; 4] {
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
    [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
}

#[inline]
pub fn q_axis_angle(ux: f64, uy: f64, uz: f64, rad: f64) -> [f64; 4] {
    let h = rad * 0.5;
    let s = h.sin();
    [ux * s, uy * s, uz * s, h.cos()]
}

#[inline]
pub fn q_rotate_vec(q: [f64; 4], vx: f64, vy: f64, vz: f64) -> [f64; 3] {
    let [x, y, z, w] = q;
    let ix = w * vx + y * vz - z * vy;
    let iy = w * vy + z * vx - x * vz;
    let iz = w * vz + x * vy - y * vx;
    let iw = -x * vx - y * vy - z * vz;
    [
        ix * w + iw * -x + iy * -z - iz * -y,
        iy * w + iw * -y + iz * -x - ix * -z,
        iz * w + iw * -z + ix * -y - iy * -x,
    ]
}

#[inline]
pub fn q_rotate_vec_inv(q: [f64; 4], vx: f64, vy: f64, vz: f64) -> [f64; 3] {
    q_rotate_vec([-q[0], -q[1], -q[2], q[3]], vx, vy, vz)
}

#[inline]
pub fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
