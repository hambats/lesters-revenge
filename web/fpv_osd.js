// GTA5 FPV Sim 1080p OSD + In-Goggle 5-Way Joystick Drone Settings Menu + Rotor Synth.
(function (global) {
    'use strict';

    const { SAB, MODES, CRASH_MODES, WEATHERS, PRESETS, SPOTS, betaflightRate, clamp } = global.FpvPhysics;
    const LT = global.LiftoffPhysics || null;
    const INV = global.FpvInvasion || null;
    const WAVE_NAMES = ['RECON LOCKDOWN', 'ARMORED CONVOY', 'AIR ASSAULT', 'SHOCK & AWE', 'TOTAL OCCUPATION'];

    // Goggles 3 hardware evdev keycodes sent via G3KY -> WebSocket:
    // Up=103, Down=108, Left=105, Right=106, Enter(5D click)=28, Back=158
    const EV_UP = 103, EV_DOWN = 108, EV_LEFT = 105, EV_RIGHT = 106, EV_ENTER = 28, EV_BACK = 158;

    const RATE_PRESETS = [
        { name: 'CINEMATIC 320',  center: 90,  max: 320,  yawCenter: 40,  yawMax: 150, rc: 0.70, sup: 0.56, exp: 0.55, yawRc: 0.35, yawSup: 0.45, yawExp: 0.45 },
        { name: 'SOFT 480',       center: 120, max: 480,  yawCenter: 55,  yawMax: 210, rc: 0.85, sup: 0.65, exp: 0.50, yawRc: 0.45, yawSup: 0.50, yawExp: 0.45 },
        { name: 'FREESTYLE 720',  center: 180, max: 720,  yawCenter: 75,  yawMax: 300, rc: 1.05, sup: 0.72, exp: 0.45, yawRc: 0.52, yawSup: 0.55, yawExp: 0.40 },
        { name: 'FAST 900',       center: 220, max: 900,  yawCenter: 95,  yawMax: 380, rc: 1.25, sup: 0.74, exp: 0.40, yawRc: 0.62, yawSup: 0.60, yawExp: 0.35 },
        { name: 'RACE 1080',      center: 260, max: 1080, yawCenter: 115, yawMax: 460, rc: 1.45, sup: 0.76, exp: 0.35, yawRc: 0.72, yawSup: 0.62, yawExp: 0.30 },
    ];

    class RotorAudio {
        constructor() {
            this.ctx = null;
            this.gain = null;
            this.oscs = [];
            this.staticGain = null;
            this.staticSrc = null;
            this.enabled = true;
            this.volume = 0.25;
            this.started = false;
        }
        resume() {
            if (!this.enabled) return;
            if (!this.ctx) {
                const AC = global.AudioContext || global.webkitAudioContext;
                if (!AC) return;
                this.ctx = new AC();
                this.gain = this.ctx.createGain();
                this.gain.gain.value = 0.0;
                const filt = this.ctx.createBiquadFilter();
                filt.type = 'lowpass';
                filt.frequency.value = 650;
                this.gain.connect(filt);
                filt.connect(this.ctx.destination);
                this.filter = filt;
                for (let i = 0; i < 4; i++) {
                    const osc = this.ctx.createOscillator();
                    const g = this.ctx.createGain();
                    osc.type = i % 2 === 0 ? 'sawtooth' : 'triangle';
                    osc.frequency.value = 95 + i * 7;
                    g.gain.value = 0.22;
                    osc.connect(g);
                    g.connect(this.gain);
                    osc.start();
                    this.oscs.push(osc);
                }

                // Looping band-passed white-noise buffer for analog FPV VTX static hiss
                const sr = this.ctx.sampleRate || 48000;
                const nBuf = this.ctx.createBuffer(1, sr * 2, sr);
                const ch = nBuf.getChannelData(0);
                for (let k = 0; k < ch.length; k++) ch[k] = Math.random() * 2 - 1;
                const nSrc = this.ctx.createBufferSource();
                nSrc.buffer = nBuf;
                nSrc.loop = true;
                const bp = this.ctx.createBiquadFilter();
                bp.type = 'bandpass';
                bp.frequency.value = 1850;
                bp.Q.value = 0.65;
                const sg = this.ctx.createGain();
                sg.gain.value = 0.0;
                nSrc.connect(bp);
                bp.connect(sg);
                sg.connect(this.ctx.destination);
                nSrc.start();
                this.staticSrc = nSrc;
                this.staticGain = sg;

                this.started = true;
            }
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
        }
        setStaticLevel(level) {
            if (!this.started || !this.ctx || !this.staticGain) return;
            const lv = (!this.enabled || level <= 0.01) ? 0.0 : clamp(level, 0.0, 1.0) * 0.22 * this.volume;
            this.staticGain.gain.setTargetAtTime(lv, this.ctx.currentTime, 0.025);
        }
        playExplosion() {
            if (!this.enabled || !this.ctx) return;
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
            const now = this.ctx.currentTime;
            // Sub-bass punch drop 125 Hz -> 28 Hz
            const sub = this.ctx.createOscillator();
            const subG = this.ctx.createGain();
            sub.type = 'sine';
            sub.frequency.setValueAtTime(125, now);
            sub.frequency.exponentialRampToValueAtTime(28, now + 0.55);
            subG.gain.setValueAtTime(0.45 * this.volume, now);
            subG.gain.exponentialRampToValueAtTime(0.001, now + 0.85);
            sub.connect(subG);
            subG.connect(this.ctx.destination);
            sub.start(now);
            sub.stop(now + 0.9);

            // Low-passed roar burst for 1.2s
            const sr = this.ctx.sampleRate || 48000;
            const len = Math.floor(sr * 1.2);
            const buf = this.ctx.createBuffer(1, len, sr);
            const d = buf.getChannelData(0);
            for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
            const src = this.ctx.createBufferSource();
            src.buffer = buf;
            const lp = this.ctx.createBiquadFilter();
            lp.type = 'lowpass';
            lp.frequency.setValueAtTime(950, now);
            lp.frequency.exponentialRampToValueAtTime(140, now + 1.15);
            const g = this.ctx.createGain();
            g.gain.setValueAtTime(0.40 * this.volume, now);
            g.gain.exponentialRampToValueAtTime(0.001, now + 1.2);
            src.connect(lp);
            lp.connect(g);
            g.connect(this.ctx.destination);
            src.start(now);
            src.stop(now + 1.2);
        }
        playGunshot() {
            if (!this.enabled || !this.ctx) return;
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
            const now = this.ctx.currentTime;
            const sr = this.ctx.sampleRate || 48000;
            const len = Math.floor(sr * 0.08);
            const buf = this.ctx.createBuffer(1, len, sr);
            const d = buf.getChannelData(0);
            for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (sr * 0.018));
            const src = this.ctx.createBufferSource();
            src.buffer = buf;
            const bp = this.ctx.createBiquadFilter();
            bp.type = 'bandpass';
            bp.frequency.setValueAtTime(1400 + Math.random() * 500, now);
            bp.Q.value = 1.2;
            const g = this.ctx.createGain();
            g.gain.setValueAtTime(0.14 * this.volume, now);
            src.connect(bp); bp.connect(g); g.connect(this.ctx.destination);
            src.start(now);
        }
        playHit() {
            if (!this.enabled || !this.ctx) return;
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
            const now = this.ctx.currentTime;
            const osc = this.ctx.createOscillator();
            const g = this.ctx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(420, now);
            osc.frequency.exponentialRampToValueAtTime(110, now + 0.09);
            g.gain.setValueAtTime(0.32 * this.volume, now);
            g.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
            osc.connect(g); g.connect(this.ctx.destination);
            osc.start(now); osc.stop(now + 0.12);
        }
        playNearMiss() {
            if (!this.enabled || !this.ctx) return;
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
            const now = this.ctx.currentTime;
            const sr = this.ctx.sampleRate || 48000;
            const len = Math.floor(sr * 0.13);
            const buf = this.ctx.createBuffer(1, len, sr);
            const d = buf.getChannelData(0);
            for (let i = 0; i < len; i++) {
                const env = i < sr * 0.015 ? 1.0 : Math.exp(-(i - sr * 0.015) / (sr * 0.032));
                d[i] = (Math.random() * 2 - 1) * env;
            }
            const src = this.ctx.createBufferSource();
            src.buffer = buf;
            const bp = this.ctx.createBiquadFilter();
            bp.type = 'bandpass';
            bp.frequency.setValueAtTime(3800 + Math.random() * 700, now);
            bp.frequency.exponentialRampToValueAtTime(680, now + 0.12);
            bp.Q.value = 1.8;
            const g = this.ctx.createGain();
            g.gain.setValueAtTime(0.20 * this.volume, now);
            g.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
            src.connect(bp); bp.connect(g); g.connect(this.ctx.destination);
            src.start(now);
        }
        playFlak() {
            if (!this.enabled || !this.ctx) return;
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
            const now = this.ctx.currentTime;
            const sr = this.ctx.sampleRate || 48000;
            const len = Math.floor(sr * 0.35);
            const buf = this.ctx.createBuffer(1, len, sr);
            const d = buf.getChannelData(0);
            for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (sr * 0.08));
            const src = this.ctx.createBufferSource();
            src.buffer = buf;
            const lp = this.ctx.createBiquadFilter();
            lp.type = 'lowpass';
            lp.frequency.setValueAtTime(720, now);
            lp.frequency.exponentialRampToValueAtTime(160, now + 0.32);
            const g = this.ctx.createGain();
            g.gain.setValueAtTime(0.28 * this.volume, now);
            src.connect(lp); lp.connect(g); g.connect(this.ctx.destination);
            src.start(now);
        }
        playStarGain() {
            if (!this.enabled || !this.ctx) return;
            if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
            const now = this.ctx.currentTime;
            const osc = this.ctx.createOscillator();
            const g = this.ctx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(520, now);
            osc.frequency.setValueAtTime(780, now + 0.06);
            g.gain.setValueAtTime(0.14 * this.volume, now);
            g.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
            osc.connect(g); g.connect(this.ctx.destination);
            osc.start(now); osc.stop(now + 0.18);
        }
        update(armed, thr, speedKmh, rpms, propwash) {
            if (!this.started || !this.ctx || !this.gain) return;
            if (!this.enabled || !armed) {
                this.gain.gain.setTargetAtTime(0.0, this.ctx.currentTime, 0.04);
                return;
            }
            const t = clamp(thr, 0.04, 1.0);
            const hasRpms = rpms && (rpms[0] > 50 || rpms[1] > 50 || rpms[2] > 50 || rpms[3] > 50);
            for (let i = 0; i < 4; i++) {
                let hz;
                if (hasRpms) {
                    const normRpm = clamp(rpms[i] / 28000, 0.05, 1.45);
                    hz = 95 + normRpm * 340 + (propwash || 0) * (i % 2 === 0 ? 28 : -22);
                } else {
                    const baseHz = 110 + t * 340 + Math.min(80, speedKmh * 0.35);
                    hz = baseHz * (0.96 + i * 0.028);
                }
                this.oscs[i].frequency.setTargetAtTime(hz, this.ctx.currentTime, 0.03);
            }
            this.filter.frequency.setTargetAtTime(420 + t * 1400 + (propwash || 0) * 320, this.ctx.currentTime, 0.04);
            this.gain.gain.setTargetAtTime((0.03 + t * 0.14) * this.volume, this.ctx.currentTime, 0.04);
        }
    }

    class FpvMenuAndOsd {
        constructor(canvas, sabI32, sabF32, opts = {}) {
            this.canvas = canvas;
            this.ctx = canvas.getContext('2d');
            this.sabI32 = sabI32;
            this.sabF32 = sabF32;
            this.engineMode = opts.engineMode === 'liftoff' ? 'liftoff' : 'standard';
            this.isLiftoff = this.engineMode === 'liftoff' && !!LT;
            this.bombMode = !!opts.bombMode;
            this.calibration = opts.calibration || null;
            this.tabs = this.isLiftoff
                ? ['FLIGHT', 'RATES', 'PID', 'CAMERA', 'WORLD', 'CTRL']
                : ['FLIGHT', 'RATES', 'DRONE', 'CAMERA', 'WORLD', 'CTRL'];

            this.menuOpen = false;
            this.tabIdx = 0;
            this.rowIdx = 0;
            this.showOsd = true;
            this.showLadder = true;
            this.vtxStatic = false;
            this.stereoMode = true;
            this.stereoIpd = 1.0;
            this.stereoConv = 0.02;
            this.onStereoChange = null;
            this._stereoBc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('fpv-stereo') : null;

            this.presetIdx = 0;
            this.blueprintIdx = 0;
            this.ratePresetIdx = 2;
            this.spotIdx = this.bombMode ? 1 : 0;
            this.timeHour = 17;
            this.timeMin = 30;
            this.weatherIdx = 0;
            this.hideGtaHud = true;
            this.osdOpacity = 0.92;
            this.toast = '';
            this.toastUntil = 0;
            this._lastImpactSeq = 0;
            this._lastHitSeq = 0;
            this._lastShotSeq = 0;
            this._lastWaveBannerSeq = 0;
            this._lastWantedStars = 0;
            this._waveBannerUntil = 0;
            this._waveBannerWave = 1;
            this._staticTiles = [];

            this.audio = new RotorAudio();
            if (this.isLiftoff) {
                this._applyBlueprintValues(0, false);
            } else {
                this._applyPresetValues(0, false);
            }
            this._publishStereo(false);
            this._loadSavedProfile();
        }

        _publishStereo(notifyBridge = true) {
            Atomics.store(this.sabI32, SAB.CFG_STEREO, this.stereoMode ? 1 : 0);
            this.sabF32[SAB.CFG_STEREO_IPD] = this.stereoIpd;
            this.sabF32[SAB.CFG_STEREO_CONV] = this.stereoConv;
            if (this._stereoBc) {
                this._stereoBc.postMessage({
                    stereo: !!this.stereoMode,
                    ipd: this.stereoIpd,
                    conv: this.stereoConv,
                });
            }
            if (notifyBridge && this.onStereoChange) this.onStereoChange(!!this.stereoMode);
        }

        setStereoMode(enabled) {
            this.stereoMode = !!enabled;
            this._publishStereo(true);
        }

        notify(msg, sec = 2.5) {
            this.toast = msg;
            this.toastUntil = performance.now() + sec * 1000;
        }

        _syncConfigToSab() {
            const p = PRESETS[this.presetIdx];
            // Only overwrite if untouched; individual setters update SAB directly
            Atomics.store(this.sabI32, SAB.CFG_PRESET, this.presetIdx);
            return p;
        }

        _applyPresetValues(idx, announce = true) {
            this.presetIdx = clamp(idx | 0, 0, PRESETS.length - 1);
            const p = PRESETS[this.presetIdx];
            Atomics.store(this.sabI32, SAB.CFG_PRESET, this.presetIdx);
            Atomics.store(this.sabI32, SAB.CFG_MODE, p.mode);
            this.sabF32[SAB.CFG_RC_RATE] = p.rcRate;
            this.sabF32[SAB.CFG_SUPER_RATE] = p.superRate;
            this.sabF32[SAB.CFG_EXPO] = p.expo;
            this.sabF32[SAB.CFG_YAW_RC] = p.yawRc;
            this.sabF32[SAB.CFG_YAW_SUPER] = p.yawSuper;
            this.sabF32[SAB.CFG_YAW_EXPO] = p.yawExpo;
            this.sabF32[SAB.CFG_TWR] = p.twr;
            this.sabF32[SAB.CFG_MASS] = p.mass;
            this.sabF32[SAB.CFG_DRAG] = p.drag;
            this.sabF32[SAB.CFG_TILT_DEG] = p.tilt;
            this.sabF32[SAB.CFG_HFOV_DEG] = p.hfov;
            this.sabF32[SAB.CFG_ANGLE_MAX] = p.angleMax;
            Atomics.store(this.sabI32, SAB.CFG_AIRMODE, p.airmode);
            this.sabF32[SAB.CFG_RATE_TAU] = p.rateTau;
            if (this.sabF32[SAB.CFG_GRAV_SCALE] <= 0.1) this.sabF32[SAB.CFG_GRAV_SCALE] = 1.0;
            if (announce) this.notify('PRESET: ' + p.name);
        }

        _applyBlueprintValues(idx, announce = true) {
            if (!LT) return;
            this.blueprintIdx = clamp(idx | 0, 0, LT.LIFTOFF_BLUEPRINTS.length - 1);
            const bp = LT.LIFTOFF_BLUEPRINTS[this.blueprintIdx];
            const twr = (4.0 * bp.maxMotorN) / (bp.mass * 9.81);
            Atomics.store(this.sabI32, SAB.LT_BLUEPRINT, this.blueprintIdx);
            Atomics.store(this.sabI32, SAB.LT_RATE_MODEL, bp.rateModel);
            Atomics.store(this.sabI32, SAB.CFG_MODE, 0);
            this.sabF32[SAB.LT_CENTER_SENS] = bp.centerSens;
            this.sabF32[SAB.LT_MAX_RATE] = bp.maxRate;
            this.sabF32[SAB.LT_YAW_CENTER] = Math.round(bp.centerSens * 0.42);
            this.sabF32[SAB.LT_YAW_MAX] = Math.round(bp.maxRate * 0.42);
            this.sabF32[SAB.CFG_RC_RATE] = bp.rcRate;
            this.sabF32[SAB.CFG_SUPER_RATE] = bp.superRate;
            this.sabF32[SAB.CFG_EXPO] = bp.expo;
            this.sabF32[SAB.CFG_YAW_RC] = +(bp.rcRate * 0.50).toFixed(2);
            this.sabF32[SAB.CFG_YAW_SUPER] = +(bp.superRate * 0.78).toFixed(2);
            this.sabF32[SAB.CFG_YAW_EXPO] = +(Math.max(0.35, bp.expo)).toFixed(2);
            this.sabF32[SAB.LT_THR_MID] = 0.50;
            this.sabF32[SAB.LT_THR_EXPO] = 0.00;
            this.sabF32[SAB.LT_PID_P] = bp.pidP;
            this.sabF32[SAB.LT_PID_I] = bp.pidI;
            this.sabF32[SAB.LT_PID_D] = bp.pidD;
            this.sabF32[SAB.LT_PID_FF] = bp.pidFF;
            if (this.sabF32[SAB.LT_PROPWASH] <= 0 && !announce) this.sabF32[SAB.LT_PROPWASH] = 0.65;
            if (!announce) {
                Atomics.store(this.sabI32, SAB.LT_BATT_SIM, 1);
                Atomics.store(this.sabI32, SAB.LT_GND_EFFECT, 1);
                Atomics.store(this.sabI32, SAB.LT_ITERM_RELAX, 1);
            }
            this.sabF32[SAB.CFG_TWR] = +twr.toFixed(2);
            this.sabF32[SAB.CFG_MASS] = bp.mass;
            this.sabF32[SAB.CFG_DRAG] = 1.0;
            this.sabF32[SAB.CFG_TILT_DEG] = bp.tilt;
            this.sabF32[SAB.CFG_HFOV_DEG] = bp.hfov;
            this.sabF32[SAB.CFG_ANGLE_MAX] = bp.angleMax;
            Atomics.store(this.sabI32, SAB.CFG_AIRMODE, bp.airmode);
            if (this.sabF32[SAB.CFG_GRAV_SCALE] <= 0.1) this.sabF32[SAB.CFG_GRAV_SCALE] = 1.0;
            Atomics.add(this.sabI32, SAB.CMD_RECHARGE_SEQ, 1);
            if (announce) this.notify('BLUEPRINT: ' + bp.name);
        }

        _serializeProfile() {
            const base = {
                presetIdx: this.presetIdx,
                spotIdx: this.spotIdx,
                mode: Atomics.load(this.sabI32, SAB.CFG_MODE),
                rcRate: +this.sabF32[SAB.CFG_RC_RATE].toFixed(2),
                superRate: +this.sabF32[SAB.CFG_SUPER_RATE].toFixed(2),
                expo: +this.sabF32[SAB.CFG_EXPO].toFixed(2),
                yawRc: +this.sabF32[SAB.CFG_YAW_RC].toFixed(2),
                yawSuper: +this.sabF32[SAB.CFG_YAW_SUPER].toFixed(2),
                yawExpo: +this.sabF32[SAB.CFG_YAW_EXPO].toFixed(2),
                twr: +this.sabF32[SAB.CFG_TWR].toFixed(2),
                mass: +this.sabF32[SAB.CFG_MASS].toFixed(3),
                drag: +this.sabF32[SAB.CFG_DRAG].toFixed(2),
                tilt: +this.sabF32[SAB.CFG_TILT_DEG].toFixed(1),
                hfov: +this.sabF32[SAB.CFG_HFOV_DEG].toFixed(1),
                angleMax: +this.sabF32[SAB.CFG_ANGLE_MAX].toFixed(0),
                airmode: Atomics.load(this.sabI32, SAB.CFG_AIRMODE),
                crashMode: Atomics.load(this.sabI32, SAB.CFG_CRASH_MODE),
                stickMode: Atomics.load(this.sabI32, SAB.CFG_STICK_MODE),
                timeHour: this.timeHour,
                weatherIdx: this.weatherIdx,
                showOsd: this.showOsd,
                showLadder: this.showLadder,
                vtxStatic: this.vtxStatic,
                audioEnabled: this.audio.enabled,
                stereoMode: this.stereoMode,
                stereoIpd: +this.stereoIpd.toFixed(2),
                stereoConv: +this.stereoConv.toFixed(2),
                enemyHitPct: Math.round(clamp(Number.isFinite(this.sabF32[SAB.CFG_ENEMY_HIT_PCT]) ? this.sabF32[SAB.CFG_ENEMY_HIT_PCT] : 10, 0, 100)),
            };
            if (this.isLiftoff) {
                Object.assign(base, {
                    blueprintIdx: this.blueprintIdx,
                    rateModel: Atomics.load(this.sabI32, SAB.LT_RATE_MODEL),
                    centerSens: +this.sabF32[SAB.LT_CENTER_SENS].toFixed(0),
                    maxRate: +this.sabF32[SAB.LT_MAX_RATE].toFixed(0),
                    yawCenterSens: +this.sabF32[SAB.LT_YAW_CENTER].toFixed(0),
                    yawMaxRate: +this.sabF32[SAB.LT_YAW_MAX].toFixed(0),
                    thrMid: +this.sabF32[SAB.LT_THR_MID].toFixed(2),
                    thrExpo: +this.sabF32[SAB.LT_THR_EXPO].toFixed(2),
                    pidP: +this.sabF32[SAB.LT_PID_P].toFixed(2),
                    pidI: +this.sabF32[SAB.LT_PID_I].toFixed(2),
                    pidD: +this.sabF32[SAB.LT_PID_D].toFixed(2),
                    pidFF: +this.sabF32[SAB.LT_PID_FF].toFixed(2),
                    propwash: +this.sabF32[SAB.LT_PROPWASH].toFixed(2),
                    battSim: Atomics.load(this.sabI32, SAB.LT_BATT_SIM),
                    gndEffect: Atomics.load(this.sabI32, SAB.LT_GND_EFFECT),
                    itermRelax: Atomics.load(this.sabI32, SAB.LT_ITERM_RELAX),
                });
            }
            return base;
        }

        async _saveProfile() {
            try {
                const eng = this.bombMode ? 'bomb' : this.engineMode;
                await fetch('/api/profiles?engine=' + eng, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(this._serializeProfile()),
                });
                this.notify(this.bombMode ? 'SAVED TO profiles_bomb.json' : this.isLiftoff ? 'SAVED TO profiles_liftoff.json' : 'PROFILE SAVED TO profiles.json');
            } catch (e) {
                this.notify('SAVE FAILED: ' + e);
            }
        }

        async _loadSavedProfile() {
            try {
                const eng = this.bombMode ? 'bomb' : this.engineMode;
                const res = await fetch('/api/profiles?engine=' + eng);
                if (!res.ok) return;
                const p = await res.json();
                if (!p || typeof p.mode !== 'number') return;
                this.presetIdx = clamp(p.presetIdx | 0, 0, PRESETS.length - 1);
                this.spotIdx = clamp(p.spotIdx | 0, 0, SPOTS.length - 1);
                Atomics.store(this.sabI32, SAB.CFG_PRESET, this.presetIdx);
                Atomics.store(this.sabI32, SAB.CFG_MODE, p.mode | 0);
                this.sabF32[SAB.CFG_RC_RATE] = p.rcRate ?? 1.0;
                this.sabF32[SAB.CFG_SUPER_RATE] = p.superRate ?? 0.7;
                this.sabF32[SAB.CFG_EXPO] = p.expo ?? 0.15;
                this.sabF32[SAB.CFG_YAW_RC] = p.yawRc ?? 1.0;
                this.sabF32[SAB.CFG_YAW_SUPER] = p.yawSuper ?? 0.7;
                this.sabF32[SAB.CFG_YAW_EXPO] = p.yawExpo ?? 0.15;
                this.sabF32[SAB.CFG_TWR] = p.twr ?? 5.5;
                this.sabF32[SAB.CFG_MASS] = p.mass ?? 0.65;
                this.sabF32[SAB.CFG_DRAG] = p.drag ?? 1.0;
                this.sabF32[SAB.CFG_TILT_DEG] = p.tilt ?? 25;
                this.sabF32[SAB.CFG_HFOV_DEG] = p.hfov ?? 110;
                this.sabF32[SAB.CFG_ANGLE_MAX] = p.angleMax ?? 55;
                Atomics.store(this.sabI32, SAB.CFG_AIRMODE, p.airmode ?? 1);
                Atomics.store(this.sabI32, SAB.CFG_CRASH_MODE, p.crashMode ?? 0);
                Atomics.store(this.sabI32, SAB.CFG_STICK_MODE, p.stickMode ?? 0);
                if (this.isLiftoff) {
                    this.blueprintIdx = clamp(p.blueprintIdx | 0, 0, LT.LIFTOFF_BLUEPRINTS.length - 1);
                    Atomics.store(this.sabI32, SAB.LT_BLUEPRINT, this.blueprintIdx);
                    Atomics.store(this.sabI32, SAB.LT_RATE_MODEL, p.rateModel ?? 0);
                    this.sabF32[SAB.LT_CENTER_SENS] = p.centerSens ?? 160;
                    this.sabF32[SAB.LT_MAX_RATE] = p.maxRate ?? 640;
                    this.sabF32[SAB.LT_YAW_CENTER] = p.yawCenterSens ?? Math.round((p.centerSens ?? 160) * 0.42);
                    this.sabF32[SAB.LT_YAW_MAX] = p.yawMaxRate ?? Math.round((p.maxRate ?? 640) * 0.42);
                    this.sabF32[SAB.LT_THR_MID] = p.thrMid ?? 0.50;
                    this.sabF32[SAB.LT_THR_EXPO] = p.thrExpo ?? 0.0;
                    this.sabF32[SAB.LT_PID_P] = p.pidP ?? 1.0;
                    this.sabF32[SAB.LT_PID_I] = p.pidI ?? 1.0;
                    this.sabF32[SAB.LT_PID_D] = p.pidD ?? 1.0;
                    this.sabF32[SAB.LT_PID_FF] = p.pidFF ?? 0.9;
                    this.sabF32[SAB.LT_PROPWASH] = p.propwash ?? 0.65;
                    Atomics.store(this.sabI32, SAB.LT_BATT_SIM, p.battSim ?? 1);
                    Atomics.store(this.sabI32, SAB.LT_GND_EFFECT, p.gndEffect ?? 1);
                    Atomics.store(this.sabI32, SAB.LT_ITERM_RELAX, p.itermRelax ?? 1);
                }
                this.timeHour = p.timeHour ?? 17;
                this.weatherIdx = clamp(p.weatherIdx | 0, 0, WEATHERS.length - 1);
                this.showOsd = p.showOsd !== false;
                this.showLadder = p.showLadder !== false;
                if (typeof p.vtxStatic === 'boolean') this.vtxStatic = p.vtxStatic;
                this.audio.enabled = p.audioEnabled !== false;
                if (typeof p.stereoMode === 'boolean') this.stereoMode = p.stereoMode;
                if (typeof p.stereoIpd === 'number') this.stereoIpd = clamp(p.stereoIpd, 0.2, 2.5);
                if (typeof p.stereoConv === 'number') this.stereoConv = clamp(p.stereoConv, 0.0, 0.12);
                if (typeof p.enemyHitPct === 'number' && Number.isFinite(p.enemyHitPct)) {
                    this.sabF32[SAB.CFG_ENEMY_HIT_PCT] = clamp(Math.round(p.enemyHitPct), 0, 100);
                }
                this._publishStereo(true);
                Atomics.store(this.sabI32, SAB.CMD_TP_SPOT, this.spotIdx);
                Atomics.add(this.sabI32, SAB.CMD_TP_SEQ, 1);
            } catch (_) {}
        }

        teleportSpot(idx) {
            this.spotIdx = ((idx % SPOTS.length) + SPOTS.length) % SPOTS.length;
            Atomics.store(this.sabI32, SAB.CMD_TP_SPOT, this.spotIdx);
            Atomics.add(this.sabI32, SAB.CMD_TP_SEQ, 1);
            this.notify('SPAWN: ' + SPOTS[this.spotIdx].name);
        }

        getTabItems(tabIdx) {
            const I = this.sabI32, F = this.sabF32;
            const adjustF32 = (slot, step, lo, hi, digits = 2) => ({
                get: () => F[slot].toFixed(digits),
                adj: (dir) => { F[slot] = clamp(+(F[slot] + dir * step).toFixed(digits), lo, hi); },
            });
            if (tabIdx === 0) {
                if (this.isLiftoff) {
                    const bps = LT.LIFTOFF_BLUEPRINTS;
                    const lmodes = LT.LIFTOFF_MODES;
                    return [
                        { label: 'LIFTOFF DRONE',   val: () => bps[this.blueprintIdx].name, adj: (d) => this._applyBlueprintValues((this.blueprintIdx + d + bps.length) % bps.length) },
                        { label: 'FLIGHT MODE',     val: () => lmodes[Atomics.load(I, SAB.CFG_MODE)] || 'ACRO', adj: (d) => Atomics.store(I, SAB.CFG_MODE, (Atomics.load(I, SAB.CFG_MODE) + d + lmodes.length) % lmodes.length) },
                        { label: 'PROPWASH',        val: () => Math.round((F[SAB.LT_PROPWASH] ?? 0.65) * 100) + '%', adj: adjustF32(SAB.LT_PROPWASH, 0.10, 0.0, 1.50).adj },
                        { label: 'BATTERY SAG/MAH', val: () => Atomics.load(I, SAB.LT_BATT_SIM) ? 'ON' : 'OFF', adj: () => Atomics.store(I, SAB.LT_BATT_SIM, 1 - Atomics.load(I, SAB.LT_BATT_SIM)) },
                        { label: 'GROUND EFFECT',   val: () => Atomics.load(I, SAB.LT_GND_EFFECT) ? 'ON' : 'OFF', adj: () => Atomics.store(I, SAB.LT_GND_EFFECT, 1 - Atomics.load(I, SAB.LT_GND_EFFECT)) },
                        { label: 'TELEPORT SPOT',   val: () => SPOTS[this.spotIdx].name, adj: (d) => { this.spotIdx = (this.spotIdx + d + SPOTS.length) % SPOTS.length; }, act: () => this.teleportSpot(this.spotIdx) },
                        { label: 'NEW LIPO [B]',    val: () => '[RECHARGE]', act: () => { Atomics.add(I, SAB.CMD_RECHARGE_SEQ, 1); this.notify('BATTERY RECHARGED 4.20V/C'); } },
                        { label: 'SAVE PROFILE',    val: () => '[CLICK]', act: () => this._saveProfile() },
                    ];
                }
                return [
                    { label: 'DRONE PRESET', val: () => PRESETS[this.presetIdx].name, adj: (d) => this._applyPresetValues((this.presetIdx + d + PRESETS.length) % PRESETS.length) },
                    { label: 'FLIGHT MODE', val: () => MODES[Atomics.load(I, SAB.CFG_MODE)] || 'ACRO', adj: (d) => { const m = (Atomics.load(I, SAB.CFG_MODE) + d + MODES.length) % MODES.length; Atomics.store(I, SAB.CFG_MODE, m); } },
                    { label: 'TELEPORT SPOT', val: () => SPOTS[this.spotIdx].name, adj: (d) => { this.spotIdx = (this.spotIdx + d + SPOTS.length) % SPOTS.length; }, act: () => this.teleportSpot(this.spotIdx) },
                    { label: 'FPV CAMERA HOOK', val: () => Atomics.load(I, SAB.FPV_ENABLED) ? 'ACTIVE' : 'GTA CAM', adj: (d) => Atomics.store(I, SAB.FPV_ENABLED, Atomics.load(I, SAB.FPV_ENABLED) ? 0 : 1), act: () => Atomics.store(I, SAB.FPV_ENABLED, Atomics.load(I, SAB.FPV_ENABLED) ? 0 : 1) },
                    { label: 'RESET / RESPAWN', val: () => '[CLICK]', act: () => { Atomics.add(I, SAB.CMD_RESET_SEQ, 1); this.notify('QUAD RESET'); } },
                    { label: 'SAVE PROFILE', val: () => '[CLICK]', act: () => this._saveProfile() },
                ];
            }
            if (tabIdx === 1) {
                const applyRatePreset = (idx) => {
                    this.ratePresetIdx = (idx + RATE_PRESETS.length) % RATE_PRESETS.length;
                    const rp = RATE_PRESETS[this.ratePresetIdx];
                    F[SAB.LT_CENTER_SENS] = rp.center;
                    F[SAB.LT_MAX_RATE] = rp.max;
                    F[SAB.LT_YAW_CENTER] = rp.yawCenter;
                    F[SAB.LT_YAW_MAX] = rp.yawMax;
                    F[SAB.CFG_RC_RATE] = rp.rc;
                    F[SAB.CFG_SUPER_RATE] = rp.sup;
                    F[SAB.CFG_EXPO] = rp.exp * (this.isLiftoff ? 1.0 : 0.35);
                    F[SAB.CFG_YAW_RC] = rp.yawRc;
                    F[SAB.CFG_YAW_SUPER] = rp.yawSup;
                    F[SAB.CFG_YAW_EXPO] = rp.yawExp;
                    this.notify('RATES: ' + rp.name);
                };
                if (this.isLiftoff) {
                    const rm = () => Atomics.load(I, SAB.LT_RATE_MODEL);
                    const modelId = rm();
                    const rp = () => ({ expo: F[SAB.CFG_EXPO], rcRate: F[SAB.CFG_RC_RATE], superRate: F[SAB.CFG_SUPER_RATE], centerSens: F[SAB.LT_CENTER_SENS], maxRate: F[SAB.LT_MAX_RATE] });
                    const yp = () => ({ expo: F[SAB.CFG_YAW_EXPO], rcRate: F[SAB.CFG_YAW_RC], superRate: F[SAB.CFG_YAW_SUPER], centerSens: F[SAB.LT_YAW_CENTER] || F[SAB.LT_CENTER_SENS] * 0.42, maxRate: F[SAB.LT_YAW_MAX] || F[SAB.LT_MAX_RATE] * 0.42 });
                    const peakPR = () => Math.round(LT.computeRateDegPerSec(1.0, modelId, rp())) + ' d/s';
                    const peakYaw = () => Math.round(LT.computeRateDegPerSec(1.0, modelId, yp())) + ' d/s';
                    const isActual = modelId === 0;
                    const usesBfSuper = modelId === 1 || modelId === 2;
                    return [
                        { label: 'RATE PRESET',   val: () => RATE_PRESETS[this.ratePresetIdx].name, adj: (d) => applyRatePreset(this.ratePresetIdx + d) },
                        { label: 'RATE MODEL',    val: () => LT.RATE_MODELS[modelId] || 'ACTUAL', adj: (d) => Atomics.store(I, SAB.LT_RATE_MODEL, (modelId + d + LT.RATE_MODELS.length) % LT.RATE_MODELS.length) },
                        isActual
                            ? { label: 'CENTER SENS', val: () => Math.round(F[SAB.LT_CENTER_SENS]) + ' d/s', adj: adjustF32(SAB.LT_CENTER_SENS, 10, 30, 450, 0).adj }
                            : { label: 'RC RATE',     val: adjustF32(SAB.CFG_RC_RATE, 0.05, 0.20, 2.50).get, adj: adjustF32(SAB.CFG_RC_RATE, 0.05, 0.20, 2.50).adj },
                        usesBfSuper
                            ? { label: 'SUPER RATE',  val: () => `${F[SAB.CFG_SUPER_RATE].toFixed(2)} (${peakPR()})`, adj: adjustF32(SAB.CFG_SUPER_RATE, 0.02, 0.0, 0.92).adj }
                            : { label: 'P/R MAX RATE',val: () => `${Math.round(F[SAB.LT_MAX_RATE])} (${peakPR()})`, adj: adjustF32(SAB.LT_MAX_RATE, 20, 180, 1500, 0).adj },
                        { label: 'P/R EXPO',      val: adjustF32(SAB.CFG_EXPO, 0.05, 0.0, 0.95).get, adj: adjustF32(SAB.CFG_EXPO, 0.05, 0.0, 0.95).adj },
                        { label: 'YAW CENTER',    val: () => Math.round(F[SAB.LT_YAW_CENTER] || 70) + ' d/s', adj: (d) => { const v = clamp(Math.round((F[SAB.LT_YAW_CENTER] || 70) + d * 10), 15, 300); F[SAB.LT_YAW_CENTER] = v; if ((F[SAB.LT_YAW_MAX] || 270) < v) F[SAB.LT_YAW_MAX] = v; F[SAB.CFG_YAW_RC] = clamp(+(v / 140.0).toFixed(2), 0.15, 2.0); } },
                        { label: 'YAW MAX RATE',  val: () => `${Math.round(F[SAB.LT_YAW_MAX] || 270)} (${peakYaw()})`, adj: (d) => { const v = clamp(Math.round((F[SAB.LT_YAW_MAX] || 270) + d * 20), 60, 900); F[SAB.LT_YAW_MAX] = v; F[SAB.LT_YAW_CENTER] = clamp(Math.round(v * 0.25), 15, v); F[SAB.CFG_YAW_RC] = clamp(+(v / 520.0).toFixed(2), 0.15, 2.0); F[SAB.CFG_YAW_SUPER] = clamp(+(0.30 + (v / 900.0) * 0.45).toFixed(2), 0.15, 0.85); } },
                        { label: 'THROTTLE MID',  val: adjustF32(SAB.LT_THR_MID, 0.05, 0.15, 0.85).get, adj: adjustF32(SAB.LT_THR_MID, 0.05, 0.15, 0.85).adj },
                        { label: 'THROTTLE EXPO', val: adjustF32(SAB.LT_THR_EXPO, 0.05, 0.0, 0.90).get, adj: adjustF32(SAB.LT_THR_EXPO, 0.05, 0.0, 0.90).adj },
                    ];
                }
                const prMax = () => Math.round(betaflightRate(1.0, F[SAB.CFG_RC_RATE], F[SAB.CFG_SUPER_RATE], F[SAB.CFG_EXPO])) + ' deg/s';
                const ywMax = () => Math.round(betaflightRate(1.0, F[SAB.CFG_YAW_RC], F[SAB.CFG_YAW_SUPER], F[SAB.CFG_YAW_EXPO])) + ' deg/s';
                return [
                    { label: 'RATE PRESET',   val: () => RATE_PRESETS[this.ratePresetIdx].name, adj: (d) => applyRatePreset(this.ratePresetIdx + d) },
                    { label: 'P/R RC RATE',   val: () => `${F[SAB.CFG_RC_RATE].toFixed(2)} (${prMax()})`, adj: adjustF32(SAB.CFG_RC_RATE, 0.05, 0.2, 2.5).adj },
                    { label: 'P/R SUPER RATE',val: adjustF32(SAB.CFG_SUPER_RATE, 0.02, 0.0, 0.90).get,     adj: adjustF32(SAB.CFG_SUPER_RATE, 0.02, 0.0, 0.90).adj },
                    { label: 'P/R EXPO',      val: adjustF32(SAB.CFG_EXPO, 0.05, 0.0, 0.80).get,           adj: adjustF32(SAB.CFG_EXPO, 0.05, 0.0, 0.80).adj },
                    { label: 'YAW RC RATE',   val: () => `${F[SAB.CFG_YAW_RC].toFixed(2)} (${ywMax()})`,   adj: adjustF32(SAB.CFG_YAW_RC, 0.05, 0.10, 2.5).adj },
                    { label: 'YAW SUPER RATE',val: adjustF32(SAB.CFG_YAW_SUPER, 0.02, 0.0, 0.90).get,      adj: adjustF32(SAB.CFG_YAW_SUPER, 0.02, 0.0, 0.90).adj },
                    { label: 'YAW EXPO',      val: adjustF32(SAB.CFG_YAW_EXPO, 0.05, 0.0, 0.80).get,       adj: adjustF32(SAB.CFG_YAW_EXPO, 0.05, 0.0, 0.80).adj },
                    { label: 'ANGLE MAX DEG', val: () => Math.round(F[SAB.CFG_ANGLE_MAX]) + ' deg',        adj: adjustF32(SAB.CFG_ANGLE_MAX, 5, 15, 75, 0).adj },
                ];
            }
            if (tabIdx === 2) {
                if (this.isLiftoff) {
                    return [
                        { label: 'PID P GAIN',    val: adjustF32(SAB.LT_PID_P, 0.05, 0.30, 2.20).get, adj: adjustF32(SAB.LT_PID_P, 0.05, 0.30, 2.20).adj },
                        { label: 'PID I GAIN',    val: adjustF32(SAB.LT_PID_I, 0.05, 0.20, 2.20).get, adj: adjustF32(SAB.LT_PID_I, 0.05, 0.20, 2.20).adj },
                        { label: 'PID D GAIN',    val: adjustF32(SAB.LT_PID_D, 0.05, 0.20, 2.20).get, adj: adjustF32(SAB.LT_PID_D, 0.05, 0.20, 2.20).adj },
                        { label: 'FEEDFORWARD',   val: adjustF32(SAB.LT_PID_FF, 0.05, 0.00, 2.20).get, adj: adjustF32(SAB.LT_PID_FF, 0.05, 0.00, 2.20).adj },
                        { label: 'AIRMODE',       val: () => Atomics.load(I, SAB.CFG_AIRMODE) ? 'ON' : 'OFF', adj: () => Atomics.store(I, SAB.CFG_AIRMODE, 1 - Atomics.load(I, SAB.CFG_AIRMODE)) },
                        { label: 'I-TERM RELAX',  val: () => Atomics.load(I, SAB.LT_ITERM_RELAX) ? 'ON' : 'OFF', adj: () => Atomics.store(I, SAB.LT_ITERM_RELAX, 1 - Atomics.load(I, SAB.LT_ITERM_RELAX)) },
                        { label: 'THRUST / WEIGHT',val: () => F[SAB.CFG_TWR].toFixed(1) + ':1', adj: adjustF32(SAB.CFG_TWR, 0.2, 1.8, 12.0, 1).adj },
                        { label: 'CRASH RESPONSE',val: () => CRASH_MODES[Atomics.load(I, SAB.CFG_CRASH_MODE)] || 'BOUNCE', adj: (d) => Atomics.store(I, SAB.CFG_CRASH_MODE, (Atomics.load(I, SAB.CFG_CRASH_MODE) + d + CRASH_MODES.length) % CRASH_MODES.length) },
                    ];
                }
                return [
                    { label: 'THRUST / WEIGHT', val: () => F[SAB.CFG_TWR].toFixed(1) + ':1', adj: adjustF32(SAB.CFG_TWR, 0.2, 1.8, 12.0, 1).adj },
                    { label: 'QUAD MASS (KG)',  val: adjustF32(SAB.CFG_MASS, 0.05, 0.2, 2.0).get, adj: adjustF32(SAB.CFG_MASS, 0.05, 0.2, 2.0).adj },
                    { label: 'AIR DRAG MULT',   val: adjustF32(SAB.CFG_DRAG, 0.1, 0.2, 3.0, 1).get, adj: adjustF32(SAB.CFG_DRAG, 0.1, 0.2, 3.0, 1).adj },
                    { label: 'AIRMODE IDLE',    val: () => Atomics.load(I, SAB.CFG_AIRMODE) ? 'ON' : 'OFF', adj: () => Atomics.store(I, SAB.CFG_AIRMODE, Atomics.load(I, SAB.CFG_AIRMODE) ? 0 : 1) },
                    { label: 'CRASH RESPONSE',  val: () => CRASH_MODES[Atomics.load(I, SAB.CFG_CRASH_MODE)] || 'BOUNCE', adj: (d) => Atomics.store(I, SAB.CFG_CRASH_MODE, (Atomics.load(I, SAB.CFG_CRASH_MODE) + d + CRASH_MODES.length) % CRASH_MODES.length) },
                    { label: 'ROTOR AUDIO SYNTH',val: () => this.audio.enabled ? 'ON' : 'MUTED', adj: () => { this.audio.enabled = !this.audio.enabled; } },
                ];
            }
            if (tabIdx === 3) {
                return [
                    { label: '3D STEREO MODE', val: () => this.stereoMode ? '3D SBS' : '2D MONO', adj: () => { this.setStereoMode(!this.stereoMode); } },
                    { label: '3D DEPTH (IPD)', val: () => this.stereoIpd.toFixed(1) + 'x', adj: (d) => { this.stereoIpd = clamp(+(this.stereoIpd + d * 0.1).toFixed(1), 0.2, 2.5); this._publishStereo(false); } },
                    { label: '3D CONVERGENCE', val: () => this.stereoConv.toFixed(2), adj: (d) => { this.stereoConv = clamp(+(this.stereoConv + d * 0.01).toFixed(2), 0.0, 0.12); this._publishStereo(false); } },
                    { label: 'HEAD TRACK (IMU)', val: () => Atomics.load(I, SAB.CFG_HEADTRACK) ? 'ON (G3)' : 'OFF', adj: () => Atomics.store(I, SAB.CFG_HEADTRACK, 1 - Atomics.load(I, SAB.CFG_HEADTRACK)) },
                    { label: 'RECENTER HEAD',  val: () => '[CENTER]', act: () => { Atomics.add(I, SAB.CMD_POSE_RECENTER_SEQ, 1); this.notify('HEAD TRACKING CENTERED'); } },
                    { label: 'CAMERA UPTILT',  val: () => Math.round(F[SAB.CFG_TILT_DEG]) + ' deg', adj: adjustF32(SAB.CFG_TILT_DEG, 2.5, -15, 65, 1).adj },
                    { label: 'HORIZ FOV',      val: () => Math.round(F[SAB.CFG_HFOV_DEG]) + ' deg', adj: adjustF32(SAB.CFG_HFOV_DEG, 5, 70, 145, 0).adj },
                    { label: 'SHOW FPV OSD',   val: () => this.showOsd ? 'ON' : 'OFF', adj: () => { this.showOsd = !this.showOsd; } },
                    { label: 'ATTITUDE LADDER',val: () => this.showLadder ? 'ON' : 'OFF', adj: () => { this.showLadder = !this.showLadder; } },
                    { label: 'VTX STATIC FUZZ',val: () => this.vtxStatic ? 'ON' : 'OFF', adj: () => { this.vtxStatic = !this.vtxStatic; } },
                    { label: 'HIDE GTA HUD',   val: () => this.hideGtaHud ? 'HIDDEN' : 'SHOW', adj: () => { this.hideGtaHud = !this.hideGtaHud; Atomics.store(I, SAB.CMD_HIDE_HUD_ON, this.hideGtaHud ? 1 : 0); Atomics.add(I, SAB.CMD_HIDE_HUD_SEQ, 1); } },
                ];
            }
            if (tabIdx === 4) {
                const curQ = new URLSearchParams(global.location.search);
                const curGfx = curQ.get('gfx') || 'fast';
                const reloadWith = (mut) => {
                    const nq = new URLSearchParams(global.location.search);
                    mut(nq);
                    global.location.href = '/?' + nq.toString();
                };
                const isBomb = this.bombMode || Atomics.load(I, SAB.BOMB_MODE) === 1;
                const wantedChoices = [
                    { v: -1, label: 'AUTO (NATIVE GTA V)' },
                    { v: 0,  label: '0 STARS [CLEAR]' },
                    { v: 1,  label: '1 STAR' },
                    { v: 2,  label: '2 STARS' },
                    { v: 3,  label: '3 STARS' },
                    { v: 4,  label: '4 STARS' },
                    { v: 5,  label: '5 STARS [MAX]' },
                ];
                const warItems = isBomb ? [
                    { label: 'ENEMY HIT %', val: () => { const v = F[SAB.CFG_ENEMY_HIT_PCT]; return Math.round(Number.isFinite(v) ? v : 10) + '%'; }, bar: () => clamp((Number.isFinite(F[SAB.CFG_ENEMY_HIT_PCT]) ? F[SAB.CFG_ENEMY_HIT_PCT] : 10) / 100, 0, 1), adj: (d) => { const cur = Number.isFinite(F[SAB.CFG_ENEMY_HIT_PCT]) ? F[SAB.CFG_ENEMY_HIT_PCT] : 10; F[SAB.CFG_ENEMY_HIT_PCT] = clamp(Math.round((cur + d * 5) / 5) * 5, 0, 100); } },
                    { label: 'NEXT INVASION WAVE', val: () => { const wn = clamp(Atomics.load(I, SAB.WAR_WAVE_NUM) || 1, 1, 5); const wName = (INV && INV.WAVES[wn - 1]?.name) || WAVE_NAMES[wn - 1]; return `W${wn} ${wName}`; }, act: () => { Atomics.add(I, SAB.CMD_NEXT_WAVE_SEQ, 1); this.notify('ESCALATING INVASION WAVE...'); } },
                    { label: 'SPAWN TANK [T]', val: () => '[ARMOR COLUMN]', act: () => { Atomics.add(I, SAB.CMD_SPAWN_TANK_SEQ, 1); this.notify('DEPLOYING ARMORED COLUMN...'); } },
                    { label: 'HOSTILE AI', val: () => Atomics.load(I, SAB.CFG_HOSTILE_AI) ? 'WARZONE ON' : 'PEACEFUL', adj: () => Atomics.store(I, SAB.CFG_HOSTILE_AI, 1 - Atomics.load(I, SAB.CFG_HOSTILE_AI)) },
                    { label: 'VTX STATIC FUZZ', val: () => this.vtxStatic ? 'ON' : 'OFF', adj: () => { this.vtxStatic = !this.vtxStatic; } },
                ] : [];
                return [
                    {
                        label: 'WANTED LEVEL [+/-]',
                        val: () => {
                            const ov = Atomics.load(I, SAB.CFG_WANTED_OVERRIDE);
                            if (ov < 0) return `AUTO (${Atomics.load(I, SAB.WAR_WANTED_STARS) || 0}★)`;
                            return wantedChoices.find((c) => c.v === ov)?.label || `${ov} STARS`;
                        },
                        adj: (d) => {
                            const cur = Atomics.load(I, SAB.CFG_WANTED_OVERRIDE);
                            const idx = Math.max(0, wantedChoices.findIndex((c) => c.v === cur));
                            const nxt = wantedChoices[(idx + d + wantedChoices.length) % wantedChoices.length];
                            Atomics.store(I, SAB.CFG_WANTED_OVERRIDE, nxt.v);
                            Atomics.add(I, SAB.CMD_WANTED_SEQ, 1);
                            this.notify('WANTED: ' + nxt.label);
                        },
                    },
                    ...warItems,
                    { label: 'TIME OF DAY', val: () => String(this.timeHour).padStart(2, '0') + ':' + String(this.timeMin).padStart(2, '0'), adj: (d) => { this.timeHour = (this.timeHour + d + 24) % 24; Atomics.store(I, SAB.CMD_TIME_HOUR, this.timeHour); Atomics.store(I, SAB.CMD_TIME_MIN, this.timeMin); Atomics.add(I, SAB.CMD_TIME_SEQ, 1); } },
                    { label: 'WEATHER', val: () => WEATHERS[this.weatherIdx].name, adj: (d) => { this.weatherIdx = (this.weatherIdx + d + WEATHERS.length) % WEATHERS.length; Atomics.store(I, SAB.CMD_WEATHER_ID, WEATHERS[this.weatherIdx].id); Atomics.add(I, SAB.CMD_WEATHER_SEQ, 1); } },
                    { label: 'GRAVITY SCALE', val: () => F[SAB.CFG_GRAV_SCALE].toFixed(2) + 'G', adj: adjustF32(SAB.CFG_GRAV_SCALE, 0.05, 0.25, 2.0).adj },
                    { label: 'GRAPHICS + CAS', val: () => curGfx.toUpperCase() + ' [RELOAD]', act: () => { const order = ['ultrafps', 'fast', 'balanced', 'fsr900', 'fidelity', 'ultra']; const nxt = order[(order.indexOf(curGfx) + 1) % order.length]; reloadWith((nq) => { nq.set('gfx', nxt); nq.set('res', (nxt === 'ultra' || nxt === 'fidelity') ? '1920x1080' : (nxt === 'balanced' || nxt === 'fsr900') ? '1600x900' : nxt === 'ultrafps' ? '960x540' : '1280x720'); }); } },
                    { label: 'SWITCH TO GTA V', val: () => '[RELOAD]', act: () => reloadWith((nq) => nq.delete('map')) },
                    { label: 'SWITCH TO GTA VI', val: () => '[RELOAD]', act: () => reloadWith((nq) => nq.set('map', 'env_test')) },
                ];
            }
            // Tab 5: CTRL
            const srcNames = ['NONE', 'G3 WIRELESS RC3', 'USB CONTROLLER', 'KEYBOARD'];
            const activeCal = this.calibration ? this.calibration.getActiveProfile() : null;
            return [
                { label: 'CALIBRATE STICKS [C]', val: () => '[START WIZARD]', act: () => { if (this.calibration) { this.menuOpen = false; this.calibration.startWizard(); } } },
                { label: 'PITCH INVERT', val: () => (activeCal?.axes?.p?.invert ? 'INVERTED' : 'NORMAL'), adj: () => { if (this.calibration) this.calibration.toggleAxisInvert('p'); }, act: () => { if (this.calibration) this.calibration.toggleAxisInvert('p'); } },
                { label: 'TX PROFILE', val: () => (activeCal ? (activeCal.calibrated ? 'CAL: ' : 'PRESET: ') + activeCal.name.slice(0, 16) : 'DEFAULT'), adj: () => {} },
                { label: 'STICK MODE', val: () => Atomics.load(I, SAB.CFG_STICK_MODE) === 1 ? 'MODE 1' : 'MODE 2 (DJI)', adj: () => Atomics.store(I, SAB.CFG_STICK_MODE, 1 - Atomics.load(I, SAB.CFG_STICK_MODE)) },
                { label: 'ACTIVE INPUT', val: () => srcNames[Atomics.load(I, SAB.INPUT_SOURCE)] || 'NONE', adj: () => {} },
                { label: 'THROTTLE (T)', val: () => Math.round(F[SAB.STICK_T] * 100) + '%', bar: () => F[SAB.STICK_T] },
                { label: 'YAW (Y)',      val: () => F[SAB.STICK_Y].toFixed(2), bar: () => (F[SAB.STICK_Y] + 1) * 0.5 },
                { label: 'PITCH (P)',    val: () => F[SAB.STICK_P].toFixed(2), bar: () => (F[SAB.STICK_P] + 1) * 0.5 },
                { label: 'ROLL (R)',     val: () => F[SAB.STICK_R].toFixed(2), bar: () => (F[SAB.STICK_R] + 1) * 0.5 },
            ];
        }

        handleKeyCode(code) {
            if (this.calibration && this.calibration.wizard.active) {
                return this.calibration.handleWizardKey(code);
            }
            // Row 0 is the Tab bar (index -1) or items 0..N-1
            if (code === EV_ENTER) {
                if (!this.menuOpen) {
                    this.menuOpen = true;
                    this.rowIdx = 0;
                    return true;
                }
                if (this.rowIdx === -1) {
                    this.tabIdx = (this.tabIdx + 1) % this.tabs.length;
                    return true;
                }
                const items = this.getTabItems(this.tabIdx);
                const it = items[this.rowIdx];
                if (it && it.act) { it.act(); return true; }
                if (it && it.adj) { it.adj(1); return true; }
                return true;
            }
            if (!this.menuOpen) return false;
            if (code === EV_BACK) {
                this.menuOpen = false;
                return true;
            }
            const items = this.getTabItems(this.tabIdx);
            if (code === EV_UP) {
                this.rowIdx = this.rowIdx <= -1 ? items.length - 1 : this.rowIdx - 1;
                return true;
            }
            if (code === EV_DOWN) {
                this.rowIdx = this.rowIdx >= items.length - 1 ? -1 : this.rowIdx + 1;
                return true;
            }
            if (code === EV_LEFT || code === EV_RIGHT) {
                const dir = code === EV_RIGHT ? 1 : -1;
                if (this.rowIdx === -1) {
                    this.tabIdx = (this.tabIdx + dir + this.tabs.length) % this.tabs.length;
                } else {
                    const it = items[this.rowIdx];
                    if (it && it.adj) it.adj(dir);
                    else if (it && it.act && dir > 0) it.act();
                }
                return true;
            }
            return false;
        }

        _drawStar(ctx, cx, cy, outerR, innerR) {
            ctx.beginPath();
            for (let i = 0; i < 10; i++) {
                const ang = -Math.PI * 0.5 + (i * Math.PI) / 5;
                const r = (i & 1) === 0 ? outerR : innerR;
                const x = cx + Math.cos(ang) * r;
                const y = cy + Math.sin(ang) * r;
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.closePath();
        }

        _ensureStaticTiles() {
            if (this._staticTiles.length > 0) return;
            const doc = global.document;
            for (let t = 0; t < 4; t++) {
                let c = null;
                if (typeof OffscreenCanvas !== 'undefined') c = new OffscreenCanvas(256, 144);
                else if (doc && doc.createElement) { c = doc.createElement('canvas'); c.width = 256; c.height = 144; }
                if (!c) return;
                const sctx = c.getContext('2d');
                const img = sctx.createImageData(256, 144);
                const d = img.data;
                for (let i = 0; i < d.length; i += 4) {
                    const v = Math.random() < 0.14 ? 255 : Math.random() < 0.28 ? 14 : (Math.random() * 210) | 0;
                    d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
                }
                sctx.putImageData(img, 0, 0);
                this._staticTiles.push(c);
            }
        }

        render() {
            const ctx = this.ctx;
            const W = this.canvas.width, H = this.canvas.height;
            ctx.clearRect(0, 0, W, H);

            const active = Atomics.load(this.sabI32, SAB.TEL_ACTIVE) === 1;
            const armed = Atomics.load(this.sabI32, SAB.TEL_ARMED) === 1;
            const crashed = Atomics.load(this.sabI32, SAB.TEL_CRASHED) === 1;
            const needLow = Atomics.load(this.sabI32, SAB.TEL_NEED_DISARM_LOW) === 1;
            const thrOut = this.sabF32[SAB.TEL_THR_OUT] || 0;
            const spd = this.sabF32[SAB.TEL_SPEED_KMH] || 0;
            const altAgl = this.sabF32[SAB.TEL_ALT_AGL] || 0;
            const altMsl = this.sabF32[SAB.TEL_POS_Z] || 0;
            const pitchDeg = this.sabF32[SAB.TEL_PITCH_DEG] || 0;
            const rollDeg = this.sabF32[SAB.TEL_ROLL_DEG] || 0;
            const vbat = this.sabF32[SAB.TEL_VBAT] || 25.2;
            const gForce = this.sabF32[SAB.TEL_GFORCE] || 1.0;
            const fps = this.sabF32[SAB.TEL_WASM_FPS] || 0;
            const flSec = this.sabF32[SAB.TEL_FLIGHT_SEC] || 0;
            const srcNames = ['NO RC', 'RC3-WL', 'USB-RC', 'KEYBRD'];
            const src = srcNames[Atomics.load(this.sabI32, SAB.INPUT_SOURCE)] || 'NO RC';

            const bombActive = this.bombMode || Atomics.load(this.sabI32, SAB.BOMB_MODE) === 1;
            const bombPhase = bombActive ? Atomics.load(this.sabI32, SAB.BOMB_PHASE) : 0;
            const bombT = bombActive ? (this.sabF32[SAB.BOMB_PHASE_T] || 0) : 0;
            const bombCount = bombActive ? Atomics.load(this.sabI32, SAB.BOMB_COUNT) : 0;
            const bombImpactSeq = bombActive ? Atomics.load(this.sabI32, SAB.BOMB_IMPACT_SEQ) : 0;
            const bombDist = bombActive ? (this.sabF32[SAB.BOMB_DIST_M] || 0) : 0;
            const warHp = bombActive ? (this.sabF32[SAB.WAR_DRONE_HP] ?? 100) : 100;
            const warEw = bombActive ? (this.sabF32[SAB.WAR_EW_JAM] || 0) : 0;
            const warHostiles = bombActive ? Atomics.load(this.sabI32, SAB.WAR_HOSTILE_CNT) : 0;
            const warMil = bombActive ? Atomics.load(this.sabI32, SAB.WAR_MIL_CNT) : 0;
            const warAz = bombActive ? (this.sabF32[SAB.WAR_THREAT_AZ_DEG] || 0) : 0;
            const warType = bombActive ? Atomics.load(this.sabI32, SAB.WAR_THREAT_TYPE) : 0;
            const warHitSeq = bombActive ? Atomics.load(this.sabI32, SAB.WAR_HIT_SEQ) : 0;
            const warShotSeq = bombActive ? Atomics.load(this.sabI32, SAB.WAR_SHOT_SEQ) : 0;
            const warShotDown = bombActive ? Atomics.load(this.sabI32, SAB.WAR_SHOTDOWN) === 1 : false;
            const warWaveNum = bombActive ? clamp(Atomics.load(this.sabI32, SAB.WAR_WAVE_NUM) || 1, 1, 5) : 1;
            const warWaveBannerSeq = bombActive ? Atomics.load(this.sabI32, SAB.WAR_WAVE_BANNER_SEQ) : 0;
            const rawHitPct = bombActive ? this.sabF32[SAB.CFG_ENEMY_HIT_PCT] : 10;
            const enemyHitPct = Number.isFinite(rawHitPct) ? clamp(rawHitPct, 0, 100) : 10;
            const wantedStars = clamp(Atomics.load(this.sabI32, SAB.WAR_WANTED_STARS) || 0, 0, 5);
            const wantedFlash = Atomics.load(this.sabI32, SAB.WAR_WANTED_FLASH) === 1;
            const wantedOverride = Atomics.load(this.sabI32, SAB.CFG_WANTED_OVERRIDE);
            const nowPerf = performance.now();

            if (wantedStars > this._lastWantedStars) {
                this.audio.playStarGain();
            }
            this._lastWantedStars = wantedStars;

            if (bombActive && bombImpactSeq !== this._lastImpactSeq) {
                this._lastImpactSeq = bombImpactSeq;
                this.audio.playExplosion();
            }
            if (bombActive && warHitSeq !== this._lastHitSeq) {
                this._lastHitSeq = warHitSeq;
                this.audio.playHit();
            }
            if (bombActive && warShotSeq !== this._lastShotSeq) {
                this._lastShotSeq = warShotSeq;
                this.audio.playGunshot();
            }
            if (bombActive && warWaveBannerSeq !== this._lastWaveBannerSeq) {
                this._lastWaveBannerSeq = warWaveBannerSeq;
                this._waveBannerUntil = nowPerf + 3200;
                this._waveBannerWave = warWaveNum;
            }

            const rpms = this.isLiftoff ? [
                this.sabF32[SAB.TEL_M1_RPM] || 0,
                this.sabF32[SAB.TEL_M2_RPM] || 0,
                this.sabF32[SAB.TEL_M3_RPM] || 0,
                this.sabF32[SAB.TEL_M4_RPM] || 0,
            ] : null;
            const propwashLvl = this.isLiftoff ? (this.sabF32[SAB.TEL_PROPWASH_LVL] || 0) : 0;

            const rotorOn = active && armed && !crashed && !(bombActive && (bombPhase === 1 || bombPhase === 2));
            this.audio.update(rotorOn, thrOut, spd, rpms, propwashLvl);
            if (this.vtxStatic && bombActive && active) {
                if (bombPhase === 1 && bombT > 0.72) this.audio.setStaticLevel(((bombT - 0.72) / 0.28) * 0.45);
                else if (bombPhase === 2) this.audio.setStaticLevel(0.85);
                else if (bombPhase === 3) this.audio.setStaticLevel((1.0 - bombT) * 0.85);
                else this.audio.setStaticLevel(warEw > 0.14 ? warEw * 0.58 : 0.0);
            } else {
                this.audio.setStaticLevel(0.0);
            }

            const sbs = this.stereoMode;
            const passes = sbs ? [
                { x0: 0,       sx: 0.5, convPx: +4 },
                { x0: W * 0.5, sx: 0.5, convPx: -4 },
            ] : [
                { x0: 0, sx: 1.0, convPx: 0 },
            ];

            for (const eye of passes) {
                ctx.save();
                if (sbs) {
                    ctx.beginPath();
                    ctx.rect(eye.x0, 0, W * 0.5, H);
                    ctx.clip();
                    ctx.translate(eye.x0 + eye.convPx, 0);
                    ctx.scale(eye.sx, 1.0);
                }

                if (this.showOsd && active && !(bombActive && bombPhase === 2)) {
                ctx.save();
                ctx.globalAlpha = this.osdOpacity;

                // 1. Center artificial horizon & reticle
                if (this.showLadder) {
                    const cx = W * 0.5, cy = H * 0.5;
                    ctx.save();
                    ctx.translate(cx, cy);
                    // Crosshair dot
                    ctx.strokeStyle = 'rgba(0,255,170,0.85)';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(-14, 0); ctx.lineTo(-5, 0);
                    ctx.moveTo(5, 0); ctx.lineTo(14, 0);
                    ctx.moveTo(0, -14); ctx.lineTo(0, -5);
                    ctx.moveTo(0, 5); ctx.lineTo(0, 14);
                    ctx.stroke();

                    // Tilted horizon bar
                    ctx.rotate(-rollDeg * Math.PI / 180.0);
                    const py = clamp(pitchDeg * 4.0, -200, 200);
                    ctx.strokeStyle = 'rgba(130,255,200,0.55)';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(-110, py); ctx.lineTo(-36, py);
                    ctx.moveTo(36, py); ctx.lineTo(110, py);
                    ctx.moveTo(-110, py); ctx.lineTo(-110, py + 12);
                    ctx.moveTo(110, py); ctx.lineTo(110, py + 12);
                    ctx.stroke();
                    ctx.restore();
                }

                // 2. Corner telemetry (DJI O3/Betaflight inspired crisp monospaced HUD inside safe zone)
                const padX = 56, padY = 44;
                ctx.font = 'bold 24px Consolas, monospace';
                ctx.shadowColor = 'rgba(0,0,0,0.85)';
                ctx.shadowBlur = 4;
                ctx.shadowOffsetX = 1;
                ctx.shadowOffsetY = 1;

                // Top-left: Mode, FPS, Input Source
                const modeList = this.isLiftoff ? LT.LIFTOFF_MODES : MODES;
                const modeName = modeList[Atomics.load(this.sabI32, SAB.CFG_MODE)] || 'ACRO';
                ctx.fillStyle = '#7ef9b0';
                ctx.textAlign = 'left';
                const engTag = this.isLiftoff ? 'LIFTOFF // ' : '';
                ctx.fillText(`${engTag}${modeName}   ${fps.toFixed(0)} FPS   [${src}]`, padX, padY);
                ctx.fillStyle = '#c8e4ff';
                ctx.font = 'bold 20px Consolas, monospace';
                const craftTag = this.isLiftoff ? (LT.LIFTOFF_BLUEPRINTS[this.blueprintIdx]?.name || '5"') + '  |  ' : '';
                ctx.fillText(`${craftTag}${SPOTS[this.spotIdx].name}   TILT ${Math.round(this.sabF32[SAB.CFG_TILT_DEG])}°   FOV ${Math.round(this.sabF32[SAB.CFG_HFOV_DEG])}°`, padX, padY + 30);

                // Top-right: Battery + Timer + Menu hint
                ctx.textAlign = 'right';
                ctx.font = 'bold 24px Consolas, monospace';
                const mm = String(Math.floor(flSec / 60)).padStart(2, '0');
                const ss = String(Math.floor(flSec % 60)).padStart(2, '0');
                if (this.isLiftoff) {
                    const vCell = this.sabF32[SAB.TEL_VCELL] || 4.2;
                    const amps = this.sabF32[SAB.TEL_AMPS] || 0;
                    const mah = this.sabF32[SAB.TEL_MAH_DRAWN] || 0;
                    const bpCells = LT.LIFTOFF_BLUEPRINTS[this.blueprintIdx]?.cells || 6;
                    ctx.fillStyle = vCell < 3.45 ? '#ff6b6b' : '#ffffff';
                    ctx.fillText(`${vbat.toFixed(1)}V (${vCell.toFixed(2)}V/c ${bpCells}S)   ${Math.round(mah)}mAh   ${amps.toFixed(0)}A   ${mm}:${ss}`, W - padX, padY);
                } else {
                    ctx.fillStyle = vbat < 21.6 ? '#ff6b6b' : '#ffffff';
                    ctx.fillText(`${vbat.toFixed(1)}V 6S   ${mm}:${ss}`, W - padX, padY);
                }
                ctx.fillStyle = '#a0c4e8';
                ctx.font = 'bold 18px Consolas, monospace';
                ctx.fillText('5D CLICK / [M] DRONE MENU   [C] CALIBRATE   [R] RESET', W - padX, padY + 28);

                // Classic GTA V 5-Star Wanted Level row (all modes when wanted or in Bomb Warzone)
                if (wantedStars > 0 || wantedOverride >= 0 || bombActive) {
                    const blinkOn = !wantedFlash || (Math.floor(nowPerf / 260) % 2 === 0);
                    const sirenRed = (Math.floor(nowPerf / 180) % 2) === 0;
                    const starGap = 28;
                    const starY = padY + 56;
                    ctx.save();
                    for (let si = 0; si < 5; si++) {
                        // Draw 5 stars left-to-right ending flush with W - padX
                        const sx = W - padX - 12 - (4 - si) * starGap;
                        const lit = si < wantedStars;
                        this._drawStar(ctx, sx, starY, 12, 5.2);
                        if (lit && blinkOn) {
                            ctx.shadowColor = wantedFlash ? 'rgba(255,255,255,0.65)' : (sirenRed ? 'rgba(255,60,60,0.95)' : 'rgba(60,150,255,0.95)');
                            ctx.shadowBlur = 10;
                            ctx.fillStyle = '#ffffff';
                            ctx.fill();
                            ctx.lineWidth = 1.6;
                            ctx.strokeStyle = 'rgba(0,0,0,0.85)';
                            ctx.stroke();
                        } else {
                            ctx.shadowBlur = 0;
                            ctx.fillStyle = lit ? 'rgba(255,255,255,0.18)' : 'rgba(15,20,30,0.45)';
                            ctx.fill();
                            ctx.lineWidth = 1.4;
                            ctx.strokeStyle = lit ? 'rgba(255,255,255,0.35)' : 'rgba(255,255,255,0.22)';
                            ctx.stroke();
                        }
                    }
                    if (wantedStars > 0 && wantedFlash) {
                        ctx.shadowBlur = 4;
                        ctx.textAlign = 'right';
                        ctx.font = 'bold 13px Consolas, monospace';
                        ctx.fillStyle = blinkOn ? '#93c5fd' : 'rgba(147,197,253,0.45)';
                        ctx.fillText('EVADING COPS', W - padX, starY + 22);
                    }
                    ctx.restore();
                }

                if (this.isLiftoff && propwashLvl > 0.35 && !this.menuOpen) {
                    ctx.textAlign = 'center';
                    ctx.font = 'bold 22px Consolas, monospace';
                    ctx.fillStyle = 'rgba(255, 165, 60, 0.9)';
                    ctx.fillText('~ PROPWASH TURBULENCE ~', W * 0.5, H * 0.80);
                }

                // Bottom-left: Throttle, G-force, Arm banner
                ctx.textAlign = 'left';
                ctx.font = 'bold 24px Consolas, monospace';
                ctx.fillStyle = '#ffffff';
                ctx.fillText(`THR ${String(Math.round(thrOut * 100)).padStart(3, ' ')}%   ${gForce.toFixed(1)}G`, padX, H - padY - 28);
                ctx.fillStyle = crashed ? '#ff5252' : armed ? '#7ef9b0' : '#ffd166';
                ctx.fillText(crashed ? '** CRASHED **' : armed ? 'ARMED' : (needLow ? 'LOWER THROTTLE TO ARM' : 'DISARMED [SPACE / SW]'), padX, H - padY);

                // Bottom-right: Speed & Altitude
                ctx.textAlign = 'right';
                ctx.fillStyle = '#ffffff';
                ctx.fillText(`${Math.round(spd)} KM/H`, W - padX, H - padY - 28);
                ctx.fillStyle = '#9be7ff';
                ctx.fillText(`AGL ${Math.round(altAgl)}m   MSL ${Math.round(altMsl)}m`, W - padX, H - padY);

                // Center alert if disarmed while not in menu
                if (!this.menuOpen && !armed && !(bombActive && (bombPhase === 1 || bombPhase === 2))) {
                    ctx.textAlign = 'center';
                    ctx.font = 'bold 28px Consolas, monospace';
                    ctx.fillStyle = needLow ? '#ff6b6b' : '#ffd166';
                    ctx.fillText(needLow ? 'LOWER THROTTLE STICK TO ZERO TO ARM' : 'DISARMED — PRESS SPACE OR FLIP ARM SWITCH', W * 0.5, H * 0.72);
                }

                // Tactical Bomb Drone Warzone HUD (RWR threat, armor, EW jamming, military spawns)
                if (bombActive && bombPhase === 0) {
                    if (this.vtxStatic && warEw > 0.14) {
                        this._ensureStaticTiles();
                        if (this._staticTiles.length) {
                            ctx.save();
                            ctx.globalAlpha = Math.min(0.42, warEw * 0.40);
                            ctx.imageSmoothingEnabled = false;
                            ctx.drawImage(this._staticTiles[(Math.random() * this._staticTiles.length) | 0], 0, 0, W, H);
                            ctx.restore();
                        }
                    }

                    const curWaveName = (INV && INV.WAVES[warWaveNum - 1]?.name) || WAVE_NAMES[warWaveNum - 1];
                    ctx.textAlign = 'center';
                    ctx.font = 'bold 20px Consolas, monospace';
                    ctx.fillStyle = armed ? '#ff6b6b' : '#fbbf24';
                    const hdr = `${armed ? 'WARHEAD ARMED' : 'WARHEAD SAFE'}  |  ARMOR ${Math.round(warHp)}%  |  HOSTILES ${warHostiles}  MIL ${warMil}  |  STRIKES ${bombCount}`;
                    ctx.fillText(hdr, W * 0.5, padY);

                    // Armor bar
                    const bw = 220, bx = W * 0.5 - bw * 0.5, by = padY + 9;
                    ctx.fillStyle = 'rgba(0,0,0,0.55)';
                    ctx.fillRect(bx, by, bw, 7);
                    ctx.fillStyle = warHp > 55 ? '#4ade80' : warHp > 25 ? '#fbbf24' : '#ef4444';
                    ctx.fillRect(bx, by, bw * Math.max(0, Math.min(1, warHp / 100)), 7);

                    ctx.font = 'bold 16px Consolas, monospace';
                    ctx.fillStyle = warEw > 0.25 ? '#f87171' : '#fca5a5';
                    const subParts = [
                        `WAVE ${warWaveNum}/5: ${curWaveName}`,
                        `HIT ${Math.round(enemyHitPct)}%`,
                        '[E] AIRBURST',
                        '[T] TANK',
                        '[N] WAVE+',
                    ];
                    if (bombCount > 0 && bombDist > 5) subParts.push(`CARNAGE ${Math.round(bombDist)}m`);
                    if (warEw > 0.25) subParts.push(`!! EW JAM ${Math.round(warEw * 100)}% !!`);
                    ctx.fillText(subParts.join('  |  '), W * 0.5, padY + 36);

                    if (warType > 0) {
                        const tNames = ['', 'HOSTILES', 'COPS', 'MILITARY', 'TANK / AIR'];
                        const arrow = Math.abs(warAz) < 28 ? '▲ AHEAD' : Math.abs(warAz) > 152 ? '▼ SIX' : warAz > 0 ? '► RIGHT' : '◄ LEFT';
                        ctx.fillStyle = warType >= 3 ? '#fb7185' : '#fcd34d';
                        ctx.fillText(`RWR: ${tNames[warType] || 'HOSTILE'} ${arrow}`, W * 0.5, padY + 58);
                    }

                    if (nowPerf < this._waveBannerUntil) {
                        const rem = this._waveBannerUntil - nowPerf;
                        const fade = rem < 450 ? rem / 450 : (3200 - rem < 250 ? (3200 - rem) / 250 : 1.0);
                        const bwNum = clamp(this._waveBannerWave || warWaveNum, 1, 5);
                        const bwSpec = (INV && INV.WAVES[bwNum - 1]) || { name: WAVE_NAMES[bwNum - 1], subtitle: 'ESCALATED COMBAT RESPONSE' };
                        ctx.save();
                        ctx.globalAlpha = clamp(fade, 0, 1);
                        const boxW = 540, boxH = 68;
                        const bx0 = W * 0.5 - boxW * 0.5, by0 = padY + 86;
                        ctx.fillStyle = 'rgba(20, 8, 10, 0.84)';
                        ctx.strokeStyle = '#ff5252';
                        ctx.lineWidth = 2;
                        ctx.beginPath();
                        ctx.roundRect(bx0, by0, boxW, boxH, 8);
                        ctx.fill();
                        ctx.stroke();
                        ctx.textAlign = 'center';
                        ctx.font = 'bold 22px Consolas, monospace';
                        ctx.fillStyle = '#ff6b6b';
                        ctx.fillText(`// INVASION WAVE ${bwNum}/5: ${bwSpec.name} //`, W * 0.5, by0 + 28);
                        ctx.font = 'bold 15px Consolas, monospace';
                        ctx.fillStyle = '#fde68a';
                        ctx.fillText(bwSpec.subtitle, W * 0.5, by0 + 52);
                        ctx.restore();
                    }
                }

                ctx.restore();
            }

            // Bomb Drone Phase 1/2/3 full-frame 3D VTX effects (flash, static tears, snow, reconnect)
            if (bombActive && active && bombPhase > 0) {
                ctx.save();
                if (bombPhase === 1) {
                    if (bombT < 0.22) {
                        const a = Math.max(0, 1.0 - bombT / 0.22);
                        const grad = ctx.createRadialGradient(W * 0.5, H * 0.5, 40, W * 0.5, H * 0.5, W * 0.55);
                        grad.addColorStop(0, `rgba(255,255,235,${(a * 0.92).toFixed(2)})`);
                        grad.addColorStop(0.5, `rgba(255,140,30,${(a * 0.65).toFixed(2)})`);
                        grad.addColorStop(1, `rgba(180,30,0,${(a * 0.25).toFixed(2)})`);
                        ctx.fillStyle = grad;
                        ctx.fillRect(0, 0, W, H);
                    }
                    ctx.textAlign = 'center';
                    ctx.font = 'bold 34px Consolas, monospace';
                    ctx.fillStyle = '#ff5252';
                    ctx.shadowColor = 'rgba(0,0,0,0.9)';
                    ctx.shadowBlur = 8;
                    ctx.fillText(warShotDown ? '*** SHOT DOWN — WARHEAD COOKOFF ***' : '*** IMPACT DETONATION ***', W * 0.5, 110);
                    ctx.font = 'bold 24px Consolas, monospace';
                    ctx.fillStyle = '#ffd166';
                    ctx.fillText(`STRIKE #${bombCount}`, W * 0.5, 146);
                    if (this.vtxStatic && bombT > 0.65) {
                        const tear = (bombT - 0.65) / 0.35;
                        this._ensureStaticTiles();
                        if (this._staticTiles.length) {
                            ctx.globalAlpha = tear * 0.45;
                            ctx.imageSmoothingEnabled = false;
                            ctx.drawImage(this._staticTiles[(Math.random() * this._staticTiles.length) | 0], 0, 0, W, H);
                            ctx.globalAlpha = 1.0;
                        }
                        for (let b = 0; b < 6; b++) {
                            const by = Math.random() * H;
                            const bh = 8 + Math.random() * 28;
                            ctx.fillStyle = `rgba(255,255,255,${(0.18 + tear * 0.35).toFixed(2)})`;
                            ctx.fillRect(0, by, W, bh);
                        }
                    }
                } else if (bombPhase === 2) {
                    if (this.vtxStatic) {
                        this._ensureStaticTiles();
                        if (this._staticTiles.length) {
                            ctx.imageSmoothingEnabled = false;
                            ctx.drawImage(this._staticTiles[(Math.random() * this._staticTiles.length) | 0], 0, 0, W, H);
                        } else {
                            ctx.fillStyle = '#222';
                            ctx.fillRect(0, 0, W, H);
                        }
                        const rollY = ((bombT * 3.5) % 1.0) * H;
                        ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
                        ctx.fillRect(0, rollY, W, 68);
                        ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
                        for (let y = 0; y < H; y += 6) ctx.fillRect(0, y, W, 2);
                    } else {
                        ctx.fillStyle = 'rgba(8, 12, 18, 0.88)';
                        ctx.fillRect(0, 0, W, H);
                    }
                    ctx.textAlign = 'center';
                    ctx.font = 'bold 34px Consolas, monospace';
                    ctx.fillStyle = this.vtxStatic ? (Math.random() < 0.85 ? '#f8fafc' : '#94a3b8') : '#e2e8f0';
                    ctx.fillText(`SIGNAL LOST // LINKING DRONE #${bombCount + 1}...`, W * 0.5, H * 0.5);
                } else if (bombPhase === 3) {
                    if (this.vtxStatic) {
                        this._ensureStaticTiles();
                        if (this._staticTiles.length) {
                            ctx.globalAlpha = Math.max(0, (1.0 - bombT) * 0.9);
                            ctx.imageSmoothingEnabled = false;
                            ctx.drawImage(this._staticTiles[(Math.random() * this._staticTiles.length) | 0], 0, 0, W, H);
                            ctx.globalAlpha = 1.0;
                        }
                    }
                    ctx.textAlign = 'center';
                    ctx.font = 'bold 28px Consolas, monospace';
                    ctx.fillStyle = '#4ade80';
                    ctx.fillText(`VTX LOCKED — DRONE #${bombCount + 1} ONLINE`, W * 0.5, 110);
                }
                ctx.restore();
            }

            // 3. In-Goggle 5-Way Joystick Settings Menu OR Stick Calibration Wizard
            if (this.calibration && this.calibration.wizard.active) {
                this.calibration.renderWizard(ctx, W, H);
            } else if (this.menuOpen) {
                this._renderMenu(ctx, W, H);
            }

            // 4. Toast notification
            if (this.toast && performance.now() < this.toastUntil) {
                ctx.save();
                ctx.font = 'bold 24px Consolas, monospace';
                ctx.textAlign = 'center';
                const tw = ctx.measureText(this.toast).width + 44;
                ctx.fillStyle = 'rgba(10, 18, 28, 0.88)';
                ctx.strokeStyle = '#4de8b0';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.roundRect(W * 0.5 - tw * 0.5, 92, tw, 44, 8);
                ctx.fill();
                ctx.stroke();
                ctx.fillStyle = '#e8fff6';
                ctx.fillText(this.toast, W * 0.5, 122);
                ctx.restore();
            }
                ctx.restore();
            }
        }

        _renderRateGraph(ctx, gx, gy, gw, gh) {
            const I = this.sabI32, F = this.sabF32;
            const rm = Atomics.load(I, SAB.LT_RATE_MODEL);
            const prParams = { expo: F[SAB.CFG_EXPO], rcRate: F[SAB.CFG_RC_RATE], superRate: F[SAB.CFG_SUPER_RATE], centerSens: F[SAB.LT_CENTER_SENS], maxRate: F[SAB.LT_MAX_RATE] };
            const ywParams = { expo: F[SAB.CFG_YAW_EXPO], rcRate: F[SAB.CFG_YAW_RC], superRate: F[SAB.CFG_YAW_SUPER], centerSens: F[SAB.LT_YAW_CENTER] || F[SAB.LT_CENTER_SENS] * 0.42, maxRate: F[SAB.LT_YAW_MAX] || F[SAB.LT_MAX_RATE] * 0.42 };
            const evalPR = (x) => this.isLiftoff ? LT.computeRateDegPerSec(x, rm, prParams) : betaflightRate(x, F[SAB.CFG_RC_RATE], F[SAB.CFG_SUPER_RATE], F[SAB.CFG_EXPO]);
            const evalYW = (x) => this.isLiftoff ? LT.computeRateDegPerSec(x, rm, ywParams) : betaflightRate(x, F[SAB.CFG_YAW_RC], F[SAB.CFG_YAW_SUPER], F[SAB.CFG_YAW_EXPO]);

            const maxDps = Math.max(400, evalPR(1.0), evalYW(1.0));
            ctx.save();
            ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
            ctx.strokeStyle = 'rgba(100, 180, 220, 0.35)';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.roundRect(gx, gy, gw, gh, 10);
            ctx.fill();
            ctx.stroke();

            const px = gx + 16, py = gy + 36, pw = gw - 32, ph = gh - 72;
            ctx.strokeStyle = 'rgba(255,255,255,0.08)';
            ctx.lineWidth = 1;
            for (let g = 0; g <= 4; g++) {
                const yy = py + (ph * g) / 4;
                ctx.beginPath(); ctx.moveTo(px, yy); ctx.lineTo(px + pw, yy); ctx.stroke();
            }

            // Yaw curve (amber)
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 2;
            ctx.beginPath();
            for (let s = 0; s <= 40; s++) {
                const u = s / 40;
                const d = evalYW(u);
                const x = px + u * pw, y = py + ph - (d / maxDps) * ph;
                if (s === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            }
            ctx.stroke();

            // Roll/Pitch curve (cyan)
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 3;
            ctx.beginPath();
            for (let s = 0; s <= 40; s++) {
                const u = s / 40;
                const d = evalPR(u);
                const x = px + u * pw, y = py + ph - (d / maxDps) * ph;
                if (s === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            }
            ctx.stroke();

            // Live stick deflection markers on curves (Yaw amber, P/R green)
            const liveY = clamp(Math.abs(F[SAB.STICK_Y] || 0), 0, 1);
            const liveYD = evalYW(liveY);
            ctx.fillStyle = '#fbbf24';
            ctx.beginPath();
            ctx.arc(px + liveY * pw, py + ph - (liveYD / maxDps) * ph, 5, 0, Math.PI * 2);
            ctx.fill();

            const liveU = clamp(Math.max(Math.abs(F[SAB.STICK_R] || 0), Math.abs(F[SAB.STICK_P] || 0)), 0, 1);
            const liveD = evalPR(liveU);
            ctx.fillStyle = '#4ade80';
            ctx.beginPath();
            ctx.arc(px + liveU * pw, py + ph - (liveD / maxDps) * ph, 6, 0, Math.PI * 2);
            ctx.fill();

            ctx.font = 'bold 16px Consolas, monospace';
            ctx.textAlign = 'left';
            ctx.fillStyle = '#38bdf8';
            ctx.fillText(`P/R: ${Math.round(evalPR(1.0))} d/s`, gx + 14, gy + 22);
            ctx.textAlign = 'right';
            ctx.fillStyle = '#fbbf24';
            ctx.fillText(`YAW: ${Math.round(evalYW(1.0))}`, gx + gw - 14, gy + 22);
            ctx.textAlign = 'center';
            ctx.fillStyle = '#86efac';
            ctx.fillText(`STICK ${Math.round(liveU * 100)}% = ${Math.round(liveD)} d/s`, gx + gw * 0.5, gy + gh - 12);
            ctx.restore();
        }

        _renderMenu(ctx, W, H) {
            const isRates = this.tabIdx === 1;
            const mw = isRates ? 1140 : 860, mh = 560;
            const listW = isRates ? 800 : mw;
            const mx = (W - mw) * 0.5, my = (H - mh) * 0.5;
            ctx.save();
            ctx.fillStyle = 'rgba(10, 14, 22, 0.88)';
            ctx.strokeStyle = 'rgba(80, 230, 180, 0.85)';
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.roundRect(mx, my, mw, mh, 14);
            ctx.fill();
            ctx.stroke();

            // Header
            ctx.font = 'bold 24px Consolas, monospace';
            ctx.fillStyle = '#6cf5c0';
            ctx.textAlign = 'left';
            ctx.fillText(this.isLiftoff ? 'LIFTOFF FPV // 5-WAY DRONE SETTINGS' : 'LOS SANTOS FPV // 5-WAY DRONE SETTINGS', mx + 26, my + 40);
            ctx.font = '16px Consolas, monospace';
            ctx.fillStyle = '#8aa8c4';
            ctx.textAlign = 'right';
            ctx.fillText('5D UP/DN: MOVE  L/R: ADJUST  CLICK: ACT  BACK: CLOSE', mx + mw - 26, my + 39);

            // Tab Strip (rowIdx === -1 selects tab bar)
            const tabY = my + 60, tabH = 38;
            const tabW = (mw - 52) / this.tabs.length;
            for (let t = 0; t < this.tabs.length; t++) {
                const tx = mx + 26 + t * tabW;
                const activeTab = t === this.tabIdx;
                const focusedTab = activeTab && this.rowIdx === -1;
                ctx.fillStyle = focusedTab ? '#34d399' : activeTab ? 'rgba(52, 211, 153, 0.25)' : 'rgba(255,255,255,0.06)';
                ctx.beginPath();
                ctx.roundRect(tx + 2, tabY, tabW - 4, tabH, 6);
                ctx.fill();
                ctx.font = 'bold 18px Consolas, monospace';
                ctx.textAlign = 'center';
                ctx.fillStyle = focusedTab ? '#081218' : activeTab ? '#80ffd0' : '#9fb4c8';
                ctx.fillText(this.tabs[t], tx + tabW * 0.5, tabY + 25);
            }

            // Items
            const items = this.getTabItems(this.tabIdx);
            const startY = tabY + 54;
            const rowH = items.length > 10 ? 36 : items.length > 8 ? 41 : 44;
            const txtOffY = rowH < 40 ? 24 : 29;
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                const ry = startY + i * rowH;
                const sel = i === this.rowIdx;
                if (sel) {
                    ctx.fillStyle = 'rgba(52, 211, 153, 0.22)';
                    ctx.strokeStyle = '#4de8b0';
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    ctx.roundRect(mx + 26, ry, listW - 52, rowH - 6, 8);
                    ctx.fill();
                    ctx.stroke();
                } else {
                    ctx.fillStyle = 'rgba(255,255,255,0.03)';
                    ctx.beginPath();
                    ctx.roundRect(mx + 26, ry, listW - 52, rowH - 6, 8);
                    ctx.fill();
                }

                ctx.font = rowH < 40 ? 'bold 19px Consolas, monospace' : 'bold 21px Consolas, monospace';
                ctx.textAlign = 'left';
                ctx.fillStyle = sel ? '#ffffff' : '#b8cbe0';
                ctx.fillText((sel ? '> ' : '  ') + it.label, mx + 40, ry + txtOffY);

                if (it.bar) {
                    const frac = clamp(it.bar(), 0, 1);
                    const bx = mx + listW - 355, bw = 180, by = ry + Math.round((rowH - 22) * 0.5), bh = 14;
                    ctx.fillStyle = 'rgba(255,255,255,0.12)';
                    ctx.fillRect(bx, by, bw, bh);
                    ctx.fillStyle = '#4de8b0';
                    ctx.fillRect(bx, by, bw * frac, bh);
                }

                ctx.textAlign = 'right';
                ctx.fillStyle = sel ? '#6cf5c0' : '#e0eefc';
                ctx.fillText(`< ${it.val()} >`, mx + listW - 42, ry + txtOffY);
            }

            if (isRates) {
                this._renderRateGraph(ctx, mx + listW - 10, startY, mw - listW - 16, 344);
            }

            // Footer live summary
            ctx.font = '16px Consolas, monospace';
            ctx.fillStyle = '#7b99b8';
            ctx.textAlign = 'left';
            const posX = (this.sabF32[SAB.TEL_POS_X] || 0).toFixed(0);
            const posY = (this.sabF32[SAB.TEL_POS_Y] || 0).toFixed(0);
            const posZ = (this.sabF32[SAB.TEL_POS_Z] || 0).toFixed(0);
            ctx.fillText(`POS (${posX}, ${posY}, ${posZ})   HOLD BACK 2S: EXIT TO DJI UI`, mx + 28, my + mh - 18);
            ctx.restore();
        }
    }

    global.FpvMenuAndOsd = FpvMenuAndOsd;
})(typeof globalThis !== 'undefined' ? globalThis : this);
