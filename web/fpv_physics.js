// Shared Betaflight FPV Quad Physics + RAGE Camera Math + Sab Layout for GTA5 FPV Sim.
// Works both in browser/Worker (ES export or self.FpvPhysics) and in Node.js (CommonJS + --selftest).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FpvPhysics = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const FPV_MAGIC = 0x46505630; // 'FPV0'

    // SharedArrayBuffer layout: 1024 int32 slots (4096 bytes) + parallel Float32Array view at exact same indices
    const SAB = {
        // Control -> WASM worker (indices 0..47)
        FPV_ENABLED: 0,      // int: 0 = GTA camera, 1 = FPV quad takeover
        WORLD_READY: 1,      // int: set 1 by page once world loads
        ARMED_CMD: 2,        // int: 0/1
        STICK_T: 3,          // f32: [0..1] throttle
        STICK_Y: 4,          // f32: [-1..+1] yaw (right positive)
        STICK_P: 5,          // f32: [-1..+1] pitch (forward/up stick positive)
        STICK_R: 6,          // f32: [-1..+1] roll (right positive)
        INPUT_SOURCE: 7,     // int: 0=NONE, 1=G3_RC3, 2=USB_PAD, 3=KEYBOARD

        // Drone config (live editable from 5-way menu -> immediate physics update)
        CFG_MODE: 8,         // int: 0=ACRO, 1=ANGLE, 2=HORIZON, 3=CINE, 4=HOVER
        CFG_PRESET: 9,       // int: 0..4
        CFG_RC_RATE: 10,     // f32
        CFG_SUPER_RATE: 11,  // f32
        CFG_EXPO: 12,        // f32
        CFG_YAW_RC: 13,      // f32
        CFG_YAW_SUPER: 14,   // f32
        CFG_YAW_EXPO: 15,    // f32
        CFG_TWR: 16,         // f32
        CFG_MASS: 17,        // f32
        CFG_DRAG: 18,        // f32 (multiplier 0.2..3.0)
        CFG_TILT_DEG: 19,    // f32
        CFG_HFOV_DEG: 20,    // f32
        CFG_ANGLE_MAX: 21,   // f32 (deg)
        CFG_AIRMODE: 22,     // int: 0/1
        CFG_CRASH_MODE: 23,  // int: 0=BOUNCE, 1=SOFT_LAND, 2=CRASH
        CFG_STICK_MODE: 24,  // int: 0=MODE2, 1=MODE1
        CFG_GRAV_SCALE: 25,  // f32: default 1.0
        CFG_RATE_TAU: 26,    // f32: response smoothing sec
        CFG_STEREO: 27,      // int: 0=2D MONO, 1=3D SBS
        CFG_STEREO_IPD: 28,  // f32: 0.2..2.5 (default 1.0)
        CFG_STEREO_CONV: 29, // f32: -0.05..0.15 (default 0.02)

        // Commands (bump *_SEQ to apply once inside WASM hook)
        CMD_RESET_SEQ: 32,
        CMD_TP_SEQ: 33,
        CMD_TP_SPOT: 34,     // index into SPOTS (or 255 = custom XYZ below)
        CMD_TP_X: 35,        // f32
        CMD_TP_Y: 36,        // f32
        CMD_TP_Z: 37,        // f32
        CMD_TP_YAW: 38,      // f32 deg
        CMD_TIME_SEQ: 39,
        CMD_TIME_HOUR: 40,   // int 0..23
        CMD_TIME_MIN: 41,    // int 0..59
        CMD_WEATHER_SEQ: 42,
        CMD_WEATHER_ID: 43,  // int 0..14
        CMD_HIDE_HUD_SEQ: 44,
        CMD_HIDE_HUD_ON: 45, // int 0/1

        // Telemetry <- WASM worker (indices 64..95)
        TEL_SEQ: 64,         // int: incremented each physics tick
        TEL_ACTIVE: 65,      // int: 1 if hook actively driving camera
        TEL_ARMED: 66,       // int: 0/1
        TEL_CRASHED: 67,     // int: 0/1
        TEL_POS_X: 68,       // f32
        TEL_POS_Y: 69,       // f32
        TEL_POS_Z: 70,       // f32
        TEL_VEL_X: 71,       // f32
        TEL_VEL_Y: 72,       // f32
        TEL_VEL_Z: 73,       // f32
        TEL_ROLL_DEG: 74,    // f32
        TEL_PITCH_DEG: 75,   // f32
        TEL_YAW_DEG: 76,     // f32
        TEL_SPEED_KMH: 77,   // f32
        TEL_ALT_AGL: 78,     // f32
        TEL_GROUND_Z: 79,    // f32
        TEL_THR_OUT: 80,     // f32
        TEL_GFORCE: 81,      // f32
        TEL_VBAT: 82,        // f32
        TEL_WASM_FPS: 83,    // f32
        TEL_HOOK_CALLS: 84,  // int
        TEL_FLIGHT_SEC: 85,  // f32
        TEL_NEED_DISARM_LOW: 86, // int: 1 if throttle too high to arm

        // Liftoff engine & telemetry slots (96..127)
        ENGINE_MODE: 96,     // int: 0=standard, 1=liftoff
        LT_RATE_MODEL: 97,   // int: 0=ACTUAL, 1=BETAFLIGHT, 2=KISS, 3=RACEFLIGHT, 4=QUICK
        LT_BLUEPRINT: 98,    // int: 0..5
        LT_CENTER_SENS: 99,  // f32 deg/s
        LT_MAX_RATE: 100,    // f32 deg/s
        LT_THR_MID: 101,     // f32 0..1
        LT_THR_EXPO: 102,    // f32 0..1
        LT_PID_P: 103,       // f32 scale 0.3..2.5
        LT_PID_I: 104,       // f32 scale 0.3..2.5
        LT_PID_D: 105,       // f32 scale 0.3..2.5
        LT_PID_FF: 106,      // f32 scale 0.0..2.5
        LT_PROPWASH: 107,    // f32 intensity 0..1.5
        LT_BATT_SIM: 108,    // int: 0/1 sag + mAh drain
        LT_GND_EFFECT: 109,  // int: 0/1 Cheeseman-Bennett ground effect
        LT_ITERM_RELAX: 110, // int: 0/1
        CMD_RECHARGE_SEQ: 111, // int: bump to recharge battery
        LT_YAW_CENTER: 112,  // f32 deg/s
        LT_YAW_MAX: 113,     // f32 deg/s

        TEL_AMPS: 120,       // f32 current draw (A)
        TEL_MAH_DRAWN: 121,  // f32 mAh consumed
        TEL_VCELL: 122,      // f32 per-cell V
        TEL_PROPWASH_LVL: 123, // f32 0..1 instantaneous propwash intensity
        TEL_M1_RPM: 124,     // f32
        TEL_M2_RPM: 125,     // f32
        TEL_M3_RPM: 126,     // f32
        TEL_M4_RPM: 127,     // f32

        // Bomb Drone mode & detonation state (128..135)
        BOMB_MODE: 128,       // int: 0/1
        BOMB_PHASE: 129,      // int: 0=FLYING, 1=PEELBACK, 2=STATIC, 3=RECONNECT
        BOMB_PHASE_T: 130,    // f32: 0..1 normalized progress in current phase
        BOMB_COUNT: 131,      // int: total detonations/strikes
        BOMB_IMPACT_SEQ: 132, // int: bumped on each impact detonation (audio trigger)
        BOMB_DIST_M: 133,     // f32: distance in meters to last impact site
        CMD_DETONATE_SEQ: 134,// int: bump for manual airburst detonation [E]

        // Goggles 3 200 Hz M7 IMU Head Tracking (136..140)
        CFG_HEADTRACK: 136,         // int: 0/1
        POSE_YAW_DEG: 137,          // f32: head yaw delta deg
        POSE_PITCH_DEG: 138,        // f32: head pitch delta deg
        POSE_ROLL_DEG: 139,         // f32: head roll delta deg
        CMD_POSE_RECENTER_SEQ: 140, // int: bump to recenter head tracking

        // Bomb Drone Warzone — Hostiles, Military Vehicles & Defensive Mechanics (142..153)
        WAR_DRONE_HP: 142,          // f32: 0..100 armor HP
        WAR_EW_JAM: 143,            // f32: 0..1 RF jammer intensity
        WAR_HOSTILE_CNT: 144,       // int: active hostile peds nearby
        WAR_MIL_CNT: 145,           // int: active military/tactical vehicles spawned
        WAR_THREAT_AZ_DEG: 146,     // f32: relative azimuth deg (-180..180, 0=ahead, +90=right)
        WAR_THREAT_TYPE: 147,       // int: 0=NONE, 1=CITIZEN/GANG, 2=COP, 3=MILITARY, 4=TANK/AIR
        WAR_HIT_SEQ: 148,           // int: bumped on projectile/flak damage hit
        WAR_SHOT_SEQ: 149,          // int: bumped on incoming gunfire shot
        WAR_FLAK_SEQ: 150,          // int: bumped on tank/buzzard AA airburst flak
        WAR_SHOTDOWN: 151,          // int: 1 if drone shot down this life
        CMD_SPAWN_TANK_SEQ: 152,    // int: bump to spawn military armored column / tank nearby
        CFG_HOSTILE_AI: 153,        // int: 0/1 enable hostile NPCs & military defenses

        // Scripted 5-Wave Invasion & Configurable Hit % (154..159)
        CFG_ENEMY_HIT_PCT: 154,     // f32: 0..100, default 10.0
        WAR_WAVE_NUM: 155,          // int: 1..5
        WAR_WAVE_BANNER_SEQ: 156,   // int: bumped on wave transition for HUD alert
        WAR_NEAR_MISS_SEQ: 157,     // int: bumped on near-miss bullet/tracer whiz-by
        WAR_TRACER_AZ_DEG: 158,     // f32: relative azimuth of near-miss tracer
        CMD_NEXT_WAVE_SEQ: 159,     // int: bump to manually advance invasion wave

        // Native GTA V 5-Star Wanted Level System (160..163)
        WAR_WANTED_STARS: 160,      // int: 0..5 live native CWanted star count
        WAR_WANTED_FLASH: 161,      // int: 0=spotted, 1=blinking/evading (CopsAreSearching)
        CFG_WANTED_OVERRIDE: 162,   // int: -1=AUTO native reactivity, 0..5=locked wanted level
        CMD_WANTED_SEQ: 163,        // int: bump when manual wanted level change/clear is requested
    };

    const MODES = ['ACRO', 'ANGLE', 'HORIZON', 'CINE', 'HOVER'];
    const CRASH_MODES = ['BOUNCE', 'SOFT LAND', 'CRASH'];
    const WEATHERS = [
        { id: 0, name: 'EXTRASUNNY' },
        { id: 1, name: 'CLEAR' },
        { id: 2, name: 'CLOUDS' },
        { id: 5, name: 'OVERCAST' },
        { id: 4, name: 'FOGGY' },
        { id: 6, name: 'RAIN' },
        { id: 7, name: 'THUNDER' },
        { id: 3, name: 'SMOG' },
        { id: 8, name: 'CLEARING' },
    ];

    const PRESETS = [
        { name: '5" FREESTYLE', mode: 0, rcRate: 1.00, superRate: 0.70, expo: 0.15, yawRc: 0.50, yawSuper: 0.55, yawExpo: 0.35, twr: 5.5, mass: 0.65, drag: 1.0, tilt: 25, hfov: 110, angleMax: 55, airmode: 1, rateTau: 0.028 },
        { name: '5" RACE PRO',  mode: 0, rcRate: 1.25, superRate: 0.75, expo: 0.10, yawRc: 0.60, yawSuper: 0.60, yawExpo: 0.30, twr: 8.0, mass: 0.52, drag: 0.85, tilt: 40, hfov: 120, angleMax: 65, airmode: 1, rateTau: 0.018 },
        { name: '3" CINEWHOOP', mode: 3, rcRate: 0.75, superRate: 0.45, expo: 0.30, yawRc: 0.40, yawSuper: 0.35, yawExpo: 0.40, twr: 3.2, mass: 0.38, drag: 1.6, tilt: 15, hfov: 100, angleMax: 40, airmode: 1, rateTau: 0.060 },
        { name: '7" LONG RANGE',mode: 0, rcRate: 0.90, superRate: 0.60, expo: 0.20, yawRc: 0.45, yawSuper: 0.45, yawExpo: 0.35, twr: 4.5, mass: 0.95, drag: 0.70, tilt: 22, hfov: 105, angleMax: 50, airmode: 1, rateTau: 0.035 },
        { name: 'SKY CRUISER',  mode: 4, rcRate: 0.65, superRate: 0.30, expo: 0.25, yawRc: 0.40, yawSuper: 0.25, yawExpo: 0.35, twr: 3.5, mass: 0.80, drag: 2.0, tilt: 10, hfov: 100, angleMax: 35, airmode: 0, rateTau: 0.075 },
    ];

    // Real GTA V Los Santos coordinates (Z-up, +Y North, +X East). Safe clear air spawn elevations.
    const SPOTS = [
        { name: 'MAZE BANK ROOF',  x:  -75.0,  y:  -818.0, z: 332.0, yawDeg:   0 },
        { name: 'DOWNTOWN TOWERS', x: -235.0,  y:  -685.0, z: 145.0, yawDeg:  25 },
        { name: 'MILE HIGH CRANE', x: -145.0,  y:  -990.0, z: 220.0, yawDeg: -30 },
        { name: 'DEL PERRO PIER',  x:-1760.0,  y: -1130.0, z:  42.0, yawDeg:  50 },
        { name: 'VINEWOOD SIGN',   x:  730.0,  y:  1190.0, z: 368.0, yawDeg: 180 },
        { name: 'LSIA RUNWAYS',    x:-1150.0,  y: -2850.0, z:  45.0, yawDeg: -60 },
        { name: 'LS STORM DRAIN',  x: 1050.0,  y:  -900.0, z:  52.0, yawDeg: 180 },
        { name: 'MOUNT CHILIAD',   x:  490.0,  y:  5580.0, z: 818.0, yawDeg: 190 },
    ];

    function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

    function applyDeadzone(v, dz) {
        const av = Math.abs(v);
        if (av <= dz) return 0.0;
        return (av - dz) / (1.0 - dz) * (v < 0 ? -1.0 : 1.0);
    }

    // Betaflight "classic" rate curve returning deg/s (verified against wiresim/src/physics.c).
    function betaflightRate(x, rcRate, superRate, expo) {
        x = clamp(x, -1.0, 1.0);
        const ax = Math.abs(x);
        if (expo > 0.0) {
            x = x * ax * ax * ax * expo + x * (1.0 - expo);
        }
        if (rcRate > 2.0) rcRate += 14.54 * (rcRate - 2.0);
        let r = 200.0 * rcRate * x;
        if (superRate > 0.0) {
            r *= 1.0 / clamp(1.0 - ax * superRate, 0.01, 1.0);
        }
        return clamp(r, -1998.0, 1998.0);
    }

    // Decode 4 RC3 sticks (ch0..ch3 in [192..1792], center 992) into Mode-2 or Mode-1 { t, y, p, r }
    function normalizeRc3(ch0, ch1, ch2, ch3, stickMode, dz = 0.04) {
        const s0 = applyDeadzone(clamp((ch0 - 992.0) / 800.0, -1, 1), dz); // Right X
        const s1 = applyDeadzone(clamp((ch1 - 992.0) / 800.0, -1, 1), dz); // Right Y
        const s2 = clamp((ch2 - 192.0) / 1600.0, 0, 1);                    // Left Y (0..1)
        const s3 = applyDeadzone(clamp((ch3 - 992.0) / 800.0, -1, 1), dz); // Left X
        if (stickMode === 1) {
            // Mode 1: Right Y = Throttle, Left Y = Pitch, Left X = Yaw, Right X = Roll
            const s1_01 = clamp((ch1 - 192.0) / 1600.0, 0, 1);
            const s2_pm = applyDeadzone(clamp((ch2 - 992.0) / 800.0, -1, 1), dz);
            return { t: s1_01, y: s3, p: s2_pm, r: s0 };
        }
        // Mode 2 (standard DJI FPV): Left Y = Throttle, Left X = Yaw, Right Y = Pitch, Right X = Roll
        return { t: s2, y: s3, p: s1, r: s0 };
    }

    // Quaternion [x, y, z, w] helpers in GTA V Z-up world (+X East, +Y North, +Z Up)
    // Identity orientation: drone Forward = +Y (North), Right = +X (East), Up = +Z
    function qMul(a, b) {
        const ax = a[0], ay = a[1], az = a[2], aw = a[3];
        const bx = b[0], by = b[1], bz = b[2], bw = b[3];
        return [
            aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz,
        ];
    }

    function qNorm(q) {
        const inv = 1.0 / (Math.hypot(q[0], q[1], q[2], q[3]) || 1.0);
        return [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
    }

    function qAxisAngle(ux, uy, uz, rad) {
        const h = rad * 0.5;
        const s = Math.sin(h);
        return [ux * s, uy * s, uz * s, Math.cos(h)];
    }

    function qRotateVec(q, vx, vy, vz) {
        const x = q[0], y = q[1], z = q[2], w = q[3];
        const ix = w * vx + y * vz - z * vy;
        const iy = w * vy + z * vx - x * vz;
        const iz = w * vz + x * vy - y * vx;
        const iw = -x * vx - y * vy - z * vz;
        return [
            ix * w + iw * -x + iy * -z - iz * -y,
            iy * w + iw * -y + iz * -x - ix * -z,
            iz * w + iw * -z + ix * -y - iy * -x,
        ];
    }

    function qRotateVecInv(q, vx, vy, vz) {
        return qRotateVec([-q[0], -q[1], -q[2], q[3]], vx, vy, vz);
    }

    function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

    class FpvQuad {
        constructor() {
            this.cfg = Object.assign({}, PRESETS[0], {
                crashMode: 0,
                stickMode: 0,
                gravScale: 1.0,
            });
            this.spotIdx = 0;
            this.pos = [SPOTS[0].x, SPOTS[0].y, SPOTS[0].z];
            this.vel = [0, 0, 0];
            this.q = qAxisAngle(0, 0, 1, -SPOTS[0].yawDeg * Math.PI / 180);
            this.rate = [0, 0, 0]; // local body rad/s: [pitch_right, roll_fwd, yaw_up]
            this.armed = false;
            this.crashed = false;
            this.crashTimer = 0;
            this.thrOut = 0;
            this.gForce = 1.0;
            this.vbat = 25.2;
            this.flightSec = 0;
            this.needDisarmLow = false;
            this.lastGroundZ = 0.0;
            this.spawnLocked = true;
        }

        applyPreset(idx) {
            const p = PRESETS[clamp(idx | 0, 0, PRESETS.length - 1)];
            Object.assign(this.cfg, p);
        }

        teleport(spotIdx, custom) {
            const sp = custom || SPOTS[clamp(spotIdx | 0, 0, SPOTS.length - 1)];
            if (!custom) this.spotIdx = clamp(spotIdx | 0, 0, SPOTS.length - 1);
            this.pos = [sp.x, sp.y, sp.z];
            this.vel = [0, 0, 0];
            this.rate = [0, 0, 0];
            this.q = qAxisAngle(0, 0, 1, -(sp.yawDeg || 0) * Math.PI / 180);
            this.crashed = false;
            this.crashTimer = 0;
            this.thrOut = 0;
            this.gForce = 1.0;
            this.vbat = 25.2;
            this.spawnLocked = true;
        }

        reset() {
            this.teleport(this.spotIdx);
            this.flightSec = 0;
        }

        step(dt, sticks, groundZ) {
            dt = clamp(dt || 0, 0.0005, 0.05);
            if (typeof groundZ === 'number' && Number.isFinite(groundZ)) {
                this.lastGroundZ = groundZ;
            }
            const gnd = this.lastGroundZ;

            if (this.crashed) {
                this.crashTimer += dt;
                this.thrOut = 0;
                if (this.crashTimer > 1.5) this.reset();
                return;
            }

            const tStick = clamp(sticks.t || 0, 0, 1);
            const yStick = clamp(sticks.y || 0, -1, 1);
            const pStick = clamp(sticks.p || 0, -1, 1);
            const rStick = clamp(sticks.r || 0, -1, 1);
            const wantArm = !!sticks.arm;

            if (!wantArm) {
                this.armed = false;
                this.needDisarmLow = false;
            } else if (!this.armed) {
                if (tStick < 0.08 || this.cfg.mode === 4) {
                    this.armed = true;
                    this.needDisarmLow = false;
                    this.spawnLocked = false;
                } else {
                    this.needDisarmLow = true;
                }
            }

            if (this.spawnLocked && !this.armed) {
                this.vel[0] = 0; this.vel[1] = 0; this.vel[2] = 0;
                this.rate[0] = 0; this.rate[1] = 0; this.rate[2] = 0;
                this.thrOut = 0;
                this.gForce = 1.0;
                return;
            }

            const subSteps = Math.max(1, Math.min(16, Math.ceil(dt / 0.002)));
            const h = dt / subSteps;

            for (let s = 0; s < subSteps; s++) {
                this._subStep(h, tStick, yStick, pStick, rStick, gnd);
                if (this.crashed) break;
            }
        }

        _subStep(dt, tStick, yStick, pStick, rStick, groundZ) {
            const G = 9.81 * (this.cfg.gravScale || 1.0);
            const DEG2RAD = Math.PI / 180.0;
            const mode = this.cfg.mode | 0; // 0=ACRO, 1=ANGLE, 2=HORIZON, 3=CINE, 4=HOVER

            if (this.armed) this.flightSec += dt;

            // Body axes in world (+X East, +Y North, +Z Up):
            //   Local X = Right, Local Y = Forward, Local Z = Up (Thrust axis)
            const bodyRight = qRotateVec(this.q, 1, 0, 0);
            const bodyFwd   = qRotateVec(this.q, 0, 1, 0);
            const bodyUp    = qRotateVec(this.q, 0, 0, 1);

            // Current pitch/roll relative to horizontal for Angle/Horizon/Hover modes
            const curPitchRad = Math.asin(clamp(bodyFwd[2], -1, 1));   // nose up positive
            const curRollRad  = Math.asin(clamp(-bodyRight[2], -1, 1)); // right wing down positive

            let targetPitchRate = 0; // rad/s around body X (negative = pitch nose forward/down)
            let targetRollRate  = 0; // rad/s around body Y (positive = roll right wing down)
            let targetYawRate   = 0; // rad/s around body Z (negative = yaw right/CW from above)

            if (this.armed) {
                const acroP = -betaflightRate(pStick, this.cfg.rcRate, this.cfg.superRate, this.cfg.expo) * DEG2RAD;
                const acroR =  betaflightRate(rStick, this.cfg.rcRate, this.cfg.superRate, this.cfg.expo) * DEG2RAD;
                const acroY = -betaflightRate(yStick, this.cfg.yawRc,  this.cfg.yawSuper,  this.cfg.yawExpo) * DEG2RAD;

                const maxAngRad = clamp(this.cfg.angleMax || 50, 15, 75) * DEG2RAD;
                const angleGain = 7.0;
                // Forward stick (pStick > 0) pitches nose DOWN (curPitchRad negative) -> desired pitch = -pStick * maxAngRad
                const angleP = ( (-pStick * maxAngRad) - curPitchRad ) * angleGain;
                const angleR = ( ( rStick * maxAngRad) - curRollRad  ) * angleGain;

                if (mode === 0) {
                    targetPitchRate = acroP;
                    targetRollRate  = acroR;
                    targetYawRate   = acroY;
                } else if (mode === 1 || mode === 4) {
                    const sc = (mode === 4) ? 0.45 : 1.0;
                    targetPitchRate = angleP * sc;
                    targetRollRate  = angleR * sc;
                    targetYawRate   = acroY * (mode === 4 ? 0.65 : 1.0);
                } else if (mode === 2) {
                    const edge = Math.max(Math.abs(pStick), Math.abs(rStick));
                    const w = clamp((edge - 0.35) / 0.55, 0, 1);
                    targetPitchRate = angleP * (1 - w) + acroP * w;
                    targetRollRate  = angleR * (1 - w) + acroR * w;
                    targetYawRate   = acroY;
                } else {
                    // CINE mode: damped 0.6x rates
                    targetPitchRate = acroP * 0.6;
                    targetRollRate  = acroR * 0.6;
                    targetYawRate   = acroY * 0.6;
                }

                // AirMode off at zero throttle reduces idle authority
                if (!this.cfg.airmode && tStick < 0.04 && mode !== 4) {
                    targetPitchRate *= 0.2;
                    targetRollRate  *= 0.2;
                    targetYawRate   *= 0.2;
                }
            }

            const tau = Math.max(0.005, this.cfg.rateTau || 0.028);
            const k = 1.0 - Math.exp(-dt / tau);
            this.rate[0] += (targetPitchRate - this.rate[0]) * k;
            this.rate[1] += (targetRollRate  - this.rate[1]) * k;
            this.rate[2] += (targetYawRate   - this.rate[2]) * k;

            const wLen = Math.hypot(this.rate[0], this.rate[1], this.rate[2]);
            if (wLen > 1e-6) {
                const dq = qAxisAngle(this.rate[0] / wLen, this.rate[1] / wLen, this.rate[2] / wLen, wLen * dt);
                this.q = qNorm(qMul(this.q, dq));
            }

            // Throttle mapping
            let thr = 0;
            if (this.armed) {
                if (mode === 4) {
                    // HOVER mode: stick at center (0.5) holds altitude against gravity
                    const hoverThr = clamp(1.0 / (Math.max(1.2, this.cfg.twr) * Math.max(0.3, bodyUp[2])), 0.05, 0.95);
                    const vZErr = (tStick - 0.5) * 28.0 - this.vel[2];
                    thr = clamp(hoverThr + vZErr * 0.045, 0.04, 1.0);
                } else {
                    const idle = this.cfg.airmode ? 0.045 : 0.02;
                    thr = idle + (1.0 - idle) * Math.pow(tStick, 1.15);
                }
            }
            this.thrOut = thr;

            // Forces in world coordinates (N)
            const mass = Math.max(0.2, this.cfg.mass || 0.65);
            const thrustMag = thr * (this.cfg.twr || 5.5) * mass * G;
            let fx = bodyUp[0] * thrustMag;
            let fy = bodyUp[1] * thrustMag;
            let fz = bodyUp[2] * thrustMag - mass * G;

            // Body-frame quadratic + linear aero drag
            const vb = qRotateVecInv(this.q, this.vel[0], this.vel[1], this.vel[2]);
            const dMult = clamp(this.cfg.drag || 1.0, 0.2, 3.0);
            const dx = -0.011 * dMult * Math.abs(vb[0]) * vb[0] - 0.045 * dMult * vb[0];
            const dy = -0.011 * dMult * Math.abs(vb[1]) * vb[1] - 0.045 * dMult * vb[1];
            const dz = -0.028 * dMult * Math.abs(vb[2]) * vb[2] - 0.055 * dMult * vb[2];
            const fDrag = qRotateVec(this.q, dx, dy, dz);
            fx += fDrag[0]; fy += fDrag[1]; fz += fDrag[2];

            // Extra smooth hover damping for CINE / HOVER
            if (mode === 3 || mode === 4) {
                const damp = (mode === 4) ? 0.35 : 0.14;
                fx -= this.vel[0] * mass * damp;
                fy -= this.vel[1] * mass * damp;
            }

            const ax = fx / mass, ay = fy / mass, az = fz / mass;
            this.vel[0] += ax * dt;
            this.vel[1] += ay * dt;
            this.vel[2] += az * dt;

            // Felt G-force (proper acceleration in G's)
            this.gForce = Math.hypot(ax, ay, az + G) / 9.81;
            if (this.armed) {
                this.vbat = Math.max(20.4, 25.2 - this.flightSec * 0.008 - thr * 0.45);
            } else {
                this.vbat += (25.1 - this.vbat) * Math.min(1, dt * 2.0);
            }

            this.pos[0] += this.vel[0] * dt;
            this.pos[1] += this.vel[1] * dt;
            this.pos[2] += this.vel[2] * dt;

            // Ground collision (offset +0.35 m above surface for FPV lens clearance)
            const floorZ = groundZ + 0.35;
            if (this.pos[2] < floorZ) {
                const impact = -this.vel[2];
                const crashMode = this.cfg.crashMode | 0; // 0=BOUNCE, 1=SOFT LAND, 2=CRASH
                if (crashMode === 2 && (impact > 9.0 || (bodyUp[2] < 0.3 && Math.hypot(this.vel[0], this.vel[1], this.vel[2]) > 4.0))) {
                    this.pos[2] = floorZ;
                    this.vel = [0, 0, 0];
                    this.crashed = true;
                    this.crashTimer = 0;
                    return;
                }
                this.pos[2] = floorZ;
                if (crashMode === 0 && impact > 2.5) {
                    this.vel[2] = impact * 0.42;
                } else {
                    if (this.vel[2] < 0) this.vel[2] = 0;
                }
                const fr = Math.exp(-6.0 * dt);
                this.vel[0] *= fr;
                this.vel[1] *= fr;
                if (thr < 0.06) {
                    this.rate[0] *= fr;
                    this.rate[1] *= fr;
                    this.rate[2] *= fr;
                }
            }
        }

        // Returns GTA V RAGE camera vectors: Right (+0x10), Forward (+0x20), Up (+0x30), Pos (+0x40), vfovDeg
        // Applies quad FPV camera uptilt around body Right axis.
        getCameraBasis(aspect = 16 / 9) {
            const tiltRad = (this.cfg.tilt || 0) * Math.PI / 180.0;
            const qCam = qMul(this.q, qAxisAngle(1, 0, 0, tiltRad));
            const right = qRotateVec(qCam, 1, 0, 0);
            const fwd   = qRotateVec(qCam, 0, 1, 0);
            const up    = qRotateVec(qCam, 0, 0, 1);

            const hfovRad = clamp(this.cfg.hfov || 110, 60, 150) * Math.PI / 180.0;
            const vfovRad = 2.0 * Math.atan(Math.tan(hfovRad * 0.5) / Math.max(0.5, aspect));
            const vfovDeg = vfovRad * 180.0 / Math.PI;

            const fwdFlat = Math.hypot(fwd[0], fwd[1]) > 1e-4 ? fwd : [0, 1, 0];
            const yawDeg = (Math.atan2(right[1], right[0]) * 180 / Math.PI) * -1; // 0 = +Y North
            const bRight = qRotateVec(this.q, 1, 0, 0);
            const bFwd   = qRotateVec(this.q, 0, 1, 0);
            const bUp    = qRotateVec(this.q, 0, 0, 1);
            const pitchDeg = Math.asin(clamp(bFwd[2], -1, 1)) * 180 / Math.PI;
            const rollDeg  = Math.atan2(-bRight[2], bUp[2]) * 180 / Math.PI;

            return {
                right,
                forward: fwd,
                up,
                pos: [this.pos[0], this.pos[1], this.pos[2]],
                vfovDeg,
                speedKmh: Math.hypot(this.vel[0], this.vel[1], this.vel[2]) * 3.6,
                pitchDeg,
                rollDeg,
                yawDeg: ((Math.atan2(bFwd[0], bFwd[1]) * 180 / Math.PI) + 360) % 360,
                dotFwdCheck: dot3(right, fwdFlat),
            };
        }
    }

    function runSelfTest() {
        const assert = (c, msg) => { if (!c) throw new Error('FAIL: ' + msg); };

        // 1. Betaflight curve symmetry & monotonicity
        assert(Math.abs(betaflightRate(0, 1.0, 0.7, 0.15)) < 1e-6, 'zero rate at center');
        const rFull = betaflightRate(1.0, 1.0, 0.7, 0.15);
        assert(Math.abs(rFull - 666.666) < 1.0 && Math.abs(rFull + betaflightRate(-1.0, 1.0, 0.7, 0.15)) < 1e-4, 'full stick symmetric');

        // 2. RC3 Mode-2 stick normalization
        const stCenter = normalizeRc3(992, 992, 192, 992, 0);
        assert(stCenter.t === 0 && stCenter.y === 0 && stCenter.p === 0 && stCenter.r === 0, 'RC3 center + min thr');
        const stMax = normalizeRc3(1792, 1792, 1792, 192, 0);
        assert(Math.abs(stMax.t - 1) < 1e-5 && Math.abs(stMax.r - 1) < 1e-5 && Math.abs(stMax.y + 1) < 1e-5, 'RC3 extremes');

        // 3. Spawn Hover-Lock keeps quad stationary until first arm, then releases
        const q = new FpvQuad();
        q.applyPreset(0);
        q.cfg.tilt = 25;
        const spawnZ = q.pos[2];
        for (let i = 0; i < 20; i++) {
            q.step(0.016, { t: 0.0, y: 0, p: 0, r: 0, arm: false }, 0);
        }
        assert(Math.abs(q.pos[2] - spawnZ) < 1e-6, 'spawn hover-lock prevents gravity drop before arming');
        q.step(0.01, { t: 0.0, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(q.armed === true && q.spawnLocked === false, 'arms at low throttle & unlocks hover-lock');
        for (let i = 0; i < 40; i++) {
            q.step(0.016, { t: 0.65, y: 0, p: 0, r: 0, arm: true }, 0);
        }
        assert(q.pos[2] > 334.0, 'gained altitude under 65% punchout');
        for (let i = 0; i < 60; i++) {
            q.step(0.016, { t: 0.50, y: 0, p: 0, r: 1.0, arm: true }, 0);
        }
        const b = q.getCameraBasis(16 / 9);
        const lenR = Math.hypot(...b.right), lenF = Math.hypot(...b.forward), lenU = Math.hypot(...b.up);
        assert(Math.abs(lenR - 1) < 1e-4 && Math.abs(lenF - 1) < 1e-4 && Math.abs(lenU - 1) < 1e-4, 'unit basis');
        assert(Math.abs(dot3(b.right, b.forward)) < 1e-4 && Math.abs(dot3(b.forward, b.up)) < 1e-4, 'orthogonal basis');

        // 4. Angle mode stays bounded when stick released
        q.reset();
        q.cfg.mode = 1;
        q.step(0.01, { t: 0.0, y: 0, p: 0, r: 0, arm: true }, 0);
        for (let i = 0; i < 120; i++) {
            q.step(0.016, { t: 0.35, y: 0, p: 0.8, r: 0, arm: true }, 0);
        }
        const b2 = q.getCameraBasis(16 / 9);
        assert(b2.pitchDeg < -20 && b2.pitchDeg > -65, 'Angle mode bounded pitch: ' + b2.pitchDeg);

        console.log('PHYSICS_SELFTEST_OK');
        return 0;
    }

    if (typeof process !== 'undefined' && typeof require !== 'undefined' && require.main === module && process.argv && process.argv.includes('--selftest')) {
        process.exit(runSelfTest());
    }

    return {
        FPV_MAGIC,
        SAB,
        MODES,
        CRASH_MODES,
        WEATHERS,
        PRESETS,
        SPOTS,
        clamp,
        applyDeadzone,
        betaflightRate,
        normalizeRc3,
        qMul,
        qNorm,
        qAxisAngle,
        qRotateVec,
        qRotateVecInv,
        dot3,
        FpvQuad,
        runSelfTest,
    };
}));
