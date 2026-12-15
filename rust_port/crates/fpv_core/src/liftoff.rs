//! Liftoff v1.7.5-faithful 4-Motor Rigid-Body Aerodynamic & Betaflight PID Engine.

use std::f64::consts::PI;

use crate::math::{betaflight_rate, clamp, dot3, q_axis_angle, q_mul, q_norm, q_rotate_vec, q_rotate_vec_inv, Spot, SPOTS};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RateModel {
    Actual = 0,
    Betaflight = 1,
    Kiss = 2,
    Raceflight = 3,
    Quick = 4,
}

impl RateModel {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Actual,
            1 => Self::Betaflight,
            2 => Self::Kiss,
            3 => Self::Raceflight,
            _ => Self::Quick,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Actual => "ACTUAL",
            Self::Betaflight => "BETAFLIGHT",
            Self::Kiss => "KISS",
            Self::Raceflight => "RACEFLIGHT",
            Self::Quick => "QUICK",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FlightMode {
    Acro = 0,
    Level = 1,
    Horizon = 2,
    Mode3D = 3,
    LaunchCtrl = 4,
}

impl FlightMode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Acro,
            1 => Self::Level,
            2 => Self::Horizon,
            3 => Self::Mode3D,
            _ => Self::LaunchCtrl,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Acro => "ACRO",
            Self::Level => "LEVEL",
            Self::Horizon => "HORIZON",
            Self::Mode3D => "3D",
            Self::LaunchCtrl => "LAUNCH CTRL",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CrashMode {
    Bounce = 0,
    SoftLand = 1,
    Crash = 2,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Blueprint {
    pub name: &'static str,
    pub mass: f64,
    pub cells: u8,
    pub mah_cap: f64,
    pub r_int: f64,
    pub kv: f64,
    pub prop_diam_in: f64,
    pub prop_pitch_in: f64,
    pub arm_len: f64,
    pub max_motor_n: f64,
    pub tau_up: f64,
    pub tau_down: f64,
    pub cd: [f64; 3],
    pub rate_model: RateModel,
    pub center_sens: f64,
    pub max_rate: f64,
    pub expo: f64,
    pub rc_rate: f64,
    pub super_rate: f64,
    pub pid_p: f64,
    pub pid_i: f64,
    pub pid_d: f64,
    pub pid_ff: f64,
    pub tilt: f64,
    pub hfov: f64,
    pub angle_max: f64,
    pub airmode: bool,
}

pub const LIFTOFF_BLUEPRINTS: [Blueprint; 6] = [
    Blueprint {
        name: "DJI FPV (DLC)",
        mass: 0.795,
        cells: 6,
        mah_cap: 2000.0,
        r_int: 0.042,
        kv: 2000.0,
        prop_diam_in: 5.3,
        prop_pitch_in: 4.5,
        arm_len: 0.125,
        max_motor_n: 11.5,
        tau_up: 0.028,
        tau_down: 0.045,
        cd: [0.110, 0.100, 0.240],
        rate_model: RateModel::Actual,
        center_sens: 160.0,
        max_rate: 640.0,
        expo: 0.45,
        rc_rate: 1.00,
        super_rate: 0.70,
        pid_p: 1.00,
        pid_i: 1.00,
        pid_d: 1.00,
        pid_ff: 0.90,
        tilt: 22.0,
        hfov: 115.0,
        angle_max: 55.0,
        airmode: true,
    },
    Blueprint {
        name: "5\" FREESTYLE",
        mass: 0.660,
        cells: 6,
        mah_cap: 1300.0,
        r_int: 0.036,
        kv: 1950.0,
        prop_diam_in: 5.1,
        prop_pitch_in: 4.3,
        arm_len: 0.112,
        max_motor_n: 13.5,
        tau_up: 0.020,
        tau_down: 0.038,
        cd: [0.095, 0.095, 0.210],
        rate_model: RateModel::Actual,
        center_sens: 180.0,
        max_rate: 720.0,
        expo: 0.50,
        rc_rate: 1.05,
        super_rate: 0.72,
        pid_p: 1.05,
        pid_i: 1.00,
        pid_d: 1.05,
        pid_ff: 1.00,
        tilt: 25.0,
        hfov: 110.0,
        angle_max: 55.0,
        airmode: true,
    },
    Blueprint {
        name: "5\" RACE PRO",
        mass: 0.495,
        cells: 6,
        mah_cap: 1100.0,
        r_int: 0.030,
        kv: 2150.0,
        prop_diam_in: 5.1,
        prop_pitch_in: 4.6,
        arm_len: 0.105,
        max_motor_n: 15.0,
        tau_up: 0.015,
        tau_down: 0.030,
        cd: [0.075, 0.075, 0.170],
        rate_model: RateModel::Actual,
        center_sens: 200.0,
        max_rate: 820.0,
        expo: 0.45,
        rc_rate: 1.25,
        super_rate: 0.75,
        pid_p: 1.20,
        pid_i: 1.10,
        pid_d: 1.10,
        pid_ff: 1.20,
        tilt: 40.0,
        hfov: 120.0,
        angle_max: 65.0,
        airmode: true,
    },
    Blueprint {
        name: "3\" CINEWHOOP",
        mass: 0.340,
        cells: 4,
        mah_cap: 850.0,
        r_int: 0.055,
        kv: 3600.0,
        prop_diam_in: 3.0,
        prop_pitch_in: 2.5,
        arm_len: 0.072,
        max_motor_n: 4.4,
        tau_up: 0.032,
        tau_down: 0.050,
        cd: [0.160, 0.160, 0.340],
        rate_model: RateModel::Actual,
        center_sens: 110.0,
        max_rate: 420.0,
        expo: 0.55,
        rc_rate: 0.75,
        super_rate: 0.50,
        pid_p: 0.90,
        pid_i: 1.05,
        pid_d: 0.95,
        pid_ff: 0.65,
        tilt: 15.0,
        hfov: 100.0,
        angle_max: 40.0,
        airmode: true,
    },
    Blueprint {
        name: "7\" LONG RANGE",
        mass: 1.080,
        cells: 6,
        mah_cap: 3000.0,
        r_int: 0.048,
        kv: 1300.0,
        prop_diam_in: 7.0,
        prop_pitch_in: 4.0,
        arm_len: 0.155,
        max_motor_n: 17.5,
        tau_up: 0.034,
        tau_down: 0.055,
        cd: [0.115, 0.110, 0.260],
        rate_model: RateModel::Actual,
        center_sens: 140.0,
        max_rate: 560.0,
        expo: 0.45,
        rc_rate: 0.90,
        super_rate: 0.62,
        pid_p: 0.95,
        pid_i: 1.00,
        pid_d: 1.15,
        pid_ff: 0.80,
        tilt: 22.0,
        hfov: 105.0,
        angle_max: 50.0,
        airmode: true,
    },
    Blueprint {
        name: "TINY WHOOP 65",
        mass: 0.032,
        cells: 1,
        mah_cap: 300.0,
        r_int: 0.090,
        kv: 19000.0,
        prop_diam_in: 1.22,
        prop_pitch_in: 1.0,
        arm_len: 0.033,
        max_motor_n: 0.28,
        tau_up: 0.014,
        tau_down: 0.026,
        cd: [0.025, 0.025, 0.055],
        rate_model: RateModel::Actual,
        center_sens: 170.0,
        max_rate: 680.0,
        expo: 0.45,
        rc_rate: 1.00,
        super_rate: 0.68,
        pid_p: 1.05,
        pid_i: 1.10,
        pid_d: 0.90,
        pid_ff: 0.85,
        tilt: 20.0,
        hfov: 110.0,
        angle_max: 50.0,
        airmode: true,
    },
];

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RateParams {
    pub expo: f64,
    pub rc_rate: f64,
    pub super_rate: f64,
    pub center_sens: f64,
    pub max_rate: f64,
}

/// Compute angular velocity setpoint in deg/s for stick in `[-1.0, 1.0]` across all 5 rate models.
#[inline]
pub fn compute_rate_deg_per_sec(stick: f64, model: RateModel, p: &RateParams) -> f64 {
    let s = clamp(stick, -1.0, 1.0);
    let a = s.abs();
    let expo = clamp(p.expo, 0.0, 1.0);
    let rc_rate = p.rc_rate.max(0.05);
    let super_rate = clamp(p.super_rate, 0.0, 0.95);
    let center_sens = p.center_sens.max(10.0);
    let max_rate = p.max_rate.max(center_sens);

    match model {
        RateModel::Actual => {
            let exp_factor = a * a * a * expo + a * (1.0 - expo);
            let signed_exp = if s < 0.0 { -exp_factor } else { exp_factor };
            let rate = center_sens * s + (max_rate - center_sens) * signed_exp;
            clamp(rate, -1998.0, 1998.0)
        }
        RateModel::Betaflight => betaflight_rate(s, rc_rate, super_rate, expo),
        RateModel::Kiss => {
            let curve = clamp(expo, 0.0, 0.99);
            let kiss_r = clamp(super_rate, 0.0, 0.95);
            let exp_x = s * a * a * curve + s * (1.0 - curve);
            let rate = 200.0 * rc_rate * exp_x / clamp(1.0 - a * kiss_r, 0.02, 1.0);
            clamp(rate, -1998.0, 1998.0)
        }
        RateModel::Raceflight => {
            let expo_pct = clamp(expo, 0.0, 1.0) * 100.0;
            let acro_plus = clamp(super_rate, 0.0, 1.0) * 100.0;
            let base_deg = max_rate * 0.65;
            let factor = 1.0 + 0.01 * expo_pct * (s * s - 1.0);
            let rate = factor * s * (base_deg + a * base_deg * acro_plus * 0.01);
            clamp(rate, -1998.0, 1998.0)
        }
        RateModel::Quick => {
            let c_quick = rc_rate * 200.0;
            let range = (max_rate - c_quick).max(0.0);
            let poly = a * a * a * expo + a * (1.0 - expo);
            let signed_poly = if s < 0.0 { -poly } else { poly };
            let rate = c_quick * s + range * signed_poly;
            clamp(rate, -1998.0, 1998.0)
        }
    }
}

/// Betaflight cubic throttle curve around `thr_mid` in `[0..1]`.
#[inline]
pub fn apply_throttle_curve(t: f64, thr_mid: f64, thr_expo: f64) -> f64 {
    let u = clamp(t, 0.0, 1.0);
    let mid = clamp(thr_mid, 0.05, 0.95);
    let ex = clamp(thr_expo, 0.0, 1.0);
    let x = u - mid;
    let factor = if x >= 0.0 { 1.0 - mid } else { mid };
    let norm_x = if factor > 1e-4 { x / factor } else { 0.0 };
    let shaped = mid + factor * ((1.0 - ex) * norm_x + ex * norm_x * norm_x * norm_x);
    clamp(shaped, 0.0, 1.0)
}

/// Interpolated LiPo open-circuit per-cell voltage from State-of-Charge `[0..1]`.
#[inline]
pub fn lipo_cell_ocv(soc: f64) -> f64 {
    let s = clamp(soc, 0.0, 1.0);
    if s > 0.85 {
        4.08 + (s - 0.85) * (0.12 / 0.15)
    } else if s > 0.25 {
        3.66 + (s - 0.25) * (0.42 / 0.60)
    } else if s > 0.05 {
        3.40 + (s - 0.05) * (0.26 / 0.20)
    } else {
        3.10 + s * (0.30 / 0.05)
    }
}

// Betaflight Quad-X mixer: M1=RR(CW), M2=FR(CCW), M3=RL(CCW), M4=FL(CW)
const MIX_R: [f64; 4] = [-1.0, -1.0, 1.0, 1.0];
const MIX_P: [f64; 4] = [-1.0, 1.0, -1.0, 1.0];
const MIX_Y: [f64; 4] = [1.0, -1.0, -1.0, 1.0];

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sticks {
    pub t: f64,
    pub y: f64,
    pub p: f64,
    pub r: f64,
    pub arm: bool,
}

impl Default for Sticks {
    fn default() -> Self {
        Self { t: 0.0, y: 0.0, p: 0.0, r: 0.0, arm: false }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LiftoffCfg {
    pub mode: FlightMode,
    pub rate_model: RateModel,
    pub center_sens: f64,
    pub max_rate: f64,
    pub expo: f64,
    pub rc_rate: f64,
    pub super_rate: f64,
    pub yaw_rc: f64,
    pub yaw_super: f64,
    pub yaw_expo: f64,
    pub thr_mid: f64,
    pub thr_expo: f64,
    pub pid_p: f64,
    pub pid_i: f64,
    pub pid_d: f64,
    pub pid_ff: f64,
    pub propwash: f64,
    pub batt_sim: bool,
    pub gnd_effect: bool,
    pub iterm_relax: bool,
    pub twr: f64,
    pub mass: f64,
    pub drag: f64,
    pub tilt: f64,
    pub hfov: f64,
    pub angle_max: f64,
    pub airmode: bool,
    pub crash_mode: CrashMode,
    pub stick_mode: u8,
    pub grav_scale: f64,
    pub rate_tau: f64,
}

impl Default for LiftoffCfg {
    fn default() -> Self {
        Self {
            mode: FlightMode::Acro,
            rate_model: RateModel::Actual,
            center_sens: 160.0,
            max_rate: 640.0,
            expo: 0.45,
            rc_rate: 1.00,
            super_rate: 0.70,
            yaw_rc: 1.00,
            yaw_super: 0.70,
            yaw_expo: 0.15,
            thr_mid: 0.50,
            thr_expo: 0.00,
            pid_p: 1.00,
            pid_i: 1.00,
            pid_d: 1.00,
            pid_ff: 0.90,
            propwash: 0.65,
            batt_sim: true,
            gnd_effect: true,
            iterm_relax: true,
            twr: 5.8,
            mass: 0.795,
            drag: 1.0,
            tilt: 22.0,
            hfov: 115.0,
            angle_max: 55.0,
            airmode: true,
            crash_mode: CrashMode::Bounce,
            stick_mode: 0,
            grav_scale: 1.0,
            rate_tau: 0.025,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CameraBasis {
    pub right: [f64; 3],
    pub forward: [f64; 3],
    pub up: [f64; 3],
    pub pos: [f64; 3],
    pub vfov_deg: f64,
    pub speed_kmh: f64,
    pub pitch_deg: f64,
    pub roll_deg: f64,
    pub yaw_deg: f64,
    pub dot_fwd_check: f64,
}

#[derive(Debug, Clone)]
pub struct LiftoffQuad {
    pub blueprint_idx: usize,
    pub cfg: LiftoffCfg,
    pub spot_idx: usize,
    pub pos: [f64; 3],
    pub vel: [f64; 3],
    pub q: [f64; 4],
    pub rate: [f64; 3],
    pub motor_cmd: [f64; 4],
    pub motor_rpm: [f64; 4],
    pub pid_int: [f64; 3],
    pub prev_err: [f64; 3],
    pub prev_gyro: [f64; 3],
    pub d_filt: [f64; 3],
    pub prev_thr: f64,
    pub anti_grav: f64,
    pub wash_phase: f64,
    pub launch_armed_hold: bool,
    pub armed: bool,
    pub crashed: bool,
    pub crash_timer: f64,
    pub need_disarm_low: bool,
    pub spawn_locked: bool,
    pub last_ground_z: f64,
    pub thr_out: f64,
    pub g_force: f64,
    pub flight_sec: f64,
    pub amps: f64,
    pub mah_drawn: f64,
    pub v_cell: f64,
    pub vbat: f64,
    pub propwash_lvl: f64,
}

impl Default for LiftoffQuad {
    fn default() -> Self {
        Self::new()
    }
}

impl LiftoffQuad {
    pub fn new() -> Self {
        let sp = SPOTS[0];
        let mut quad = Self {
            blueprint_idx: 0,
            cfg: LiftoffCfg::default(),
            spot_idx: 0,
            pos: [sp.x, sp.y, sp.z],
            vel: [0.0; 3],
            q: q_axis_angle(0.0, 0.0, 1.0, -sp.yaw_deg * PI / 180.0),
            rate: [0.0; 3],
            motor_cmd: [0.0; 4],
            motor_rpm: [0.0; 4],
            pid_int: [0.0; 3],
            prev_err: [0.0; 3],
            prev_gyro: [0.0; 3],
            d_filt: [0.0; 3],
            prev_thr: 0.0,
            anti_grav: 0.0,
            wash_phase: 0.0,
            launch_armed_hold: false,
            armed: false,
            crashed: false,
            crash_timer: 0.0,
            need_disarm_low: false,
            spawn_locked: true,
            last_ground_z: 0.0,
            thr_out: 0.0,
            g_force: 1.0,
            flight_sec: 0.0,
            amps: 0.0,
            mah_drawn: 0.0,
            v_cell: 4.20,
            vbat: 25.2,
            propwash_lvl: 0.0,
        };
        quad.apply_blueprint(0);
        quad
    }

    #[inline]
    pub fn bp(&self) -> &'static Blueprint {
        &LIFTOFF_BLUEPRINTS[self.blueprint_idx.min(LIFTOFF_BLUEPRINTS.len() - 1)]
    }

    pub fn apply_blueprint(&mut self, idx: usize) {
        self.blueprint_idx = idx.min(LIFTOFF_BLUEPRINTS.len() - 1);
        let bp = self.bp();
        let total_thrust_n = 4.0 * bp.max_motor_n;
        let twr = total_thrust_n / (bp.mass * 9.81);
        self.cfg.mass = bp.mass;
        self.cfg.twr = (twr * 100.0).round() / 100.0;
        self.cfg.rate_model = bp.rate_model;
        self.cfg.center_sens = bp.center_sens;
        self.cfg.max_rate = bp.max_rate;
        self.cfg.expo = bp.expo;
        self.cfg.rc_rate = bp.rc_rate;
        self.cfg.super_rate = bp.super_rate;
        self.cfg.yaw_rc = bp.rc_rate;
        self.cfg.yaw_super = bp.super_rate;
        self.cfg.yaw_expo = bp.expo * 0.4;
        self.cfg.pid_p = bp.pid_p;
        self.cfg.pid_i = bp.pid_i;
        self.cfg.pid_d = bp.pid_d;
        self.cfg.pid_ff = bp.pid_ff;
        self.cfg.tilt = bp.tilt;
        self.cfg.hfov = bp.hfov;
        self.cfg.angle_max = bp.angle_max;
        self.cfg.airmode = bp.airmode;
        self.recharge_battery();
    }

    pub fn recharge_battery(&mut self) {
        self.mah_drawn = 0.0;
        self.v_cell = 4.20;
        self.vbat = ((4.20 * self.bp().cells as f64) * 100.0).round() / 100.0;
    }

    pub fn teleport(&mut self, spot_idx: usize, custom: Option<Spot>) {
        let sp = match custom {
            Some(c) => c,
            None => {
                let idx = spot_idx.min(SPOTS.len() - 1);
                self.spot_idx = idx;
                SPOTS[idx]
            }
        };
        self.pos = [sp.x, sp.y, sp.z];
        self.vel = [0.0; 3];
        self.rate = [0.0; 3];
        self.q = q_axis_angle(0.0, 0.0, 1.0, -sp.yaw_deg * PI / 180.0);
        self.motor_cmd = [0.0; 4];
        self.motor_rpm = [0.0; 4];
        self.pid_int = [0.0; 3];
        self.prev_err = [0.0; 3];
        self.prev_gyro = [0.0; 3];
        self.d_filt = [0.0; 3];
        self.anti_grav = 0.0;
        self.propwash_lvl = 0.0;
        self.crashed = false;
        self.crash_timer = 0.0;
        self.thr_out = 0.0;
        self.g_force = 1.0;
        self.amps = 0.0;
        self.spawn_locked = true;
        self.launch_armed_hold = false;
    }

    pub fn reset(&mut self) {
        self.teleport(self.spot_idx, None);
        self.flight_sec = 0.0;
        self.recharge_battery();
    }

    pub fn step(&mut self, dt: f64, sticks: &Sticks, ground_z: Option<f64>) {
        let dt = clamp(dt, 0.0005, 0.05);
        if let Some(gz) = ground_z {
            if gz.is_finite() {
                self.last_ground_z = gz;
            }
        }
        let gnd = self.last_ground_z;

        if self.crashed {
            self.crash_timer += dt;
            self.thr_out = 0.0;
            self.motor_cmd = [0.0; 4];
            self.motor_rpm = [0.0; 4];
            self.amps = 0.0;
            if self.crash_timer > 1.5 {
                self.reset();
            }
            return;
        }

        let t_stick = clamp(sticks.t, 0.0, 1.0);
        let y_stick = clamp(sticks.y, -1.0, 1.0);
        let p_stick = clamp(sticks.p, -1.0, 1.0);
        let r_stick = clamp(sticks.r, -1.0, 1.0);
        let want_arm = sticks.arm;
        let mode = self.cfg.mode;

        if !want_arm {
            self.armed = false;
            self.need_disarm_low = false;
            self.launch_armed_hold = false;
        } else if !self.armed {
            let center_safe_3d = mode == FlightMode::Mode3D && (t_stick - 0.5).abs() < 0.12;
            if t_stick < 0.08 || center_safe_3d {
                self.armed = true;
                self.need_disarm_low = false;
                self.spawn_locked = false;
                self.pid_int = [0.0; 3];
                self.d_filt = [0.0; 3];
                self.prev_gyro = self.rate;
                if mode == FlightMode::LaunchCtrl {
                    self.launch_armed_hold = true;
                }
            } else {
                self.need_disarm_low = true;
            }
        }

        if self.spawn_locked && !self.armed {
            self.vel = [0.0; 3];
            self.rate = [0.0; 3];
            self.thr_out = 0.0;
            self.amps = 0.35;
            self.g_force = 1.0;
            self.propwash_lvl = 0.0;
            self.motor_cmd = [0.0; 4];
            self.motor_rpm = [0.0; 4];
            return;
        }

        let sub_steps = ((dt / 0.002).ceil() as usize).clamp(1, 25);
        let h = dt / (sub_steps as f64);

        for _ in 0..sub_steps {
            self.sub_step(h, t_stick, y_stick, p_stick, r_stick, gnd);
            if self.crashed {
                break;
            }
        }
    }

    #[inline]
    fn sub_step(&mut self, dt: f64, t_stick: f64, y_stick: f64, p_stick: f64, r_stick: f64, ground_z: f64) {
        let bp = self.bp();
        let grav = 9.81 * if self.cfg.grav_scale != 0.0 { self.cfg.grav_scale } else { 1.0 };
        const DEG2RAD: f64 = PI / 180.0;
        let mode = self.cfg.mode;

        if self.armed {
            self.flight_sec += dt;
        }

        let body_right = q_rotate_vec(self.q, 1.0, 0.0, 0.0);
        let body_fwd = q_rotate_vec(self.q, 0.0, 1.0, 0.0);
        let body_up = q_rotate_vec(self.q, 0.0, 0.0, 1.0);

        let cur_pitch_rad = clamp(body_fwd[2], -1.0, 1.0).asin();
        let cur_roll_rad = clamp(-body_right[2], -1.0, 1.0).asin();

        if mode == FlightMode::LaunchCtrl && self.launch_armed_hold && t_stick > 0.15 {
            self.launch_armed_hold = false;
        }

        // 1. Setpoint in body angular rates [pitch_right, roll_fwd, yaw_up] (rad/s)
        let (mut sp_p, mut sp_r, mut sp_y) = (0.0, 0.0, 0.0);
        let rate_params = RateParams {
            expo: self.cfg.expo,
            rc_rate: self.cfg.rc_rate,
            super_rate: self.cfg.super_rate,
            center_sens: self.cfg.center_sens,
            max_rate: self.cfg.max_rate,
        };
        let yaw_params = RateParams {
            expo: self.cfg.yaw_expo,
            rc_rate: self.cfg.yaw_rc,
            super_rate: self.cfg.yaw_super,
            center_sens: self.cfg.center_sens * 0.9,
            max_rate: self.cfg.max_rate * 0.9,
        };

        if self.armed {
            let acro_p = -compute_rate_deg_per_sec(p_stick, self.cfg.rate_model, &rate_params) * DEG2RAD;
            let acro_r = compute_rate_deg_per_sec(r_stick, self.cfg.rate_model, &rate_params) * DEG2RAD;
            let acro_y = -compute_rate_deg_per_sec(y_stick, self.cfg.rate_model, &yaw_params) * DEG2RAD;

            let max_ang_rad = clamp(if self.cfg.angle_max != 0.0 { self.cfg.angle_max } else { 55.0 }, 15.0, 80.0) * DEG2RAD;
            let angle_gain = 7.5;
            let angle_p = ((-p_stick * max_ang_rad) - cur_pitch_rad) * angle_gain;
            let angle_r = ((r_stick * max_ang_rad) - cur_roll_rad) * angle_gain;

            match mode {
                FlightMode::Acro | FlightMode::Mode3D => {
                    sp_p = acro_p;
                    sp_r = acro_r;
                    sp_y = acro_y;
                }
                FlightMode::Level => {
                    sp_p = angle_p;
                    sp_r = angle_r;
                    sp_y = acro_y;
                }
                FlightMode::Horizon => {
                    let edge = p_stick.abs().max(r_stick.abs());
                    let w = clamp((edge - 0.35) / 0.55, 0.0, 1.0);
                    sp_p = angle_p * (1.0 - w) + acro_p * w;
                    sp_r = angle_r * (1.0 - w) + acro_r * w;
                    sp_y = acro_y;
                }
                FlightMode::LaunchCtrl => {
                    if self.launch_armed_hold {
                        let launch_rad = -clamp(if self.cfg.tilt != 0.0 { self.cfg.tilt } else { 22.0 }, 5.0, 55.0) * DEG2RAD;
                        sp_p = (launch_rad - cur_pitch_rad) * 8.0;
                        sp_r = -cur_roll_rad * 8.0;
                        sp_y = 0.0;
                    } else {
                        sp_p = acro_p;
                        sp_r = acro_r;
                        sp_y = acro_y;
                    }
                }
            }
        }

        // 2. Betaflight Rate PID Controller + Anti-Gravity + I-Term Relax
        let mut thr_base = 0.0;
        let mut rev_3d = false;
        let mut t_shaped = apply_throttle_curve(t_stick, self.cfg.thr_mid, self.cfg.thr_expo);
        if self.armed {
            if mode == FlightMode::Mode3D {
                let signed = (t_stick - 0.5) * 2.0;
                rev_3d = signed < 0.0;
                t_shaped = clamp(signed.abs(), 0.0, 1.0);
                thr_base = 0.05 + 0.95 * t_shaped;
            } else if self.launch_armed_hold {
                thr_base = 0.055;
            } else {
                let idle = if self.cfg.airmode { 0.050 } else { 0.025 };
                thr_base = idle + (1.0 - idle) * t_shaped.powf(1.12);
            }
        }
        self.thr_out = thr_base;

        let d_thr_rate = (t_stick - self.prev_thr).abs() / dt;
        self.prev_thr = t_stick;
        self.anti_grav = clamp(self.anti_grav * (-dt * 4.5).exp() + d_thr_rate * dt * 0.85, 0.0, 2.5);

        // Dynamic airflow & propwash estimation
        let v_axial = dot3(self.vel, body_up);
        let speed_sq = self.vel[0] * self.vel[0] + self.vel[1] * self.vel[1] + self.vel[2] * self.vel[2];
        let speed = speed_sq.sqrt();
        let v_horiz = (speed_sq - v_axial * v_axial).max(0.0).sqrt();

        let mut raw_wash = 0.0;
        if self.armed && !rev_3d && v_axial < -1.5 {
            let descent_factor = clamp((-v_axial - 1.5) / 11.0, 0.0, 1.0);
            let horiz_wash_out = clamp(1.0 - v_horiz / 19.0, 0.12, 1.0);
            let thr_kick = clamp(0.35 + 0.65 * (d_thr_rate * 0.35 + thr_base).min(1.0), 0.0, 1.0);
            raw_wash = descent_factor * horiz_wash_out * thr_kick * clamp(self.cfg.propwash, 0.0, 1.5);
        }
        self.propwash_lvl += (clamp(raw_wash, 0.0, 1.0) - self.propwash_lvl) * (dt * 12.0).min(1.0);
        self.wash_phase += dt * (42.0 + 38.0 * self.propwash_lvl);

        let wash_torque_scale = self.propwash_lvl * (bp.mass * 0.38 + 0.08);
        let tau_wash_x = wash_torque_scale * (self.wash_phase.sin() * 0.65 + (self.wash_phase * 1.73).cos() * 0.35);
        let tau_wash_y = wash_torque_scale * ((self.wash_phase * 1.31).cos() * 0.65 + (self.wash_phase * 2.11).sin() * 0.35);
        let tau_wash_z = wash_torque_scale * 0.30 * (self.wash_phase * 0.87).sin();

        let sp = [sp_p, sp_r, sp_y];
        let mut u = [0.0; 3];
        let p_gain = 0.22 * self.cfg.pid_p;
        let i_gain = 0.36 * self.cfg.pid_i * (1.0 + self.anti_grav * 0.8);
        let d_gain = 0.0085 * self.cfg.pid_d;
        let ff_gain = 0.032 * self.cfg.pid_ff;
        let d_cutoff_alpha = clamp(dt / (dt + 0.006), 0.05, 1.0);
        let idle_authority = if !self.cfg.airmode && t_stick < 0.04 && mode != FlightMode::Mode3D {
            0.22
        } else {
            1.0
        };

        for a in 0..3 {
            if !self.armed {
                self.pid_int[a] = 0.0;
                self.d_filt[a] = 0.0;
                self.prev_err[a] = 0.0;
                self.prev_gyro[a] = self.rate[a];
                continue;
            }
            let err = sp[a] - self.rate[a];
            let d_sp = clamp((sp[a] - self.prev_err[a]) / dt, -80.0, 80.0);
            self.prev_err[a] = sp[a];

            let mut i_relax = 1.0;
            if self.cfg.iterm_relax && a < 2 {
                i_relax = clamp(1.0 - sp[a].abs() / (220.0 * DEG2RAD), 0.05, 1.0);
            }
            if t_stick > 0.05 || self.cfg.airmode {
                self.pid_int[a] = clamp(self.pid_int[a] + err * i_gain * i_relax * dt, -0.35, 0.35);
            } else {
                self.pid_int[a] *= (-dt * 4.0).exp();
            }

            let raw_d = -(self.rate[a] - self.prev_gyro[a]) / dt;
            self.prev_gyro[a] = self.rate[a];
            self.d_filt[a] += (raw_d - self.d_filt[a]) * d_cutoff_alpha;

            let yaw_att = if a == 2 { 0.78 } else { 1.0 };
            u[a] = clamp(
                (err * p_gain + self.pid_int[a] + self.d_filt[a] * d_gain + d_sp * ff_gain * 0.015)
                    * yaw_att
                    * idle_authority,
                -0.85,
                0.85,
            );
        }

        // 3. Airmode 4-Motor Mixer
        let mut m_out = [0.0; 4];
        if self.armed {
            let mut min_m = 1e9_f64;
            let mut max_m = -1e9_f64;
            for i in 0..4 {
                m_out[i] = thr_base + MIX_R[i] * u[1] + MIX_P[i] * u[0] + MIX_Y[i] * u[2];
                if m_out[i] < min_m {
                    min_m = m_out[i];
                }
                if m_out[i] > max_m {
                    max_m = m_out[i];
                }
            }
            if self.cfg.airmode {
                let lo = 0.045;
                let hi = 1.0;
                let range = max_m - min_m;
                if range > hi - lo {
                    let sc = (hi - lo) / range;
                    let mid = 0.5 * (max_m + min_m);
                    for v in &mut m_out {
                        *v = clamp(0.5 * (lo + hi) + (*v - mid) * sc, lo, hi);
                    }
                } else if max_m > hi {
                    let sh = max_m - hi;
                    for v in &mut m_out {
                        *v = clamp(*v - sh, lo, hi);
                    }
                } else if min_m < lo {
                    let sh = lo - min_m;
                    for v in &mut m_out {
                        *v = clamp(*v + sh, lo, hi);
                    }
                }
            } else {
                for v in &mut m_out {
                    *v = clamp(*v, 0.0, 1.0);
                }
            }
        }

        // 4. Battery Sag & mAh Consumption + Loaded Motor RPM / Thrust Curves
        let cells_f = bp.cells as f64;
        let v_nom = 3.85 * cells_f;
        let total_cap = bp.mah_cap.max(200.0);
        let soc = if self.cfg.batt_sim {
            clamp(1.0 - self.mah_drawn / total_cap, 0.02, 1.0)
        } else {
            0.85
        };
        let v_open = (if self.cfg.batt_sim { lipo_cell_ocv(soc) } else { 4.05 }) * cells_f;
        let prev_amps = self.amps;
        let r_pack = bp.r_int * (cells_f / 6.0 + 0.25);
        let v_loaded = if self.cfg.batt_sim {
            clamp(v_open - prev_amps * r_pack, 2.85 * cells_f, 4.22 * cells_f)
        } else {
            v_open
        };
        self.v_cell = v_loaded / cells_f;
        self.vbat = v_loaded;

        let v_scale = clamp(v_loaded / v_nom, 0.72, 1.12);
        let loaded_max_rpm = bp.kv * v_loaded * 0.78;
        let mass = self.cfg.mass.max(0.025);
        let thrust_scale = (self.cfg.twr * mass * 9.81) / (4.0 * bp.max_motor_n).max(0.1);

        let prop_pitch_m = bp.prop_pitch_in * 0.0254;
        let prop_r = (bp.prop_diam_in * 0.0254) * 0.5;
        let alt_agl = (self.pos[2] - ground_z).max(0.0);
        let mut gnd_effect_mult = 1.0;
        if self.cfg.gnd_effect && alt_agl < 1.8 {
            let z_ratio = prop_r / (4.0 * (alt_agl + 0.12)).max(prop_r * 1.45);
            gnd_effect_mult = clamp(1.0 / (1.0 - z_ratio * z_ratio).max(0.74), 1.0, 1.32);
        }

        let mut f_motor = [0.0; 4];
        let mut amp_sum = if self.armed { 0.45 } else { 0.20 };
        for i in 0..4 {
            let tau = if m_out[i] >= self.motor_cmd[i] { bp.tau_up } else { bp.tau_down };
            let a_m = 1.0 - (-dt / tau.max(0.005)).exp();
            self.motor_cmd[i] += (m_out[i] - self.motor_cmd[i]) * a_m;
            let rpm = self.motor_cmd[i] * loaded_max_rpm;
            self.motor_rpm[i] = rpm;

            let wash_flutter = 1.0 - self.propwash_lvl * (0.04 + 0.05 * (self.wash_phase * (1.2 + (i as f64) * 0.37)).sin());
            let v_exit = (prop_pitch_m * (rpm / 60.0)).max(8.0);
            let v_inflow = if rev_3d { -v_axial } else { v_axial };
            let inflow_mult = clamp(1.0 - 0.52 * (v_inflow / v_exit), 0.38, 1.24);

            let static_frac = clamp(self.motor_cmd[i], 0.0, 1.0).powf(1.55) * (v_scale * v_scale);
            f_motor[i] = static_frac * bp.max_motor_n * thrust_scale * inflow_mult * gnd_effect_mult * wash_flutter;
            if rev_3d {
                f_motor[i] = -f_motor[i];
            }

            let peak_motor_a = (bp.max_motor_n * 3.1) / (cells_f * 0.35).max(1.0);
            amp_sum += clamp(self.motor_cmd[i], 0.0, 1.0).powf(1.85) * peak_motor_a * (1.0 + 0.15 * v_scale);
        }
        self.amps = amp_sum;
        if self.armed && self.cfg.batt_sim {
            self.mah_drawn += amp_sum * (dt / 3.6);
        }

        // 5. Rigid-body torques & inertia integration
        let arm = bp.arm_len * 0.7071;
        let total_f = f_motor[0] + f_motor[1] + f_motor[2] + f_motor[3];
        let mut tau_p = 0.0;
        let mut tau_r = 0.0;
        let mut tau_y = 0.0;
        let yaw_coeff = 0.055 * bp.arm_len;
        for i in 0..4 {
            tau_p += MIX_P[i] * arm * f_motor[i];
            tau_r += MIX_R[i] * arm * f_motor[i];
            tau_y += MIX_Y[i] * yaw_coeff * f_motor[i].abs() * 2.4;
        }
        tau_p += tau_wash_x;
        tau_r += tau_wash_y;
        tau_y += tau_wash_z;

        let ix = mass * bp.arm_len * bp.arm_len * 0.62;
        let iy = ix;
        let iz = mass * bp.arm_len * bp.arm_len * 1.12;
        let rot_damp = 0.008 * mass;

        let [wx, wy, wz] = self.rate;
        let ax_rot = (tau_p - (iz - iy) * wy * wz - rot_damp * wx) / ix;
        let ay_rot = (tau_r - (ix - iz) * wz * wx - rot_damp * wy) / iy;
        let az_rot = (tau_y - (iy - ix) * wx * wy - rot_damp * wz) / iz;

        self.rate[0] = clamp(wx + ax_rot * dt, -38.0, 38.0);
        self.rate[1] = clamp(wy + ay_rot * dt, -38.0, 38.0);
        self.rate[2] = clamp(wz + az_rot * dt, -38.0, 38.0);

        let w_len = (self.rate[0] * self.rate[0] + self.rate[1] * self.rate[1] + self.rate[2] * self.rate[2]).sqrt();
        if w_len > 1e-6 {
            let dq = q_axis_angle(self.rate[0] / w_len, self.rate[1] / w_len, self.rate[2] / w_len, w_len * dt);
            self.q = q_norm(q_mul(self.q, dq));
        }

        // 6. Linear forces: motor thrust + gravity + anisotropic drag
        let mut fx = body_up[0] * total_f;
        let mut fy = body_up[1] * total_f;
        let mut fz = body_up[2] * total_f - mass * grav;

        let vb = q_rotate_vec_inv(self.q, self.vel[0], self.vel[1], self.vel[2]);
        let d_mult = clamp(if self.cfg.drag != 0.0 { self.cfg.drag } else { 1.0 }, 0.2, 3.0);
        let dx = -0.0115 * d_mult * (bp.cd[0] / 0.10) * vb[0].abs() * vb[0] - 0.042 * d_mult * mass * vb[0];
        let dy = -0.0115 * d_mult * (bp.cd[1] / 0.10) * vb[1].abs() * vb[1] - 0.042 * d_mult * mass * vb[1];
        let dz = -0.0290 * d_mult * (bp.cd[2] / 0.22) * vb[2].abs() * vb[2] - 0.065 * d_mult * mass * vb[2];
        let f_drag = q_rotate_vec(self.q, dx, dy, dz);
        fx += f_drag[0];
        fy += f_drag[1];
        fz += f_drag[2];

        let ax = fx / mass;
        let ay = fy / mass;
        let az = fz / mass;
        self.vel[0] += ax * dt;
        self.vel[1] += ay * dt;
        self.vel[2] += az * dt;

        self.g_force = (ax * ax + ay * ay + (az + grav) * (az + grav)).sqrt() / 9.81;

        self.pos[0] += self.vel[0] * dt;
        self.pos[1] += self.vel[1] * dt;
        self.pos[2] += self.vel[2] * dt;

        // 7. Ground collision (+0.35 m clearance)
        let floor_z = ground_z + 0.35;
        if self.pos[2] < floor_z {
            let impact = -self.vel[2];
            if self.cfg.crash_mode == CrashMode::Crash && (impact > 9.0 || (body_up[2] < 0.3 && speed > 4.0)) {
                self.pos[2] = floor_z;
                self.vel = [0.0; 3];
                self.crashed = true;
                self.crash_timer = 0.0;
                return;
            }
            self.pos[2] = floor_z;
            if self.cfg.crash_mode == CrashMode::Bounce && impact > 2.5 {
                self.vel[2] = impact * 0.40;
            } else if self.vel[2] < 0.0 {
                self.vel[2] = 0.0;
            }
            let fr = (-7.0 * dt).exp();
            self.vel[0] *= fr;
            self.vel[1] *= fr;
            if thr_base < 0.07 {
                self.rate[0] *= fr;
                self.rate[1] *= fr;
                self.rate[2] *= fr;
            }
        }
    }

    pub fn get_camera_basis(&self, aspect: f64) -> CameraBasis {
        let tilt_rad = self.cfg.tilt * PI / 180.0;
        let q_cam = q_mul(self.q, q_axis_angle(1.0, 0.0, 0.0, tilt_rad));
        let right = q_rotate_vec(q_cam, 1.0, 0.0, 0.0);
        let fwd = q_rotate_vec(q_cam, 0.0, 1.0, 0.0);
        let up = q_rotate_vec(q_cam, 0.0, 0.0, 1.0);

        let hfov_rad = clamp(if self.cfg.hfov != 0.0 { self.cfg.hfov } else { 110.0 }, 60.0, 150.0) * PI / 180.0;
        let vfov_rad = 2.0 * ((hfov_rad * 0.5).tan() / aspect.max(0.5)).atan();
        let vfov_deg = vfov_rad * 180.0 / PI;

        let fwd_flat = if fwd[0].hypot(fwd[1]) > 1e-4 { fwd } else { [0.0, 1.0, 0.0] };
        let b_right = q_rotate_vec(self.q, 1.0, 0.0, 0.0);
        let b_fwd = q_rotate_vec(self.q, 0.0, 1.0, 0.0);
        let b_up = q_rotate_vec(self.q, 0.0, 0.0, 1.0);
        let pitch_deg = clamp(b_fwd[2], -1.0, 1.0).asin() * 180.0 / PI;
        let roll_deg = (-b_right[2]).atan2(b_up[2]) * 180.0 / PI;
        let yaw_deg = ((b_fwd[0].atan2(b_fwd[1]) * 180.0 / PI) + 360.0) % 360.0;
        let speed_kmh = (self.vel[0] * self.vel[0] + self.vel[1] * self.vel[1] + self.vel[2] * self.vel[2]).sqrt() * 3.6;

        CameraBasis {
            right,
            forward: fwd,
            up,
            pos: self.pos,
            vfov_deg,
            speed_kmh,
            pitch_deg,
            roll_deg,
            yaw_deg,
            dot_fwd_check: dot3(right, fwd_flat),
        }
    }
}

pub fn run_selftest() -> Result<(), String> {
    let rp = RateParams { expo: 0.45, rc_rate: 1.0, super_rate: 0.70, center_sens: 180.0, max_rate: 720.0 };
    for m_idx in 0..5u8 {
        let model = RateModel::from_u8(m_idx);
        let z = compute_rate_deg_per_sec(0.0, model, &rp);
        let half = compute_rate_deg_per_sec(0.5, model, &rp);
        let pos = compute_rate_deg_per_sec(1.0, model, &rp);
        let neg = compute_rate_deg_per_sec(-1.0, model, &rp);
        if z.abs() >= 1e-5 {
            return Err(format!("model {} zero center failed: {}", model.name(), z));
        }
        if !(half > 0.0 && pos > half) {
            return Err(format!("model {} monotonic failed", model.name()));
        }
        if (pos + neg).abs() >= 1e-3 {
            return Err(format!("model {} symmetric failed", model.name()));
        }
    }

    if apply_throttle_curve(0.0, 0.5, 0.4).abs() >= 1e-6 {
        return Err("thr curve min=0 failed".into());
    }
    if (apply_throttle_curve(0.5, 0.5, 0.4) - 0.5).abs() >= 1e-6 {
        return Err("thr curve mid preserved failed".into());
    }
    if (apply_throttle_curve(1.0, 0.5, 0.4) - 1.0).abs() >= 1e-6 {
        return Err("thr curve max=1 failed".into());
    }

    let mut q = LiftoffQuad::new();
    q.apply_blueprint(1);
    let start_z = q.pos[2];
    let idle = Sticks { t: 0.0, y: 0.0, p: 0.0, r: 0.0, arm: false };
    for _ in 0..20 {
        q.step(0.016, &idle, Some(0.0));
    }
    if (q.pos[2] - start_z).abs() >= 1e-6 {
        return Err("Spawn Hover-Lock holds Z before arm failed".into());
    }

    q.step(0.01, &Sticks { t: 0.0, arm: true, ..Default::default() }, Some(0.0));
    if !(q.armed && !q.spawn_locked) {
        return Err("arms cleanly & unlocks failed".into());
    }

    let punch = Sticks { t: 0.68, arm: true, ..Default::default() };
    for _ in 0..45 {
        q.step(0.016, &punch, Some(0.0));
    }
    if q.pos[2] <= start_z + 3.0 {
        return Err(format!("gained altitude under punchout failed: {}", q.pos[2]));
    }
    if !(q.amps > 15.0 && q.mah_drawn > 0.1 && q.vbat < 25.2) {
        return Err("battery sag & mAh drain active failed".into());
    }

    let roll = Sticks { t: 0.45, r: 1.0, arm: true, ..Default::default() };
    for _ in 0..45 {
        q.step(0.016, &roll, Some(0.0));
    }
    let b = q.get_camera_basis(16.0 / 9.0);
    if !(b.pos[2].is_finite() && dot3(b.right, b.forward).abs() < 1e-4) {
        return Err("PID 360 flip orthonormal failed".into());
    }

    q.reset();
    q.step(0.01, &Sticks { arm: true, ..Default::default() }, Some(0.0));
    q.vel = [0.0, 0.0, -9.5];
    q.step(0.016, &Sticks { t: 0.70, arm: true, ..Default::default() }, Some(0.0));
    if q.propwash_lvl <= 0.05 {
        return Err("propwash activates during vertical descent + throttle failed".into());
    }

    let mut q_air = LiftoffQuad::new();
    q_air.apply_blueprint(1);
    q_air.cfg.gnd_effect = true;
    q_air.pos[2] = 50.0;
    q_air.step(0.01, &Sticks { arm: true, ..Default::default() }, Some(0.0));
    for _ in 0..10 {
        q_air.step(0.008, &Sticks { t: 0.35, arm: true, ..Default::default() }, Some(0.0));
    }

    let mut q_gnd = LiftoffQuad::new();
    q_gnd.apply_blueprint(1);
    q_gnd.cfg.gnd_effect = true;
    q_gnd.pos[2] = 0.45;
    q_gnd.step(0.01, &Sticks { arm: true, ..Default::default() }, Some(0.0));
    for _ in 0..10 {
        q_gnd.step(0.008, &Sticks { t: 0.35, arm: true, ..Default::default() }, Some(0.0));
    }
    if q_gnd.vel[2] <= q_air.vel[2] {
        return Err("ground effect lifts harder near ground failed".into());
    }

    q.reset();
    q.cfg.mode = FlightMode::Mode3D;
    q.pos[2] = 100.0;
    q.step(0.01, &Sticks { t: 0.5, arm: true, ..Default::default() }, Some(0.0));
    if !q.armed {
        return Err("3D mode arms at mid-stick failed".into());
    }
    for _ in 0..15 {
        q.step(0.016, &Sticks { t: 0.1, arm: true, ..Default::default() }, Some(0.0));
    }
    if q.vel[2] >= -3.0 {
        return Err("3D negative throttle pushes downward failed".into());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calibration::*;

    #[test]
    fn all_five_rate_curves_valid() {
        let rp = RateParams { expo: 0.45, rc_rate: 1.0, super_rate: 0.70, center_sens: 180.0, max_rate: 720.0 };
        for m in [RateModel::Actual, RateModel::Betaflight, RateModel::Kiss, RateModel::Raceflight, RateModel::Quick] {
            let zero = compute_rate_deg_per_sec(0.0, m, &rp);
            let qtr = compute_rate_deg_per_sec(0.25, m, &rp);
            let half = compute_rate_deg_per_sec(0.50, m, &rp);
            let full = compute_rate_deg_per_sec(1.0, m, &rp);
            let neg = compute_rate_deg_per_sec(-1.0, m, &rp);
            assert!(zero.abs() < 1e-6, "{} zero", m.name());
            assert!(qtr > 0.0 && half > qtr && full > half, "{} monotonic", m.name());
            assert!((full + neg).abs() < 1e-4, "{} symmetric", m.name());
            assert!(full <= 1998.0 && neg >= -1998.0, "{} bounded", m.name());
        }
    }

    #[test]
    fn throttle_mid_expo_curve() {
        assert!((apply_throttle_curve(0.0, 0.5, 0.4) - 0.0).abs() < 1e-9);
        assert!((apply_throttle_curve(0.5, 0.5, 0.4) - 0.5).abs() < 1e-9);
        assert!((apply_throttle_curve(1.0, 0.5, 0.4) - 1.0).abs() < 1e-9);
        assert!((apply_throttle_curve(0.35, 0.35, 0.6) - 0.35).abs() < 1e-9);
    }

    #[test]
    fn liftoff_selftest_suite() {
        run_selftest().expect("liftoff selftest must pass");
    }

    #[test]
    fn spawn_hover_lock_holds_until_armed() {
        let mut q = LiftoffQuad::new();
        q.apply_blueprint(1);
        let start_z = q.pos[2];
        for _ in 0..30 {
            q.step(0.016, &Sticks { t: 0.0, arm: false, ..Default::default() }, Some(0.0));
        }
        assert!((q.pos[2] - start_z).abs() < 1e-6);
        assert!(q.spawn_locked);
        assert!(!q.armed);
    }

    #[test]
    fn punchout_climb_and_lipo_sag() {
        let mut q = LiftoffQuad::new();
        q.apply_blueprint(1);
        let start_z = q.pos[2];
        q.step(0.01, &Sticks { t: 0.0, arm: true, ..Default::default() }, Some(0.0));
        for _ in 0..45 {
            q.step(0.016, &Sticks { t: 0.68, arm: true, ..Default::default() }, Some(0.0));
        }
        assert!(q.pos[2] > start_z + 3.0);
        assert!(q.amps > 15.0);
        assert!(q.mah_drawn > 0.1);
        assert!(q.vbat < 25.2);
    }

    #[test]
    fn roll_360_stability_and_camera_basis() {
        let mut q = LiftoffQuad::new();
        q.apply_blueprint(1);
        q.step(0.01, &Sticks { t: 0.0, arm: true, ..Default::default() }, Some(0.0));
        for _ in 0..45 {
            q.step(0.016, &Sticks { t: 0.45, r: 1.0, arm: true, ..Default::default() }, Some(0.0));
        }
        let b = q.get_camera_basis(16.0 / 9.0);
        assert!(b.pos[2].is_finite());
        assert!(dot3(b.right, b.forward).abs() < 1e-4);
        assert!(dot3(b.forward, b.up).abs() < 1e-4);
    }

    #[test]
    fn propwash_activates_in_descent() {
        let mut q = LiftoffQuad::new();
        q.apply_blueprint(1);
        q.step(0.01, &Sticks { t: 0.0, arm: true, ..Default::default() }, Some(0.0));
        q.vel = [0.0, 0.0, -9.5];
        q.step(0.016, &Sticks { t: 0.70, arm: true, ..Default::default() }, Some(0.0));
        assert!(q.propwash_lvl > 0.05);
    }

    #[test]
    fn ground_effect_increases_lift_near_surface() {
        let mut q_air = LiftoffQuad::new();
        q_air.apply_blueprint(1);
        q_air.cfg.gnd_effect = true;
        q_air.pos[2] = 50.0;
        q_air.step(0.01, &Sticks { arm: true, ..Default::default() }, Some(0.0));
        for _ in 0..10 {
            q_air.step(0.008, &Sticks { t: 0.35, arm: true, ..Default::default() }, Some(0.0));
        }

        let mut q_gnd = LiftoffQuad::new();
        q_gnd.apply_blueprint(1);
        q_gnd.cfg.gnd_effect = true;
        q_gnd.pos[2] = 0.45;
        q_gnd.step(0.01, &Sticks { arm: true, ..Default::default() }, Some(0.0));
        for _ in 0..10 {
            q_gnd.step(0.008, &Sticks { t: 0.35, arm: true, ..Default::default() }, Some(0.0));
        }
        assert!(q_gnd.vel[2] > q_air.vel[2]);
    }

    #[test]
    fn mode_3d_inverted_thrust() {
        let mut q = LiftoffQuad::new();
        q.apply_blueprint(1);
        q.cfg.mode = FlightMode::Mode3D;
        q.pos[2] = 100.0;
        q.step(0.01, &Sticks { t: 0.5, arm: true, ..Default::default() }, Some(0.0));
        assert!(q.armed);
        for _ in 0..15 {
            q.step(0.016, &Sticks { t: 0.1, arm: true, ..Default::default() }, Some(0.0));
        }
        assert!(q.vel[2] < -3.0);
    }

    #[test]
    fn all_blueprints_and_modes_stable() {
        for idx in 0..LIFTOFF_BLUEPRINTS.len() {
            for mode in [
                FlightMode::Acro,
                FlightMode::Level,
                FlightMode::Horizon,
                FlightMode::LaunchCtrl,
            ] {
                let mut q = LiftoffQuad::new();
                q.apply_blueprint(idx);
                q.cfg.mode = mode;
                q.step(0.01, &Sticks { t: 0.0, arm: true, ..Default::default() }, Some(0.0));
                assert!(q.armed);
                for _ in 0..30 {
                    q.step(0.016, &Sticks { t: 0.55, y: 0.1, p: 0.2, r: -0.1, arm: true }, Some(0.0));
                }
                let basis = q.get_camera_basis(16.0 / 9.0);
                assert!(basis.pos[2].is_finite());
                assert!(dot3(basis.right, basis.forward).abs() < 1e-4);
                assert!(dot3(basis.forward, basis.up).abs() < 1e-4);
            }
        }
    }

    #[test]
    fn calibration_axes_and_modes() {
        let sym = AxisCfg { axis: 0, min: 192.0, center: 992.0, max: 1792.0, invert: false };
        assert_eq!(norm_signed_axis(992.0, &sym, 0.04), 0.0);
        assert_eq!(norm_signed_axis(1010.0, &sym, 0.04), 0.0);
        assert!((norm_signed_axis(1792.0, &sym, 0.04) - 1.0).abs() < 1e-6);
        assert!((norm_signed_axis(192.0, &sym, 0.04) + 1.0).abs() < 1e-6);

        // Asymmetric gimbal calibration: center=100, min=-500, max=900
        let asym = AxisCfg { axis: 1, min: -500.0, center: 100.0, max: 900.0, invert: true };
        assert_eq!(norm_signed_axis(100.0, &asym, 0.0), 0.0);
        assert!((norm_signed_axis(900.0, &asym, 0.0) + 1.0).abs() < 1e-6);
        assert!((norm_signed_axis(-500.0, &asym, 0.0) - 1.0).abs() < 1e-6);

        // Throttle normalization + snap
        let thr = AxisCfg { axis: 2, min: 192.0, center: 992.0, max: 1792.0, invert: false };
        assert_eq!(norm_throttle_axis(200.0, &thr), 0.0);
        assert_eq!(norm_throttle_axis(1785.0, &thr), 1.0);
        assert!((norm_throttle_axis(992.0, &thr) - 0.5).abs() < 1e-6);

        // Mode 1 swaps throttle and pitch when uncalibrated
        let raw = StickValues { t: 0.25, y: 0.1, p: 0.5, r: -0.3 };
        let m2 = apply_stick_mode(raw, 0, false);
        assert_eq!(m2, raw);
        let m1 = apply_stick_mode(raw, 1, false);
        assert!((m1.t - 0.75).abs() < 1e-6);
        assert!((m1.p + 0.5).abs() < 1e-6);
        let m1_cal = apply_stick_mode(raw, 1, true);
        assert_eq!(m1_cal, raw);

        // RC3 Mode 2 vs Mode 1
        let rc_m2 = normalize_rc3(992.0, 992.0, 192.0, 992.0, 0, 0.04);
        assert_eq!(rc_m2.t, 0.0);
        assert_eq!(rc_m2.p, 0.0);
        let rc_m1 = normalize_rc3(1792.0, 1792.0, 992.0, 192.0, 1, 0.04);
        assert!((rc_m1.t - 1.0).abs() < 1e-6);
        assert_eq!(rc_m1.p, 0.0);
        assert!((rc_m1.r - 1.0).abs() < 1e-6);
        assert!((rc_m1.y + 1.0).abs() < 1e-6);
    }
}
