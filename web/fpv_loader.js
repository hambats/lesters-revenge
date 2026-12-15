// GTA5 FPV Sim Worker Loader -- derived cleanly from playgta5 loader.js.
// Wraps env.wasm_module_int_js to intercept 'FPV0' (0x46505630) at CViewport::PropagateCameraFrame entry,
// runs Betaflight quad physics at full render cadence, drives RAGE camFrame & CFocusEntityMgr streaming focus,
// and dispatches fpv_set_time / fpv_set_weather / fpv_hide_hud commands from the 5-way goggle menu.
'use strict';

importScripts('/fpv/fpv_physics.js', '/fpv/liftoff_physics.js', '/fpv/fpv_invasion.js');

let started = false;
self.onmessage = (ev) => {
    if (started) return;
    started = true;
    const m = ev.data;
    const B = m.base || '';
    const { FPV_MAGIC, SAB, WEATHERS, SPOTS, FpvQuad } = self.FpvPhysics;
    const { LiftoffQuad } = self.LiftoffPhysics;
    const { InvasionDirector, OFFLINE_FALLBACK } = self.FpvInvasion;
    const isLiftoff = m.engine === 'liftoff';
    const isBomb = !!m.bomb;

    const sabI32 = m.fpvSab ? new Int32Array(m.fpvSab) : null;
    const sabF32 = m.fpvSab ? new Float32Array(m.fpvSab) : null;

    if (m.cores) Object.defineProperty(navigator, 'hardwareConcurrency', { value: m.cores });

    const gq = new URLSearchParams();
    if (m.slots) gq.set('slots', m.slots);
    if (m.syncPipelines) gq.set('syncpipelines', '1');
    if (m.remoteLog) gq.set('log', '1');
    if (m.lowMemory) gq.set('low', '1');
    if (m.noPack) gq.set('nopack', '1');
    if (m.shotRt) gq.set('shotrt', '1');
    if (m.gpuLimits) gq.set('limits', m.gpuLimits);

    const gpu = new Worker(B + '/wgpu_worker.js' + (gq.toString() ? '?' + gq : ''));
    const io = new Worker(B + '/io_worker.js');
    io.postMessage({
        init: true,
        base: self.location.origin + '/data/',
        noStore: !!m.noStore,
        record: !!m.record,
        trace: !!m.trace,
        log: !!m.remoteLog,
        noHints: !!m.noHints,
        bootset: m.lowMemory ? 'bootset_low.json' : 'bootset.json'
    });

    let loaded = 0;
    io.onmessage = (e) => { if (e.data.loaded && ++loaded === 2) start(); };
    gpu.onmessage = (e) => { if (e.data.loaded && ++loaded === 2) start(); };

    const bc0 = new BroadcastChannel('game-progress');
    const fetchWasm = async () => {
        for (let attempt = 0; ; attempt++) {
            let res = null, err = null;
            try { res = await fetch(B + '/game.wasm'); } catch (e) { err = e; }
            if (res && res.ok) return res;
            if (attempt >= 7) { if (res) throw new Error('HTTP ' + res.status + ' for game.wasm'); throw err; }
            bc0.postMessage({ label: 'Retrying engine download (' + (attempt + 1) + ')' });
            await new Promise((r) => setTimeout(r, Math.min(5000, 300 * 2 ** attempt) * (0.5 + Math.random())));
        }
    };

    // ---- FPV Engine State (lives cleanly inside this main runtime worker) ----
    const quad = isLiftoff ? new LiftoffQuad() : new FpvQuad();
    if (isBomb) quad.teleport(1);
    let wasmMem = null;
    let wasmExp = null;
    let lastHookMs = 0;
    let lastResetSeq = 0;
    let lastRechargeSeq = 0;
    let lastTpSeq = 0;
    let lastTimeSeq = 0;
    let lastWeatherSeq = 0;
    let lastHideHudSeq = 0;
    let lastPresetIdx = -1;
    let hookCalls = 0;
    let readyFrames = 0;
    let groundCheckCnt = 0;
    let groundProbeBroken = false;
    let probeBroken = false;
    let explosionBroken = false;
    let cachedGroundZ = -5.0;
    let fpsAccum = 0, fpsFrames = 0, measuredFps = 60.0;

    // Bomb Drone state machine (0=FLYING, 1=PEELBACK, 2=STATIC, 3=RECONNECT)
    const bomb = {
        phase: 0,
        t: 0,
        count: 0,
        impactPos: [0, 0, 0],
        peelDir: [0, -1, 0.5],
        peelMaxDist: 18.0,
        respawnDone: false,
        armTime: 0,
        spawnOrigin: [quad.pos[0], quad.pos[1], quad.pos[2]],
        prevPos: [quad.pos[0], quad.pos[1], quad.pos[2]],
        lastDetSeq: 0,
        hp: 100.0,
        shotDown: false,
        ewJam: 0.0,
        lastTankSeq: 0,
        shotTimer: 0,
        flakTimer: 2.0,
        aiTickCnt: 0,
        wantedTimer: 0,
        combatSec: 0,
        lastWaveSeq: 0,
        lastWantedCmdSeq: 0,
        wantedStars: 0,
        wantedPrevStars: 0,
        wantedSearching: false,
        wantedTickCnt: 0,
        hitPct: 10.0,
    };

    const invasion = isBomb ? new InvasionDirector() : null;
    if (isBomb && sabI32) {
        Atomics.store(sabI32, SAB.WAR_WAVE_NUM, 1);
    }

    const war = {
        vehicles: [],       // active spawned military/tactical units
        queue: [],          // pending { name, isTank, isAir, isPolice }
        pendingReq: null,   // { name, isTank, isAir, isPolice, idVal, startMs }
        failedModels: new Set(),
        pedState: new Map(), // pedPtrBig -> { armed, nextTaskMs }
        closestThreat: null, // { x, y, z, type, dist, name }
        hostileCount: 0,
    };

    function syncConfigFromSab() {
        if (!sabI32 || !sabF32) return;
        const preset = Atomics.load(sabI32, SAB.CFG_PRESET);
        if (lastPresetIdx === -1) lastPresetIdx = preset;

        quad.cfg.mode      = Atomics.load(sabI32, SAB.CFG_MODE);
        quad.cfg.rcRate    = sabF32[SAB.CFG_RC_RATE];
        quad.cfg.superRate = sabF32[SAB.CFG_SUPER_RATE];
        quad.cfg.expo      = sabF32[SAB.CFG_EXPO];
        quad.cfg.yawRc     = sabF32[SAB.CFG_YAW_RC];
        quad.cfg.yawSuper  = sabF32[SAB.CFG_YAW_SUPER];
        quad.cfg.yawExpo   = sabF32[SAB.CFG_YAW_EXPO];
        quad.cfg.twr       = sabF32[SAB.CFG_TWR];
        quad.cfg.mass      = sabF32[SAB.CFG_MASS];
        quad.cfg.drag      = sabF32[SAB.CFG_DRAG];
        quad.cfg.tilt      = sabF32[SAB.CFG_TILT_DEG];
        quad.cfg.hfov      = sabF32[SAB.CFG_HFOV_DEG];
        quad.cfg.angleMax  = sabF32[SAB.CFG_ANGLE_MAX];
        quad.cfg.airmode   = Atomics.load(sabI32, SAB.CFG_AIRMODE);
        quad.cfg.crashMode = Atomics.load(sabI32, SAB.CFG_CRASH_MODE);
        quad.cfg.stickMode = Atomics.load(sabI32, SAB.CFG_STICK_MODE);
        quad.cfg.gravScale = sabF32[SAB.CFG_GRAV_SCALE] || 1.0;
        quad.cfg.rateTau   = sabF32[SAB.CFG_RATE_TAU] || 0.028;

        if (isBomb) {
            const rawHitPct = sabF32[SAB.CFG_ENEMY_HIT_PCT];
            bomb.hitPct = (typeof rawHitPct === 'number' && Number.isFinite(rawHitPct))
                ? Math.max(0, Math.min(100, rawHitPct))
                : 10.0;
            if (invasion) {
                const waveSeq = Atomics.load(sabI32, SAB.CMD_NEXT_WAVE_SEQ);
                if (waveSeq !== bomb.lastWaveSeq) {
                    bomb.lastWaveSeq = waveSeq;
                    const adv = invasion.advanceWave();
                    Atomics.store(sabI32, SAB.WAR_WAVE_NUM, adv.wave);
                    Atomics.add(sabI32, SAB.WAR_WAVE_BANNER_SEQ, 1);
                    enqueueMilitaryColumn(true);
                    const expW = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
                    if (expW && readyFrames >= 150) {
                        const ov = Atomics.load(sabI32, SAB.CFG_WANTED_OVERRIDE);
                        if (ov >= 0) Atomics.store(sabI32, SAB.CFG_WANTED_OVERRIDE, adv.wave);
                        setNativeWantedLevel(expW, adv.wave, quad.pos);
                        bomb.wantedStars = adv.wave;
                        Atomics.store(sabI32, SAB.WAR_WANTED_STARS, adv.wave);
                    }
                }
            }
        }

        if (isLiftoff) {
            const bpIdx = Atomics.load(sabI32, SAB.LT_BLUEPRINT);
            if (bpIdx !== quad.blueprintIdx) {
                quad.blueprintIdx = bpIdx;
            }
            quad.cfg.rateModel  = Atomics.load(sabI32, SAB.LT_RATE_MODEL);
            quad.cfg.centerSens = sabF32[SAB.LT_CENTER_SENS] || 160;
            quad.cfg.maxRate    = sabF32[SAB.LT_MAX_RATE] || 640;
            quad.cfg.yawCenterSens = sabF32[SAB.LT_YAW_CENTER] || (quad.cfg.centerSens * 0.42);
            quad.cfg.yawMaxRate    = sabF32[SAB.LT_YAW_MAX] || (quad.cfg.maxRate * 0.42);
            quad.cfg.thrMid     = sabF32[SAB.LT_THR_MID] || 0.5;
            quad.cfg.thrExpo    = sabF32[SAB.LT_THR_EXPO] || 0.0;
            quad.cfg.pidP       = sabF32[SAB.LT_PID_P] || 1.0;
            quad.cfg.pidI       = sabF32[SAB.LT_PID_I] || 1.0;
            quad.cfg.pidD       = sabF32[SAB.LT_PID_D] || 1.0;
            quad.cfg.pidFF      = sabF32[SAB.LT_PID_FF] ?? 0.9;
            quad.cfg.propwash   = sabF32[SAB.LT_PROPWASH] ?? 0.65;
            quad.cfg.battSim    = Atomics.load(sabI32, SAB.LT_BATT_SIM);
            quad.cfg.gndEffect  = Atomics.load(sabI32, SAB.LT_GND_EFFECT);
            quad.cfg.itermRelax = Atomics.load(sabI32, SAB.LT_ITERM_RELAX);

            const rcSeq = Atomics.load(sabI32, SAB.CMD_RECHARGE_SEQ);
            if (rcSeq !== lastRechargeSeq) {
                lastRechargeSeq = rcSeq;
                quad.rechargeBattery();
            }
        }

        const rSeq = Atomics.load(sabI32, SAB.CMD_RESET_SEQ);
        if (rSeq !== lastResetSeq) {
            lastResetSeq = rSeq;
            quad.reset();
            bomb.phase = 0;
            bomb.t = 0;
            bomb.armTime = 0;
            bomb.hp = 100.0;
            bomb.shotDown = false;
            bomb.ewJam = 0.0;
            bomb.spawnOrigin = [quad.pos[0], quad.pos[1], quad.pos[2]];
            bomb.prevPos = [quad.pos[0], quad.pos[1], quad.pos[2]];
            Atomics.store(sabI32, SAB.WAR_SHOTDOWN, 0);
            sabF32[SAB.WAR_DRONE_HP] = 100.0;
            sabF32[SAB.WAR_EW_JAM] = 0.0;
        }
        const tpSeq = Atomics.load(sabI32, SAB.CMD_TP_SEQ);
        if (tpSeq !== lastTpSeq) {
            lastTpSeq = tpSeq;
            const spot = Atomics.load(sabI32, SAB.CMD_TP_SPOT);
            if (spot === 255) {
                quad.teleport(0, { x: sabF32[SAB.CMD_TP_X], y: sabF32[SAB.CMD_TP_Y], z: sabF32[SAB.CMD_TP_Z], yawDeg: sabF32[SAB.CMD_TP_YAW] });
            } else if (spot >= 0 && spot < SPOTS.length) {
                quad.teleport(spot);
            }
            bomb.phase = 0;
            bomb.t = 0;
            bomb.armTime = 0;
            bomb.hp = 100.0;
            bomb.shotDown = false;
            bomb.ewJam = 0.0;
            bomb.spawnOrigin = [quad.pos[0], quad.pos[1], quad.pos[2]];
            bomb.prevPos = [quad.pos[0], quad.pos[1], quad.pos[2]];
            Atomics.store(sabI32, SAB.WAR_SHOTDOWN, 0);
            sabF32[SAB.WAR_DRONE_HP] = 100.0;
            sabF32[SAB.WAR_EW_JAM] = 0.0;
        }
        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (exp && readyFrames >= 90) {
            const tSeq = Atomics.load(sabI32, SAB.CMD_TIME_SEQ);
            if (tSeq !== lastTimeSeq) {
                lastTimeSeq = tSeq;
                try { exp.fpv_set_time?.(Atomics.load(sabI32, SAB.CMD_TIME_HOUR), Atomics.load(sabI32, SAB.CMD_TIME_MIN), 0); } catch (_) {}
            }
            const wSeq = Atomics.load(sabI32, SAB.CMD_WEATHER_SEQ);
            if (wSeq !== lastWeatherSeq) {
                lastWeatherSeq = wSeq;
                const wi = Atomics.load(sabI32, SAB.CMD_WEATHER_ID);
                try { exp.fpv_set_weather?.(wi, 0); } catch (_) {}
            }
            const hSeq = Atomics.load(sabI32, SAB.CMD_HIDE_HUD_SEQ);
            if (hSeq !== lastHideHudSeq) {
                lastHideHudSeq = hSeq;
                if (Atomics.load(sabI32, SAB.CMD_HIDE_HUD_ON)) {
                    for (let c = 0; c < 22; c++) {
                        try { exp.fpv_hide_hud?.(c); } catch (_) {}
                    }
                }
            }
        }
    }

    function probeGroundZ(x, y, z) {
        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (readyFrames < 120 || groundProbeBroken || !exp || !exp.fpv_find_ground_z || !wasmMem) return cachedGroundZ;
        if ((groundCheckCnt++ % 6) !== 0) return cachedGroundZ;
        try {
            if (exp.emscripten_stack_get_current && exp._emscripten_stack_alloc && exp._emscripten_stack_restore) {
                const sp = exp.emscripten_stack_get_current();
                const scratch = exp._emscripten_stack_alloc(32);
                const ptr = Number(scratch);
                const u8 = new Uint8Array(wasmMem.buffer, ptr, 32);
                u8.fill(0);
                const gz = exp.fpv_find_ground_z(BigInt(ptr), 1, x, y, Math.max(z + 2.0, 5.0), BigInt(ptr) + 8n, 0n);
                exp._emscripten_stack_restore(sp);
                if (Number.isFinite(gz) && gz > -200.0 && gz < 1500.0 && Math.abs(gz) > 1e-4) {
                    cachedGroundZ = gz;
                }
            }
        } catch (e) {
            groundProbeBroken = true;
            console.warn('[fpv_loader] fpv_find_ground_z disabled after error:', e);
        }
        return cachedGroundZ;
    }

    function castWorldProbe(x0, y0, z0, x1, y1, z1, flags = 55) {
        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (readyFrames < 120 || probeBroken || !exp || !exp.fpv_los_probe || !exp.fpv_shape_result || !wasmMem) {
            return { hit: false };
        }
        if (!exp.emscripten_stack_get_current || !exp._emscripten_stack_alloc || !exp._emscripten_stack_restore) {
            return { hit: false };
        }
        const sp = exp.emscripten_stack_get_current();
        try {
            const raw = exp._emscripten_stack_alloc(208);
            const ptr = (Number(raw) + 15) & ~15;
            const base = BigInt(ptr);
            new Uint8Array(wasmMem.buffer, ptr, 160).fill(0);
            const f32 = new Float32Array(wasmMem.buffer, ptr, 40);
            const i32 = new Int32Array(wasmMem.buffer, ptr, 40);
            // scrVector 8-byte component stride (+0x00, +0x08, +0x10)
            f32[0] = x0; f32[2] = y0; f32[4] = z0;
            f32[8] = x1; f32[10] = y1; f32[12] = z1;
            const handle = exp.fpv_los_probe(base, base + 0x20n, flags | 0, 0, 7);
            if (!handle) return { hit: false };
            const st = exp.fpv_shape_result(handle, base + 0x40n, base + 0x50n, base + 0x60n, base + 0x44n);
            const hit = i32[16];
            const entity = i32[17];
            const ex = f32[20], ey = f32[21], ez = f32[22];
            const nx = f32[24], ny = f32[25], nz = f32[26];
            if (st === 2 && hit === 1 && Number.isFinite(ex) && Number.isFinite(ey) && Number.isFinite(ez)) {
                const nLen = Math.hypot(nx, ny, nz);
                const norm = nLen > 1e-4 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 0, 1];
                return { hit: true, pos: [ex, ey, ez], normal: norm, entity };
            }
        } catch (e) {
            probeBroken = true;
            console.warn('[fpv_loader] castWorldProbe disabled after error:', e);
        } finally {
            try { exp._emscripten_stack_restore(sp); } catch (_) {}
        }
        return { hit: false };
    }

    function fireMgrExplosion(exp, base, ptr, tag, ex, ey, ez, dmgScale, camShake, ownerPedPtr = 0n) {
        new Uint8Array(wasmMem.buffer, ptr, 192).fill(0);
        const dv = new DataView(wasmMem.buffer, ptr, 192);
        const weaponHash = (new Uint32Array(wasmMem.buffer, 28483088, 1))[0] >>> 0;
        dv.setUint32(0, tag >>> 0, true);
        dv.setFloat32(16, ex, true);
        dv.setFloat32(20, ey, true);
        dv.setFloat32(24, ez, true);
        dv.setFloat32(60, dmgScale, true);
        dv.setFloat32(68, camShake, true);
        dv.setInt32(72, -1082130432, true); // -1.0f default blast radius
        dv.setUint8(76, 1); // isAudible
        dv.setUint8(77, 0); // isInvisible
        dv.setUint32(88, 1065353216, true); // 1.0f
        dv.setInt32(104, 0, true);
        dv.setInt32(108, -1, true); // -4294967296i64 LE
        dv.setUint32(116, weaponHash, true);
        dv.setInt32(120, -196609, true); // 0xFFFCFFFF
        dv.setUint8(136, 255);
        dv.setUint8(141, 0); // noDamage = false (full vehicle & NPC damage)
        if (ownerPedPtr > 0x10000n && exp.fpv_regdref_reset) {
            try { exp.fpv_regdref_reset(base + 40n, ownerPedPtr); } catch (_) {}
        }
        exp.fpv_mgr_add_explosion(base, 0n, 0);
        try { exp.fpv_mgr_dtor_explosion_args?.(base); } catch (_) {}
    }

    function triggerWorldExplosion(x, y, z) {
        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (readyFrames < 120 || explosionBroken || !exp || (!exp.fpv_mgr_add_explosion && !exp.fpv_add_explosion) || !wasmMem) return;
        if (!exp.emscripten_stack_get_current || !exp._emscripten_stack_alloc || !exp._emscripten_stack_restore) return;
        const sp = exp.emscripten_stack_get_current();
        try {
            const raw = exp._emscripten_stack_alloc(256);
            const ptr = (Number(raw) + 15) & ~15;
            const base = BigInt(ptr);
            const ownerPed = exp.fpv_find_player_ped ? exp.fpv_find_player_ped() : 0n;
            if (exp.fpv_mgr_add_explosion) {
                // Direct owned engine calls so native GTA V witnesses/crimes attribute blasts & escalate CWanted
                fireMgrExplosion(exp, base, ptr, 4, x, y, z, 2.0, 1.5, ownerPed);       // EXP_TAG_ROCKET
                fireMgrExplosion(exp, base, ptr, 29, x, y, z + 0.5, 1.6, 1.0, ownerPed); // EXP_TAG_TANKER
                if (exp.fpv_mgr_start_fire) {
                    new Uint8Array(wasmMem.buffer, ptr, 32).fill(0);
                    const f32 = new Float32Array(wasmMem.buffer, ptr, 4);
                    f32[0] = x; f32[1] = y; f32[2] = z + 0.2; f32[3] = 0.0;
                    try { exp.fpv_mgr_start_fire(base, 0n, 16, 1); } catch (_) {}
                }
            } else {
                new Uint8Array(wasmMem.buffer, ptr, 48).fill(0);
                const f32 = new Float32Array(wasmMem.buffer, ptr, 12);
                f32[0] = x; f32[2] = y; f32[4] = z;
                exp.fpv_add_explosion(base, 4, 2.0, 1, 0, 1.5, 0);
                f32[4] = z + 0.5;
                exp.fpv_add_explosion(base, 29, 1.6, 1, 0, 1.0, 0);
                try { exp.fpv_start_fire?.(base, 12, 1); } catch (_) {}
            }
        } catch (e) {
            explosionBroken = true;
            console.warn('[fpv_loader] triggerWorldExplosion disabled after error:', e);
        } finally {
            try { exp._emscripten_stack_restore(sp); } catch (_) {}
        }
    }

    function getPlayerWantedPtr(exp) {
        if (!exp || !exp.fpv_find_player_ped || !wasmMem) return 0n;
        try {
            const playerPed = exp.fpv_find_player_ped();
            const pOff = Number(playerPed);
            const buf = wasmMem.buffer;
            if (!playerPed || playerPed <= 0x10000n || pOff + 4340 >= buf.byteLength) return 0n;
            const dv = new DataView(buf);
            const pInfo = dv.getBigUint64(pOff + 4328, true);
            const iOff = Number(pInfo);
            if (!pInfo || pInfo <= 0x10000n || iOff + 2560 >= buf.byteLength) return 0n;
            return pInfo + 2432n;
        } catch (_) {
            return 0n;
        }
    }

    function syncWantedCentreToDrone(wantedPtr, pos) {
        if (!wantedPtr || wantedPtr <= 0x10000n || !wasmMem) return;
        const wOff = Number(wantedPtr);
        const pInfoOff = wOff - 2432;
        const buf = wasmMem.buffer;
        if (pInfoOff <= 0x10000 || wOff + 128 >= buf.byteLength) return;
        const dv = new DataView(buf);
        const x = pos[0] || 0, y = pos[1] || 0, z = pos[2] || 0;
        // Mirrors player_commands::CommandSetWantedRadiusCentre (f_058636)
        dv.setFloat32(pInfoOff + 2528, x, true);
        dv.setFloat32(pInfoOff + 2532, y, true);
        dv.setFloat32(pInfoOff + 2536, z, true);
        dv.setFloat32(wOff + 112, x, true);
        dv.setFloat32(wOff + 116, y, true);
        dv.setFloat32(wOff + 120, z, true);
    }

    function readNativeWanted(exp) {
        const wantedPtr = getPlayerWantedPtr(exp);
        if (!wantedPtr || !wasmMem) return { wantedPtr: 0n, stars: 0, searching: false };
        const wOff = Number(wantedPtr);
        const buf = wasmMem.buffer;
        if (wOff + 192 >= buf.byteLength) return { wantedPtr: 0n, stars: 0, searching: false };
        const dv = new DataView(buf);
        const rawLevel = dv.getInt32(wOff + 184, true) | 0;
        const stars = Math.max(0, Math.min(5, rawLevel));
        const flagByte = dv.getUint8(wOff + 163);
        const lastSeen = dv.getUint32(wOff + 128, true) >>> 0;
        const gameTimeMs = (29048352 + 4 <= buf.byteLength) ? (dv.getUint32(29048352, true) >>> 0) : 0;
        const searching = stars > 0 && (flagByte & 16) !== 0 && lastSeen !== 0 && (((gameTimeMs - lastSeen) >>> 0) > 2000);
        return { wantedPtr, stars, searching };
    }

    function setNativeWantedLevel(exp, level, pos) {
        if (!exp || !exp.fpv_set_wanted_level || !wasmMem) return false;
        const wantedPtr = getPlayerWantedPtr(exp);
        if (!wantedPtr || !exp.emscripten_stack_get_current || !exp._emscripten_stack_alloc || !exp._emscripten_stack_restore) return false;
        const lvl = Math.max(0, Math.min(5, level | 0));
        const sp = exp.emscripten_stack_get_current();
        try {
            const raw = exp._emscripten_stack_alloc(32);
            const ptr = (Number(raw) + 15) & ~15;
            const dv = new DataView(wasmMem.buffer, ptr, 16);
            dv.setFloat32(0, pos[0] || 0, true);
            dv.setFloat32(4, pos[1] || 0, true);
            dv.setFloat32(8, pos[2] || 0, true);
            dv.setFloat32(12, 0, true);
            exp.fpv_set_wanted_level(wantedPtr, BigInt(ptr), lvl, 0, 5, 1, 255);
            syncWantedCentreToDrone(wantedPtr, pos);
            return true;
        } catch (_) {
            return false;
        } finally {
            try { exp._emscripten_stack_restore(sp); } catch (_) {}
        }
    }

    function syncWantedSystem(exp) {
        if (!exp || !wasmMem || !sabI32 || readyFrames < 150) return;
        const ov = Atomics.load(sabI32, SAB.CFG_WANTED_OVERRIDE);
        const cmdSeq = Atomics.load(sabI32, SAB.CMD_WANTED_SEQ);
        const cmdChanged = cmdSeq !== bomb.lastWantedCmdSeq;
        if (cmdChanged) {
            bomb.lastWantedCmdSeq = cmdSeq;
            if (ov >= 0) {
                setNativeWantedLevel(exp, ov, quad.pos);
            }
        }
        let native = readNativeWanted(exp);
        if (ov >= 0 && native.wantedPtr && native.stars !== ov) {
            setNativeWantedLevel(exp, ov, quad.pos);
            native = readNativeWanted(exp);
        }
        if (native.stars > 0 && native.wantedPtr) {
            syncWantedCentreToDrone(native.wantedPtr, quad.pos);
        }
        bomb.wantedStars = native.stars;
        bomb.wantedSearching = native.searching;
        Atomics.store(sabI32, SAB.WAR_WANTED_STARS, native.stars);
        Atomics.store(sabI32, SAB.WAR_WANTED_FLASH, native.searching ? 1 : 0);
    }

    function makeLookAtBasis(camPos, targetPos, hfovDeg = 108, aspect = 16.0 / 9.0) {
        let fx = targetPos[0] - camPos[0];
        let fy = targetPos[1] - camPos[1];
        let fz = targetPos[2] - camPos[2];
        const fLen = Math.hypot(fx, fy, fz);
        if (fLen > 1e-4) {
            fx /= fLen; fy /= fLen; fz /= fLen;
        } else {
            fx = 0; fy = 1; fz = 0;
        }
        const wUp = Math.abs(fz) > 0.96 ? [0, 1, 0] : [0, 0, 1];
        let rx = fy * wUp[2] - fz * wUp[1];
        let ry = fz * wUp[0] - fx * wUp[2];
        let rz = fx * wUp[1] - fy * wUp[0];
        const rLen = Math.hypot(rx, ry, rz) || 1.0;
        rx /= rLen; ry /= rLen; rz /= rLen;
        const ux = ry * fz - rz * fy;
        const uy = rz * fx - rx * fz;
        const uz = rx * fy - ry * fx;

        const hfovRad = Math.max(60, Math.min(150, hfovDeg)) * Math.PI / 180.0;
        const vfovDeg = (2.0 * Math.atan(Math.tan(hfovRad * 0.5) / Math.max(0.5, aspect))) * 180.0 / Math.PI;
        return {
            right: [rx, ry, rz],
            forward: [fx, fy, fz],
            up: [ux, uy, uz],
            pos: [camPos[0], camPos[1], camPos[2]],
            vfovDeg,
            speedKmh: 0,
            pitchDeg: Math.asin(Math.max(-1, Math.min(1, fz))) * 180.0 / Math.PI,
            rollDeg: 0,
            yawDeg: ((Math.atan2(fx, fy) * 180.0 / Math.PI) + 360) % 360,
        };
    }

    function detonateBomb(hitPos, hitNormal, moveDir) {
        const hx = hitPos[0], hy = hitPos[1], hz = hitPos[2];
        const nx = hitNormal ? hitNormal[0] : 0;
        const ny = hitNormal ? hitNormal[1] : 0;
        const nz = hitNormal ? hitNormal[2] : 1;
        const mx = moveDir ? moveDir[0] : 0;
        const my = moveDir ? moveDir[1] : 1;
        const mz = moveDir ? moveDir[2] : 0;

        triggerWorldExplosion(hx, hy, hz);
        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (isBomb && exp && readyFrames >= 150 && Atomics.load(sabI32, SAB.CFG_HOSTILE_AI) === 1) {
            const ov = Atomics.load(sabI32, SAB.CFG_WANTED_OVERRIDE);
            if (ov < 0) {
                const nat = readNativeWanted(exp);
                if (nat.stars === 0) {
                    setNativeWantedLevel(exp, 1, [hx, hy, hz]);
                    bomb.wantedStars = 1;
                    Atomics.store(sabI32, SAB.WAR_WANTED_STARS, 1);
                }
            }
        }

        let px = nx * 0.65 - mx * 0.55;
        let py = ny * 0.65 - my * 0.55;
        let pz = nz * 0.65 - mz * 0.55 + 0.52;
        const pLen = Math.hypot(px, py, pz) || 1.0;
        px /= pLen; py /= pLen; pz /= pLen;

        let maxDist = 24.0;
        const backProbe = castWorldProbe(
            hx + px * 0.6, hy + py * 0.6, hz + pz * 0.6,
            hx + px * 24.0, hy + py * 24.0, hz + pz * 24.0,
            23
        );
        if (backProbe.hit) {
            const hd = Math.hypot(backProbe.pos[0] - hx, backProbe.pos[1] - hy, backProbe.pos[2] - hz);
            maxDist = Math.max(6.0, Math.min(24.0, hd - 2.0));
        }

        bomb.impactPos = [hx, hy, hz];
        bomb.peelDir = [px, py, pz];
        bomb.peelMaxDist = maxDist;
        bomb.count++;
        bomb.phase = 1;
        bomb.t = 0;
        bomb.respawnDone = false;
        bomb.armTime = 0;
        Atomics.store(sabI32, SAB.BOMB_COUNT, bomb.count);
        Atomics.add(sabI32, SAB.BOMB_IMPACT_SEQ, 1);
    }

    function spawnNearCarnage(ix, iy, iz) {
        const baseAz = Math.atan2(bomb.peelDir[0], bomb.peelDir[1]);
        const offsetsDeg = [0, 35, -35, 75, -75, 180];
        let chosen = null;
        let highest = null;

        for (const deg of offsetsDeg) {
            const az = baseAz + (deg * Math.PI / 180.0) + (Math.random() - 0.5) * 0.25;
            const r = 58 + Math.random() * 24;
            const sx = ix + Math.sin(az) * r;
            const sy = iy + Math.cos(az) * r;
            const sz = Math.max(iz + 38, cachedGroundZ + 40) + Math.random() * 14;
            if (!highest || sz > highest[2]) highest = [sx, sy, sz];
            const los = castWorldProbe(ix, iy, iz + 4.0, sx, sy, sz, 23);
            if (!los.hit) {
                chosen = [sx, sy, sz];
                break;
            }
        }
        const [sx, sy, sz] = chosen || [highest[0], highest[1], Math.max(highest[2], iz + 60)];
        const yawDeg = Math.atan2(ix - sx, iy - sy) * 180.0 / Math.PI;
        quad.teleport(0, { x: sx, y: sy, z: sz, yawDeg });
        quad.rechargeBattery?.();
        bomb.hp = 100.0;
        bomb.shotDown = false;
        bomb.ewJam = 0.0;
        Atomics.store(sabI32, SAB.WAR_SHOTDOWN, 0);
        sabF32[SAB.WAR_DRONE_HP] = 100.0;
        sabF32[SAB.WAR_EW_JAM] = 0.0;
        bomb.respawnDone = true;
    }

    function joaatHash(str) {
        let h = 0;
        for (let i = 0; i < str.length; i++) {
            h = (h + str.charCodeAt(i)) | 0;
            h = (h + (h << 10)) | 0;
            h = (h ^ (h >>> 6)) | 0;
        }
        h = (h + (h << 3)) | 0;
        h = (h ^ (h >>> 11)) | 0;
        h = (h + (h << 15)) | 0;
        return h >>> 0;
    }

    function applyHeadTrack(basis, yawDeg, pitchDeg, rollDeg) {
        const yRad = Math.max(-120, Math.min(120, yawDeg)) * Math.PI / 180.0;
        const pRad = Math.max(-65, Math.min(65, pitchDeg)) * Math.PI / 180.0;
        const rRad = Math.max(-45, Math.min(45, rollDeg)) * Math.PI / 180.0;
        if (Math.abs(yRad) < 1e-4 && Math.abs(pRad) < 1e-4 && Math.abs(rRad) < 1e-4) return basis;

        let [rx, ry, rz] = basis.right;
        let [fx, fy, fz] = basis.forward;
        let [ux, uy, uz] = basis.up;

        // 1. Yaw around local up (+yaw turns right toward +right)
        const cy = Math.cos(yRad), sy = Math.sin(yRad);
        const fx1 = cy * fx + sy * rx, fy1 = cy * fy + sy * ry, fz1 = cy * fz + sy * rz;
        const rx1 = cy * rx - sy * fx, ry1 = cy * ry - sy * fy, rz1 = cy * rz - sy * fz;

        // 2. Pitch around local right (+pitch looks up toward +up)
        const cp = Math.cos(pRad), sp = Math.sin(pRad);
        const fx2 = cp * fx1 + sp * ux, fy2 = cp * fy1 + sp * uy, fz2 = cp * fz1 + sp * uz;
        const ux2 = cp * ux - sp * fx1, uy2 = cp * uy - sp * fy1, uz2 = cp * uz - sp * fz1;

        // 3. Roll around local forward (+roll tilts right side down)
        const cr = Math.cos(rRad), sr = Math.sin(rRad);
        const rx3 = cr * rx1 - sr * ux2, ry3 = cr * ry1 - sr * uy2, rz3 = cr * rz1 - sr * uz2;
        const ux3 = cr * ux2 + sr * rx1, uy3 = cr * uy2 + sr * ry1, uz3 = cr * uz2 + sr * rz1;

        const rLen = Math.hypot(rx3, ry3, rz3) || 1;
        const fLen = Math.hypot(fx2, fy2, fz2) || 1;
        const uLen = Math.hypot(ux3, uy3, uz3) || 1;
        return {
            ...basis,
            right: [rx3 / rLen, ry3 / rLen, rz3 / rLen],
            forward: [fx2 / fLen, fy2 / fLen, fz2 / fLen],
            up: [ux3 / uLen, uy3 / uLen, uz3 / uLen],
        };
    }

    function fireAuxExplosion(tag, ex, ey, ez, dmgScale, camShake) {
        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (!exp || (!exp.fpv_mgr_add_explosion && !exp.fpv_add_explosion) || !wasmMem) return;
        if (!exp.emscripten_stack_get_current || !exp._emscripten_stack_alloc || !exp._emscripten_stack_restore) return;
        const sp = exp.emscripten_stack_get_current();
        try {
            const raw = exp._emscripten_stack_alloc(224);
            const ptr = (Number(raw) + 15) & ~15;
            const base = BigInt(ptr);
            if (exp.fpv_mgr_add_explosion) {
                fireMgrExplosion(exp, base, ptr, tag, ex, ey, ez, dmgScale, camShake);
            } else {
                new Uint8Array(wasmMem.buffer, ptr, 48).fill(0);
                const f32 = new Float32Array(wasmMem.buffer, ptr, 12);
                f32[0] = ex; f32[2] = ey; f32[4] = ez;
                exp.fpv_add_explosion(base, tag | 0, dmgScale, 1, 0, camShake, dmgScale <= 0.01 ? 1 : 0);
            }
        } catch (_) {
        } finally {
            try { exp._emscripten_stack_restore(sp); } catch (_) {}
        }
    }

    function enqueueMilitaryColumn(forceTankBurst = false) {
        if (invasion) {
            const count = forceTankBurst ? 3 : 1;
            const picked = invasion.pickWaveUnits(war.failedModels, count, forceTankBurst);
            for (const item of picked) {
                if (war.queue.length >= 6) break;
                war.queue.push(item);
            }
            return;
        }
        const candidates = OFFLINE_FALLBACK.filter((m) => !war.failedModels.has(m.name));
        const pool = candidates.length > 0 ? candidates : OFFLINE_FALLBACK;
        const pick = pool[(Math.random() * pool.length) | 0];
        war.queue.push({ ...pick });
    }

    function stepMilitarySpawner(exp, nowMs) {
        if (!exp.fpv_get_archetype || !exp.fpv_request_assets || !exp.fpv_have_assets_loaded || !exp.fpv_create_vehicle || !exp.fpv_world_add || !exp.fpv_closest_veh_node) {
            return;
        }
        if (!exp.emscripten_stack_get_current || !exp._emscripten_stack_alloc || !exp._emscripten_stack_restore) return;

        // Cull old/distant vehicles (> 420m or > 65s) and refresh telemetry coordinates
        const buf = wasmMem.buffer;
        const dv = new DataView(buf);
        const kept = [];
        for (const v of war.vehicles) {
            const p = Number(v.ptr);
            if (!p || p + 160 >= buf.byteLength || (nowMs - v.spawnMs) > 65000) continue;
            const vx = dv.getFloat32(p + 144, true);
            const vy = dv.getFloat32(p + 148, true);
            const vz = dv.getFloat32(p + 152, true);
            if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) continue;
            const dist = Math.hypot(vx - quad.pos[0], vy - quad.pos[1], vz - quad.pos[2]);
            if (dist > 420) continue;
            v.x = vx; v.y = vy; v.z = vz; v.dist = dist;
            kept.push(v);
        }
        war.vehicles = kept;

        const wInfo = invasion ? invasion.getWaveInfo() : { maxVehicles: 4 };
        const targetCount = wInfo.maxVehicles || 4;
        const tankSeq = Atomics.load(sabI32, SAB.CMD_SPAWN_TANK_SEQ);
        if (tankSeq !== bomb.lastTankSeq) {
            bomb.lastTankSeq = tankSeq;
            enqueueMilitaryColumn(true);
        }
        if (war.vehicles.length < targetCount && war.queue.length === 0 && !war.pendingReq) {
            enqueueMilitaryColumn(war.vehicles.length === 0);
        }

        const sp = exp.emscripten_stack_get_current();
        try {
            const raw = exp._emscripten_stack_alloc(256);
            const ptr = (Number(raw) + 15) & ~15;
            const base = BigInt(ptr);

            if (!war.pendingReq && war.queue.length > 0 && war.vehicles.length < Math.max(4, targetCount)) {
                const spec = war.queue.shift();
                new Uint8Array(wasmMem.buffer, ptr, 64).fill(0);
                const arch = exp.fpv_get_archetype(joaatHash(spec.name) | 0, base);
                const idx16 = (new DataView(wasmMem.buffer)).getUint16(ptr, true);
                if (!arch || idx16 === 0xFFFF) {
                    war.failedModels.add(spec.name);
                    return;
                }
                const idVal = (idx16 & 0xFFFF) | 0x0FFF0000;
                (new DataView(wasmMem.buffer)).setUint32(ptr, idVal, true);
                exp.fpv_request_assets(base, 16);
                war.pendingReq = { ...spec, idVal, startMs: nowMs };
            }

            if (war.pendingReq) {
                const req = war.pendingReq;
                const adv = new DataView(wasmMem.buffer);
                adv.setUint32(ptr, req.idVal, true);
                const loaded = exp.fpv_have_assets_loaded(base);
                if (!loaded) {
                    if (nowMs - req.startMs > 2600) {
                        war.failedModels.add(req.name);
                        war.pendingReq = null;
                    }
                    return;
                }
                war.pendingReq = null;

                // Pick a nearby road node 42..115m away
                const az = Math.random() * Math.PI * 2.0;
                const rad = 45 + Math.random() * 68;
                const sx = quad.pos[0] + Math.sin(az) * rad;
                const sy = quad.pos[1] + Math.cos(az) * rad;
                const sz = cachedGroundZ;
                new Uint8Array(wasmMem.buffer, ptr, 224).fill(0);
                const f32 = new Float32Array(wasmMem.buffer, ptr, 56);
                // scrVector 8-byte stride at ptr+32
                f32[8] = sx; f32[10] = sy; f32[12] = sz;
                const found = exp.fpv_closest_veh_node(base + 32n, base + 64n, base + 80n, 1, 3.0, 0.0);
                const ndv = new DataView(wasmMem.buffer);
                let px = found ? ndv.getFloat32(ptr + 64, true) : sx;
                let py = found ? ndv.getFloat32(ptr + 68, true) : sy;
                let pz = found ? (ndv.getFloat32(ptr + 72, true) + 0.6) : (cachedGroundZ + 1.0);
                if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
                    px = sx; py = sy; pz = cachedGroundZ + 1.0;
                }
                if (req.isAir) {
                    const airOffset = req.name === 'lazer' ? 52.0 : 34.0;
                    pz = Math.max(pz + airOffset, cachedGroundZ + airOffset + 4.0);
                }
                const headDeg = found ? ndv.getFloat32(ptr + 80, true) : (Math.random() * 360.0);
                const hRad = headDeg * Math.PI / 180.0;
                const c = Math.cos(hRad), s = Math.sin(hRad);

                // Write model id at ptr, 4x4 matrix at ptr+96
                ndv.setUint32(ptr, req.idVal, true);
                const matPtr = ptr + 96;
                ndv.setFloat32(matPtr + 0, c, true);   ndv.setFloat32(matPtr + 4, s, true);   ndv.setFloat32(matPtr + 8, 0, true);  ndv.setFloat32(matPtr + 12, 0, true);
                ndv.setFloat32(matPtr + 16, -s, true); ndv.setFloat32(matPtr + 20, c, true);  ndv.setFloat32(matPtr + 24, 0, true); ndv.setFloat32(matPtr + 28, 0, true);
                ndv.setFloat32(matPtr + 32, 0, true);  ndv.setFloat32(matPtr + 36, 0, true);  ndv.setFloat32(matPtr + 40, 1, true); ndv.setFloat32(matPtr + 44, 0, true);
                ndv.setFloat32(matPtr + 48, px, true); ndv.setFloat32(matPtr + 52, py, true); ndv.setFloat32(matPtr + 56, pz, true); ndv.setFloat32(matPtr + 60, 1, true);

                const factoryPtr = ndv.getBigUint64(26016176, true);
                if (factoryPtr <= 0x10000n) return;
                const vehPtr = exp.fpv_create_vehicle(factoryPtr, base, 4, 7, BigInt(matPtr), 0, 0);
                if (vehPtr && vehPtr > 0x10000n) {
                    exp.fpv_world_add(vehPtr, 23390688n, 0);
                    try { exp.fpv_activate_physics?.(vehPtr); } catch (_) {}
                    try { exp.fpv_add_veh_crew?.(vehPtr, 1, 2); } catch (_) {}
                    let guid = 0;
                    try { guid = exp.fpv_create_guid?.(vehPtr) | 0; } catch (_) {}
                    if (guid && req.isPolice) {
                        try { exp.fpv_set_vehicle_siren?.(guid, 1); } catch (_) {}
                    }
                    war.vehicles.push({
                        ptr: vehPtr, guid, name: req.name,
                        isTank: req.isTank, isAir: req.isAir, isPolice: req.isPolice,
                        x: px, y: py, z: pz, dist: Math.hypot(px - quad.pos[0], py - quad.pos[1], pz - quad.pos[2]),
                        spawnMs: nowMs, cmCdUntil: 0,
                    });
                }
            }
        } catch (_) {
        } finally {
            try { exp._emscripten_stack_restore(sp); } catch (_) {}
        }
    }

    function updateWarzoneAI(exp, nowMs, basis) {
        const buf = wasmMem.buffer;
        const dv = new DataView(buf);
        const bufLen = buf.byteLength;

        stepMilitarySpawner(exp, nowMs);

        // Scan CPed::ms_pPool + active spawned military vehicles
        let bestThreat = null;
        let bestScore = 1e9;
        let hostileCnt = 0;

        for (const v of war.vehicles) {
            if (v.dist > 260) continue;
            hostileCnt++;
            const tType = (v.isTank || v.isAir) ? 4 : 3;
            const score = v.dist - tType * 22;
            if (score < bestScore) {
                bestScore = score;
                bestThreat = { x: v.x, y: v.y, z: v.z, type: tType, dist: v.dist, name: v.name };
            }
        }

        const canTask = exp.fpv_create_guid && exp.fpv_give_weapon && exp.fpv_alloc_task && exp.fpv_ai_target_ctor &&
                        exp.fpv_task_gun_ctor && exp.fpv_task_flee_ctor && exp.fpv_ev_script_cmd_ctor &&
                        exp.fpv_ev_script_cmd_dtor && exp.fpv_ev_group_add &&
                        exp.emscripten_stack_get_current && exp._emscripten_stack_alloc && exp._emscripten_stack_restore;

        if (20159656 + 8 < bufLen && 25408152 + 8 < bufLen) {
            const poolPtr = dv.getBigUint64(20159656, true);
            const allocPtr = dv.getBigUint64(25408152, true);
            const playerPed = exp.fpv_find_player_ped ? exp.fpv_find_player_ped() : 0n;

            if (poolPtr > 0x10000n && Number(poolPtr) + 40 < bufLen && allocPtr > 0x10000n) {
                const pBase = Number(poolPtr);
                const storage = dv.getBigUint64(pBase + 16, true);
                const flags = dv.getBigUint64(pBase + 24, true);
                const size = dv.getUint32(pBase + 32, true);
                const itemSize = dv.getUint32(pBase + 36, true);
                const maxScan = Math.min(size, 280);
                let taskedBudget = 5;

                if (storage > 0x10000n && flags > 0x10000n && itemSize >= 4400) {
                    const sp = canTask ? exp.emscripten_stack_get_current() : 0;
                    let scrPtr = 0;
                    if (canTask) {
                        const raw = exp._emscripten_stack_alloc(224);
                        scrPtr = (Number(raw) + 15) & ~15;
                    }
                    try {
                        const fPtrBase = Number(flags);
                        const sPtrBase = Number(storage);
                        for (let i = 0; i < maxScan; i++) {
                            if (fPtrBase + i >= bufLen) break;
                            if (dv.getInt8(fPtrBase + i) < 0) continue;
                            const pedPtr = storage + BigInt(i * itemSize);
                            if (pedPtr === playerPed) continue;
                            const pedOff = sPtrBase + i * itemSize;
                            if (pedOff + 4400 >= bufLen) continue;
                            if ((dv.getUint8(pedOff + 4309) & 112) !== 0) continue;
                            if (dv.getFloat32(pedOff + 672, true) <= 0.5) continue;

                            const px = dv.getFloat32(pedOff + 144, true);
                            const py = dv.getFloat32(pedOff + 148, true);
                            const pz = dv.getFloat32(pedOff + 152, true);
                            if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
                            const dist = Math.hypot(px - quad.pos[0], py - quad.pos[1], pz - quad.pos[2]);
                            if (dist > 135) continue;

                            const pedType = Number((dv.getBigUint64(pedOff + 4304, true) >> 47n) & 0x7Fn);
                            const isMil = pedType === 29;
                            const isCop = pedType === 6 || pedType === 27;
                            const isGang = pedType >= 14 && pedType <= 25;
                            const tType = isMil ? 3 : isCop ? 2 : 1;
                            const fleeCitizen = !isMil && !isCop && !isGang && dist < 22 && (i % 10 < 3);

                            if (!fleeCitizen) hostileCnt++;
                            const score = dist - (isMil ? 30 : isCop ? 18 : 0);
                            if (score < bestScore && !fleeCitizen) {
                                bestScore = score;
                                bestThreat = { x: px, y: py, z: pz, type: tType, dist, name: isMil ? 'MILITARY' : isCop ? 'COP' : 'HOSTILE' };
                            }

                            if (!canTask || taskedBudget <= 0) continue;
                            const pedIntel = dv.getBigUint64(pedOff + 4320, true);
                            if (pedIntel <= 0x10000n || Number(pedIntel) + 4120 >= bufLen) continue;

                            let st = war.pedState.get(pedPtr);
                            if (st && nowMs < st.nextTaskMs) continue;
                            const guid = exp.fpv_create_guid(pedPtr) | 0;
                            if (!guid) continue;

                            taskedBudget--;
                            if (!st) { st = { armed: false, nextTaskMs: 0 }; war.pedState.set(pedPtr, st); }
                            st.nextTaskMs = nowMs + 1600 + (i % 7) * 180;

                            if (!fleeCitizen && !st.armed) {
                                const wHash = isMil ? -1074790547 : isCop ? -2084633992 : isGang ? 324215364 : 453432689; // MG/Carbine/MicroSMG/Pistol
                                exp.fpv_give_weapon(guid, wHash | 0, 999, 0, 1);
                                st.armed = true;
                            }

                            new Uint8Array(wasmMem.buffer, scrPtr, 192).fill(0);
                            const sdv = new DataView(wasmMem.buffer);
                            const vecPtr = BigInt(scrPtr);
                            const tgtPtr = BigInt(scrPtr + 16);
                            const evPtr = BigInt(scrPtr + 96);
                            const aimPos = (!fleeCitizen && invasion)
                                ? invasion.computePedAimPoint(quad.pos, quad.vel, bomb.hitPct)
                                : quad.pos;
                            sdv.setFloat32(scrPtr + 0, aimPos[0], true);
                            sdv.setFloat32(scrPtr + 4, aimPos[1], true);
                            sdv.setFloat32(scrPtr + 8, aimPos[2], true);
                            sdv.setFloat32(scrPtr + 12, 0, true);
                            exp.fpv_ai_target_ctor(tgtPtr, vecPtr);

                            let taskPtr = 0n;
                            if (fleeCitizen) {
                                taskPtr = exp.fpv_alloc_task(allocPtr, 880n);
                                if (taskPtr > 0x10000n) {
                                    const flg = 7408352 < bufLen ? sdv.getUint32(7408352, true) : 0;
                                    exp.fpv_task_flee_ctor(taskPtr, tgtPtr, 80.0, 8000, flg | 0, 0, 1);
                                }
                            } else {
                                taskPtr = exp.fpv_alloc_task(allocPtr, 656n);
                                if (taskPtr > 0x10000n) {
                                    exp.fpv_task_gun_ctor(taskPtr, 2, 4, tgtPtr, 3.0);
                                    const tOff = Number(taskPtr);
                                    if (tOff + 410 < bufLen) {
                                        sdv.setInt32(tOff + 400, -960459956, true); // FIRING_PATTERN_FULL_AUTO
                                        sdv.setUint8(tOff + 404, 1);
                                    }
                                }
                            }
                            if (taskPtr > 0x10000n) {
                                exp.fpv_ev_script_cmd_ctor(evPtr, 3, taskPtr, 0);
                                exp.fpv_ev_group_add(pedIntel + 4088n, evPtr);
                                exp.fpv_ev_script_cmd_dtor(evPtr);
                            }
                        }
                    } catch (_) {
                    } finally {
                        if (canTask) {
                            try { exp._emscripten_stack_restore(sp); } catch (_) {}
                        }
                    }
                }
            }
            if (war.pedState.size > 400) war.pedState.clear();
        }

        war.closestThreat = bestThreat;
        war.hostileCount = hostileCnt;
        Atomics.store(sabI32, SAB.WAR_HOSTILE_CNT, hostileCnt);
        Atomics.store(sabI32, SAB.WAR_MIL_CNT, war.vehicles.length);
        Atomics.store(sabI32, SAB.WAR_THREAT_TYPE, bestThreat ? bestThreat.type : 0);
        if (bestThreat) {
            const dx = bestThreat.x - basis.pos[0];
            const dy = bestThreat.y - basis.pos[1];
            const rx = basis.right[0], ry = basis.right[1];
            const fx = basis.forward[0], fy = basis.forward[1];
            const fwdProj = dx * fx + dy * fy;
            const rgtProj = dx * rx + dy * ry;
            sabF32[SAB.WAR_THREAT_AZ_DEG] = Math.atan2(rgtProj, fwdProj) * 180.0 / Math.PI;
        } else {
            sabF32[SAB.WAR_THREAT_AZ_DEG] = 0;
        }
    }

    function stepWarzoneDefenses(dt, nowMs, spd, sticks, basis) {
        const wInfo = invasion ? invasion.getWaveInfo() : {
            wave: 1, cadenceMult: 1.0, ewEnabled: true, smokeEnabled: true, flareEnabled: true, flakEnabled: false, flakIntervalMult: 1.0
        };

        // 1. EW RF Jammer dome around tanks, armored trucks & military helicopters (Wave 2+)
        let ewTarget = 0.0;
        for (const v of war.vehicles) {
            if (wInfo.ewEnabled) {
                const domeR = (v.isTank || v.isAir) ? 95 : 70;
                if (v.dist < domeR) {
                    const lv = Math.max(0, Math.min(1, 1.0 - (v.dist - 16) / (domeR - 16)));
                    if (lv > ewTarget) ewTarget = lv;
                }
            }
            // 2. Defensive Smoke / Flares when armed drone dives fast inside 55m
            const canCm = v.isAir ? wInfo.flareEnabled : wInfo.smokeEnabled;
            if (canCm && quad.armed && spd > 22 && v.dist < 58 && v.dist > 14 && nowMs > v.cmCdUntil) {
                v.cmCdUntil = nowMs + 8500;
                const tag = v.isAir ? 22 : 20; // FLARE : SMOKEGRENADE
                fireAuxExplosion(tag, v.x, v.y, v.z + (v.isAir ? -1.5 : 2.2), 0.0, 0.0);
            }
        }
        bomb.ewJam += (ewTarget - bomb.ewJam) * Math.min(1.0, dt * 4.0);
        sabF32[SAB.WAR_EW_JAM] = bomb.ewJam;

        if (bomb.ewJam > 0.14 && quad.armed) {
            const j = bomb.ewJam * 0.14;
            sticks.r = Math.max(-1, Math.min(1, sticks.r + (Math.random() - 0.5) * j));
            sticks.p = Math.max(-1, Math.min(1, sticks.p + (Math.random() - 0.5) * j));
            sticks.y = Math.max(-1, Math.min(1, sticks.y + (Math.random() - 0.5) * j * 0.8));
        }

        // Low-HP damaged prop imbalance wobble
        if (bomb.hp < 35 && quad.armed && quad.omega) {
            quad.omega[0] += (Math.random() - 0.5) * dt * 2.4;
            quad.omega[2] += (Math.random() - 0.5) * dt * 1.8;
        }

        // 3. Configurable Hit % + Speed/Jink-scaled incoming gunfire from hostile crowd / police
        if (quad.armed && bomb.armTime > 1.2 && war.hostileCount > 0 && war.closestThreat && war.closestThreat.dist < 105) {
            bomb.shotTimer -= dt;
            if (bomb.shotTimer <= 0) {
                const cadence = Math.max(0.18, (1.35 - Math.min(8, war.hostileCount) * 0.12) * wInfo.cadenceMult);
                bomb.shotTimer = cadence * (0.75 + Math.random() * 0.5);
                Atomics.add(sabI32, SAB.WAR_SHOT_SEQ, 1);

                const angRate = quad.omega ? Math.hypot(quad.omega[0], quad.omega[1], quad.omega[2]) : 0;
                const hitRes = invasion
                    ? invasion.rollGunfireHit(bomb.hitPct, spd, angRate, war.closestThreat.dist, war.closestThreat.type)
                    : { isHit: false, isNearMiss: true, dmg: 0 };

                if (hitRes.isHit) {
                    bomb.hp = Math.max(0, bomb.hp - hitRes.dmg);
                    Atomics.add(sabI32, SAB.WAR_HIT_SEQ, 1);
                    if (quad.omega) {
                        quad.omega[0] += (Math.random() - 0.5) * 3.2;
                        quad.omega[1] += (Math.random() - 0.5) * 3.2;
                        quad.omega[2] += (Math.random() - 0.5) * 2.2;
                    }
                } else {
                    const baseAz = sabF32[SAB.WAR_THREAT_AZ_DEG] || 0;
                    let trAz = baseAz + (Math.random() - 0.5) * 56.0;
                    if (trAz > 180) trAz -= 360;
                    if (trAz < -180) trAz += 360;
                    sabF32[SAB.WAR_TRACER_AZ_DEG] = trAz;
                    Atomics.add(sabI32, SAB.WAR_NEAR_MISS_SEQ, 1);
                }
            }
        }

        // 4. Mid-air AA airburst flak bursts disabled (avoid obstructing FPV view)

        sabF32[SAB.WAR_DRONE_HP] = bomb.hp;

        // 5. Mid-air shootdown cook-off detonation
        if (bomb.hp <= 0 && !bomb.shotDown) {
            bomb.shotDown = true;
            Atomics.store(sabI32, SAB.WAR_SHOTDOWN, 1);
            detonateBomb([quad.pos[0], quad.pos[1], quad.pos[2]], [0, 0, 1], basis.forward);
            return true;
        }
        return false;
    }

    function onFpvCameraHook(camFramePtrBig) {
        hookCalls++;
        if (!sabI32 || !sabF32 || !wasmMem) return 0;

        syncConfigFromSab();

        const enabled = Atomics.load(sabI32, SAB.FPV_ENABLED) === 1;
        const ready = Atomics.load(sabI32, SAB.WORLD_READY) === 1;
        if (ready) readyFrames++;
        if (!enabled || !ready) {
            Atomics.store(sabI32, SAB.TEL_ACTIVE, 0);
            Atomics.store(sabI32, SAB.TEL_HOOK_CALLS, hookCalls);
            return 0;
        }

        const now = performance.now();
        const dt = lastHookMs > 0 ? Math.min(0.05, Math.max(0.0005, (now - lastHookMs) * 0.001)) : 0.016;
        lastHookMs = now;
        fpsAccum += dt;
        fpsFrames++;
        if (fpsAccum >= 0.25) {
            measuredFps = fpsFrames / fpsAccum;
            fpsAccum = 0;
            fpsFrames = 0;
        }

        const sticks = {
            t: sabF32[SAB.STICK_T],
            y: sabF32[SAB.STICK_Y],
            p: sabF32[SAB.STICK_P],
            r: sabF32[SAB.STICK_R],
            arm: Atomics.load(sabI32, SAB.ARMED_CMD) === 1,
        };

        let basis;
        let focusPos;
        let phaseNorm = 0;

        const exp = (typeof wasmExports !== 'undefined' && wasmExports) ? wasmExports : wasmExp;
        if (readyFrames >= 150 && (bomb.wantedTickCnt++ % 8) === 0) {
            syncWantedSystem(exp);
        }

        if (isBomb) {
            if (bomb.phase === 0) {
                const prev = [quad.pos[0], quad.pos[1], quad.pos[2]];
                const gz = probeGroundZ(quad.pos[0], quad.pos[1], quad.pos[2]);
                const wasArmed = quad.armed;
                const spdNow = Math.hypot(quad.vel[0], quad.vel[1], quad.vel[2]);
                const preBasis = quad.getCameraBasis(16.0 / 9.0);
                const activeStars = Math.max(bomb.wantedStars, Math.max(0, Atomics.load(sabI32, SAB.CFG_WANTED_OVERRIDE)));

                if (readyFrames >= 180 && Atomics.load(sabI32, SAB.CFG_HOSTILE_AI) === 1 && activeStars > 0 && exp) {
                    if (invasion) {
                        if (bomb.wantedPrevStars === 0 && activeStars >= 1) {
                            bomb.combatSec = 0;
                        }
                        if (quad.armed) bomb.combatSec += dt;
                        const invRes = invasion.update(dt, bomb.combatSec, bomb.count);
                        if (activeStars > invRes.wave) {
                            invasion.wave = Math.min(5, activeStars);
                            invasion.manualWaveFloor = Math.max(invasion.manualWaveFloor, invasion.wave);
                            Atomics.add(sabI32, SAB.WAR_WAVE_BANNER_SEQ, 1);
                            enqueueMilitaryColumn(true);
                        } else if (invRes.escalated) {
                            Atomics.add(sabI32, SAB.WAR_WAVE_BANNER_SEQ, 1);
                            enqueueMilitaryColumn(true);
                            if (Atomics.load(sabI32, SAB.CFG_WANTED_OVERRIDE) < 0 && invRes.wave > bomb.wantedStars) {
                                setNativeWantedLevel(exp, invRes.wave, quad.pos);
                                bomb.wantedStars = invRes.wave;
                                Atomics.store(sabI32, SAB.WAR_WANTED_STARS, invRes.wave);
                            }
                        }
                        Atomics.store(sabI32, SAB.WAR_WAVE_NUM, invasion.wave);
                    }
                    if ((bomb.aiTickCnt++ % 8) === 0) {
                        updateWarzoneAI(exp, now, preBasis);
                    }
                    stepWarzoneDefenses(dt, now, spdNow, sticks, preBasis);
                } else {
                    if (bomb.wantedPrevStars > 0 && activeStars === 0 && invasion) {
                        invasion.reset();
                        war.queue.length = 0;
                        Atomics.store(sabI32, SAB.WAR_WAVE_NUM, 1);
                    }
                    bomb.ewJam = 0;
                    sabF32[SAB.WAR_EW_JAM] = 0;
                    sabF32[SAB.WAR_DRONE_HP] = bomb.hp;
                    Atomics.store(sabI32, SAB.WAR_HOSTILE_CNT, 0);
                    Atomics.store(sabI32, SAB.WAR_MIL_CNT, 0);
                    Atomics.store(sabI32, SAB.WAR_THREAT_TYPE, 0);
                }
                bomb.wantedPrevStars = activeStars;

                if (bomb.phase === 0) {
                    quad.step(dt, sticks, gz);

                    if (quad.armed) {
                        if (!wasArmed) {
                            bomb.armTime = 0;
                            bomb.spawnOrigin = [quad.pos[0], quad.pos[1], quad.pos[2]];
                        } else {
                            bomb.armTime += dt;
                        }
                    } else {
                        bomb.armTime = 0;
                    }

                    const detSeq = Atomics.load(sabI32, SAB.CMD_DETONATE_SEQ);
                    const manualDet = detSeq !== bomb.lastDetSeq;
                    if (manualDet) bomb.lastDetSeq = detSeq;

                    if (manualDet && quad.armed) {
                        const bFwd = quad.getCameraBasis(16.0 / 9.0).forward;
                        detonateBomb([quad.pos[0], quad.pos[1], quad.pos[2]], [0, 0, 1], bFwd);
                    } else if (quad.armed && bomb.armTime > 0.35) {
                    const dx = quad.pos[0] - prev[0];
                    const dy = quad.pos[1] - prev[1];
                    const dz = quad.pos[2] - prev[2];
                    const dLen = Math.hypot(dx, dy, dz);
                    const spd = Math.hypot(quad.vel[0], quad.vel[1], quad.vel[2]);
                    const distFromSpawn = Math.hypot(quad.pos[0] - bomb.spawnOrigin[0], quad.pos[1] - bomb.spawnOrigin[1], quad.pos[2] - bomb.spawnOrigin[2]);

                    if (spd > 1.8 || distFromSpawn > 1.5) {
                        let mx, my, mz;
                        if (dLen > 1e-4) {
                            mx = dx / dLen; my = dy / dLen; mz = dz / dLen;
                        } else if (spd > 1e-3) {
                            mx = quad.vel[0] / spd; my = quad.vel[1] / spd; mz = quad.vel[2] / spd;
                        } else {
                            const f = quad.getCameraBasis(16.0 / 9.0).forward;
                            mx = f[0]; my = f[1]; mz = f[2];
                        }

                        const fwdHit = castWorldProbe(
                            prev[0] - mx * 0.15, prev[1] - my * 0.15, prev[2] - mz * 0.15,
                            quad.pos[0] + mx * 0.50, quad.pos[1] + my * 0.50, quad.pos[2] + mz * 0.50,
                            63
                        );
                        if (fwdHit.hit) {
                            detonateBomb(fwdHit.pos, fwdHit.normal, [mx, my, mz]);
                        } else {
                            const downHit = castWorldProbe(
                                quad.pos[0], quad.pos[1], quad.pos[2],
                                quad.pos[0], quad.pos[1], quad.pos[2] - 0.50,
                                63
                            );
                            if (downHit.hit) {
                                detonateBomb(downHit.pos, downHit.normal, [mx, my, mz]);
                            } else if (quad.pos[2] <= cachedGroundZ + 0.55 && readyFrames >= 120) {
                                detonateBomb([quad.pos[0], quad.pos[1], Math.max(quad.pos[2], cachedGroundZ + 0.15)], [0, 0, 1], [mx, my, mz]);
                            }
                        }
                    }
                }
                }
                bomb.prevPos = [quad.pos[0], quad.pos[1], quad.pos[2]];
                basis = quad.getCameraBasis(16.0 / 9.0);
                focusPos = basis.pos;
                phaseNorm = 0;
            } else if (bomb.phase === 1) {
                // Phase 1: PEELBACK (1.15s) pulling back cleanly from explosion
                bomb.t += dt;
                const u = Math.min(1.0, bomb.t / 1.15);
                phaseNorm = u;
                const dist = 2.0 + (bomb.peelMaxDist - 2.0) * (1.0 - Math.pow(1.0 - u, 3));
                const shakeAmp = Math.exp(-bomb.t * 4.5) * 0.55;
                const camPos = [
                    bomb.impactPos[0] + bomb.peelDir[0] * dist + (Math.random() - 0.5) * shakeAmp,
                    bomb.impactPos[1] + bomb.peelDir[1] * dist + (Math.random() - 0.5) * shakeAmp,
                    bomb.impactPos[2] + bomb.peelDir[2] * dist + (Math.random() - 0.5) * shakeAmp,
                ];
                basis = makeLookAtBasis(camPos, [bomb.impactPos[0], bomb.impactPos[1], bomb.impactPos[2] + 1.2], 108, 16.0 / 9.0);
                focusPos = bomb.impactPos;
                if (bomb.t >= 1.15) {
                    bomb.phase = 2;
                    bomb.t = 0;
                }
            } else if (bomb.phase === 2) {
                // Phase 2: STATIC (0.70s) compute nearby sky respawn within clear view of carnage
                bomb.t += dt;
                phaseNorm = Math.min(1.0, bomb.t / 0.70);
                if (bomb.t >= 0.30 && !bomb.respawnDone) {
                    spawnNearCarnage(bomb.impactPos[0], bomb.impactPos[1], bomb.impactPos[2]);
                }
                if (bomb.respawnDone) {
                    basis = quad.getCameraBasis(16.0 / 9.0);
                    focusPos = basis.pos;
                } else {
                    const camPos = [
                        bomb.impactPos[0] + bomb.peelDir[0] * bomb.peelMaxDist,
                        bomb.impactPos[1] + bomb.peelDir[1] * bomb.peelMaxDist,
                        bomb.impactPos[2] + bomb.peelDir[2] * bomb.peelMaxDist,
                    ];
                    basis = makeLookAtBasis(camPos, [bomb.impactPos[0], bomb.impactPos[1], bomb.impactPos[2] + 1.2], 108, 16.0 / 9.0);
                    focusPos = bomb.impactPos;
                }
                if (bomb.t >= 0.70) {
                    bomb.phase = 3;
                    bomb.t = 0;
                    if (sticks.arm) {
                        quad.armed = true;
                        quad.spawnLocked = false;
                        quad.needDisarmLow = false;
                        bomb.armTime = 0;
                        bomb.spawnOrigin = [quad.pos[0], quad.pos[1], quad.pos[2]];
                    }
                }
            } else {
                // Phase 3: RECONNECT (0.35s) live flight while static snow clears
                bomb.t += dt;
                phaseNorm = Math.min(1.0, bomb.t / 0.35);
                const gz = probeGroundZ(quad.pos[0], quad.pos[1], quad.pos[2]);
                quad.step(dt, sticks, gz);
                basis = quad.getCameraBasis(16.0 / 9.0);
                focusPos = basis.pos;
                if (bomb.t >= 0.35) {
                    bomb.phase = 0;
                    bomb.t = 0;
                    bomb.prevPos = [quad.pos[0], quad.pos[1], quad.pos[2]];
                }
            }

            Atomics.store(sabI32, SAB.BOMB_PHASE, bomb.phase);
            sabF32[SAB.BOMB_PHASE_T] = phaseNorm;
            Atomics.store(sabI32, SAB.BOMB_COUNT, bomb.count);
            sabF32[SAB.BOMB_DIST_M] = bomb.count > 0
                ? Math.hypot(quad.pos[0] - bomb.impactPos[0], quad.pos[1] - bomb.impactPos[1], quad.pos[2] - bomb.impactPos[2])
                : 0;
        } else {
            const gz = probeGroundZ(quad.pos[0], quad.pos[1], quad.pos[2]);
            quad.step(dt, sticks, gz);
            basis = quad.getCameraBasis(16.0 / 9.0);
            focusPos = basis.pos;
        }

        if (Atomics.load(sabI32, SAB.CFG_HEADTRACK) === 1 && !(isBomb && (bomb.phase === 1 || bomb.phase === 2))) {
            basis = applyHeadTrack(
                basis,
                sabF32[SAB.POSE_YAW_DEG] || 0,
                sabF32[SAB.POSE_PITCH_DEG] || 0,
                sabF32[SAB.POSE_ROLL_DEG] || 0
            );
        }

        const cfPtr = Number(camFramePtrBig);
        const buf = wasmMem.buffer;

        // Write RAGE camFrame:
        // +0x10 = Right (vec4), +0x20 = Forward (vec4), +0x30 = Up (vec4), +0x40 = Pos (vec4)
        // +0x70 = VerticalFOV deg, +0x74 = NearClip, +0x78 = FarClip
        if (cfPtr > 0x10000 && cfPtr + 0x80 < buf.byteLength) {
            const f32 = new Float32Array(buf, cfPtr, 32);
            f32[4]  = basis.right[0];   f32[5]  = basis.right[1];   f32[6]  = basis.right[2];   f32[7]  = 0.0;
            f32[8]  = basis.forward[0]; f32[9]  = basis.forward[1]; f32[10] = basis.forward[2]; f32[11] = 0.0;
            f32[12] = basis.up[0];      f32[13] = basis.up[1];      f32[14] = basis.up[2];      f32[15] = 0.0;
            f32[16] = basis.pos[0];     f32[17] = basis.pos[1];     f32[18] = basis.pos[2];     f32[19] = 1.0;
            f32[28] = basis.vfovDeg;
            f32[29] = 0.15;
            f32[30] = 4500.0;
        }

        // Keep GTA V world streaming centered on active focus (CFocusEntityMgr static globals)
        if (0x164E3C0 < buf.byteLength) {
            new Int32Array(buf, 0x164E390, 1)[0] = 2; // FOCUS_OVERRIDE_POS
            const fPos = new Float32Array(buf, 0x164E3A0, 4);
            fPos[0] = focusPos[0]; fPos[1] = focusPos[1]; fPos[2] = focusPos[2]; fPos[3] = 0.0;
            const fVel = new Float32Array(buf, 0x164E3B0, 4);
            fVel[0] = (isBomb && (bomb.phase === 1 || bomb.phase === 2)) ? 0.0 : quad.vel[0];
            fVel[1] = (isBomb && (bomb.phase === 1 || bomb.phase === 2)) ? 0.0 : quad.vel[1];
            fVel[2] = (isBomb && (bomb.phase === 1 || bomb.phase === 2)) ? 0.0 : quad.vel[2];
            fVel[3] = 0.0;
        }

        // Publish telemetry to SAB for 1080p OSD overlay
        sabF32[SAB.TEL_POS_X] = basis.pos[0];
        sabF32[SAB.TEL_POS_Y] = basis.pos[1];
        sabF32[SAB.TEL_POS_Z] = basis.pos[2];
        sabF32[SAB.TEL_VEL_X] = quad.vel[0];
        sabF32[SAB.TEL_VEL_Y] = quad.vel[1];
        sabF32[SAB.TEL_VEL_Z] = quad.vel[2];
        sabF32[SAB.TEL_ROLL_DEG] = basis.rollDeg;
        sabF32[SAB.TEL_PITCH_DEG] = basis.pitchDeg;
        sabF32[SAB.TEL_YAW_DEG] = basis.yawDeg;
        sabF32[SAB.TEL_SPEED_KMH] = basis.speedKmh;
        sabF32[SAB.TEL_ALT_AGL] = Math.max(0, basis.pos[2] - quad.lastGroundZ);
        sabF32[SAB.TEL_GROUND_Z] = quad.lastGroundZ;
        sabF32[SAB.TEL_THR_OUT] = quad.thrOut;
        sabF32[SAB.TEL_GFORCE] = quad.gForce;
        sabF32[SAB.TEL_VBAT] = quad.vbat;
        sabF32[SAB.TEL_WASM_FPS] = measuredFps;
        sabF32[SAB.TEL_FLIGHT_SEC] = quad.flightSec;
        if (isLiftoff) {
            sabF32[SAB.TEL_AMPS] = quad.amps || 0;
            sabF32[SAB.TEL_MAH_DRAWN] = quad.mahDrawn || 0;
            sabF32[SAB.TEL_VCELL] = quad.vCell || 4.2;
            sabF32[SAB.TEL_PROPWASH_LVL] = quad.propwashLvl || 0;
            sabF32[SAB.TEL_M1_RPM] = quad.motorRpm[0] || 0;
            sabF32[SAB.TEL_M2_RPM] = quad.motorRpm[1] || 0;
            sabF32[SAB.TEL_M3_RPM] = quad.motorRpm[2] || 0;
            sabF32[SAB.TEL_M4_RPM] = quad.motorRpm[3] || 0;
        }
        Atomics.store(sabI32, SAB.TEL_ACTIVE, 1);
        Atomics.store(sabI32, SAB.TEL_ARMED, quad.armed ? 1 : 0);
        Atomics.store(sabI32, SAB.TEL_CRASHED, quad.crashed ? 1 : 0);
        Atomics.store(sabI32, SAB.TEL_NEED_DISARM_LOW, quad.needDisarmLow ? 1 : 0);
        Atomics.store(sabI32, SAB.TEL_HOOK_CALLS, hookCalls);
        Atomics.add(sabI32, SAB.TEL_SEQ, 1);
        return 1;
    }

    const start = () => {
        const bc = new BroadcastChannel('game-progress');
        self.Module = {
            instantiateWasm: (imports, done) => {
                if (imports && imports.env) {
                    if (imports.env.memory) wasmMem = imports.env.memory;
                    const origInt = imports.env.wasm_module_int_js;
                    imports.env.wasm_module_int_js = (namePtr, defVal) => {
                        if (defVal === FPV_MAGIC) return onFpvCameraHook(namePtr);
                        return origInt ? origInt(namePtr, defVal) : defVal;
                    };
                }
                const buffered = async () => {
                    const res = await fetchWasm();
                    const total = +(res.headers.get('X-Uncompressed-Length') || res.headers.get('Content-Length')) || 0;
                    const reader = res.body.getReader(), chunks = [];
                    let got = 0;
                    for (;;) {
                        const { done: end, value } = await reader.read();
                        if (end) break;
                        chunks.push(value);
                        got += value.length;
                        bc.postMessage({ pct: total ? 20 * got / total : 0, label: 'Loading GTA V Engine (' + (got / 1048576 | 0) + ' MB)' });
                    }
                    const bytes = new Uint8Array(got);
                    let o = 0;
                    for (const c of chunks) { bytes.set(c, o); o += c.length; }
                    bc.postMessage({ pct: 20, label: 'Compiling WASM + FPV Hooks' });
                    return WebAssembly.instantiate(bytes, imports);
                };
                const streaming = async () => {
                    const res = await fetchWasm();
                    const total = +(res.headers.get('X-Uncompressed-Length') || res.headers.get('Content-Length')) || 0;
                    const counter = res.clone().body.getReader();
                    (async () => {
                        let got = 0;
                        for (;;) {
                            const { done: end, value } = await counter.read();
                            if (end) break;
                            got += value.length;
                            bc.postMessage({ pct: total ? 20 * got / total : 0, label: 'Loading GTA V Engine (' + (got / 1048576 | 0) + ' MB)' });
                        }
                        bc.postMessage({ pct: 20, label: 'Compiling WASM + FPV Hooks' });
                    })().catch(() => {});
                    return WebAssembly.instantiateStreaming(res, imports);
                };
                (async () => {
                    let r;
                    try { r = await streaming(); }
                    catch (e) { console.warn('streaming instantiation failed:', e); r = await buffered(); }
                    wasmExp = r.instance.exports;
                    if (!wasmMem && wasmExp.memory) wasmMem = wasmExp.memory;
                    bc.postMessage({ pct: 22, label: 'Starting Los Santos FPV Engine' });
                    done(r.instance, r.module);
                })().catch((e) => { bc.postMessage({ error: 'engine download failed: ' + e }); });
                return {};
            },
            canvas: m.canvas,
            arguments: m.args,
            wgpuWorker: gpu,
            ioWorker: io,
            fullConsole: !!m.fullConsole,
            remoteLog: !!m.remoteLog,
            wgpuShaderUrl: B + '/shaders',
            wgpuShotEvery: m.shotEvery,
            keepThreads: m.keepThreads | 0,
            mainScriptUrlOrBlob: B + '/game.js' + ((m.fullConsole || m.remoteLog) ? '?' + [m.fullConsole ? 'console=1' : '', m.remoteLog ? 'log=1' : ''].filter(Boolean).join('&') : ''),
            locateFile: (p) => B + '/' + p,
            onExit: (code) => { console.error('EXIT ' + code); self.__log?.('EXIT ' + code); self.__logFlush?.(); if (code) self.__crash?.('exit', 'EXIT ' + code); },
            onAbort: (what) => { console.error('ABORT ' + what); self.__log?.('ABORT ' + what); self.__logFlush?.(); self.__crash?.('abort', 'ABORT ' + what); },
            preRun: [() => {
                if (typeof FS === 'undefined' || typeof addRunDependency !== 'function' || typeof indexedDB === 'undefined') return;
                addRunDependency('userdata');
                let finished = false;
                const finish = (note) => { if (finished) return; finished = true; self.__log?.('[loader] userdata: ' + note); self.__logFlush?.(); removeRunDependency('userdata'); };
                setTimeout(() => finish('timed out'), 8000);
                try {
                    const r = indexedDB.open('gta5-userdata', 1);
                    r.onupgradeneeded = () => r.result.createObjectStore('files');
                    r.onerror = () => finish('IndexedDB unavailable: ' + r.error);
                    r.onsuccess = () => {
                        let n = 0, bytes = 0;
                        try {
                            const req = r.result.transaction('files', 'readonly').objectStore('files').openCursor();
                            req.onerror = () => finish('read failed: ' + req.error);
                            req.onsuccess = () => {
                                const c = req.result;
                                if (!c) { finish('restored ' + n + ' file(s), ' + bytes + ' bytes'); return; }
                                const path = String(c.key);
                                try {
                                    if (path.startsWith('/userdata/') && c.value && c.value.data) {
                                        FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
                                        FS.writeFile(path, c.value.data);
                                        FS.utime(path, c.value.mtime, c.value.mtime);
                                        n++; bytes += c.value.data.length;
                                    }
                                } catch (e) { self.__log?.('[loader] userdata: ' + path + ' not restored: ' + e); }
                                c.continue();
                            };
                        } catch (e) { finish('read failed: ' + e); }
                    };
                } catch (e) { finish('failed: ' + e); }
            }],
        };
        importScripts(B + '/game.js');
    };
    gpu.onerror = (e) => console.error('gpu worker failed to load: ' + e.message);
};
