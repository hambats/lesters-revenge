//! CLI selftest + 1,000,000-step benchmark binary for `fpv_core`.

use std::hint::black_box;
use std::time::Instant;

use fpv_core::{run_selftest, LiftoffQuad, Sticks};

fn run_benchmark(steps: usize) {
    let mut quad = LiftoffQuad::new();
    quad.apply_blueprint(1); // 5" FREESTYLE
    quad.step(0.01, &Sticks { t: 0.0, arm: true, ..Default::default() }, Some(0.0));

    let stick_a = Sticks { t: 0.62, y: 0.15, p: 0.25, r: 0.40, arm: true };
    let stick_b = Sticks { t: 0.48, y: -0.20, p: -0.15, r: -0.35, arm: true };

    let t0 = Instant::now();
    for i in 0..steps {
        let s = if (i & 1) == 0 { &stick_a } else { &stick_b };
        // Single 500 Hz sub-step dt=0.002s per call
        quad.step(0.002, black_box(s), Some(0.0));
        if quad.pos[2] > 2000.0 || quad.pos[2] < 5.0 {
            quad.pos[2] = 332.0;
            quad.vel = [0.0; 3];
        }
    }
    let elapsed = t0.elapsed();
    let secs = elapsed.as_secs_f64();
    let msteps_per_sec = (steps as f64) / secs / 1e6;
    let ns_per_step = (secs * 1e9) / (steps as f64);

    // Prevent dead-code elimination of simulation state
    black_box(quad.pos);
    black_box(quad.vbat);

    println!(
        "FPV_CORE_BENCH steps={} elapsed_ms={:.2} throughput={:.2} Msteps/s ({:.1} ns/step)",
        steps,
        secs * 1000.0,
        msteps_per_sec,
        ns_per_step
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let want_selftest = args.iter().any(|a| a == "--selftest");
    let want_bench = args.iter().any(|a| a == "--bench");

    if want_selftest || !want_bench {
        match run_selftest() {
            Ok(()) => println!("LIFTOFF_PHYSICS_SELFTEST_OK"),
            Err(e) => {
                eprintln!("SELFTEST FAILED: {e}");
                std::process::exit(1);
            }
        }
    }

    if want_bench || !want_selftest {
        run_benchmark(1_000_000);
    }
}
