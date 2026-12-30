# HIM+ UDE for Android (`v0.0.2-alpha`)

**HIM+ UDE (`0.0.2-alpha`) — a touch-native mobile AI IDE & agent workbench for Android.**
Built around the real React + Monaco renderer from
[`Sayyedhash888/him-plus`](https://github.com/Sayyedhash888/him-plus) bundled
into an Android shell with dual-root POSIX/external storage, real `git` support,
a native JNI PTY terminal engine with Termux userland/bridge support, native HTTP/SSE
streaming for AI providers, and an embedded CPython 3.8 fallback.

<p align="center">
  <img src="docs/screenshot-approval.png" width="30%" alt="Agent approval gate on Android" />
  <img src="docs/screenshot-ide-run.png" width="30%" alt="IDE with Monaco and Run button on Android" />
  <img src="docs/screenshot-settings.png" width="30%" alt="Provider settings on Android" />
</p>

---

## ⬇️ Download the APK (`v0.0.2-alpha`)

> **Alpha pre-release:** This build is an early alpha (`v0.0.2-alpha`) and is not yet stable. Expect rough edges and breaking changes.

| | |
|---|---|
| **Direct download (APK)** | **[HIMPlus-UDE-v0.0.2-alpha.apk](https://github.com/Sayyedhash888/HIM-Plus-Mobile/releases/download/v0.0.2-alpha/HIMPlus-UDE-v0.0.2-alpha.apk)** |
| **Release / package** | `v0.0.2-alpha` (`versionName 0.0.2-alpha`, `versionCode 400`) · `ai.himplus.ude` |
| **Release page** | [v0.0.2-alpha](https://github.com/Sayyedhash888/HIM-Plus-Mobile/releases/tag/v0.0.2-alpha) |
| **Previous prebuilt APK (`v0.0.1-alpha`)** | [HIMPlus-UDE-0.3.9-android-preview.apk](https://github.com/Sayyedhash888/HIM-Plus-Mobile/releases/download/v0.0.1-alpha/HIMPlus-UDE-0.3.9-android-preview.apk) |
| Requirements | Android 8.0+ (`minSdk 26`), `arm64-v8a` phones · `x86_64` emulators |
| Signing | self-signed release key (SHA-256 `47:08:20:58:98:c6:90:7f:…`) |

> **Note:** The `0.0.2-alpha` source code is on `main`. Build the APK locally with `./build.sh` (or `./build.sh` with `-PtermuxCompat=true` to target SDK 28 for direct `$PREFIX/bin` `execve` execution on Android 10+).

```bash
adb install -r app/build/outputs/apk/release/app-release.apk
```

On first launch the app sets up both private POSIX storage (`~/projects`) and
the legacy workspace (`/him/workspace`) with a README, `src/hello.py`, and notes.
Grant **All Files Access** from **Drawer → Env** to browse and edit `/storage/emulated/0`
directly via `~/storage`.

### First run

1. Tap **☰ → Settings** → **AI providers** → pick a preset or **Add provider**
   (any OpenAI-compatible endpoint: base URL, API key) → **Fetch models** → enable a model.
2. **Default models** → choose the primary model.
3. Optional: Tap **☰ → Env** to grant **All Files Access**, install the `aarch64` Termux
   bootstrap (`git`, `python3`, `openssh`, `curl`, `nodejs`), or connect an **External Termux Bridge** (`127.0.0.1`).
4. Back in **AI Agents**: ask for a change, review the approval/diff card, and run commands directly in your active workspace.

---

## What works on the device

| Area | Status |
|---|---|
| Dual-root storage | ✅ Private POSIX home (`~/projects` under app files dir) + direct `/storage/emulated/0` access via `MANAGE_EXTERNAL_STORAGE` (`~/storage` symlink) |
| Workspace switcher & clone | ✅ `workspace ▾` bottom sheet with Recent Workspaces (branch & dirty count), HTTPS/SSH `git clone` with Android Keystore PAT/SSH vault, and breadcrumb Directory Picker |
| Git panel | ✅ Real `git` commands: status, branch switch/create, staged vs unstaged, tap-to-stage/unstage, inline diff viewer, commit, `Pull` / `Push`, stash |
| Terminal & PTY | ✅ Native JNI POSIX PTY (`libhim_pty.so` via `posix_openpt`/`fork`/`SIGWINCH`/`SIGINT`), multi-session tabs (`sh 1`, `sh 2`, `+`), `Output` & `Problems` tabs, graceful fallback |
| Termux userland & bridge | ✅ Preconfigured `PREFIX`/`HOME`/`PATH`/`LD_LIBRARY_PATH`/`SSL_CERT_FILE`, `aarch64` bootstrap installer with progress, plus optional **External Termux Bridge** (`127.0.0.1` + Keystore token) |
| Portrait mobile UI | ✅ Single 44dp top bar, left-edge swipe overlay drawer (≥44×44dp targets), 3-detent terminal bottom sheet (Collapsed / 45% / 90%), dockable extra-keys bar above keyboard (sticky `Ctrl`/`Alt` + swipe-up symbols), floating selection bar & pinch zoom |
| Agent chat & providers | ✅ Streaming SSE, reasoning deltas, tool calls, approval gates, auto-compaction, model fallback over native `HttpURLConnection` (no CORS) |
| File tools & watcher | ✅ `readFile`, `writeFile`, `create`, `rename`, `duplicate`, `delete`, `stat`, `listDir`, `search`, plus `FileObserver` watching |
| Python 3 | ✅ Uses Termux `$PREFIX/bin/python3` when installed, or falls back to embedded CPython 3.8 (Chaquopy) |
| Notebook cells (`.ipynb`) | ✅ Execute in embedded Python (stdout / stderr / tracebacks) |

### Desktop-only (answers with a clear "not available in the Android build" result)

- **C/C++ compilation** (`prepareRun`, `checkSyntax`) and game-project runners — no clang toolchain is bundled by default (available via Termux `pkg install clang`).
- **LSP servers**, **MCP runtime**, **ACP**, **Copilot**, **CLI agents**, **FIM inline completions**, **Python debugger**, **git checkpoints**, **Jupyter kernels** beyond plain Python cells.

---

## How it works

```
him-plus (upstream, unmodified)
   └─ npx vite build ──► dist/ ──(sync-web.mjs)──► app/src/main/assets/www/
                                                      │
   MainActivity.java  ── WebView + WebViewAssetLoader ─┤  https://appassets.androidplatform.net
   HimNative.java     ── @JavascriptInterface bridge ──┤  Storage · Keystore · Git · PTY · Termux · HTTP/SSE · Python
   him_pty.c          ── JNI libhim_pty.so ────────────┤  posix_openpt / fork / setsid / SIGWINCH / process-group signals
   him-mobile.js      ── window.him (the HimApi contract + workspaces/storage/termux/keystore)
   him-mobile-ui.js   ── 44dp top bar / edge-swipe drawer / workspace sheet / 3-detent PTY sheet / extra keys
   him-mobile.css     ── portrait-first phone layout preserving HIM+ brand styling
   him_runner.py      ── embedded CPython fallback via Chaquopy
```

## Repository layout

```
app/src/main/java/ai/himplus/ude/   MainActivity, HimNative, StorageManagerHelper,
                                    CredentialStore, GitRunner, TermuxEnvManager,
                                    PtyBridge, PtySessionManager
app/src/main/jni/                   him_pty.c, CMakeLists.txt (compiled when NDK is present)
app/src/main/python/him_runner.py   CPython entry points (fallback when Termux python3 is absent)
web/                                him-mobile.js, him-mobile-ui.js, him-mobile.css
sync-web.mjs                        copies ../him-plus/dist + injects the mobile bridge into index.html
build.sh                            sync-web + gradle assembleRelease
keystore/him-plus-release.jks       self-signed dev key (alias himplus / himplus-android)
apk/                                previous prebuilt signed APK
docs/                               screenshots from the emulator
```

## Build from source

Prerequisites: Node 22, JDK 17, Android SDK platform 34 + build-tools 34,
Python 3.8–3.13 on the host for Chaquopy's build step (path in
`app/build.gradle` → `chaquopy.buildPython`).

```bash
# 0. upstream renderer, built once (or after pulling upstream changes)
git clone https://github.com/Sayyedhash888/him-plus ../him-plus
cd ../him-plus && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npx vite build

# 1. this repo
git clone https://github.com/Sayyedhash888/HIM-Plus-Mobile && cd HIM-Plus-Mobile
./build.sh                      # sync-web.mjs + gradle assembleRelease
# -> app/build/outputs/apk/release/app-release.apk
```

`build.sh` honours `RENDERER_DIST`, `JAVA_HOME` and `GRADLE` env overrides.
Gradle 8.7 + AGP 8.5.2 + Chaquopy 16.1.0. To add Python packages, list them in
`app/build.gradle` → `chaquopy { defaultConfig { pip { install "numpy" } } }`.

## Verified on device

Android 17 x86_64 emulator (Medium_Phone, 1080×2400), driven through WebView
DevTools against a local mock OpenAI-compatible provider (`http://10.0.2.2:8787/v1`):

- Agent turn with `write_file` → approval card → **Allow once** → file written in
  `/him/workspace/src/greeting.txt`, second turn streams the final answer;
  4 sessions restored after force-stop / relaunch.
- Agent turn with `run_terminal_command`
  `python3 -m py_compile src/hello.py && python3 src/hello.py` → approval → `exit 0`
  → `Hello, HIM+ UDE!` in the tool result and the final answer.
- `him.exec.run`: `echo … && uname -m`, `ls -la src`, `python3 -V` (3.8.20),
  `python3 src/hello.py`, `python3 -m py_compile src/hello.py` (`__pycache__`
  created), `python3 -c` with stdlib, traceback on exception (exit 1), missing
  file (exit 2), chunk streaming.
- `him.llm.fetchModels` → `["him-mock-1","him-mock-2"]` over native HTTP.
- IDE: rail → explorer drawer → open `src/hello.py` in Monaco → **Run** →
  terminal pane prints `Hello, HIM+ UDE!`.
- Settings: full-screen sheet, provider form, base URL / API key, model catalog.

## Known limitations

- Boot takes a few seconds (Monaco bundle ≈ 16 MB in assets); Python starts lazily.
- Python is CPython 3.8 (Chaquopy 16.1 default for this setup).
- No file watcher: files changed outside the app while it runs appear on refresh / reopen.
- Verified on the x86_64 emulator; the `arm64-v8a` slice is built from the same
  code and libraries but has not been run on physical hardware here.
- The keystore is a self-signed dev key committed on purpose so rebuilds install
  over each other. Do not reuse it for a store release.

## Credits & license

HIM+ UDE is MIT-licensed, © 2026 HIM+ — upstream:
[`Sayyedhash888/him-plus`](https://github.com/Sayyedhash888/him-plus).
This Android shell follows the same MIT license. Third-party components
(Monaco, React, CPython, Chaquopy, JetBrains Mono, Inter, …) keep their own licenses.
HIM+ is not affiliated with GitHub, Microsoft, or the maintainers of listed third-party tools.
