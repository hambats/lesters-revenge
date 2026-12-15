// Liftoff-style USB / Wireless Transmitter Calibration Manager & Interactive Wizard.
// Supports DJI FPV RC3/RC2 USB, Wireless Goggles 3 RC3 (@g3stick), EdgeTX/RadioMaster/TBS,
// and standard Gamepads, with persisted per-device calibration in /api/calibration (calibration.json).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        const base = require('./fpv_physics.js');
        module.exports = factory(base);
    } else {
        root.FpvCalibration = factory(root.FpvPhysics);
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (Base) {
    'use strict';

    const { clamp, applyDeadzone } = Base;

    const EV_UP = 103, EV_DOWN = 108, EV_LEFT = 105, EV_RIGHT = 106, EV_ENTER = 28, EV_BACK = 158;

    function clone(o) { return JSON.parse(JSON.stringify(o)); }

    function makeDefaultRc3Profile() {
        return {
            id: 'g3_rc3_wireless',
            name: 'Goggles 3 Wireless RC3',
            kind: 'rc3',
            calibrated: false,
            deadzone: 0.04,
            axes: {
                t: { axis: 2, min: 192, center: 992, max: 1792, invert: false },
                y: { axis: 3, min: 192, center: 992, max: 1792, invert: false },
                p: { axis: 1, min: 192, center: 992, max: 1792, invert: false },
                r: { axis: 0, min: 192, center: 992, max: 1792, invert: false },
            },
            armSwitch: null,
        };
    }

    function matchPresetProfile(gp) {
        const id = (gp && gp.id ? gp.id : 'USB Controller');
        const lo = id.toLowerCase();
        const maxAx = (gp && gp.axes && gp.axes.length) ? gp.axes.length - 1 : 3;
        if (lo.includes('dji') || lo.includes('fpv')) {
            return {
                id,
                name: 'DJI FPV Controller USB',
                kind: 'gamepad',
                calibrated: false,
                deadzone: 0.04,
                axes: {
                    t: { axis: Math.min(2, maxAx), min: -0.90, center: 0.0, max: 0.90, invert: true },
                    y: { axis: Math.min(3, maxAx), min: -0.90, center: 0.0, max: 0.90, invert: false },
                    // Pitch reversed per DJI HID sign: raw forward stick -> +P (nose down)
                    p: { axis: Math.min(1, maxAx), min: -0.90, center: 0.0, max: 0.90, invert: false },
                    r: { axis: 0, min: -0.90, center: 0.0, max: 0.90, invert: false },
                },
                armBtn: -1,
                armAxis: -1,
            };
        }
        if (lo.includes('radiomaster') || lo.includes('edgetx') || lo.includes('opentx') || lo.includes('tbs') || lo.includes('tango') || lo.includes('frsky') || lo.includes('jumper') || lo.includes('elrs') || lo.includes('betafpv') || (gp && gp.mapping !== 'standard')) {
            return {
                id,
                name: 'Radio / EdgeTX Transmitter (AETR)',
                kind: 'gamepad',
                calibrated: false,
                deadzone: 0.03,
                axes: {
                    t: { axis: Math.min(2, maxAx), min: -1.0, center: 0.0, max: 1.0, invert: false },
                    y: { axis: Math.min(3, maxAx), min: -1.0, center: 0.0, max: 1.0, invert: false },
                    p: { axis: Math.min(1, maxAx), min: -1.0, center: 0.0, max: 1.0, invert: false },
                    r: { axis: 0, min: -1.0, center: 0.0, max: 1.0, invert: false },
                },
                armBtn: -1,
                armAxis: -1,
            };
        }
        return {
            id,
            name: 'Standard / Xbox Gamepad',
            kind: 'gamepad',
            calibrated: false,
            deadzone: 0.08,
            isXboxFallback: true,
            axes: {
                t: { axis: 1, min: 0.0, center: 0.0, max: -1.0, invert: false },
                y: { axis: 0, min: -1.0, center: 0.0, max: 1.0, invert: false },
                p: { axis: 3, min: -1.0, center: 0.0, max: 1.0, invert: true },
                r: { axis: 2, min: -1.0, center: 0.0, max: 1.0, invert: false },
            },
            armBtn: 0,
            armAxis: -1,
        };
    }

    function normSignedAxis(raw, axCfg, dz) {
        if (!axCfg) return 0;
        const min = axCfg.min, max = axCfg.max, cen = axCfg.center;
        const spanPos = Math.max(0.05, max - cen);
        const spanNeg = Math.max(0.05, cen - min);
        let v = raw >= cen ? (raw - cen) / spanPos : (raw - cen) / spanNeg;
        v = clamp(v, -1.0, 1.0);
        if (axCfg.invert) v = -v;
        return applyDeadzone(v, dz || 0);
    }

    function normThrottleAxis(raw, axCfg) {
        if (!axCfg) return 0;
        const span = Math.max(0.05, axCfg.max - axCfg.min);
        let v = clamp((raw - axCfg.min) / span, 0.0, 1.0);
        if (axCfg.invert) v = 1.0 - v;
        return v < 0.015 ? 0.0 : v > 0.99 ? 1.0 : v;
    }

    // Apply Stick Mode rotation only when profile is uncalibrated preset; calibrated profiles directly map each function
    function applyStickMode(vals, stickMode, profileCalibrated) {
        if (profileCalibrated || !stickMode) return vals;
        if (stickMode === 1) {
            return { t: clamp((vals.p + 1) * 0.5, 0, 1), y: vals.y, p: vals.t * 2 - 1, r: vals.r };
        }
        return vals;
    }

    const STEPS = [
        { key: 'DETECT',   title: 'STEP 1/8: SELECT CONTROLLER' },
        { key: 'CENTER',   title: 'STEP 2/8: REST / CENTER BOTH STICKS' },
        { key: 'THROTTLE', title: 'STEP 3/8: PUSH THROTTLE UP (100%)' },
        { key: 'YAW',      title: 'STEP 4/8: PUSH YAW FULL RIGHT' },
        { key: 'PITCH',    title: 'STEP 5/8: PUSH PITCH FORWARD / UP' },
        { key: 'ROLL',     title: 'STEP 6/8: PUSH ROLL FULL RIGHT' },
        { key: 'LIMITS',   title: 'STEP 7/8: SWIRL BOTH STICKS TO ALL CORNERS' },
        { key: 'ARM',      title: 'STEP 8/8: FLIP ARM SWITCH (OR SKIP)' },
        { key: 'TEST',     title: 'CALIBRATION READY: VERIFY & SAVE' },
    ];

    class CalibrationManager {
        constructor() {
            this.profiles = {
                g3_rc3_wireless: makeDefaultRc3Profile(),
            };
            this.activeDeviceKey = 'g3_rc3_wireless';
            this.globalDeadzone = 0.04;
            this.idleRc3B10 = -1;
            this.resetHeld = false;
            this.onNotify = null;

            this.wizard = {
                active: false,
                step: 0,
                selRow: 5,
                targetKey: null,
                targetKind: null,
                restCenter: [],
                minSeen: [],
                maxSeen: [],
                btnBaseline: [],
                baselineB10: -1,
                baselineB12: -1,
                draft: null,
                lastInputs: null,
                liveAxes: [],
                detectedMsg: '',
                holdAxis: -1,
                holdStartMs: 0,
                holdProgress: 0,
                cooldownUntilMs: 0,
                waitReleaseAxis: -1,
                limitsTouched: { tLo: false, tHi: false, yLo: false, yHi: false, pLo: false, pHi: false, rLo: false, rHi: false },
            };

            this.lastRawRc3 = null;
            this.lastRawPad = null;
            this.loadFromServer();
        }

        async loadFromServer() {
            if (typeof fetch !== 'function') return;
            try {
                const res = await fetch('/api/calibration');
                if (!res.ok) return;
                const data = await res.json();
                if (data && data.profiles && typeof data.profiles === 'object') {
                    Object.assign(this.profiles, data.profiles);
                    if (typeof data.globalDeadzone === 'number') this.globalDeadzone = clamp(data.globalDeadzone, 0, 0.25);
                }
            } catch (_) {}
        }

        async saveToServer() {
            if (typeof fetch !== 'function') return;
            try {
                await fetch('/api/calibration', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        version: 1,
                        globalDeadzone: this.globalDeadzone,
                        profiles: this.profiles,
                    }, null, 2),
                });
                this.onNotify?.('CALIBRATION SAVED TO calibration.json');
            } catch (e) {
                this.onNotify?.('CALIBRATION SAVE ERR: ' + e);
            }
        }

        getOrCreatePadProfile(gp) {
            const key = gp.id || 'USB Controller';
            if (!this.profiles[key]) {
                this.profiles[key] = matchPresetProfile(gp);
            }
            return this.profiles[key];
        }

        getActiveProfile() {
            return this.profiles[this.activeDeviceKey] || this.profiles.g3_rc3_wireless;
        }

        toggleAxisInvert(axisKey) {
            const p = this.getActiveProfile();
            if (!p || !p.axes || !p.axes[axisKey]) return false;
            p.axes[axisKey].invert = !p.axes[axisKey].invert;
            p.calibrated = true;
            this.profiles[p.id || this.activeDeviceKey] = p;
            this.saveToServer();
            const label = axisKey === 'p' ? 'PITCH' : axisKey === 'r' ? 'ROLL' : axisKey === 'y' ? 'YAW' : 'THROTTLE';
            this.onNotify?.(`${label}: ${p.axes[axisKey].invert ? 'INVERTED' : 'NORMAL'}`);
            return p.axes[axisKey].invert;
        }

        mapRc3(ch, b10, b12, stickMode, nowMs = Date.now()) {
            this.lastRawRc3 = { ch: ch.slice(0, 8), b10: b10 | 0, b12: b12 | 0, ms: nowMs };
            this.activeDeviceKey = 'g3_rc3_wireless';
            const p = this.profiles.g3_rc3_wireless || makeDefaultRc3Profile();
            const dz = p.deadzone ?? this.globalDeadzone;

            if (this.wizard.active) this._sampleWizardRaw('g3_rc3_wireless', 'rc3', ch, [], b10, b12, nowMs);

            const t = normThrottleAxis(ch[p.axes.t.axis] ?? 992, p.axes.t);
            const y = normSignedAxis(ch[p.axes.y.axis] ?? 992, p.axes.y, dz);
            const pVal = normSignedAxis(ch[p.axes.p.axis] ?? 992, p.axes.p, dz);
            const r = normSignedAxis(ch[p.axes.r.axis] ?? 992, p.axes.r, dz);
            const res = applyStickMode({ t, y, p: pVal, r }, stickMode, p.calibrated);

            if (this.idleRc3B10 < 0) this.idleRc3B10 = b10 | 0;
            let arm = !!(((b12 | 0) & 0x20) || ((b10 | 0) !== this.idleRc3B10 && ((b10 | 0) & 0x0C)));
            if (p.armSwitch && p.armSwitch.type === 'b10' && typeof p.armSwitch.mask === 'number') {
                arm = !!((b10 & p.armSwitch.mask) === p.armSwitch.onVal);
            } else if (p.armSwitch && p.armSwitch.type === 'b12' && typeof p.armSwitch.mask === 'number') {
                arm = !!(b12 & p.armSwitch.mask);
            } else if (p.armSwitch && p.armSwitch.type === 'ch') {
                arm = (ch[p.armSwitch.axis] || 992) > 1350;
            }
            const reset = !!((b12 | 0) & 0x02);
            return { t: res.t, y: res.y, p: res.p, r: res.r, arm, reset };
        }

        mapGamepad(gp, stickMode, kbArm, nowMs = Date.now()) {
            const axes = Array.from(gp.axes || []);
            const btns = Array.from(gp.buttons || [], (b) => b && (b.pressed || b.value > 0.5) ? 1 : 0);
            this.lastRawPad = { id: gp.id, name: gp.id, axes, btns, ms: nowMs };
            this.activeDeviceKey = gp.id;
            const p = this.getOrCreatePadProfile(gp);
            const dz = p.deadzone ?? this.globalDeadzone;

            if (this.wizard.active) this._sampleWizardRaw(gp.id, 'gamepad', axes, btns, 0, 0, nowMs);

            if (p.isXboxFallback && !p.calibrated) {
                const t = clamp((gp.buttons[7]?.value || 0) * 0.9 + Math.max(0, -(axes[1] || 0)), 0, 1);
                const y = applyDeadzone(axes[0] || 0, dz);
                const pVal = applyDeadzone(-(axes[3] || 0), dz);
                const r = applyDeadzone(axes[2] || 0, dz);
                const arm = !!(kbArm || btns[0] || btns[4] || btns[5]);
                return { t, y, p: pVal, r, arm, reset: !!btns[3] };
            }

            const t = normThrottleAxis(axes[p.axes.t.axis] ?? 0, p.axes.t);
            const y = normSignedAxis(axes[p.axes.y.axis] ?? 0, p.axes.y, dz);
            const pVal = normSignedAxis(axes[p.axes.p.axis] ?? 0, p.axes.p, dz);
            const r = normSignedAxis(axes[p.axes.r.axis] ?? 0, p.axes.r, dz);
            const res = applyStickMode({ t, y, p: pVal, r }, stickMode, p.calibrated);

            let arm = !!kbArm;
            if (typeof p.armBtn === 'number' && p.armBtn >= 0) {
                arm = !!btns[p.armBtn] || arm;
            } else if (typeof p.armAxis === 'number' && p.armAxis >= 0) {
                arm = (axes[p.armAxis] ?? -1) > 0.3 || arm;
            } else {
                arm = btns.some((v, idx) => idx < 6 && v) || arm;
            }
            const reset = typeof p.resetBtn === 'number' && p.resetBtn >= 0 ? !!btns[p.resetBtn] : false;
            return { t: res.t, y: res.y, p: res.p, r: res.r, arm, reset };
        }

        // ---- Interactive Liftoff-Style Auto-Lock Calibration Wizard ----
        startWizard() {
            const w = this.wizard;
            w.active = true;
            w.step = 0;
            w.selRow = 5;
            w.targetKey = null;
            w.targetKind = null;
            w.draft = null;
            w.restCenter = [];
            w.minSeen = [];
            w.maxSeen = [];
            w.liveAxes = [];
            w.holdAxis = -1;
            w.holdStartMs = 0;
            w.holdProgress = 0;
            w.waitReleaseAxis = -1;
            w.cooldownUntilMs = 0;
            w.detectedMsg = 'Move any stick on USB TX or Goggles 3 RC3, then press ENTER.';
            this._autoPickTarget(Date.now());
        }

        closeWizard() {
            this.wizard.active = false;
        }

        _getTargetRaw() {
            const w = this.wizard;
            if (w.targetKind === 'rc3' && this.lastRawRc3) {
                return { axes: this.lastRawRc3.ch, btns: [], b10: this.lastRawRc3.b10, b12: this.lastRawRc3.b12 };
            }
            if (w.targetKind === 'gamepad' && this.lastRawPad) {
                return { axes: this.lastRawPad.axes, btns: this.lastRawPad.btns, b10: 0, b12: 0 };
            }
            return null;
        }

        _autoPickTarget(nowMs = Date.now()) {
            const w = this.wizard;
            if (this.lastRawPad && (nowMs - this.lastRawPad.ms) < 5000) {
                w.targetKey = this.lastRawPad.id;
                w.targetKind = 'gamepad';
                w.draft = clone(this.profiles[w.targetKey] || matchPresetProfile({ id: w.targetKey, axes: this.lastRawPad.axes }));
                return true;
            }
            if (this.lastRawRc3 && (nowMs - this.lastRawRc3.ms) < 5000) {
                w.targetKey = 'g3_rc3_wireless';
                w.targetKind = 'rc3';
                w.draft = clone(this.profiles.g3_rc3_wireless || makeDefaultRc3Profile());
                return true;
            }
            return false;
        }

        _captureRestCenters(nowMs = Date.now()) {
            const w = this.wizard;
            const raw = this._getTargetRaw();
            if (!raw) return;
            w.restCenter = raw.axes.slice();
            w.minSeen = raw.axes.slice();
            w.maxSeen = raw.axes.slice();
            w.btnBaseline = raw.btns.slice();
            w.baselineB10 = raw.b10;
            w.baselineB12 = raw.b12;
            w.holdAxis = -1;
            w.holdProgress = 0;
            w.cooldownUntilMs = nowMs + 350;
        }

        _prepareStepState(nowMs = Date.now()) {
            const w = this.wizard;
            const raw = this._getTargetRaw();
            if (!raw) return;
            w.minSeen = raw.axes.slice();
            w.maxSeen = raw.axes.slice();
            w.btnBaseline = raw.btns.slice();
            w.baselineB10 = raw.b10;
            w.baselineB12 = raw.b12;
            w.holdAxis = -1;
            w.holdStartMs = 0;
            w.holdProgress = 0;
            w.cooldownUntilMs = nowMs + 350;
            if (w.step === 6) {
                w.limitsTouched = { tLo: false, tHi: false, yLo: false, yHi: false, pLo: false, pHi: false, rLo: false, rHi: false };
            }
        }

        _lockAxisFromSample(fn, axisIdx, curVal) {
            const w = this.wizard;
            const axObj = w.draft.axes[fn];
            const isRc3 = w.targetKind === 'rc3';
            const defaultCenter = isRc3 ? 992 : 0.0;
            const rest = w.restCenter[axisIdx] !== undefined ? w.restCenter[axisIdx] : defaultCenter;

            axObj.axis = axisIdx;
            if (fn === 't') {
                // Throttle rest is lowest position, curVal is full UP (+100%)
                const lo = Math.min(rest, curVal);
                const hi = Math.max(rest, curVal);
                const span = Math.max(isRc3 ? 400 : 0.5, hi - lo);
                if (curVal < rest) {
                    axObj.max = rest;
                    axObj.min = rest - span;
                    axObj.center = rest;
                    axObj.invert = true;
                } else {
                    axObj.min = rest;
                    axObj.max = rest + span;
                    axObj.center = rest;
                    axObj.invert = false;
                }
            } else {
                // Signed axis: user pushed FULL RIGHT (y/r) or FORWARD/UP (p) => positive +1.0
                const half = Math.max(isRc3 ? 400 : 0.50, Math.abs(curVal - rest));
                axObj.center = rest;
                axObj.min = rest - half;
                axObj.max = rest + half;
                axObj.invert = curVal < rest;
            }
            w.waitReleaseAxis = axisIdx;
            w.detectedMsg = `${fn.toUpperCase()} LOCKED -> AXIS ${axisIdx}${axObj.invert ? ' (INVERTED)' : ''}`;
        }

        _sampleWizardRaw(key, kind, axes, btns, b10, b12, nowMs = Date.now()) {
            const w = this.wizard;
            if (!w.targetKey || w.step === 0) {
                w.targetKey = key;
                w.targetKind = kind;
                if (!w.draft) {
                    w.draft = clone(this.profiles[key] || (kind === 'rc3' ? makeDefaultRc3Profile() : matchPresetProfile({ id: key, axes })));
                }
            }
            if (key !== w.targetKey) return;

            w.liveAxes = axes.slice();
            for (let i = 0; i < axes.length; i++) {
                const v = axes[i];
                if (w.minSeen[i] === undefined || v < w.minSeen[i]) w.minSeen[i] = v;
                if (w.maxSeen[i] === undefined || v > w.maxSeen[i]) w.maxSeen[i] = v;
            }

            const isRc3 = kind === 'rc3';
            const moveThresh = isRc3 ? 320 : 0.42;
            const releaseThresh = isRc3 ? 160 : 0.22;

            // Wait for previously locked stick to return near rest before starting next axis
            if (w.waitReleaseAxis >= 0) {
                const rest = w.restCenter[w.waitReleaseAxis] ?? (isRc3 ? 992 : 0);
                if (Math.abs((axes[w.waitReleaseAxis] ?? rest) - rest) <= releaseThresh) {
                    w.waitReleaseAxis = -1;
                } else {
                    w.holdAxis = -1;
                    w.holdProgress = 0;
                    return;
                }
            }

            // Steps 2..5: hands-free Auto-Lock when an unused axis is held at full deflection for 0.75s
            const axisOrder = ['t', 'y', 'p', 'r'];
            if (w.step >= 2 && w.step <= 5 && w.draft && nowMs >= w.cooldownUntilMs) {
                const fn = axisOrder[w.step - 2];
                const used = axisOrder.slice(0, w.step - 2).map((k) => w.draft.axes[k].axis);

                let bestIdx = -1;
                let bestMag = 0;
                for (let i = 0; i < axes.length; i++) {
                    if (used.includes(i)) continue;
                    const rest = w.restCenter[i] ?? (isRc3 ? 992 : 0);
                    const d = Math.abs(axes[i] - rest);
                    if (d > bestMag) {
                        bestMag = d;
                        bestIdx = i;
                    }
                }

                if (bestIdx >= 0 && bestMag >= moveThresh) {
                    if (w.holdAxis !== bestIdx) {
                        w.holdAxis = bestIdx;
                        w.holdStartMs = nowMs;
                        w.holdProgress = 0;
                    } else {
                        w.holdProgress = clamp((nowMs - w.holdStartMs) / 750.0, 0, 1);
                        if (w.holdProgress >= 1.0) {
                            this._lockAxisFromSample(fn, bestIdx, axes[bestIdx]);
                            w.step++;
                            this._prepareStepState(nowMs);
                        }
                    }
                } else {
                    w.holdAxis = -1;
                    w.holdProgress = 0;
                }
            }

            // Step 6: record true full gimbal corner bounds smoothly
            if (w.step === 6 && w.draft) {
                for (const fn of axisOrder) {
                    const a = w.draft.axes[fn];
                    const v = axes[a.axis];
                    if (v === undefined) continue;
                    if (v < a.min) a.min = v;
                    if (v > a.max) a.max = v;
                }
                const dz = w.draft.deadzone ?? this.globalDeadzone;
                const li = {
                    t: normThrottleAxis(axes[w.draft.axes.t.axis] ?? 0, w.draft.axes.t),
                    y: normSignedAxis(axes[w.draft.axes.y.axis] ?? 0, w.draft.axes.y, dz),
                    p: normSignedAxis(axes[w.draft.axes.p.axis] ?? 0, w.draft.axes.p, dz),
                    r: normSignedAxis(axes[w.draft.axes.r.axis] ?? 0, w.draft.axes.r, dz),
                };
                w.lastInputs = li;
                if (li.t < 0.08) w.limitsTouched.tLo = true;
                if (li.t > 0.90) w.limitsTouched.tHi = true;
                if (li.y < -0.85) w.limitsTouched.yLo = true;
                if (li.y > 0.85) w.limitsTouched.yHi = true;
                if (li.p < -0.85) w.limitsTouched.pLo = true;
                if (li.p > 0.85) w.limitsTouched.pHi = true;
                if (li.r < -0.85) w.limitsTouched.rLo = true;
                if (li.r > 0.85) w.limitsTouched.rHi = true;
            }

            if (w.step === 8 && w.draft) {
                const dz = w.draft.deadzone ?? this.globalDeadzone;
                w.lastInputs = {
                    t: normThrottleAxis(axes[w.draft.axes.t.axis] ?? 0, w.draft.axes.t),
                    y: normSignedAxis(axes[w.draft.axes.y.axis] ?? 0, w.draft.axes.y, dz),
                    p: normSignedAxis(axes[w.draft.axes.p.axis] ?? 0, w.draft.axes.p, dz),
                    r: normSignedAxis(axes[w.draft.axes.r.axis] ?? 0, w.draft.axes.r, dz),
                };
            }
        }

        _findDominantMovedAxis(excludedAxes) {
            const w = this.wizard;
            const raw = this._getTargetRaw();
            if (!raw || !w.restCenter.length) return null;
            let bestIdx = -1, bestDelta = 0, bestVal = 0;
            const minReq = w.targetKind === 'rc3' ? 200 : 0.28;
            for (let i = 0; i < raw.axes.length; i++) {
                if (excludedAxes.includes(i)) continue;
                const rest = w.restCenter[i] ?? (w.targetKind === 'rc3' ? 992 : 0);
                const d = Math.abs(raw.axes[i] - rest);
                if (d > bestDelta) {
                    bestDelta = d;
                    bestIdx = i;
                    bestVal = raw.axes[i];
                }
            }
            if (bestIdx < 0 || bestDelta < minReq) return null;
            return { axis: bestIdx, val: bestVal };
        }

        handleWizardKey(code, nowMs = Date.now()) {
            const w = this.wizard;
            if (!w.active) return false;

            if (code === EV_BACK) {
                if (w.step === 0) {
                    w.active = false;
                } else {
                    w.step--;
                    w.waitReleaseAxis = -1;
                    this._prepareStepState(nowMs);
                }
                return true;
            }

            if (w.step === 0) {
                if (code === EV_ENTER) {
                    if (!this._autoPickTarget(nowMs)) {
                        w.detectedMsg = 'No controller signal yet! Move a stick on USB TX or RC3.';
                        return true;
                    }
                    w.step = 1;
                    this._captureRestCenters(nowMs);
                }
                return true;
            }

            if (w.step === 1) { // CENTER
                if (code === EV_ENTER) {
                    this._captureRestCenters(nowMs);
                    w.step = 2;
                    this._prepareStepState(nowMs);
                }
                return true;
            }

            // Steps 2..5: THROTTLE, YAW, PITCH, ROLL (auto-lock OR Enter manual confirm, Right = skip)
            const axisOrder = ['t', 'y', 'p', 'r'];
            if (w.step >= 2 && w.step <= 5) {
                const fn = axisOrder[w.step - 2];
                if (code === EV_ENTER) {
                    const used = axisOrder.slice(0, w.step - 2).map((k) => w.draft.axes[k].axis);
                    const found = this._findDominantMovedAxis(used);
                    if (found) {
                        this._lockAxisFromSample(fn, found.axis, found.val);
                        w.step++;
                        this._prepareStepState(nowMs);
                    } else {
                        w.detectedMsg = `Hold ${fn.toUpperCase()} stick all the way in the arrow direction!`;
                    }
                } else if (code === EV_RIGHT) {
                    w.step++;
                    this._prepareStepState(nowMs);
                }
                return true;
            }

            if (w.step === 6) { // LIMITS
                if (code === EV_ENTER) {
                    const minSpan = w.targetKind === 'rc3' ? 400 : 0.45;
                    for (const fn of axisOrder) {
                        const a = w.draft.axes[fn];
                        if ((a.max - a.min) < minSpan) {
                            a.max = a.center + minSpan * 0.5;
                            a.min = a.center - minSpan * 0.5;
                        }
                    }
                    w.step = 7;
                    this._prepareStepState(nowMs);
                }
                return true;
            }

            if (w.step === 7) { // ARM SWITCH
                if (code === EV_ENTER || code === EV_RIGHT) {
                    const raw = this._getTargetRaw();
                    if (code === EV_ENTER && raw) {
                        let bound = false;
                        if (w.targetKind === 'gamepad') {
                            for (let b = 0; b < raw.btns.length; b++) {
                                if (raw.btns[b] && !w.btnBaseline[b]) {
                                    w.draft.armBtn = b;
                                    w.draft.armAxis = -1;
                                    bound = true;
                                    break;
                                }
                            }
                            if (!bound) {
                                const used = axisOrder.map((k) => w.draft.axes[k].axis);
                                const found = this._findDominantMovedAxis(used);
                                if (found) {
                                    w.draft.armAxis = found.axis;
                                    w.draft.armBtn = -1;
                                }
                            }
                        } else if (w.targetKind === 'rc3') {
                            const db10 = raw.b10 ^ w.baselineB10;
                            const db12 = raw.b12 ^ w.baselineB12;
                            if (db12) w.draft.armSwitch = { type: 'b12', mask: db12 };
                            else if (db10) w.draft.armSwitch = { type: 'b10', mask: db10, onVal: raw.b10 & db10 };
                        }
                    }
                    w.draft.calibrated = true;
                    w.step = 8;
                    w.selRow = 5;
                }
                return true;
            }

            if (w.step === 8) { // TEST & SAVE
                if (code === EV_UP) w.selRow = (w.selRow + 5) % 6;
                else if (code === EV_DOWN) w.selRow = (w.selRow + 1) % 6;
                else if (code === EV_LEFT || code === EV_RIGHT) {
                    const dir = code === EV_RIGHT ? 1 : -1;
                    if (w.selRow < 4) {
                        const fn = axisOrder[w.selRow];
                        w.draft.axes[fn].invert = !w.draft.axes[fn].invert;
                    } else if (w.selRow === 4) {
                        w.draft.deadzone = clamp(+((w.draft.deadzone ?? 0.04) + dir * 0.01).toFixed(2), 0, 0.2);
                    }
                } else if (code === EV_ENTER) {
                    if (w.selRow < 4) {
                        const fn = axisOrder[w.selRow];
                        w.draft.axes[fn].invert = !w.draft.axes[fn].invert;
                    } else if (w.selRow === 4) {
                        const nextDz = ((w.draft.deadzone ?? 0.04) + 0.02);
                        w.draft.deadzone = nextDz > 0.14 ? 0.0 : +nextDz.toFixed(2);
                    } else if (w.selRow === 5) {
                        this.profiles[w.targetKey] = clone(w.draft);
                        this.saveToServer();
                        w.active = false;
                    }
                }
                return true;
            }
            return true;
        }

        _drawRawAxesStrip(ctx, mx, my, mw) {
            const w = this.wizard;
            const raw = w.liveAxes || [];
            if (!raw.length) return;
            const count = Math.min(raw.length, 6);
            const isRc3 = w.targetKind === 'rc3';
            const bw = (mw - 90) / count;
            for (let i = 0; i < count; i++) {
                const bx = mx + 45 + i * bw;
                const by = my + 392;
                const norm = isRc3 ? clamp((raw[i] - 992) / 800, -1, 1) : clamp(raw[i], -1, 1);
                const hl = i === w.holdAxis;
                ctx.fillStyle = hl ? 'rgba(56, 189, 248, 0.25)' : 'rgba(255,255,255,0.06)';
                ctx.fillRect(bx + 4, by, bw - 8, 22);
                ctx.fillStyle = hl ? '#38bdf8' : '#64748b';
                const cx = bx + bw * 0.5;
                const barW = (bw - 12) * 0.5 * Math.abs(norm);
                ctx.fillRect(norm >= 0 ? cx : cx - barW, by + 3, barW, 16);
                ctx.font = 'bold 14px Consolas, monospace';
                ctx.textAlign = 'center';
                ctx.fillStyle = hl ? '#7ef9b0' : '#cbd5e1';
                ctx.fillText(`A${i}:${isRc3 ? Math.round(raw[i]) : raw[i].toFixed(2)}`, cx, by + 39);
            }
        }

        renderWizard(ctx, W, H) {
            const w = this.wizard;
            if (!w.active) return;

            const mw = 960, mh = 610;
            const mx = (W - mw) * 0.5, my = (H - mh) * 0.5;
            ctx.save();
            ctx.fillStyle = 'rgba(8, 12, 20, 0.95)';
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.roundRect(mx, my, mw, mh, 14);
            ctx.fill();
            ctx.stroke();

            const stepDef = STEPS[w.step] || STEPS[0];
            ctx.font = 'bold 26px Consolas, monospace';
            ctx.fillStyle = '#38bdf8';
            ctx.textAlign = 'left';
            ctx.fillText('LIFTOFF STICK CALIBRATION // ' + stepDef.title, mx + 28, my + 44);

            ctx.font = '16px Consolas, monospace';
            ctx.fillStyle = '#94a3b8';
            const devName = w.draft ? w.draft.name : (this.lastRawPad ? this.lastRawPad.id : 'Waiting for controller...');
            ctx.fillText('DEVICE: ' + String(devName).slice(0, 66), mx + 28, my + 72);

            ctx.fillStyle = 'rgba(255,255,255,0.04)';
            ctx.beginPath();
            ctx.roundRect(mx + 28, my + 90, mw - 56, 444, 10);
            ctx.fill();

            ctx.textAlign = 'center';
            ctx.font = 'bold 24px Consolas, monospace';
            ctx.fillStyle = '#e2e8f0';

            if (w.step === 0) {
                ctx.fillText('Plug in DJI FPV RC3, RadioMaster/EdgeTX, or Xbox', W * 0.5, my + 160);
                ctx.fillText('(OR power on Goggles 3 Wireless RC3)', W * 0.5, my + 198);
                ctx.font = 'bold 22px Consolas, monospace';
                ctx.fillStyle = '#4ade80';
                ctx.fillText(this.lastRawPad ? ('USB READY: ' + this.lastRawPad.id.slice(0, 48)) : (this.lastRawRc3 ? 'G3 WIRELESS RC3 READY' : 'WAITING FOR INPUT...'), W * 0.5, my + 265);
                ctx.fillStyle = '#fde047';
                ctx.font = '20px Consolas, monospace';
                ctx.fillText(w.detectedMsg, W * 0.5, my + 325);
                this._drawRawAxesStrip(ctx, mx, my, mw);
            } else if (w.step === 1) {
                ctx.fillText('Keep BOTH gimbals hands-off at rest.', W * 0.5, my + 175);
                ctx.fillStyle = '#fde047';
                ctx.fillText('(Leave Throttle all the way DOWN — Yaw, Pitch, Roll centered)', W * 0.5, my + 220);
                ctx.fillStyle = '#4ade80';
                ctx.fillText('Press ENTER / 5D Click to snapshot clean center values.', W * 0.5, my + 295);
                this._drawRawAxesStrip(ctx, mx, my, mw);
            } else if (w.step >= 2 && w.step <= 5) {
                const dirs = [
                    ['THROTTLE', 'PUSH THROTTLE ALL THE WAY UP (100%) AND HOLD 1 SEC'],
                    ['YAW',      'PUSH YAW STICK ALL THE WAY RIGHT AND HOLD 1 SEC'],
                    ['PITCH',    'PUSH PITCH STICK FORWARD / UP (NOSE DOWN) AND HOLD 1 SEC'],
                    ['ROLL',     'PUSH ROLL STICK ALL THE WAY RIGHT AND HOLD 1 SEC'],
                ];
                const d = dirs[w.step - 2];
                ctx.fillStyle = '#6cf5c0';
                ctx.font = 'bold 34px Consolas, monospace';
                ctx.fillText(d[0], W * 0.5, my + 152);
                ctx.fillStyle = '#ffffff';
                ctx.font = 'bold 23px Consolas, monospace';
                ctx.fillText(d[1], W * 0.5, my + 205);

                if (w.waitReleaseAxis >= 0) {
                    ctx.fillStyle = '#fde047';
                    ctx.fillText(`RELEASE STICK BACK TO CENTER (AXIS ${w.waitReleaseAxis})...`, W * 0.5, my + 265);
                } else {
                    ctx.fillStyle = '#38bdf8';
                    ctx.font = '20px Consolas, monospace';
                    ctx.fillText('Auto-locks hands-free when held (or press ENTER / RIGHT skip)', W * 0.5, my + 258);
                }

                // Auto-lock hold progress bar
                const barW = 460, barH = 26, bx = W * 0.5 - barW * 0.5, by = my + 288;
                ctx.fillStyle = 'rgba(255,255,255,0.10)';
                ctx.fillRect(bx, by, barW, barH);
                ctx.fillStyle = w.holdProgress > 0 ? '#4ade80' : '#334155';
                ctx.fillRect(bx, by, barW * w.holdProgress, barH);
                ctx.font = 'bold 16px Consolas, monospace';
                ctx.fillStyle = '#ffffff';
                ctx.fillText(w.holdAxis >= 0 ? `HOLDING AXIS ${w.holdAxis} (${Math.round(w.holdProgress * 100)}%)` : (w.detectedMsg || 'WAITING FOR STICK MOVEMENT...'), W * 0.5, my + 345);
                this._drawRawAxesStrip(ctx, mx, my, mw);
            } else if (w.step === 6) {
                ctx.fillText('Swirl BOTH sticks in full circles hitting EVERY corner', W * 0.5, my + 150);
                const lt = w.limitsTouched;
                const chips = [
                    ['THR MIN/MAX', lt.tLo && lt.tHi],
                    ['YAW L/R', lt.yLo && lt.yHi],
                    ['PITCH U/D', lt.pLo && lt.pHi],
                    ['ROLL L/R', lt.rLo && lt.rHi],
                ];
                for (let c = 0; c < chips.length; c++) {
                    const cx = mx + 145 + c * 220;
                    const done = chips[c][1];
                    ctx.fillStyle = done ? '#166534' : 'rgba(255,255,255,0.08)';
                    ctx.strokeStyle = done ? '#4ade80' : '#64748b';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.roundRect(cx - 95, my + 195, 190, 56, 8);
                    ctx.fill();
                    ctx.stroke();
                    ctx.font = 'bold 18px Consolas, monospace';
                    ctx.fillStyle = done ? '#86efac' : '#cbd5e1';
                    ctx.fillText((done ? '[OK] ' : '') + chips[c][0], cx, my + 230);
                }
                ctx.fillStyle = '#fde047';
                ctx.font = '22px Consolas, monospace';
                ctx.fillText('Return Throttle down, then press ENTER / 5D Click.', W * 0.5, my + 315);
                this._drawRawAxesStrip(ctx, mx, my, mw);
            } else if (w.step === 7) {
                ctx.fillText('Flip your desired ARM switch ON once and hold,', W * 0.5, my + 190);
                ctx.fillStyle = '#4ade80';
                ctx.fillText('then press ENTER / 5D Click to bind it.', W * 0.5, my + 238);
                ctx.fillStyle = '#94a3b8';
                ctx.fillText('Or press RIGHT to skip and use Spacebar / default switch.', W * 0.5, my + 305);
            } else if (w.step === 8 && w.draft) {
                const li = w.lastInputs || { t: 0, y: 0, p: 0, r: 0 };
                const boxes = [
                    { cx: mx + 225, cy: my + 225, x: li.y, y: li.t * 2 - 1, top: 'THR 100%', bot: 'THR 0%', title: `LEFT: Y=${li.y.toFixed(2)} T=${Math.round(li.t * 100)}%` },
                    { cx: mx + 735, cy: my + 225, x: li.r, y: li.p, top: 'NOSE DOWN (+P)', bot: 'NOSE UP (-P)', title: `RIGHT: R=${li.r.toFixed(2)} P=${li.p.toFixed(2)}` },
                ];
                for (const b of boxes) {
                    ctx.strokeStyle = '#475569';
                    ctx.lineWidth = 2;
                    ctx.strokeRect(b.cx - 85, b.cy - 85, 170, 170);
                    ctx.beginPath();
                    ctx.moveTo(b.cx - 85, b.cy); ctx.lineTo(b.cx + 85, b.cy);
                    ctx.moveTo(b.cx, b.cy - 85); ctx.lineTo(b.cx, b.cy + 85);
                    ctx.stroke();
                    ctx.font = '13px Consolas, monospace';
                    ctx.fillStyle = '#94a3b8';
                    ctx.fillText(b.top, b.cx, b.cy - 95);
                    ctx.fillText(b.bot, b.cx, b.cy + 102);
                    ctx.fillStyle = '#4ade80';
                    ctx.beginPath();
                    ctx.arc(b.cx + clamp(b.x, -1, 1) * 80, b.cy - clamp(b.y, -1, 1) * 80, 9, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.font = 'bold 16px Consolas, monospace';
                    ctx.fillStyle = '#e2e8f0';
                    ctx.fillText(b.title, b.cx, b.cy + 124);
                }

                const rows = [
                    `THR INVERT: ${w.draft.axes.t.invert ? 'YES' : 'NO'}`,
                    `YAW INVERT: ${w.draft.axes.y.invert ? 'YES' : 'NO'}`,
                    `PITCH INVERT: ${w.draft.axes.p.invert ? 'YES' : 'NO'}`,
                    `ROLL INVERT: ${w.draft.axes.r.invert ? 'YES' : 'NO'}`,
                    `DEADZONE:   ${(w.draft.deadzone ?? 0.04).toFixed(2)}`,
                    `[ SAVE CALIBRATION ]`,
                ];
                for (let i = 0; i < rows.length; i++) {
                    const ry = my + 382 + i * 24;
                    ctx.font = i === w.selRow ? 'bold 20px Consolas, monospace' : '18px Consolas, monospace';
                    ctx.fillStyle = i === w.selRow ? '#4ade80' : '#cbd5e1';
                    ctx.fillText((i === w.selRow ? '> ' : '  ') + rows[i], W * 0.5, ry);
                }
            }

            ctx.font = '16px Consolas, monospace';
            ctx.fillStyle = '#94a3b8';
            ctx.textAlign = 'center';
            ctx.fillText('ENTER / 5D CLICK: CONFIRM   |   BACK / ESC: PREVIOUS / CANCEL', W * 0.5, my + mh - 28);
            ctx.restore();
        }
    }

    function runSelfTest() {
        const assert = (c, msg) => { if (!c) throw new Error('FAIL: ' + msg); };

        // 1. Verify DJI FPV USB default preset has Pitch reversed (forward stick +0.85 -> +p nose down)
        const djiPreset = matchPresetProfile({ id: 'DJI FPV Controller 3', axes: [0, 0, 0, 0] });
        assert(djiPreset.axes.p.invert === false, 'DJI USB pitch invert flipped to false');
        const pFwd = normSignedAxis(0.85, djiPreset.axes.p, 0.04);
        assert(pFwd > 0.8, 'forward pitch yields +p nose down: ' + pFwd);

        // 2. Verify full simulated 8-step hands-free auto-lock wizard run
        const cm = new CalibrationManager();
        const fakePad = (a0, a1, a2, a3, btn0 = 0) => ({
            id: 'Mock DJI TX',
            axes: [a0, a1, a2, a3],
            buttons: [{ pressed: !!btn0, value: btn0 }],
        });
        let tMs = 1000;
        cm.mapGamepad(fakePad(0, 0, -0.9, 0), 0, false, tMs);
        cm.startWizard();
        cm.handleWizardKey(EV_ENTER, tMs); // step 0 -> 1
        assert(cm.wizard.step === 1, 'step 1 center');
        cm.handleWizardKey(EV_ENTER, tMs); // step 1 -> 2 (snapshots rest: t=-0.9, y=0, p=0, r=0)
        assert(cm.wizard.step === 2, 'step 2 throttle');

        // Hold Throttle (axis 2 -> +0.9) for 800ms -> should auto-lock axis 2!
        cm.mapGamepad(fakePad(0, 0, 0.9, 0), 0, false, tMs + 400);
        cm.mapGamepad(fakePad(0, 0, 0.9, 0), 0, false, tMs + 1200);
        assert(cm.wizard.step === 3 && cm.wizard.draft.axes.t.axis === 2, 'auto-locked throttle axis 2');

        // Release throttle back to -0.9 before Yaw step starts
        cm.mapGamepad(fakePad(0, 0, -0.9, 0), 0, false, tMs + 1300);

        // Hold Yaw (axis 3 -> +0.88)
        cm.mapGamepad(fakePad(0, 0, -0.9, 0.88), 0, false, tMs + 1700);
        cm.mapGamepad(fakePad(0, 0, -0.9, 0.88), 0, false, tMs + 2500);
        assert(cm.wizard.step === 4 && cm.wizard.draft.axes.y.axis === 3, 'auto-locked yaw axis 3');
        cm.mapGamepad(fakePad(0, 0, -0.9, 0), 0, false, tMs + 2600);

        // Hold Pitch forward with NEGATIVE raw (-0.85) -> should auto-lock axis 1 AND invert=true!
        cm.mapGamepad(fakePad(0, -0.85, -0.9, 0), 0, false, tMs + 3000);
        cm.mapGamepad(fakePad(0, -0.85, -0.9, 0), 0, false, tMs + 3800);
        assert(cm.wizard.step === 5 && cm.wizard.draft.axes.p.axis === 1 && cm.wizard.draft.axes.p.invert === true, 'auto-locked inverted pitch');
        assert(Math.abs(cm.wizard.draft.axes.p.min + 0.85) < 1e-5 && Math.abs(cm.wizard.draft.axes.p.max - 0.85) < 1e-5, 'symmetric pitch bounds on draft');
        cm.mapGamepad(fakePad(0, 0, -0.9, 0), 0, false, tMs + 3900);

        // Hold Roll (axis 0 -> +0.9)
        cm.mapGamepad(fakePad(0.9, 0, -0.9, 0), 0, false, tMs + 4300);
        cm.mapGamepad(fakePad(0.9, 0, -0.9, 0), 0, false, tMs + 5100);
        assert(cm.wizard.step === 6 && cm.wizard.draft.axes.r.axis === 0, 'auto-locked roll axis 0');

        cm.handleWizardKey(EV_ENTER, tMs + 5200); // finish limits -> 7
        cm.handleWizardKey(EV_RIGHT, tMs + 5300); // skip arm -> 8
        assert(cm.wizard.step === 8 && cm.wizard.selRow === 5, 'step 8 defaults to Save');
        cm.handleWizardKey(EV_ENTER, tMs + 5400); // save & close
        assert(cm.wizard.active === false && cm.profiles['Mock DJI TX'].calibrated === true, 'calibrated & saved');
        const mappedSaved = cm.mapGamepad(fakePad(0, 0.85, -0.9, 0), 0, false, tMs + 5500);
        assert(Math.abs(mappedSaved.p) <= 1.0 && mappedSaved.p < -0.9, 'saved inverted pitch symmetry');

        console.log('CALIBRATION_SELFTEST_OK');
        return 0;
    }

    if (typeof process !== 'undefined' && typeof require !== 'undefined' && require.main === module && process.argv && process.argv.includes('--selftest')) {
        process.exit(runSelfTest());
    }

    return {
        CalibrationManager,
        matchPresetProfile,
        makeDefaultRc3Profile,
        runSelfTest,
    };
}));
