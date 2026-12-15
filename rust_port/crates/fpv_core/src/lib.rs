//! Core FPV flight physics, Liftoff 500 Hz rigid-body simulation, and RC stick calibration.
//! Zero external crate dependencies (pure Rust `std`).

pub mod calibration;
pub mod liftoff;
pub mod math;

pub use calibration::{
    apply_stick_mode, default_rc3_profile, norm_signed_axis, norm_throttle_axis, normalize_rc3,
    AxisCfg, Rc3Profile, StickValues,
};
pub use liftoff::{
    apply_throttle_curve, compute_rate_deg_per_sec, lipo_cell_ocv, run_selftest, Blueprint,
    CameraBasis, CrashMode, FlightMode, LiftoffCfg, LiftoffQuad, RateModel, RateParams, Sticks,
    LIFTOFF_BLUEPRINTS,
};
pub use math::{
    apply_deadzone, betaflight_rate, clamp, dot3, q_axis_angle, q_mul, q_norm, q_rotate_vec,
    q_rotate_vec_inv, Spot, SPOTS,
};
