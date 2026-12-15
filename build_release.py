#!/usr/bin/env python3
"""Dual release packager for Los Santos GTA V FPV Drone Simulator (v0.1.0).

Builds inside `dist/`:
  1. `github_repo/` + `GTA5_FPV_Sim_v0.1.0_Win64_GitHub.zip` (~150 MB plug-and-play release w/ bundled FFmpeg & ADB; BYOG game data)
  2. `GTA5_FPV_Sim_v0.1.0_Portable_Full.zip` (ZIP64, ~20.4 GB all-in-one friends edition)
  3. `SHA256SUMS.txt`
"""
from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import time
import zipfile
from pathlib import Path

APP_VERSION = "0.1.0"
ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"

STORE_EXTS = {
    ".exe", ".dll", ".wasm", ".bin", ".pak", ".rpf", ".webp", ".png",
    ".jpg", ".jpeg", ".gz", ".br", ".woff", ".woff2", ".mp3", ".ogg",
}

MIT_LICENSE = """MIT License

Copyright (c) 2026 hambats

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""

GITIGNORE_TEXT = """# Build artifacts & local state
dist/
data/
patched/
playgta5/
chrome_profile*/
logs/
tools/
calibration.json
profiles*.json
*.pdb
*.tmp
__pycache__/
*.pyc
rust_port/target/
rust_port/target_bin/
rust_port/bin/*.exe
*.exe
"""

README_GITHUB = """<p align="center">
  <img src="assets/lesters_revenge_banner.jpg" alt="Lester's Revenge — Los Santos FPV Drone Simulator" width="100%" />
</p>

# Lester's Revenge — Los Santos FPV Drone Simulator (`v0.1.0`)

**By [@hambats](https://github.com/hambats)** — built on [`dji-goggles3-stereo-3d`](https://github.com/hambats/dji-goggles3-stereo-3d) (true per-eye stereoscopic 3D over USB-C) and [`dji-fpv-remote3-gamepad`](https://github.com/hambats/dji-fpv-remote3-gamepad) (DJI FPV Remote Controller 3 packet decoding & USB gamepad pipeline).

Fly **500 Hz Liftoff Acro**, **Betaflight Acro/Angle**, or **Bomb War + 5-Wave Military Invasion** through Los Santos inside **WebGPU + WebAssembly**, on a standard **PC Monitor** or streamed directly in **Stereoscopic 3D (Half-SBS / VIC 1901)** / **1080p GPU-accelerated 2D** to rooted **DJI Goggles 3** with wireless **DJI FPV RC3**, USB FPV radio transmitters, XInput gamepads, or keyboard controls.

> **Important Legal & Content Notice:** This repository and its GitHub Release ZIP contain **only our original FPV flight physics, Bomb Drone / War Mode overlays, WASM camera/stereo patcher, Rust web server + streaming bridge, pre-bundled `tools/ffmpeg.exe` + `tools/adb.exe`, and Windows Setup GUI**. No copyrighted game engine binaries (`game.wasm`) or Rockstar asset files are included or linked here. You must supply your own compatible `build 8b0b5899ed` data folder locally.

---

## Table of Contents

1. [What's in the Release ZIP](#1-whats-in-the-release-zip)
2. [System Requirements](#2-system-requirements)
3. [Part 1 — Prepare Your Base Game Data Folder (`build 8b0b5899ed`)](#3-part-1--prepare-your-base-game-data-folder-build-8b0b5899ed)
4. [Part 2 — Install & Run on PC Monitor (No Goggles Required)](#4-part-2--install--run-on-pc-monitor-no-goggles-required)
5. [Part 3 — Optional: DJI Goggles 3 (3D Stereo / 2D) + Wireless RC3 Setup](#5-part-3--optional-dji-goggles-3-3d-stereo--2d--wireless-rc3-setup)
6. [Part 4 — Controller & USB FPV Radio Setup](#6-part-4--controller--usb-fpv-radio-setup)
7. [Part 5 — Modes, Invasion Features & Full Controls](#7-part-5--modes-invasion-features--full-controls)
8. [Part 6 — Troubleshooting & Clean Reset](#8-part-6--troubleshooting--clean-reset)
9. [Building From Source](#9-building-from-source)
10. [Credits & Related DJI Goggles 3 Projects by @hambats](#10-credits--related-dji-goggles-3-projects-by-hambats)

---

## 1. What's in the Release ZIP

`GTA5_FPV_Sim_v0.1.0_Win64_GitHub.zip` (`~222 MB`) is self-contained for all Windows tools and runtime dependencies:

```text
GTA5_FPV_Sim/
├── GTA5_FPV_Sim.exe             # Graphical Setup, WASM Patcher & Launcher (.NET 4.x)
├── bin/
│   ├── serve_fpv_rs.exe         # Local Rust HTTP server (COOP/COEP headers) + WASM patcher
│   └── g3_bridge_rs.exe         # Rust GPU screen capture + USB/WebSocket RC3/5-way bridge
├── tools/
│   ├── ffmpeg.exe               # Pre-bundled encoder (NVENC / AMF / QSV / x264)
│   ├── adb.exe                  # Pre-bundled Android Debug Bridge for Goggles 3 USB link
│   ├── AdbWinApi.dll
│   └── AdbWinUsbApi.dll
├── goggles/out/
│   ├── g3_fpv_rx                # Native ARM64 headset receiver deployed temporarily at launch
│   ├── g3hook.so
│   ├── gta5_ui_hide.so
│   ├── start_g3_rx.sh
│   └── stop_g3_rx.sh
├── web/                         # FPV physics, OSD, Bomb Drone War Mode & calibration JS/HTML
├── README.md
└── LICENSE
```

*(Neither Python nor FFmpeg needs to be installed separately.)*

---

## 2. System Requirements

- **OS:** Windows 10 or Windows 11 (64-bit)
- **Browser:** **Google Chrome** or **Microsoft Edge** (latest desktop version) with **Hardware Acceleration** and **WebGPU** enabled
- **PC Hardware:**
  - Dedicated GPU with WebGPU support (NVIDIA RTX / AMD Radeon RX / Intel Arc; **8 GB+ VRAM recommended**)
  - **16 GB+ system RAM** (24–32 GB recommended for high textures / streaming)
  - Fast SSD with **~22 GB** free space for your self-supplied base data folder + patched WASM
- **Input (any one):** Keyboard, USB FPV Radio (EdgeTX / OpenTX / RadioMaster / TBS / FrSky), Xbox/XInput gamepad, or wireless **DJI FPV RC3** (via rooted DJI Goggles 3)

---

## 3. Part 1 — Prepare Your Base Game Data Folder (`build 8b0b5899ed`)

This launcher patches the **WebAssembly / WebGPU browser snapshot `build 8b0b5899ed`** (`playgta5-offline` directory layout).

> **Compatibility Warning — Read Before Starting:**
> - **Retail PC GTA V** (`Steam` / `Epic` / `Rockstar Launcher` installs with `GTA5.exe` / `GTA5_Enhanced.exe` + `.rpf` files) will **not** work here.
> - **Other browser ports** (`Grand-V` V2 or re-translated `playgta5-to-rust` `game.wasm`) use incompatible WASM function tables and will fail signature validation.

Extract your self-archived offline snapshot folder to a fast SSD. The launcher accepts the top-level folder or any nested `playgta5.com`, `mirror\\playgta5.com`, or `playgta5-offline\\mirror\\playgta5.com` directory containing this structure:

```text
<your-data-folder>/
└── mirror/
    └── playgta5.com/
        ├── index.html
        ├── b/
        │   └── 8b0b5899ed/
        │       ├── game.wasm            (63,201,802 bytes — unpatched source)
        │       ├── game.js
        │       ├── wgpu_worker.js
        │       ├── io_worker.js
        │       ├── loader.js
        │       ├── audio-worklet.js
        │       └── shaders/
        └── data/
            ├── manifest.json
            ├── bootset.json
            ├── common/
            └── x64/
```

### Verify Your `game.wasm` Checksum (Recommended)

Run this PowerShell command against your `game.wasm` before launching to confirm it matches the supported build byte-for-byte:

```powershell
Get-FileHash "<path-to-folder>\\b\\8b0b5899ed\\game.wasm" -Algorithm SHA256
```

- **Expected Unpatched SHA-256:** `11CA8D2C04C5E843D18FF4AEA4899D72C86973C6B031DF334E67C446B2AE83E0` (`63,201,802` bytes)
- **Patched SHA-256 (auto-generated by launcher):** `DBBB78A08BC3112A37B22F40F6BBD5FAB859548236F75B12905BD4DEF04FBEBE` (`63,202,529` bytes)

*(Your original `game.wasm` is never altered in place. The patched binary is written separately under `data\\patched\\game.wasm` or `%LocalAppData%\\GTA5FpvSim\\`.)*

---

## 4. Part 2 — Install & Run on PC Monitor (No Goggles Required)

1. Download **`GTA5_FPV_Sim_v0.1.0_Win64_GitHub.zip`** from the **Releases** page.
2. Right-click the `.zip` -> **Extract All...** into a normal writable folder outside `Program Files` (e.g. `C:\\Games\\GTA5_FPV_Sim\\`).
3. Double-click **`GTA5_FPV_Sim.exe`**.
   - If **Windows SmartScreen** appears (`Windows protected your PC`), click **More info** -> **Run anyway**.
4. Inside the **PLAY & SETUP** tab:
   - Under **GAME DATA FOLDER (PLAYGTA5-OFFLINE)**, click **BROWSE...** and select your `playgta5-offline` (or `mirror\\playgta5.com`) directory. Confirm the `GAME DATA` LED turns green.
   - Click **PATCH WASM** (takes ~2 seconds and verifies the patched `game.wasm` automatically).
   - Under **FLIGHT & COMBAT MODE**, choose `BOMB WAR` (Liftoff 500 Hz physics + Invasion), `LIFTOFF ACRO`, or `STANDARD FPV`.
   - Under **DISPLAY OUTPUT & HEADSET**, select **`PC MONITOR ONLY`**.
5. *(Optional)* Switch to **FLIGHT & DISPLAY** to choose **Render Resolution Preset** (`FAST 720P` recommended), **World Map** (`LOS SANTOS (GTA V)`), and **Capture Display Monitor**, and confirm **Chromium WebGPU Browser** shows `READY`.
6. Click **`LAUNCH SIMULATOR`**.
   - `serve_fpv_rs.exe` starts locally on `http://127.0.0.1:8755` (sending the `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` headers required for `SharedArrayBuffer` WASM) and opens Chrome/Edge directly into Los Santos.
   - Allow ~15–25 seconds on the first launch for map chunks to stream into browser IndexedDB/WebGPU caches.

---

## 5. Part 3 — Optional: DJI Goggles 3 (3D Stereo / 2D) + Wireless RC3 Setup

Powered by [@hambats](https://github.com/hambats)'s DJI Goggles 3 display & telemetry reverse-engineering ([`dji-goggles3-stereo-3d`](https://github.com/hambats/dji-goggles3-stereo-3d) and [`dji-fpv-remote3-gamepad`](https://github.com/hambats/dji-fpv-remote3-gamepad)). Everything needed on the PC side (`tools\\ffmpeg.exe`, `tools\\adb.exe`, `bin\\g3_bridge_rs.exe`, and `goggles\\out\\*`) is already bundled.

1. **Enable Runtime Root on Goggles 3:** Use your preferred reversible runtime root tool (such as OpenDJI / OpenG3 / Tinkerglass). No permanent firmware flashing is needed — rebooting the goggles restores stock behavior.
2. **Connect via USB-C:** Plug your DJI Goggles 3 directly into a USB 3.x port on your PC (avoid unpowered hubs) and power the goggles on.
3. **Verify Readiness in Launcher:** Click **`RE-SCAN HARDWARE`** (and check **FLIGHT & DISPLAY**):
   - **DJI Goggles 3 USB ADB** should detect your headset serial and root status (`GOGGLES 3` LED green).
   - **FFmpeg GPU Encoder** automatically picks `tools\\ffmpeg.exe` and the fastest encoder available on your PC (**NVIDIA NVENC -> AMD AMF -> Intel QSV -> CPU x264**).
4. **Select Display Output** (under **PLAY & SETUP**):
   - **`GOGGLES 3 — 3D STEREO`** for dual-eye Half-SBS stereoscopic depth (`VIC 1901`).
   - **`GOGGLES 3 — 2D 1080P`** for single-view 1080p low-latency streaming.
5. Click **`LAUNCH SIMULATOR`**:
   - The bridge pushes `g3_fpv_rx` + hooks temporarily to `/data/local/tmp/` on the goggles, starts live USB video + bidirectional `RC3` sticks + `5-Way Joystick` + head-tracking telemetry, and streams Chrome/Edge straight into the headset.
   - **Exiting Cleanly:** Long-hold the goggles **Back button (2.0 s)** (or click **Stop** in the launcher) to stop the receiver cleanly and restore the normal DJI UI.

---

## 6. Part 4 — Controller & USB FPV Radio Setup

- **Wireless DJI FPV RC3 (via [`dji-fpv-remote3-gamepad`](https://github.com/hambats/dji-fpv-remote3-gamepad)):** Decoded directly from the DJI Goggles 3 link when your RC3 is bound (Mode 2 defaults: Left Stick Y Throttle, Left Stick X Yaw `0.50x`, Right Stick Y Pitch, Right Stick X Roll).
- **USB FPV Radio Transmitters (RadioMaster, TBS Tango/Mambo, FrSky, EdgeTX / OpenTX) & Xbox/PS Gamepads:**
  1. Plug in your transmitter and select **USB Joystick (HID)** on the radio screen.
  2. Launch into the sim and press **`C`** to open the **Interactive Stick Calibration Wizard**.
  3. Follow the on-screen stick sweeps — check **Invert Pitch** if pushing right-stick forward pitches up instead of diving. Settings save automatically to `calibration.json`.
- **Arming Safety Interlock:** Just like Betaflight, you must lower Throttle to **`0%`** before flipping the **Arm switch** (or pressing **`Space`**) — the quad stays hover-locked cleanly in place until armed.

---

## 7. Part 5 — Modes, Invasion Features & Full Controls

- **Bomb War + 5-Wave Invasion (Liftoff 500 Hz):** Detonate on impact or press **`E`** (manual airburst) to trigger shockwave damage against traffic/police/soldiers, peel back to watch the carnage, then respawn in the sky overlooking the crater while **5-Wave Military Forces** (`LSPD -> SWAT -> National Guard -> Rhino Tanks -> Attack Choppers`) chase your drone.
  - **`Enemy Hit %` Slider (10% default):** Controls incoming gunfire hit probability from ground police, military units, and hostile peds (`0%` = zero hit damage).
  - **`VTX Static Fuzz`:** **OFF by default** for crystal-clear WebGPU image quality; toggleable inside the in-game menu.

| Action | Keyboard | DJI RC3 / Goggles 5-Way | Gamepad / USB Radio |
|---|---|---|---|
| **Arm / Disarm** | `Space` | RC3 Arm Switch (`thr 0%`) | Arm Switch / `A` |
| **Throttle / Yaw (`0.50x`)** | `W` `S` (`X` = 0%) / `A` `D` | Left Stick (Mode 2) | Left Stick (Mode 2) |
| **Pitch / Roll** | `Up` `Down` / `Left` `Right` (or `I/K/J/L`) | Right Stick (Mode 2) | Right Stick (Mode 2) |
| **Stick Calibration Wizard** | `C` | Menu | `C` on Keyboard |
| **5-Way In-Game Settings Menu** | `M` or `Tab` | **5D Click** (navigate w/ 5D stick) | `Start` / `M` |
| **Manual Bomb Airburst** | `E` | RC3 Aux Trigger | `X` / Aux |
| **Deploy Rhino Tank Column** | `T` | Menu Option | Keyboard `T` |
| **Wanted Stars (`+` / `-`)** | `+` / `-` | Menu Option | Keyboard `+`/`-` |
| **Reset / Respawn Quad** | `R` | RC3 Reset Switch | `Y` |
| **Free-Cam / FPV Toggle** | `F8` | — | — |
| **Exit Goggles Receiver** | Stop in Launcher | **Long-Hold Back (2.0 s)** | — |

---

## 8. Part 6 — Troubleshooting & Clean Reset

| Symptom | Cause & Exact Fix |
|---|---|
| **"Source WASM not found"** in `GTA5_FPV_Sim.exe` | Make sure you extracted the snapshot completely (not still inside a `.zip`) and browsed to the folder containing `b\\8b0b5899ed\\game.wasm`. |
| **"WASM patch failed / signature mismatch"** | Confirm your unpatched `game.wasm` SHA-256 is `11CA8D2C04C5E843D18FF4AEA4899D72C86973C6B031DF334E67C446B2AE83E0`. Other game versions or `Grand-V` builds are incompatible. |
| **Black screen or WebGPU error in browser** | Open Chrome/Edge settings -> System -> enable **Use graphics acceleration when available**, update GPU drivers, and check `chrome://gpu` for **WebGPU: Hardware accelerated**. Never open `index.html` with `file://`. |
| **Sticks reversed / drone spins on arm** | Press **`C`** to calibrate your USB radio/gamepad endpoints and verify Pitch direction + deadzones. |
| **Goggles 3 not showing in ADB** | Ensure runtime root is active on the headset, use a direct USB 3.x port (not hub), and run `tools\\adb.exe devices` in Command Prompt to verify connection before clicking **RE-SCAN HARDWARE**. |
| **Low FPS / choppy stream on Goggles 3** | Lower **Render Resolution Preset** to **`FAST 720P`** or **`ULTRA FPS 540P`** (under **FLIGHT & DISPLAY**) and confirm **FFmpeg GPU Encoder** is using NVENC/AMF/QSV instead of CPU x264. |
| **Port `8755` or `8756` already in use** | Close any leftover browser sim tabs or `serve_fpv_rs.exe` / `g3_bridge_rs.exe` processes in Task Manager, then relaunch. |
| **Clean Reset** | Delete `data\\patched\\game.wasm`, `chrome_profile*\\`, and `calibration.json` inside your extracted folder (or `%LocalAppData%\\GTA5FpvSim\\`) and re-run `GTA5_FPV_Sim.exe`. |

---

## 9. Building From Source

Requires **Rust** (`cargo` 1.85+), **.NET Framework 4.x `csc.exe`** (built into Windows), and optionally **Android NDK 28+** for headset binaries:

```powershell
# 1. Build Rust HTTP server & streaming bridge (outputs into rust_port/target/release/)
cd rust_port
cargo build --release --workspace

# 2. Build Windows Setup & Launcher GUI
cd ..
C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe /nologo /target:winexe /optimize+ `
  /win32icon:launcher\\lesters_revenge.ico /resource:launcher\\lester_hero.jpg,lester_hero.jpg `
  /out:GTA5_FPV_Sim.exe `
  /lib:C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319,C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF `
  /r:PresentationFramework.dll /r:PresentationCore.dll /r:WindowsBase.dll /r:System.Xaml.dll `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll `
  launcher\\GTA5FpvSetup.cs

# 3. Package clean GitHub release archive (requires tools/ffmpeg.exe + tools/adb.exe on host)
python build_release.py --github-only
```

- **Optional Goggles 3 ARM64 binaries:** `goggles\\build_goggles.ps1` (requires Android NDK 28+).

---

## 10. Credits & Related DJI Goggles 3 Projects by @hambats

Created by **[@hambats](https://github.com/hambats)**, combining two core DJI Goggles 3 hardware reverse-engineering efforts with several companion FPV/AR projects:

| Project | Role & Description |
|---|---|
| **[dji-goggles3-stereo-3d](https://github.com/hambats/dji-goggles3-stereo-3d)** | Reverse-engineering reference for driving the DJI Goggles 3 as a true per-eye stereoscopic 3D display (`VIC 1901` Half-SBS / independent L/R `1280×720`) — powers the 3D stereo stream in **Lester's Revenge**. |
| **[dji-fpv-remote3-gamepad](https://github.com/hambats/dji-fpv-remote3-gamepad)** | DJI FPV Remote Controller 3 stick & switch packet decoder (the 13-byte packet behind `G3RC`) + DJI Goggles 3 USB gamepad bridge — powers the wireless RC3 flight controls here. |
| **[dji-goggles3-5way](https://github.com/hambats/dji-goggles3-5way)** | The goggles' 5-way stick input, cut out of this game as a reusable core: un-mirrored key reader (`G3KY`), the UI-hide preload that keeps `omc_keys` alive, a WebSocket bridge and a browser client — the same path that drives the **5-Way In-Game Settings Menu** here. |
| **[dji-goggles3-headpose](https://github.com/hambats/dji-goggles3-headpose)** | Head tracking cut out of this game as a reusable core: reads the goggles' attitude from DJI's own blackbox log (read-only, `G3PO`), with a WebSocket + OpenTrack bridge — the same path that drives head-tracked look-around here. |
| **[g3ar](https://github.com/hambats/g3ar)** | AR race gates rendered live inside the DJI Goggles 3 video feed (Avata 2), with an Android companion app for runtime root & launching. |
| **[taklens](https://github.com/hambats/taklens)** | Civilian TAK situational awareness overlay drawn directly inside DJI Goggles 3 over your live FPV feed while flying. |
| **[purestream-java](https://github.com/hambats/purestream-java)** | Dependency-free Java live streaming server (`RTMP`/`RTMPS` publisher, `MJPEG`, LAN discovery, QR encoder). |
"""

README_PORTABLE = """# Los Santos FPV Drone Simulator — Portable All-in-One Edition (`v0.1.0`)

Everything is pre-bundled and pre-patched (`playgta5`, `patched/game.wasm`, Rust HTTP + Streaming Bridge, ADB, FFmpeg, custom 3D Boot Intro & Loading Art, and Goggles 3 receiver binaries).

## How to Run

1. Right-click **`GTA5_FPV_Sim_v0.1.0_Portable_Full.zip`** -> **Extract All...** into a folder (e.g. `D:\\GTA5_FPV_Sim\\`).
   *(Because the bundle is ~20.4 GB, Windows Explorer's Extract All or 7-Zip works cleanly.)*
2. Double-click **`GTA5_FPV_Sim.exe`**.
3. Everything under **System Setup & Hardware Readiness** will show **READY** automatically.
4. Pick **Standard FPV**, **Liftoff Physics**, or **Bomb Drone + Invasion**, choose **Goggles 3 — 3D Stereo** or **PC Monitor Only**, and click **LAUNCH SIMULATOR**.

## Controls

- **Arm / Disarm:** Flip RC3 arm switch (lower throttle stick to 0% first) or press **`Space`**
- **Mode 2 Flight:** Left Stick Y / `W` `S` = Throttle · Left Stick X / `A` `D` = Yaw · Right Stick Y / `Up` `Down` = Pitch · Right Stick X / `Left` `Right` = Roll
- **In-Goggle 5-Way Menu:** **5D Click** (or **`M`** / **`Tab`**) · 5D stick navigates/adjusts · **Long-hold Back (2.0 s)** exits simulator & restores DJI UI
- **Hotkeys:** `R` Reset · `C` Stick Calibration Wizard · `E` Manual Airburst (Bomb Drone) · `T` Deploy Tank Column · `+`/`-` Wanted Level · `F8` Camera Toggle
"""


def find_newest_file(candidates: list[Path]) -> Path | None:
    existing = [p for p in candidates if p and p.is_file()]
    if not existing:
        return None
    return max(existing, key=lambda p: p.stat().st_mtime)


def find_adb_bundle() -> list[Path]:
    cands = [
        ROOT / "tools" / "adb.exe",
        ROOT.parent / "platform-tools" / "adb.exe",
    ]
    which_adb = shutil.which("adb")
    if which_adb:
        cands.append(Path(which_adb))
    adb_exe = find_newest_file(cands)
    if not adb_exe:
        raise FileNotFoundError("adb.exe not found in tools/ or ../platform-tools/")
    files = [adb_exe]
    for dll in ("AdbWinApi.dll", "AdbWinUsbApi.dll"):
        p = adb_exe.parent / dll
        if p.is_file():
            files.append(p)
    return files


def find_ffmpeg_exe() -> Path | None:
    cands: list[Path] = [
        ROOT / "tools" / "ffmpeg.exe",
        DIST / "tools_cache" / "ffmpeg.exe",
    ]
    which_ff = shutil.which("ffmpeg")
    if which_ff:
        cands.append(Path(which_ff))
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        winget_pkgs = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
        if winget_pkgs.is_dir():
            for pkg in winget_pkgs.iterdir():
                if "ffmpeg" in pkg.name.lower() and pkg.is_dir():
                    for match in pkg.rglob("ffmpeg.exe"):
                        cands.append(match)
                        break
    return find_newest_file(cands)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().upper()


def write_zip_entry(zf: zipfile.ZipFile, src: Path, arcname: str, force_store: bool = False) -> None:
    ext = src.suffix.lower()
    compress = zipfile.ZIP_STORED if (force_store or ext in STORE_EXTS) else zipfile.ZIP_DEFLATED
    zf.write(src, arcname, compress_type=compress)


def collect_web_files(include_custom_art: bool) -> list[tuple[Path, str]]:
    out = []
    web_dir = ROOT / "web"
    for p in sorted(web_dir.rglob("*")):
        if not p.is_file():
            continue
        if "__pycache__" in p.parts or p.suffix.lower() == ".pyc":
            continue
        if p.name.startswith("build_") and p.suffix.lower() == ".py":
            continue
        if p.name.endswith("_intro.js"):
            continue
        if not include_custom_art and "art" in p.relative_to(web_dir).parts:
            continue
        rel = p.relative_to(ROOT).as_posix()
        out.append((p, rel))
    return out


def build_github_repo(setup_exe: Path, serve_exe: Path, bridge_exe: Path, adb_files: list[Path], ffmpeg_exe: Path) -> Path:
    repo = DIST / "github_repo"
    if repo.exists():
        shutil.rmtree(repo)
    repo.mkdir(parents=True)

    (repo / "README.md").write_text(README_GITHUB, encoding="utf-8")
    (repo / "LICENSE").write_text(MIT_LICENSE, encoding="utf-8")
    (repo / ".gitignore").write_text(GITIGNORE_TEXT, encoding="utf-8")
    shutil.copy2(ROOT / "build_release.py", repo / "build_release.py")

    # Launcher source + artwork + icon
    (repo / "launcher").mkdir(parents=True)
    for fn in ("GTA5FpvSetup.cs", "make_icon.py", "app_icon.ico", "lesters_revenge.ico", "lester_hero.jpg"):
        shutil.copy2(ROOT / "launcher" / fn, repo / "launcher" / fn)

    # README hero banner asset
    banner_src = ROOT / "assets" / "lesters_revenge_banner.jpg"
    if banner_src.is_file():
        (repo / "assets").mkdir(parents=True, exist_ok=True)
        shutil.copy2(banner_src, repo / "assets" / "lesters_revenge_banner.jpg")

    # Rust source
    (repo / "rust_port").mkdir(parents=True)
    shutil.copy2(ROOT / "rust_port" / "Cargo.toml", repo / "rust_port" / "Cargo.toml")
    shutil.copy2(ROOT / "rust_port" / "Cargo.lock", repo / "rust_port" / "Cargo.lock")
    for p in (ROOT / "rust_port" / "crates").rglob("*"):
        if p.is_file():
            dst = repo / p.relative_to(ROOT)
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, dst)

    # Goggles source + prebuilt receiver binaries
    for p in (ROOT / "goggles").rglob("*"):
        if p.is_file():
            dst = repo / p.relative_to(ROOT)
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, dst)

    # Clean web files (no personal art or asset builders)
    for src, rel in collect_web_files(include_custom_art=False):
        dst = repo / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    # Public binary release ZIP
    gh_zip = DIST / f"GTA5_FPV_Sim_v{APP_VERSION}_Win64_GitHub.zip"
    with zipfile.ZipFile(gh_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
        zf.writestr("README.md", README_GITHUB)
        zf.writestr("LICENSE", MIT_LICENSE)
        write_zip_entry(zf, setup_exe, "GTA5_FPV_Sim.exe")
        write_zip_entry(zf, serve_exe, "bin/serve_fpv_rs.exe")
        write_zip_entry(zf, bridge_exe, "bin/g3_bridge_rs.exe")
        write_zip_entry(zf, ffmpeg_exe, "tools/ffmpeg.exe", force_store=True)
        for af in adb_files:
            write_zip_entry(zf, af, f"tools/{af.name}")
        for gf in sorted((ROOT / "goggles" / "out").iterdir()):
            if gf.is_file():
                write_zip_entry(zf, gf, f"goggles/out/{gf.name}")
        for src, rel in collect_web_files(include_custom_art=False):
            write_zip_entry(zf, src, rel)

    print(f"GITHUB_ZIP_OK size_mb={gh_zip.stat().st_size / (1024*1024):.2f} -> {gh_zip}")
    return gh_zip


def build_portable_full(setup_exe: Path, serve_exe: Path, bridge_exe: Path, adb_files: list[Path], ffmpeg_exe: Path) -> Path:
    port_zip = DIST / f"GTA5_FPV_Sim_v{APP_VERSION}_Portable_Full.zip"
    patched_wasm = ROOT / "patched" / "game.wasm"
    playgta5_dir = ROOT / "playgta5"
    if not patched_wasm.is_file():
        raise FileNotFoundError(f"Missing {patched_wasm}")
    if not playgta5_dir.is_dir():
        raise FileNotFoundError(f"Missing {playgta5_dir}")

    t0 = time.perf_counter()
    count = 0
    total_bytes = 0
    with zipfile.ZipFile(port_zip, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
        zf.writestr("README.md", README_PORTABLE)
        zf.writestr("LICENSE", MIT_LICENSE)
        write_zip_entry(zf, setup_exe, "GTA5_FPV_Sim.exe")
        write_zip_entry(zf, serve_exe, "bin/serve_fpv_rs.exe")
        write_zip_entry(zf, bridge_exe, "bin/g3_bridge_rs.exe")
        write_zip_entry(zf, ffmpeg_exe, "tools/ffmpeg.exe", force_store=True)
        for af in adb_files:
            write_zip_entry(zf, af, f"tools/{af.name}")
        for gf in sorted((ROOT / "goggles" / "out").iterdir()):
            if gf.is_file():
                write_zip_entry(zf, gf, f"goggles/out/{gf.name}")
        for src, rel in collect_web_files(include_custom_art=True):
            write_zip_entry(zf, src, rel)
        write_zip_entry(zf, patched_wasm, "patched/game.wasm", force_store=True)

        play_files = [p for p in sorted(playgta5_dir.rglob("*")) if p.is_file() and "__pycache__" not in p.parts and p.suffix.lower() != ".pyc"]
        n_play = len(play_files)
        for p in play_files:
            rel = p.relative_to(ROOT).as_posix()
            zf.write(p, rel, compress_type=zipfile.ZIP_STORED)
            count += 1
            total_bytes += p.stat().st_size
            if count % 200 == 0 or count == n_play:
                dt = time.perf_counter() - t0
                gb = total_bytes / (1024**3)
                print(f"[portable] packed {count}/{n_play} game files ({gb:.2f} GiB in {dt:.1f}s)", flush=True)

    print(f"PORTABLE_ZIP_OK size_gb={port_zip.stat().st_size / (1024**3):.2f} -> {port_zip}")
    return port_zip


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--github-only", action="store_true")
    ap.add_argument("--all", action="store_true")
    args = ap.parse_args()
    do_portable = args.all or (not args.github_only)

    DIST.mkdir(parents=True, exist_ok=True)
    setup_exe = find_newest_file([DIST / "GTA5_FPV_Sim.exe", ROOT / "GTA5_FPV_Sim.exe"])
    serve_exe = find_newest_file([ROOT / "rust_port" / "target_bin" / "release" / "serve_fpv_rs.exe", ROOT / "rust_port" / "bin" / "serve_fpv_rs.exe"])
    bridge_exe = find_newest_file([ROOT / "rust_port" / "target_bin" / "release" / "g3_bridge_rs.exe", ROOT / "rust_port" / "bin" / "g3_bridge_rs.exe"])
    if not (setup_exe and serve_exe and bridge_exe):
        raise FileNotFoundError(f"Missing compiled EXEs: setup={setup_exe}, serve={serve_exe}, bridge={bridge_exe}")

    adb_files = find_adb_bundle()
    ffmpeg_exe = find_ffmpeg_exe()
    if not ffmpeg_exe:
        raise FileNotFoundError("ffmpeg.exe not found for GitHub/portable release bundles")
    gh_zip = build_github_repo(setup_exe, serve_exe, bridge_exe, adb_files, ffmpeg_exe)

    sums = [f"{sha256_file(gh_zip)}  {gh_zip.name}"]
    if do_portable:
        port_zip = build_portable_full(setup_exe, serve_exe, bridge_exe, adb_files, ffmpeg_exe)
        sums.append(f"{sha256_file(port_zip)}  {port_zip.name}")

    sums_path = DIST / "SHA256SUMS.txt"
    sums_path.write_text("\n".join(sums) + "\n", encoding="utf-8")
    print(f"SHA256SUMS_OK -> {sums_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
