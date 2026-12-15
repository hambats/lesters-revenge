// Scripted 5-Wave Los Santos Military Invasion Director + Near-Miss Ballistics.
// Works in browser, Web Worker (importScripts / globalThis.FpvInvasion), and Node.js (CommonJS + --selftest).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FpvInvasion = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const UNIT_DEFS = {
        mesa3:    { name: 'mesa3',    isTank: false, isAir: false, isPolice: false },
        crusader: { name: 'crusader', isTank: false, isAir: false, isPolice: false },
        barracks: { name: 'barracks', isTank: false, isAir: false, isPolice: false },
        rhino:    { name: 'rhino',    isTank: true,  isAir: false, isPolice: false },
        buzzard:  { name: 'buzzard',  isTank: false, isAir: true,  isPolice: false },
        cargobob: { name: 'cargobob', isTank: false, isAir: true,  isPolice: false },
        lazer:    { name: 'lazer',    isTank: false, isAir: true,  isPolice: false },
        riot:     { name: 'riot',     isTank: false, isAir: false, isPolice: true  },
        police3:  { name: 'police3',  isTank: false, isAir: false, isPolice: true  },
        fbi2:     { name: 'fbi2',     isTank: false, isAir: false, isPolice: true  },
        police:   { name: 'police',   isTank: false, isAir: false, isPolice: true  },
    };

    const OFFLINE_FALLBACK = [
        UNIT_DEFS.riot,
        UNIT_DEFS.police3,
        UNIT_DEFS.fbi2,
        UNIT_DEFS.police,
    ];

    const WAVES = [
        {
            wave: 1,
            name: 'RECON LOCKDOWN',
            subtitle: 'SCOUT PERIMETER // HARASSING FIRE',
            minTimeSec: 0,
            minStrikes: 0,
            maxVehicles: 3,
            cadenceMult: 1.25,
            ewEnabled: false,
            smokeEnabled: false,
            flareEnabled: false,
            flakEnabled: false,
            flakIntervalMult: 1.25,
            unitNames: ['mesa3', 'crusader', 'riot', 'police3'],
        },
        {
            wave: 2,
            name: 'ARMORED CONVOY',
            subtitle: 'HEAVY ARMOR // SMOKE & EW JAMMERS',
            minTimeSec: 35,
            minStrikes: 1,
            maxVehicles: 4,
            cadenceMult: 1.05,
            ewEnabled: true,
            smokeEnabled: true,
            flareEnabled: false,
            flakEnabled: false,
            flakIntervalMult: 1.15,
            unitNames: ['rhino', 'barracks', 'fbi2', 'riot'],
        },
        {
            wave: 3,
            name: 'AIR ASSAULT',
            subtitle: 'CHOPPERS & AA FLAK CORRIDORS',
            minTimeSec: 80,
            minStrikes: 3,
            maxVehicles: 5,
            cadenceMult: 0.90,
            ewEnabled: true,
            smokeEnabled: true,
            flareEnabled: true,
            flakEnabled: true,
            flakIntervalMult: 1.0,
            unitNames: ['buzzard', 'cargobob', 'rhino', 'barracks'],
        },
        {
            wave: 4,
            name: 'SHOCK & AWE',
            subtitle: 'COMBINED ARMS // ROLLING ARTILLERY',
            minTimeSec: 135,
            minStrikes: 5,
            maxVehicles: 6,
            cadenceMult: 0.72,
            ewEnabled: true,
            smokeEnabled: true,
            flareEnabled: true,
            flakEnabled: true,
            flakIntervalMult: 0.75,
            unitNames: ['rhino', 'buzzard', 'lazer', 'barracks', 'riot'],
        },
        {
            wave: 5,
            name: 'TOTAL OCCUPATION',
            subtitle: 'CONTINUOUS SIEGE REINFORCEMENTS',
            minTimeSec: 200,
            minStrikes: 8,
            maxVehicles: 6,
            cadenceMult: 0.58,
            ewEnabled: true,
            smokeEnabled: true,
            flareEnabled: true,
            flakEnabled: true,
            flakIntervalMult: 0.62,
            unitNames: ['rhino', 'buzzard', 'lazer', 'barracks', 'cargobob', 'riot'],
        },
    ];

    function clamp(v, lo, hi) {
        return v < lo ? lo : v > hi ? hi : v;
    }

    function normalizeHitPct(hitPct) {
        if (typeof hitPct !== 'number' || !Number.isFinite(hitPct)) return 10.0;
        return clamp(hitPct, 0.0, 100.0);
    }

    /**
     * Computes a world-space aim target for CTaskGun peds so gunfire visibly streaks
     * past the FPV camera in a cinematic near-miss cone (±4..11 m at low hitPct,
     * tightening slightly as hitPct rises) instead of laser-sniping the lens.
     */
    function computePedAimPoint(dronePos, droneVel, hitPct = 10.0, rng = Math.random) {
        const px = dronePos[0] || 0;
        const py = dronePos[1] || 0;
        const pz = dronePos[2] || 0;
        const vx = droneVel ? (droneVel[0] || 0) : 0;
        const vy = droneVel ? (droneVel[1] || 0) : 0;
        const vz = droneVel ? (droneVel[2] || 0) : 0;

        const pct = normalizeHitPct(hitPct);
        const t = pct / 100.0;

        // Near-miss offset radius: 4..11 m at 0%, ~3.75..10.35 m at 10%, tightening to 1.5..4.5 m at 100%.
        const minR = 4.0 - 2.5 * t;
        const maxR = 11.0 - 6.5 * t;
        const r = minR + rng() * (maxR - minR);

        // Uniform 3D unit vector with slight vertical softening, renormalized so offset stays in [minR, maxR].
        const theta = rng() * Math.PI * 2.0;
        const u = rng() * 2.0 - 1.0;
        const s = Math.sqrt(Math.max(0.0, 1.0 - u * u));
        let dx = s * Math.cos(theta);
        let dy = s * Math.sin(theta);
        let dz = u * 0.75;
        const dInv = 1.0 / (Math.hypot(dx, dy, dz) || 1.0);
        const ox = dx * dInv * r;
        const oy = dy * dInv * r;
        const oz = dz * dInv * r;

        // Subtle forward velocity lead so tracers cross visibly in front of a diving quad.
        const leadSec = 0.05 * (1.0 - 0.5 * t);
        return [
            px + vx * leadSec + ox,
            py + vy * leadSec + oy,
            pz + vz * leadSec + oz,
        ];
    }

    /**
     * Evaluates an incoming gunfire burst against configurable hitPct (0..100, default 10),
     * drone speed, angular jink rate, and distance.
     * hitPct === 0 guarantees 0% hits (100% dramatic near-misses).
     * Default hitPct = 10 yields ~10% base hit rate further reduced by dives/jinks, dealing 5..9 HP.
     */
    function rollGunfireHit(hitPct = 10.0, speedMps = 0, angRateRad = 0, distM = 50, threatType = 2, rng = Math.random) {
        const pct = normalizeHitPct(hitPct);
        if (pct <= 0.0) {
            return { isHit: false, isNearMiss: true, dmg: 0 };
        }

        const baseProb = pct / 100.0;
        const spd = Math.max(0, Number.isFinite(speedMps) ? speedMps : 0);
        const ang = Math.max(0, Number.isFinite(angRateRad) ? angRateRad : 0);
        const dist = Math.max(1, Number.isFinite(distM) ? distM : 50);

        const speedDodge = clamp((spd - 18.0) / 140.0, 0.0, 0.45);
        const jinkDodge = clamp(ang * 0.035, 0.0, 0.20);
        const evasion = clamp(1.0 - speedDodge - jinkDodge, 0.35, 1.0);
        const distFactor = clamp(1.05 - Math.max(0.0, dist - 25.0) / 220.0, 0.55, 1.05);

        const prob = clamp(baseProb * evasion * distFactor, 0.0, 0.98);
        if (rng() < prob) {
            const heavyBonus = threatType >= 3 ? 1.0 : 0.0;
            const dmg = 5.0 + rng() * 3.0 + heavyBonus; // strictly 5..9 HP
            return { isHit: true, isNearMiss: false, dmg };
        }
        return { isHit: false, isNearMiss: true, dmg: 0 };
    }

    /**
     * Computes an AA airburst flak burst ahead/beside the flight path.
     * Rolls against hitPct / 100:
     * - Near-miss (90% at default 10%): 15..28 m ahead/beside, dmg = 0, slight rattle.
     * - Close-proximity hit (10% at default 10%): 7..12 m away, 12..22 HP splash damage.
     */
    function computeFlakBurst(dronePos, droneVel, hitPct = 10.0, rng = Math.random) {
        const px = dronePos[0] || 0;
        const py = dronePos[1] || 0;
        const pz = dronePos[2] || 0;
        const vx = droneVel ? (droneVel[0] || 0) : 0;
        const vy = droneVel ? (droneVel[1] || 0) : 0;
        const vz = droneVel ? (droneVel[2] || 0) : 0;

        const pct = normalizeHitPct(hitPct);
        const vLen = Math.hypot(vx, vy, vz);
        let fx, fy, fz;
        if (vLen > 1.0) {
            fx = vx / vLen; fy = vy / vLen; fz = vz / vLen;
        } else {
            const yaw = rng() * Math.PI * 2.0;
            fx = Math.sin(yaw); fy = Math.cos(yaw); fz = 0.0;
        }

        // Construct orthonormal basis around forward vector (fx, fy, fz)
        let rx, ry, rz;
        if (Math.abs(fz) < 0.92) {
            rx = fy; ry = -fx; rz = 0.0;
        } else {
            rx = 1.0; ry = 0.0; rz = 0.0;
        }
        const rLen = Math.hypot(rx, ry, rz) || 1.0;
        rx /= rLen; ry /= rLen; rz /= rLen;
        const ux = fy * rz - fz * ry;
        const uy = fz * rx - fx * rz;
        const uz = fx * ry - fy * rx;

        const isHit = pct > 0.0 && rng() < (pct / 100.0);
        const distM = isHit ? (7.0 + rng() * 5.0) : (15.0 + rng() * 13.0);

        // Bias burst into a forward cone (18..68 deg off flight vector) so it's visibly ahead/beside
        const coneDeg = isHit ? (12.0 + rng() * 53.0) : (20.0 + rng() * 50.0);
        const coneRad = coneDeg * Math.PI / 180.0;
        const roll = rng() * Math.PI * 2.0;
        const cFwd = Math.cos(coneRad);
        const sLat = Math.sin(coneRad);
        const cRoll = Math.cos(roll);
        const sRoll = Math.sin(roll);

        const dx = fx * cFwd + (rx * cRoll + ux * sRoll) * sLat;
        const dy = fy * cFwd + (ry * cRoll + uy * sRoll) * sLat;
        const dz = fz * cFwd + (rz * cRoll + uz * sRoll) * sLat;

        const pos = [px + dx * distM, py + dy * distM, pz + dz * distM];
        if (isHit) {
            const dmg = 12.0 + rng() * 10.0; // 12..22 HP
            const rattle = 4.5 + rng() * 2.5;
            return { pos, distM, isHit: true, isNearMiss: false, dmg, rattle };
        }
        const rattle = 1.4 + rng() * 1.6;
        return { pos, distM, isHit: false, isNearMiss: true, dmg: 0, rattle };
    }

    class InvasionDirector {
        constructor(opts = {}) {
            this.rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
            this.wave = 1;
            this.manualWaveFloor = 1;
            this.combatSec = 0;
            this.strikeCount = 0;
            this.rotationIdx = 0;
        }

        reset() {
            this.wave = 1;
            this.manualWaveFloor = 1;
            this.combatSec = 0;
            this.strikeCount = 0;
            this.rotationIdx = 0;
        }

        getWaveSpec(waveNum = this.wave) {
            const idx = clamp((waveNum | 0) - 1, 0, WAVES.length - 1);
            return WAVES[idx];
        }

        getWaveInfo() {
            const spec = this.getWaveSpec(this.wave);
            return {
                ...spec,
                units: spec.unitNames.map((n) => ({ ...(UNIT_DEFS[n] || UNIT_DEFS.riot) })),
            };
        }

        /**
         * Updates elapsed combat time and strike count; returns { escalated, wave, name }
         * if a scripted wave transition occurred.
         */
        update(dtSec, totalCombatSec = null, strikeCount = this.strikeCount) {
            if (typeof totalCombatSec === 'number' && Number.isFinite(totalCombatSec)) {
                this.combatSec = Math.max(this.combatSec, totalCombatSec);
            } else if (Number.isFinite(dtSec) && dtSec > 0) {
                this.combatSec += dtSec;
            }
            if (Number.isFinite(strikeCount)) {
                this.strikeCount = Math.max(0, strikeCount | 0);
            }

            let targetWave = this.manualWaveFloor;
            for (let i = 0; i < WAVES.length; i++) {
                const w = WAVES[i];
                if (this.combatSec >= w.minTimeSec || this.strikeCount >= w.minStrikes) {
                    if (w.wave > targetWave) targetWave = w.wave;
                }
            }
            targetWave = clamp(targetWave, 1, WAVES.length);

            if (targetWave > this.wave) {
                this.wave = targetWave;
                const spec = this.getWaveSpec(this.wave);
                return { escalated: true, wave: this.wave, name: spec.name, subtitle: spec.subtitle };
            }
            const spec = this.getWaveSpec(this.wave);
            return { escalated: false, wave: this.wave, name: spec.name, subtitle: spec.subtitle };
        }

        /**
         * Manually escalates to the next invasion wave (capped at Wave 5).
         */
        advanceWave() {
            const prev = this.wave;
            if (this.wave < WAVES.length) {
                this.wave++;
                this.manualWaveFloor = Math.max(this.manualWaveFloor, this.wave);
            }
            const spec = this.getWaveSpec(this.wave);
            return {
                escalated: this.wave > prev,
                wave: this.wave,
                name: spec.name,
                subtitle: spec.subtitle,
                atMax: prev >= WAVES.length,
            };
        }

        /**
         * Builds a squad burst or next reinforcement unit from the current wave's scripted roster,
         * automatically falling back to OFFLINE_FALLBACK when wave models fail/time out.
         */
        pickWaveUnits(failedModels = null, count = 1, prioritizeHeavy = false) {
            const spec = this.getWaveSpec(this.wave);
            const failed = failedModels || new Set();
            let pool = spec.unitNames
                .map((n) => UNIT_DEFS[n])
                .filter((u) => u && !failed.has(u.name));

            if (pool.length === 0) {
                pool = OFFLINE_FALLBACK.filter((u) => !failed.has(u.name));
            }
            if (pool.length === 0) {
                pool = OFFLINE_FALLBACK;
            }

            if (prioritizeHeavy) {
                const heavy = pool.filter((u) => u.isTank || u.isAir || u.name === 'barracks' || u.name === 'riot');
                if (heavy.length > 0) pool = heavy;
            }

            const out = [];
            for (let i = 0; i < count; i++) {
                const unit = pool[this.rotationIdx % pool.length];
                this.rotationIdx = (this.rotationIdx + 1) % 1000000;
                out.push({ ...unit });
            }
            return out;
        }

        computePedAimPoint(dronePos, droneVel, hitPct = 10.0) {
            return computePedAimPoint(dronePos, droneVel, hitPct, this.rng);
        }

        rollGunfireHit(hitPct = 10.0, speedMps = 0, angRateRad = 0, distM = 50, threatType = 2) {
            return rollGunfireHit(hitPct, speedMps, angRateRad, distM, threatType, this.rng);
        }

        computeFlakBurst(dronePos, droneVel, hitPct = 10.0) {
            return computeFlakBurst(dronePos, droneVel, hitPct, this.rng);
        }
    }

    function runSelfTest() {
        const assert = (c, msg) => { if (!c) throw new Error('FAIL: ' + msg); };

        // 1. Verify all 5 wave definitions
        assert(WAVES.length === 5, 'expected 5 waves');
        const expectedNames = ['RECON LOCKDOWN', 'ARMORED CONVOY', 'AIR ASSAULT', 'SHOCK & AWE', 'TOTAL OCCUPATION'];
        for (let i = 0; i < 5; i++) {
            assert(WAVES[i].wave === i + 1, 'wave numbering ' + (i + 1));
            assert(WAVES[i].name === expectedNames[i], 'wave name ' + expectedNames[i]);
            assert(WAVES[i].unitNames.length >= 4, 'wave units present');
        }

        // 2. Verify automatic time/strike escalation & manual advanceWave()
        const dir = new InvasionDirector();
        assert(dir.wave === 1, 'starts at wave 1');
        let res = dir.update(0, 40, 0);
        assert(res.escalated && dir.wave === 2, 'escalates to wave 2 by time');
        res = dir.update(0, 40, 3);
        assert(res.escalated && dir.wave === 3, 'escalates to wave 3 by strikes');
        res = dir.advanceWave();
        assert(res.escalated && dir.wave === 4, 'manual escalate to wave 4');
        res = dir.advanceWave();
        assert(res.escalated && dir.wave === 5, 'manual escalate to wave 5');
        res = dir.advanceWave();
        assert(!res.escalated && res.atMax && dir.wave === 5, 'caps at wave 5');

        // 3. hitPct = 0 produces 0 hits over 500 gunfire trials and 0 hits on flak
        let hits0 = 0;
        for (let i = 0; i < 500; i++) {
            const g = rollGunfireHit(0, 20, 0.5, 45, 3);
            assert(g.isNearMiss && g.dmg === 0, 'hitPct=0 gunfire must be near-miss with 0 dmg');
            if (g.isHit) hits0++;
        }
        assert(hits0 === 0, 'hitPct=0 yielded ' + hits0 + ' hits');

        // 4. hitPct = 10 produces ~5..15% hits (not pinpoint) and 5..9 HP dmg
        let hits10 = 0;
        for (let i = 0; i < 500; i++) {
            const g = rollGunfireHit(10, 20, 0.4, 40, 3);
            if (g.isHit) {
                hits10++;
                assert(g.dmg >= 5 && g.dmg <= 9, 'hitPct=10 dmg out of 5..9: ' + g.dmg);
            } else {
                assert(g.isNearMiss && g.dmg === 0, 'miss must be near-miss');
            }
        }
        const rate10 = hits10 / 500;
        assert(rate10 >= 0.04 && rate10 <= 0.16, 'hitPct=10 rate out of bounds: ' + rate10);

        // 5. hitPct = 100 produces high hit rate
        let hits100 = 0;
        for (let i = 0; i < 500; i++) {
            const g = rollGunfireHit(100, 15, 0.2, 35, 3);
            if (g.isHit) hits100++;
        }
        const rate100 = hits100 / 500;
        assert(rate100 >= 0.80, 'hitPct=100 rate too low: ' + rate100);

        // 6. Near-miss ped aim offsets stay within expected bounds (4..11 m at hitPct=0)
        const dPos = [100, 200, 50];
        const dVel0 = [0, 0, 0];
        for (let i = 0; i < 200; i++) {
            const aim0 = computePedAimPoint(dPos, dVel0, 0);
            const off0 = Math.hypot(aim0[0] - dPos[0], aim0[1] - dPos[1], aim0[2] - dPos[2]);
            assert(off0 >= 3.99 && off0 <= 11.01, 'ped aim offset at hitPct=0 out of bounds: ' + off0);
            const aim100 = computePedAimPoint(dPos, dVel0, 100);
            const off100 = Math.hypot(aim100[0] - dPos[0], aim100[1] - dPos[1], aim100[2] - dPos[2]);
            assert(off100 >= 1.0 && off100 <= 5.0, 'ped aim offset at hitPct=100 out of bounds: ' + off100);
        }

        // 7. Flak burst bounds (0% always 15..28m dmg=0; 100% always 7..12m dmg=12..22)
        for (let i = 0; i < 100; i++) {
            const f0 = computeFlakBurst(dPos, [20, 5, -3], 0);
            const dist0 = Math.hypot(f0.pos[0] - dPos[0], f0.pos[1] - dPos[1], f0.pos[2] - dPos[2]);
            assert(!f0.isHit && f0.isNearMiss && f0.dmg === 0, 'flak hitPct=0 must be near-miss');
            assert(dist0 >= 14.99 && dist0 <= 28.01, 'near-miss flak dist out of 15..28: ' + dist0);

            const f100 = computeFlakBurst(dPos, [20, 5, -3], 100);
            const dist100 = Math.hypot(f100.pos[0] - dPos[0], f100.pos[1] - dPos[1], f100.pos[2] - dPos[2]);
            assert(f100.isHit && f100.dmg >= 12 && f100.dmg <= 22, 'flak hitPct=100 must hit 12..22');
            assert(dist100 >= 6.99 && dist100 <= 12.01, 'hit flak dist out of 7..12: ' + dist100);
        }

        console.log('INVASION_SELFTEST_OK');
        return 0;
    }

    if (typeof process !== 'undefined' && typeof require !== 'undefined' && require.main === module && process.argv && process.argv.includes('--selftest')) {
        process.exit(runSelfTest());
    }

    return {
        UNIT_DEFS,
        OFFLINE_FALLBACK,
        WAVES,
        InvasionDirector,
        computePedAimPoint,
        rollGunfireHit,
        computeFlakBurst,
        runSelfTest,
    };
}));
