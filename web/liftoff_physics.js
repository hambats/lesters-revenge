// Liftoff v1.7.5-faithful 4-Motor Rigid-Body Aerodynamic & Betaflight PID Engine for GTA5 FPV Sim.
// Implements: 5 Rate Models (Actual/Betaflight/KISS/Raceflight/Quick), Throttle Mid/Expo curve,
// Betaflight PID (P/I/D/FF + I-Term Relax + Anti-Gravity + Airmode motor mixer),
// Dynamic motor spin lag, dynamic inflow thrust reduction, propwash turbulence,
// LiPo cell voltage sag + mAh drain, Cheeseman-Bennett ground effect, and 6 Liftoff blueprints.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        const base = require('./fpv_physics.js');
        module.exports = factory(base);
    } else {
        root.LiftoffPhysics = factory(root.FpvPhysics);
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (Base) {
    'use strict';

    const {
        SAB, SPOTS, CRASH_MODES,
        clamp, betaflightRate,
        qMul, qNorm, qAxisAngle, qRotateVec, qRotateVecInv, dot3,
    } = Base;

    const RATE_MODELS = ['ACTUAL', 'BETAFLIGHT', 'KISS', 'RACEFLIGHT', 'QUICK'];
    const LIFTOFF_MODES = ['ACRO', 'LEVEL', 'HORIZON', '3D', 'LAUNCH CTRL'];

    // Exact 6 Liftoff blueprints including DJI FPV DLC drone (1S..6S specs, mass, KV, prop, inertia, aero drag)
    const LIFTOFF_BLUEPRINTS = [
        {
            name: 'DJI FPV (DLC)',
            mass: 0.795,
            cells: 6,
            mahCap: 2000,
            rInt: 0.042,
            kv: 2000,
            propDiamIn: 5.3,
            propPitchIn: 4.5,
            armLen: 0.125,
            maxMotorN: 11.5,
            tauUp: 0.028,
            tauDown: 0.045,
            cd: [0.110, 0.100, 0.240],
            rateModel: 0, // ACTUAL
            centerSens: 160,
            maxRate: 640,
            expo: 0.45,
            rcRate: 1.00,
            superRate: 0.70,
            pidP: 1.00,
            pidI: 1.00,
            pidD: 1.00,
            pidFF: 0.90,
            tilt: 22,
            hfov: 115,
            angleMax: 55,
            airmode: 1,
        },
        {
            name: '5" FREESTYLE',
            mass: 0.660,
            cells: 6,
            mahCap: 1300,
            rInt: 0.036,
            kv: 1950,
            propDiamIn: 5.1,
            propPitchIn: 4.3,
            armLen: 0.112,
            maxMotorN: 13.5,
            tauUp: 0.020,
            tauDown: 0.038,
            cd: [0.095, 0.095, 0.210],
            rateModel: 0,
            centerSens: 180,
            maxRate: 720,
            expo: 0.50,
            rcRate: 1.05,
            superRate: 0.72,
            pidP: 1.05,
            pidI: 1.00,
            pidD: 1.05,
            pidFF: 1.00,
            tilt: 25,
            hfov: 110,
            angleMax: 55,
            airmode: 1,
        },
        {
            name: '5" RACE PRO',
            mass: 0.495,
            cells: 6,
            mahCap: 1100,
            rInt: 0.030,
            kv: 2150,
            propDiamIn: 5.1,
            propPitchIn: 4.6,
            armLen: 0.105,
            maxMotorN: 15.0,
            tauUp: 0.015,
            tauDown: 0.030,
            cd: [0.075, 0.075, 0.170],
            rateModel: 0,
            centerSens: 200,
            maxRate: 820,
            expo: 0.45,
            rcRate: 1.25,
            superRate: 0.75,
            pidP: 1.20,
            pidI: 1.10,
            pidD: 1.10,
            pidFF: 1.20,
            tilt: 40,
            hfov: 120,
            angleMax: 65,
            airmode: 1,
        },
        {
            name: '3" CINEWHOOP',
            mass: 0.340,
            cells: 4,
            mahCap: 850,
            rInt: 0.055,
            kv: 3600,
            propDiamIn: 3.0,
            propPitchIn: 2.5,
            armLen: 0.072,
            maxMotorN: 4.4,
            tauUp: 0.032,
            tauDown: 0.050,
            cd: [0.160, 0.160, 0.340],
            rateModel: 0,
            centerSens: 110,
            maxRate: 420,
            expo: 0.55,
            rcRate: 0.75,
            superRate: 0.50,
            pidP: 0.90,
            pidI: 1.05,
            pidD: 0.95,
            pidFF: 0.65,
            tilt: 15,
            hfov: 100,
            angleMax: 40,
            airmode: 1,
        },
        {
            name: '7" LONG RANGE',
            mass: 1.080,
            cells: 6,
            mahCap: 3000,
            rInt: 0.048,
            kv: 1300,
            propDiamIn: 7.0,
            propPitchIn: 4.0,
            armLen: 0.155,
            maxMotorN: 17.5,
            tauUp: 0.034,
            tauDown: 0.055,
            cd: [0.115, 0.110, 0.260],
            rateModel: 0,
            centerSens: 140,
            maxRate: 560,
            expo: 0.45,
            rcRate: 0.90,
            superRate: 0.62,
            pidP: 0.95,
            pidI: 1.00,
            pidD: 1.15,
            pidFF: 0.80,
            tilt: 22,
            hfov: 105,
            angleMax: 50,
            airmode: 1,
        },
        {
            name: 'TINY WHOOP 65',
            mass: 0.032,
            cells: 1,
            mahCap: 300,
            rInt: 0.090,
            kv: 19000,
            propDiamIn: 1.22,
            propPitchIn: 1.0,
            armLen: 0.033,
            maxMotorN: 0.28,
            tauUp: 0.014,
            tauDown: 0.026,
            cd: [0.025, 0.025, 0.055],
            rateModel: 0,
            centerSens: 170,
            maxRate: 680,
            expo: 0.45,
            rcRate: 1.00,
            superRate: 0.68,
            pidP: 1.05,
            pidI: 1.10,
            pidD: 0.90,
            pidFF: 0.85,
            tilt: 20,
            hfov: 110,
            angleMax: 50,
            airmode: 1,
        },
    ];

    // All 5 Liftoff rate curves returning deg/s for stick in [-1..1]
    function computeRateDegPerSec(stick, model, p) {
        const s = clamp(stick, -1.0, 1.0);
        const a = Math.abs(s);
        const expo = clamp(p.expo ?? 0.45, 0.0, 1.0);
        const rcRate = Math.max(0.05, p.rcRate ?? 1.0);
        const superRate = clamp(p.superRate ?? 0.70, 0.0, 0.95);
        const centerSens = Math.max(10.0, p.centerSens ?? 180.0);
        const maxRate = Math.max(centerSens, p.maxRate ?? 720.0);

        switch (model | 0) {
            case 0: { // ACTUAL
                const expFactor = a * a * a * expo + a * (1.0 - expo);
                const rate = centerSens * s + (maxRate - centerSens) * (s < 0 ? -expFactor : expFactor);
                return clamp(rate, -1998.0, 1998.0);
            }
            case 1: { // BETAFLIGHT classic
                return betaflightRate(s, rcRate, superRate, expo);
            }
            case 2: { // KISS
                const curve = clamp(expo, 0.0, 0.99);
                const kissR = clamp(superRate, 0.0, 0.95);
                const expX = s * a * a * curve + s * (1.0 - curve);
                const rate = 200.0 * rcRate * expX / clamp(1.0 - a * kissR, 0.02, 1.0);
                return clamp(rate, -1998.0, 1998.0);
            }
            case 3: { // RACEFLIGHT
                const expoPct = clamp(expo, 0.0, 1.0) * 100.0;
                const acroPlus = clamp(superRate, 0.0, 1.0) * 100.0;
                const baseDeg = maxRate * 0.65;
                const factor = 1.0 + 0.01 * expoPct * (s * s - 1.0);
                const rate = factor * s * (baseDeg + (a * baseDeg * acroPlus * 0.01));
                return clamp(rate, -1998.0, 1998.0);
            }
            case 4: // QUICK
            default: {
                const cQuick = rcRate * 200.0;
                const range = Math.max(0.0, maxRate - cQuick);
                const poly = a * a * a * expo + a * (1.0 - expo);
                const rate = cQuick * s + range * (s < 0 ? -poly : poly);
                return clamp(rate, -1998.0, 1998.0);
            }
        }
    }

    // Liftoff / Betaflight cubic throttle curve around throttleMid in [0..1]
    function applyThrottleCurve(t, thrMid = 0.5, thrExpo = 0.0) {
        const u = clamp(t, 0.0, 1.0);
        const mid = clamp(thrMid, 0.05, 0.95);
        const ex = clamp(thrExpo, 0.0, 1.0);
        const x = u - mid;
        const factor = x >= 0 ? (1.0 - mid) : mid;
        const normX = factor > 1e-4 ? x / factor : 0.0;
        const shaped = mid + factor * ((1.0 - ex) * normX + ex * normX * normX * normX);
        return clamp(shaped, 0.0, 1.0);
    }

    // Interpolated LiPo open-circuit per-cell voltage from State-of-Charge [0..1]
    function lipoCellOcv(soc) {
        const s = clamp(soc, 0.0, 1.0);
        if (s > 0.85) return 4.08 + (s - 0.85) * (0.12 / 0.15);
        if (s > 0.25) return 3.66 + (s - 0.25) * (0.42 / 0.60);
        if (s > 0.05) return 3.40 + (s - 0.05) * (0.26 / 0.20);
        return 3.10 + s * (0.30 / 0.05);
    }

    // Betaflight Quad-X mixer: M1=RR(CW), M2=FR(CCW), M3=RL(CCW), M4=FL(CW)
    // Body axes: Right=+X, Forward=+Y, Up=+Z
    // +Roll (right wing down) => Left motors UP (+), Right motors DOWN (-)
    // +Pitch (nose up around +X) => Front motors UP (+), Rear motors DOWN (-)
    // +Yaw (CCW looking from top around +Z) => CW motors (M1 RR, M4 FL) UP (+), CCW (M2 FR, M3 RL) DOWN (-)
    const MIX_R = [-1, -1, +1, +1];
    const MIX_P = [-1, +1, -1, +1];
    const MIX_Y = [+1, -1, -1, +1];

    class LiftoffQuad {
        constructor() {
            this.blueprintIdx = 0;
            this.cfg = {
                mode: 0, // 0=ACRO, 1=LEVEL, 2=HORIZON, 3=3D, 4=LAUNCH CTRL
                rateModel: 0,
                centerSens: 160,
                maxRate: 640,
                yawCenterSens: 70,
                yawMaxRate: 270,
                expo: 0.45,
                rcRate: 1.00,
                superRate: 0.70,
                yawRc: 0.50,
                yawSuper: 0.55,
                yawExpo: 0.45,
                thrMid: 0.50,
                thrExpo: 0.00,
                pidP: 1.00,
                pidI: 1.00,
                pidD: 1.00,
                pidFF: 0.90,
                propwash: 0.65,
                battSim: 1,
                gndEffect: 1,
                itermRelax: 1,
                twr: 5.8,
                mass: 0.795,
                drag: 1.0,
                tilt: 22,
                hfov: 115,
                angleMax: 55,
                airmode: 1,
                crashMode: 0,
                stickMode: 0,
                gravScale: 1.0,
                rateTau: 0.025,
            };

            this.spotIdx = 0;
            this.pos = [SPOTS[0].x, SPOTS[0].y, SPOTS[0].z];
            this.vel = [0, 0, 0];
            this.q = qAxisAngle(0, 0, 1, -SPOTS[0].yawDeg * Math.PI / 180);
            this.rate = [0, 0, 0]; // [pitch_right, roll_fwd, yaw_up] rad/s

            this.motorCmd = [0, 0, 0, 0];
            this.motorRpm = [0, 0, 0, 0];
            this.pidInt = [0, 0, 0];
            this.prevErr = [0, 0, 0];
            this.prevGyro = [0, 0, 0];
            this.dFilt = [0, 0, 0];
            this.prevThr = 0;
            this.antiGrav = 0;
            this.washPhase = 0;
            this.launchArmedHold = false;

            this.armed = false;
            this.crashed = false;
            this.crashTimer = 0;
            this.needDisarmLow = false;
            this.spawnLocked = true;
            this.lastGroundZ = 0.0;

            this.thrOut = 0;
            this.gForce = 1.0;
            this.flightSec = 0;
            this.amps = 0;
            this.mahDrawn = 0;
            this.vCell = 4.20;
            this.vbat = 25.2;
            this.propwashLvl = 0;

            this.applyBlueprint(0);
        }

        get bp() {
            return LIFTOFF_BLUEPRINTS[this.blueprintIdx] || LIFTOFF_BLUEPRINTS[0];
        }

        applyBlueprint(idx) {
            this.blueprintIdx = clamp(idx | 0, 0, LIFTOFF_BLUEPRINTS.length - 1);
            const bp = this.bp;
            const totalThrustN = 4.0 * bp.maxMotorN;
            const twr = totalThrustN / (bp.mass * 9.81);
            this.cfg.mass = bp.mass;
            this.cfg.twr = +twr.toFixed(2);
            this.cfg.rateModel = bp.rateModel;
            this.cfg.centerSens = bp.centerSens;
            this.cfg.maxRate = bp.maxRate;
            this.cfg.yawCenterSens = Math.round(bp.centerSens * 0.42);
            this.cfg.yawMaxRate = Math.round(bp.maxRate * 0.42);
            this.cfg.expo = bp.expo;
            this.cfg.rcRate = bp.rcRate;
            this.cfg.superRate = bp.superRate;
            this.cfg.yawRc = +(bp.rcRate * 0.50).toFixed(2);
            this.cfg.yawSuper = +(bp.superRate * 0.78).toFixed(2);
            this.cfg.yawExpo = +(Math.max(0.35, bp.expo)).toFixed(2);
            this.cfg.pidP = bp.pidP;
            this.cfg.pidI = bp.pidI;
            this.cfg.pidD = bp.pidD;
            this.cfg.pidFF = bp.pidFF;
            this.cfg.tilt = bp.tilt;
            this.cfg.hfov = bp.hfov;
            this.cfg.angleMax = bp.angleMax;
            this.cfg.airmode = bp.airmode;
            this.rechargeBattery();
        }

        // Keep standard FpvQuad callers happy
        applyPreset(idx) {
            this.applyBlueprint(idx);
        }

        rechargeBattery() {
            this.mahDrawn = 0;
            this.vCell = 4.20;
            this.vbat = +(4.20 * this.bp.cells).toFixed(2);
        }

        teleport(spotIdx, custom) {
            const sp = custom || SPOTS[clamp(spotIdx | 0, 0, SPOTS.length - 1)];
            if (!custom) this.spotIdx = clamp(spotIdx | 0, 0, SPOTS.length - 1);
            this.pos = [sp.x, sp.y, sp.z];
            this.vel = [0, 0, 0];
            this.rate = [0, 0, 0];
            this.q = qAxisAngle(0, 0, 1, -(sp.yawDeg || 0) * Math.PI / 180);
            this.motorCmd = [0, 0, 0, 0];
            this.motorRpm = [0, 0, 0, 0];
            this.pidInt = [0, 0, 0];
            this.prevErr = [0, 0, 0];
            this.prevGyro = [0, 0, 0];
            this.dFilt = [0, 0, 0];
            this.antiGrav = 0;
            this.propwashLvl = 0;
            this.crashed = false;
            this.crashTimer = 0;
            this.thrOut = 0;
            this.gForce = 1.0;
            this.amps = 0;
            this.spawnLocked = true;
            this.launchArmedHold = false;
        }

        reset() {
            this.teleport(this.spotIdx);
            this.flightSec = 0;
            this.rechargeBattery();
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
                this.motorCmd = [0, 0, 0, 0];
                this.motorRpm = [0, 0, 0, 0];
                this.amps = 0;
                if (this.crashTimer > 1.5) this.reset();
                return;
            }

            const tStick = clamp(sticks.t || 0, 0, 1);
            const yStick = clamp(sticks.y || 0, -1, 1);
            const pStick = clamp(sticks.p || 0, -1, 1);
            const rStick = clamp(sticks.r || 0, -1, 1);
            const wantArm = !!sticks.arm;
            const mode = this.cfg.mode | 0; // 0=ACRO, 1=LEVEL, 2=HORIZON, 3=3D, 4=LAUNCH CTRL

            if (!wantArm) {
                this.armed = false;
                this.needDisarmLow = false;
                this.launchArmedHold = false;
            } else if (!this.armed) {
                const centerSafe3D = mode === 3 && Math.abs(tStick - 0.5) < 0.12;
                if (tStick < 0.08 || centerSafe3D) {
                    this.armed = true;
                    this.needDisarmLow = false;
                    this.spawnLocked = false;
                    this.pidInt = [0, 0, 0];
                    this.dFilt = [0, 0, 0];
                    this.prevGyro = [this.rate[0], this.rate[1], this.rate[2]];
                    if (mode === 4) this.launchArmedHold = true;
                } else {
                    this.needDisarmLow = true;
                }
            }

            if (this.spawnLocked && !this.armed) {
                this.vel[0] = 0; this.vel[1] = 0; this.vel[2] = 0;
                this.rate[0] = 0; this.rate[1] = 0; this.rate[2] = 0;
                this.thrOut = 0;
                this.amps = 0.35;
                this.gForce = 1.0;
                this.propwashLvl = 0;
                this.motorCmd = [0, 0, 0, 0];
                this.motorRpm = [0, 0, 0, 0];
                return;
            }

            const subSteps = Math.max(1, Math.min(25, Math.ceil(dt / 0.002)));
            const h = dt / subSteps;

            for (let s = 0; s < subSteps; s++) {
                this._subStep(h, tStick, yStick, pStick, rStick, gnd);
                if (this.crashed) break;
            }
        }

        _subStep(dt, tStick, yStick, pStick, rStick, groundZ) {
            const bp = this.bp;
            const G = 9.81 * (this.cfg.gravScale || 1.0);
            const DEG2RAD = Math.PI / 180.0;
            const mode = this.cfg.mode | 0; // 0=ACRO, 1=LEVEL, 2=HORIZON, 3=3D, 4=LAUNCH CTRL

            if (this.armed) this.flightSec += dt;

            const bodyRight = qRotateVec(this.q, 1, 0, 0);
            const bodyFwd   = qRotateVec(this.q, 0, 1, 0);
            const bodyUp    = qRotateVec(this.q, 0, 0, 1);

            const curPitchRad = Math.asin(clamp(bodyFwd[2], -1, 1));   // nose up > 0
            const curRollRad  = Math.asin(clamp(-bodyRight[2], -1, 1)); // right wing down > 0

            // Launch Control releases as soon as throttle exceeds 15%
            if (mode === 4 && this.launchArmedHold && tStick > 0.15) {
                this.launchArmedHold = false;
            }

            // 1. Setpoint in body angular rates [pitch_right, roll_fwd, yaw_up] (rad/s)
            let spP = 0, spR = 0, spY = 0;
            const rateParams = {
                expo: this.cfg.expo,
                rcRate: this.cfg.rcRate,
                superRate: this.cfg.superRate,
                centerSens: this.cfg.centerSens,
                maxRate: this.cfg.maxRate,
            };
            const yawParams = {
                expo: this.cfg.yawExpo ?? this.cfg.expo,
                rcRate: this.cfg.yawRc ?? this.cfg.rcRate,
                superRate: this.cfg.yawSuper ?? this.cfg.superRate,
                centerSens: this.cfg.yawCenterSens || (this.cfg.centerSens * 0.42),
                maxRate: this.cfg.yawMaxRate || (this.cfg.maxRate * 0.42),
            };

            if (this.armed) {
                const acroP = -computeRateDegPerSec(pStick, this.cfg.rateModel, rateParams) * DEG2RAD;
                const acroR =  computeRateDegPerSec(rStick, this.cfg.rateModel, rateParams) * DEG2RAD;
                const acroY = -computeRateDegPerSec(yStick, this.cfg.rateModel, yawParams) * DEG2RAD;

                const maxAngRad = clamp(this.cfg.angleMax || 55, 15, 80) * DEG2RAD;
                const angleGain = 7.5;
                const angleP = ((-pStick * maxAngRad) - curPitchRad) * angleGain;
                const angleR = (( rStick * maxAngRad) - curRollRad)  * angleGain;

                if (mode === 0 || mode === 3) {
                    spP = acroP; spR = acroR; spY = acroY;
                } else if (mode === 1) {
                    spP = angleP; spR = angleR; spY = acroY;
                } else if (mode === 2) {
                    const edge = Math.max(Math.abs(pStick), Math.abs(rStick));
                    const w = clamp((edge - 0.35) / 0.55, 0, 1);
                    spP = angleP * (1 - w) + acroP * w;
                    spR = angleR * (1 - w) + acroR * w;
                    spY = acroY;
                } else {
                    // LAUNCH CTRL: locks nose forward launch angle while throttle < 15%, then pure ACRO
                    if (this.launchArmedHold) {
                        const launchRad = -clamp(this.cfg.tilt || 22, 5, 55) * DEG2RAD;
                        spP = (launchRad - curPitchRad) * 8.0;
                        spR = (0 - curRollRad) * 8.0;
                        spY = 0;
                    } else {
                        spP = acroP; spR = acroR; spY = acroY;
                    }
                }
            }

            // 2. Betaflight Rate PID Controller + Anti-Gravity + I-Term Relax
            let thrBase = 0;
            let rev3D = false;
            let tShaped = applyThrottleCurve(tStick, this.cfg.thrMid, this.cfg.thrExpo);
            if (this.armed) {
                if (mode === 3) {
                    const signed = (tStick - 0.5) * 2.0; // [-1..1]
                    rev3D = signed < 0;
                    tShaped = clamp(Math.abs(signed), 0.0, 1.0);
                    thrBase = 0.05 + 0.95 * tShaped;
                } else if (this.launchArmedHold) {
                    thrBase = 0.055;
                } else {
                    const idle = this.cfg.airmode ? 0.050 : 0.025;
                    thrBase = idle + (1.0 - idle) * Math.pow(tShaped, 1.12);
                }
            }
            this.thrOut = thrBase;

            const dThrRate = Math.abs(tStick - this.prevThr) / dt;
            this.prevThr = tStick;
            this.antiGrav = clamp(this.antiGrav * Math.exp(-dt * 4.5) + dThrRate * dt * 0.85, 0, 2.5);

            // Dynamic airflow & propwash estimation before mixer so PID fights real propwash!
            const vAxial = dot3(this.vel, bodyUp);
            const speedSq = this.vel[0] * this.vel[0] + this.vel[1] * this.vel[1] + this.vel[2] * this.vel[2];
            const speed = Math.sqrt(speedSq);
            const vHoriz = Math.sqrt(Math.max(0, speedSq - vAxial * vAxial));

            let rawWash = 0;
            if (this.armed && !rev3D && vAxial < -1.5) {
                const descentFactor = clamp((-vAxial - 1.5) / 11.0, 0, 1);
                const horizWashOut = clamp(1.0 - vHoriz / 19.0, 0.12, 1.0);
                const thrKick = clamp(0.35 + 0.65 * Math.min(1.0, dThrRate * 0.35 + thrBase), 0, 1);
                rawWash = descentFactor * horizWashOut * thrKick * clamp(this.cfg.propwash ?? 0.65, 0, 1.5);
            }
            this.propwashLvl += (clamp(rawWash, 0, 1) - this.propwashLvl) * Math.min(1, dt * 12.0);
            this.washPhase += dt * (42.0 + 38.0 * this.propwashLvl);

            // Physical propwash aerodynamic torque perturbation
            const washTorqueScale = this.propwashLvl * (bp.mass * 0.38 + 0.08);
            const tauWashX = washTorqueScale * (Math.sin(this.washPhase) * 0.65 + Math.cos(this.washPhase * 1.73) * 0.35);
            const tauWashY = washTorqueScale * (Math.cos(this.washPhase * 1.31) * 0.65 + Math.sin(this.washPhase * 2.11) * 0.35);
            const tauWashZ = washTorqueScale * 0.30 * Math.sin(this.washPhase * 0.87);

            const sp = [spP, spR, spY];
            const u = [0, 0, 0];
            const pGain = 0.22 * (this.cfg.pidP ?? 1.0);
            const iGain = 0.36 * (this.cfg.pidI ?? 1.0) * (1.0 + this.antiGrav * 0.8);
            const dGain = 0.0085 * (this.cfg.pidD ?? 1.0);
            const ffGain = 0.032 * (this.cfg.pidFF ?? 0.9);
            const dCutoffAlpha = clamp(dt / (dt + 0.006), 0.05, 1.0); // ~26 Hz PT1 D-term filter
            const idleAuthority = (!this.cfg.airmode && tStick < 0.04 && mode !== 3) ? 0.22 : 1.0;

            for (let a = 0; a < 3; a++) {
                if (!this.armed) {
                    this.pidInt[a] = 0;
                    this.dFilt[a] = 0;
                    this.prevErr[a] = 0;
                    this.prevGyro[a] = this.rate[a];
                    continue;
                }
                const err = sp[a] - this.rate[a];
                const dSp = clamp((sp[a] - this.prevErr[a]) / dt, -80, 80); // approx setpoint rate of change
                this.prevErr[a] = sp[a];

                // I-Term Relax during rapid flips/rolls (>150 deg/s)
                let iRelax = 1.0;
                if (this.cfg.itermRelax && a < 2) {
                    iRelax = clamp(1.0 - Math.abs(sp[a]) / (220.0 * DEG2RAD), 0.05, 1.0);
                }
                if (tStick > 0.05 || this.cfg.airmode) {
                    this.pidInt[a] = clamp(this.pidInt[a] + err * iGain * iRelax * dt, -0.35, 0.35);
                } else {
                    this.pidInt[a] *= Math.exp(-dt * 4.0);
                }

                // D-term on gyro measurement (no setpoint kick)
                const rawD = -(this.rate[a] - this.prevGyro[a]) / dt;
                this.prevGyro[a] = this.rate[a];
                this.dFilt[a] += (rawD - this.dFilt[a]) * dCutoffAlpha;

                const yawAtt = (a === 2) ? 0.78 : 1.0;
                u[a] = clamp((err * pGain + this.pidInt[a] + this.dFilt[a] * dGain + dSp * ffGain * 0.015) * yawAtt * idleAuthority, -0.85, 0.85);
            }

            // 3. Airmode 4-Motor Mixer (u[0]=Pitch, u[1]=Roll, u[2]=Yaw)
            const mOut = [0, 0, 0, 0];
            if (this.armed) {
                let minM = 1e9, maxM = -1e9;
                for (let i = 0; i < 4; i++) {
                    mOut[i] = thrBase + MIX_R[i] * u[1] + MIX_P[i] * u[0] + MIX_Y[i] * u[2];
                    if (mOut[i] < minM) minM = mOut[i];
                    if (mOut[i] > maxM) maxM = mOut[i];
                }
                if (this.cfg.airmode) {
                    const lo = 0.045, hi = 1.0;
                    const range = maxM - minM;
                    if (range > hi - lo) {
                        const sc = (hi - lo) / range;
                        const mid = 0.5 * (maxM + minM);
                        for (let i = 0; i < 4; i++) mOut[i] = clamp(0.5 * (lo + hi) + (mOut[i] - mid) * sc, lo, hi);
                    } else if (maxM > hi) {
                        const sh = maxM - hi;
                        for (let i = 0; i < 4; i++) mOut[i] = clamp(mOut[i] - sh, lo, hi);
                    } else if (minM < lo) {
                        const sh = lo - minM;
                        for (let i = 0; i < 4; i++) mOut[i] = clamp(mOut[i] + sh, lo, hi);
                    }
                } else {
                    for (let i = 0; i < 4; i++) mOut[i] = clamp(mOut[i], 0.0, 1.0);
                }
            }

            // 4. Battery Sag & mAh Consumption + Loaded Motor RPM / Thrust Curves
            const vNom = 3.85 * bp.cells;
            const totalCap = Math.max(200, bp.mahCap);
            const soc = this.cfg.battSim ? clamp(1.0 - this.mahDrawn / totalCap, 0.02, 1.0) : 0.85;
            const vOpen = (this.cfg.battSim ? lipoCellOcv(soc) : 4.05) * bp.cells;
            const prevAmps = this.amps;
            const rPack = bp.rInt * (bp.cells / 6.0 + 0.25);
            const vLoaded = this.cfg.battSim ? clamp(vOpen - prevAmps * rPack, 2.85 * bp.cells, 4.22 * bp.cells) : vOpen;
            this.vCell = vLoaded / bp.cells;
            this.vbat = vLoaded;

            const vScale = clamp(vLoaded / vNom, 0.72, 1.12);
            const loadedMaxRpm = bp.kv * vLoaded * 0.78;
            const mass = Math.max(0.025, this.cfg.mass || bp.mass);
            const thrustScale = (this.cfg.twr * mass * 9.81) / Math.max(0.1, 4.0 * bp.maxMotorN);

            // Dynamic airflow inflow loss (velocity along prop axis reduces effective thrust at high speed)
            const propPitchM = bp.propPitchIn * 0.0254;
            const propR = (bp.propDiamIn * 0.0254) * 0.5;
            const altAgl = Math.max(0.0, this.pos[2] - groundZ);
            let gndEffectMult = 1.0;
            if (this.cfg.gndEffect && altAgl < 1.8) {
                const zRatio = propR / Math.max(4.0 * (altAgl + 0.12), propR * 1.45);
                gndEffectMult = clamp(1.0 / Math.max(0.74, 1.0 - zRatio * zRatio), 1.0, 1.32);
            }

            const fMotor = [0, 0, 0, 0];
            let ampSum = this.armed ? 0.45 : 0.20;
            for (let i = 0; i < 4; i++) {
                const tau = mOut[i] >= this.motorCmd[i] ? bp.tauUp : bp.tauDown;
                const aM = 1.0 - Math.exp(-dt / Math.max(0.005, tau));
                this.motorCmd[i] += (mOut[i] - this.motorCmd[i]) * aM;
                const rpm = this.motorCmd[i] * loadedMaxRpm;
                this.motorRpm[i] = rpm;

                // Propwash flutter slightly perturbs per-motor efficiency
                const washFlutter = 1.0 - this.propwashLvl * (0.04 + 0.05 * Math.sin(this.washPhase * (1.2 + i * 0.37)));
                const vExit = Math.max(8.0, propPitchM * (rpm / 60.0));
                const vInflow = rev3D ? -vAxial : vAxial;
                const inflowMult = clamp(1.0 - 0.52 * (vInflow / vExit), 0.38, 1.24);

                // Nonlinear static thrust ~ rpm^2 (shaped via motorCmd^1.55 to match Liftoff bench curve)
                const staticFrac = Math.pow(clamp(this.motorCmd[i], 0, 1), 1.55) * (vScale * vScale);
                fMotor[i] = staticFrac * bp.maxMotorN * thrustScale * inflowMult * gndEffectMult * washFlutter;
                if (rev3D) fMotor[i] = -fMotor[i];

                // Motor current draw scales steeply near top end (~I_peak per motor)
                const peakMotorA = (bp.maxMotorN * 3.1) / Math.max(1, bp.cells * 0.35);
                ampSum += Math.pow(clamp(this.motorCmd[i], 0, 1), 1.85) * peakMotorA * (1.0 + 0.15 * vScale);
            }
            this.amps = ampSum;
            if (this.armed && this.cfg.battSim) {
                this.mahDrawn += ampSum * (dt / 3.6);
            }

            // 5. Compute rigid-body torques & inertia integration
            const arm = bp.armLen * 0.7071;
            const totalF = fMotor[0] + fMotor[1] + fMotor[2] + fMotor[3];
            // Torque around body X (Pitch), Y (Roll), Z (Yaw)
            let tauP = 0, tauR = 0, tauY = 0;
            const yawCoeff = 0.055 * bp.armLen;
            for (let i = 0; i < 4; i++) {
                tauP += MIX_P[i] * arm * fMotor[i];
                tauR += MIX_R[i] * arm * fMotor[i];
                tauY += MIX_Y[i] * yawCoeff * Math.abs(fMotor[i]) * 2.4;
            }
            tauP += tauWashX;
            tauR += tauWashY;
            tauY += tauWashZ;

            // Rotational aero damping + Inertia tensor (diagonal)
            const Ix = mass * bp.armLen * bp.armLen * 0.62;
            const Iy = Ix;
            const Iz = mass * bp.armLen * bp.armLen * 1.12;
            const rotDamp = 0.008 * mass;

            const wx = this.rate[0], wy = this.rate[1], wz = this.rate[2];
            // Euler gyroscopic coupling: I * wdot = tau - w x (I * w) - damp * w
            const axRot = (tauP - (Iz - Iy) * wy * wz - rotDamp * wx) / Ix;
            const ayRot = (tauR - (Ix - Iz) * wz * wx - rotDamp * wy) / Iy;
            const azRot = (tauY - (Iy - Ix) * wx * wy - rotDamp * wz) / Iz;

            this.rate[0] = clamp(wx + axRot * dt, -38, 38);
            this.rate[1] = clamp(wy + ayRot * dt, -38, 38);
            this.rate[2] = clamp(wz + azRot * dt, -38, 38);

            const wLen = Math.hypot(this.rate[0], this.rate[1], this.rate[2]);
            if (wLen > 1e-6) {
                const dq = qAxisAngle(this.rate[0] / wLen, this.rate[1] / wLen, this.rate[2] / wLen, wLen * dt);
                this.q = qNorm(qMul(this.q, dq));
            }

            // 6. Linear forces: motor thrust + gravity + anisotropic Liftoff airframe/prop drag
            let fx = bodyUp[0] * totalF;
            let fy = bodyUp[1] * totalF;
            let fz = bodyUp[2] * totalF - mass * G;

            const vb = qRotateVecInv(this.q, this.vel[0], this.vel[1], this.vel[2]);
            const dMult = clamp(this.cfg.drag || 1.0, 0.2, 3.0);
            const dx = -0.0115 * dMult * (bp.cd[0] / 0.10) * Math.abs(vb[0]) * vb[0] - 0.042 * dMult * mass * vb[0];
            const dy = -0.0115 * dMult * (bp.cd[1] / 0.10) * Math.abs(vb[1]) * vb[1] - 0.042 * dMult * mass * vb[1];
            const dz = -0.0290 * dMult * (bp.cd[2] / 0.22) * Math.abs(vb[2]) * vb[2] - 0.065 * dMult * mass * vb[2];
            const fDrag = qRotateVec(this.q, dx, dy, dz);
            fx += fDrag[0]; fy += fDrag[1]; fz += fDrag[2];

            const ax = fx / mass, ay = fy / mass, az = fz / mass;
            this.vel[0] += ax * dt;
            this.vel[1] += ay * dt;
            this.vel[2] += az * dt;

            this.gForce = Math.hypot(ax, ay, az + G) / 9.81;

            this.pos[0] += this.vel[0] * dt;
            this.pos[1] += this.vel[1] * dt;
            this.pos[2] += this.vel[2] * dt;

            // 7. Ground collision (+0.35m clearance)
            const floorZ = groundZ + 0.35;
            if (this.pos[2] < floorZ) {
                const impact = -this.vel[2];
                const crashMode = this.cfg.crashMode | 0;
                if (crashMode === 2 && (impact > 9.0 || (bodyUp[2] < 0.3 && speed > 4.0))) {
                    this.pos[2] = floorZ;
                    this.vel = [0, 0, 0];
                    this.crashed = true;
                    this.crashTimer = 0;
                    return;
                }
                this.pos[2] = floorZ;
                if (crashMode === 0 && impact > 2.5) {
                    this.vel[2] = impact * 0.40;
                } else if (this.vel[2] < 0) {
                    this.vel[2] = 0;
                }
                const fr = Math.exp(-7.0 * dt);
                this.vel[0] *= fr;
                this.vel[1] *= fr;
                if (thrBase < 0.07) {
                    this.rate[0] *= fr;
                    this.rate[1] *= fr;
                    this.rate[2] *= fr;
                }
            }
        }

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

        // 1. Verify all 5 rate models are monotonic, symmetric, and bounded
        const rp = { expo: 0.45, rcRate: 1.0, superRate: 0.70, centerSens: 180, maxRate: 720 };
        for (let m = 0; m < RATE_MODELS.length; m++) {
            const z = computeRateDegPerSec(0, m, rp);
            const half = computeRateDegPerSec(0.5, m, rp);
            const pos = computeRateDegPerSec(1.0, m, rp);
            const neg = computeRateDegPerSec(-1.0, m, rp);
            assert(Math.abs(z) < 1e-5, `model ${RATE_MODELS[m]} zero center`);
            assert(half > 0 && pos > half, `model ${RATE_MODELS[m]} monotonic`);
            assert(Math.abs(pos + neg) < 1e-3, `model ${RATE_MODELS[m]} symmetric`);
        }

        // 2. Throttle curve shaping
        assert(Math.abs(applyThrottleCurve(0, 0.5, 0.4)) < 1e-6, 'thr curve min=0');
        assert(Math.abs(applyThrottleCurve(0.5, 0.5, 0.4) - 0.5) < 1e-6, 'thr curve mid preserved');
        assert(Math.abs(applyThrottleCurve(1, 0.5, 0.4) - 1.0) < 1e-6, 'thr curve max=1');

        // 3. Spawn Hover-Lock holds stationary, then 65% climb + 360 roll flip stays clean
        const q = new LiftoffQuad();
        q.applyBlueprint(1); // 5" Freestyle
        const startZ = q.pos[2];
        for (let i = 0; i < 20; i++) q.step(0.016, { t: 0, y: 0, p: 0, r: 0, arm: false }, 0);
        assert(Math.abs(q.pos[2] - startZ) < 1e-6, 'Spawn Hover-Lock holds Z before arm');

        q.step(0.01, { t: 0, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(q.armed === true && q.spawnLocked === false, 'arms cleanly & unlocks');

        for (let i = 0; i < 45; i++) q.step(0.016, { t: 0.68, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(q.pos[2] > startZ + 3.0, 'gained altitude under 4-motor PID punchout');
        assert(q.amps > 15 && q.mahDrawn > 0.1 && q.vbat < 25.2, 'battery sag & mAh drain active');

        for (let i = 0; i < 45; i++) q.step(0.016, { t: 0.45, y: 0, p: 0, r: 1.0, arm: true }, 0);
        const b = q.getCameraBasis(16 / 9);
        assert(Number.isFinite(b.pos[2]) && Math.abs(dot3(b.right, b.forward)) < 1e-4, 'PID 360 flip orthonormal');

        // 4. Propwash turbulence detects vertical dive into wake
        q.reset();
        q.step(0.01, { t: 0, y: 0, p: 0, r: 0, arm: true }, 0);
        q.vel = [0, 0, -9.5];
        q.step(0.016, { t: 0.70, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(q.propwashLvl > 0.05, 'propwash activates during vertical descent + throttle');

        // 5. Ground effect increases near-ground motor force vs free air at fixed command
        const qAir = new LiftoffQuad();
        qAir.applyBlueprint(1);
        qAir.cfg.gndEffect = 1;
        qAir.pos[2] = 50.0;
        qAir.step(0.01, { t: 0, y: 0, p: 0, r: 0, arm: true }, 0);
        for (let i = 0; i < 10; i++) qAir.step(0.008, { t: 0.35, y: 0, p: 0, r: 0, arm: true }, 0);

        const qGnd = new LiftoffQuad();
        qGnd.applyBlueprint(1);
        qGnd.cfg.gndEffect = 1;
        qGnd.pos[2] = 0.45;
        qGnd.step(0.01, { t: 0, y: 0, p: 0, r: 0, arm: true }, 0);
        for (let i = 0; i < 10; i++) qGnd.step(0.008, { t: 0.35, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(qGnd.vel[2] > qAir.vel[2], 'ground effect lifts harder near ground');

        // 6. 3D inverted thrust (low stick < 0.5 reverses motors downward)
        q.reset();
        q.cfg.mode = 3;
        q.pos[2] = 100;
        q.step(0.01, { t: 0.5, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(q.armed === true, '3D mode arms at mid-stick');
        for (let i = 0; i < 15; i++) q.step(0.016, { t: 0.1, y: 0, p: 0, r: 0, arm: true }, 0);
        assert(q.vel[2] < -3.0, '3D negative throttle pushes downward');

        // 7. Halved Yaw defaults and Yaw sensitivity responsiveness
        const qDef = new LiftoffQuad();
        assert(qDef.cfg.yawCenterSens < 80 && qDef.cfg.yawMaxRate < 300, 'default yaw sensitivity is halved');

        const qHigh = new LiftoffQuad();
        qHigh.cfg.yawCenterSens = 140;
        qHigh.cfg.yawMaxRate = 540;
        qHigh.cfg.yawExpo = 0.18;
        qHigh.step(0.01, { t: 0, y: 0, p: 0, r: 0, arm: true }, 0);
        for (let i = 0; i < 40; i++) qHigh.step(0.016, { t: 0.42, y: 0.5, p: 0, r: 0, arm: true }, 0);

        const qLow = new LiftoffQuad();
        qLow.cfg.yawCenterSens = 70;
        qLow.cfg.yawMaxRate = 270;
        qLow.cfg.yawExpo = 0.45;
        qLow.step(0.01, { t: 0, y: 0, p: 0, r: 0, arm: true }, 0);
        for (let i = 0; i < 40; i++) qLow.step(0.016, { t: 0.42, y: 0.5, p: 0, r: 0, arm: true }, 0);

        const yHigh = Math.abs(qHigh.rate[2]);
        const yLow = Math.abs(qLow.rate[2]);
        assert(yLow > yHigh * 0.30 && yLow < yHigh * 0.60, `yaw sensitivity tracks tuning (${yLow.toFixed(2)} vs ${yHigh.toFixed(2)})`);

        console.log('LIFTOFF_PHYSICS_SELFTEST_OK');
        return 0;
    }

    if (typeof process !== 'undefined' && typeof require !== 'undefined' && require.main === module && process.argv && process.argv.includes('--selftest')) {
        process.exit(runSelfTest());
    }

    return {
        RATE_MODELS,
        LIFTOFF_MODES,
        LIFTOFF_BLUEPRINTS,
        computeRateDegPerSec,
        applyThrottleCurve,
        LiftoffQuad,
        runSelfTest,
    };
}));
