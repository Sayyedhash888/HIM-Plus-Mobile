# HIM+ UDE for Android (preview)

**HIM+ UDE 0.3.9 — the AI-first development environment — running on Android.**
The real React + Monaco renderer from
[`Sayyedhash888/him-plus`](https://github.com/Sayyedhash888/him-plus) is bundled
into an installable APK; the Electron main process is replaced by a small
Android shell with native file storage, native HTTP streaming for providers,
a system shell and an embedded CPython 3.8.

<p align="center">
  <img src="docs/screenshot-approval.png" width="30%" alt="Agent approval gate on Android" />
  <img src="docs/screenshot-ide-run.png" width="30%" alt="IDE with Monaco and Run button on Android" />
  <img src="docs/screenshot-settings.png" width="30%" alt="Provider settings on Android" />
</p>

---

## ⬇️ Download the APK (`v0.0.1-alpha`)

> **Alpha pre-release:** This build is an early alpha (`v0.0.1-alpha`) and is not yet stable. Expect rough edges and breaking changes.

| | |
|---|---|
| **Direct download (APK)** | **[HIMPlus-UDE-0.3.9-android-preview.apk](https://github.com/Sayyedhash888/HIM-Plus-Mobile/releases/download/v0.0.1-alpha/HIMPlus-UDE-0.3.9-android-preview.apk)** |
| Release page | [v0.0.1-alpha](https://github.com/Sayyedhash888/HIM-Plus-Mobile/releases/tag/v0.0.1-alpha) |
| Fallback raw link (`curl` / repo) | [HIMPlus-UDE-0.3.9-android-preview.apk (raw)](https://github.com/Sayyedhash888/HIM-Plus-Mobile/raw/main/apk/HIMPlus-UDE-0.3.9-android-preview.apk) |
| Release / package | `v0.0.1-alpha` (alpha) · 29.7 MB · `ai.himplus.ude` · upstream renderer v0.3.9 (`versionCode 309`) |
| APK SHA-256 | `a662e1e199b8b29ff589261c2b03cab1b3c45392138e48dbc9a6bedd5939915b` |
| Requirements | Android 8.0+ (minSdk 26), `arm64-v8a` phones · `x86_64` emulators |
| Signing | self-signed release key (SHA-256 `47:08:20:58:98:c6:90:7f:…`) |

```bash
adb install -r HIMPlus-UDE-0.3.9-android-preview.apk
```

Or open the `.apk` link on the phone and allow "install unknown apps" for the
browser. On first launch the app creates its workspace at `/him/workspace`
(shown as **workspace** in the UI) with a README, `src/hello.py` and notes.

### First run

1. Tap the gear icon → **AI providers** → pick a preset or **Add provider**
   (any OpenAI-compatible endpoint: base URL, API key) → **Fetch models** → enable a model.
2. **Default models** → choose the primary model.
3. Back in **AI Agents**: tap **☰** (top-left) → **+ New agent** → ask for a change.
   Review-mode pauses `write_file` / `run_terminal_command` with an approval card
   showing the exact action; **Allow once** applies it.

---

## What works on the device

| Area | Status |
|---|---|
| Agent chat: streaming SSE, reasoning deltas, tool calls, approval gates (Reject / Always allow / Allow once), auto-compaction, model fallback | ✅ real, verified on emulator |
| File tools: `read_file`, `write_file`, `apply_patch`, `move_path`, `delete_path`, `list_directory`, `search_files` | ✅ real, scoped to `/him/workspace` |
| Providers: add endpoint, fetch models, chat | ✅ real — native `HttpURLConnection`, so provider CORS does not apply; HTTP LAN endpoints allowed |
| Chat history, config, attachments | ✅ real (persisted; sessions survive app restarts) |
| Editor: Monaco, tabs, explorer, quick open, image viewer, markdown preview | ✅ real |
| Shell: `run_terminal_command`, terminal pane, **Run** button | ✅ real — `/system/bin/sh` (toybox: `ls`, `cat`, `grep`, `sed`, pipes, redirection); line-based terminal |
| Python 3.8 (embedded CPython, Chaquopy) | ✅ real — `python3 script.py`, `python3 -m module`, `python3 -c "…"`, `python3 -m py_compile`, full stdlib |
| Chained commands `a && b` (shell and/or `python3 …` steps) | ✅ real — the app splits and runs the steps itself |
| Notebook cells (`.ipynb`) | ✅ execute in embedded Python (stdout / stderr / tracebacks); no rich display, no DataFrame wrangler |
| Background processes (`start_background_process`, …) | ✅ real (shell) |

### Desktop-only (answers with a clear "not available in the Android build" result)

- **C/C++ compilation** (`prepareRun`, `checkSyntax`) and game-project runners — no clang toolchain is bundled.
- **Git** (status reports "not a repo"; other calls unavailable), **LSP servers**, **MCP**, **ACP**, **Copilot**, **CLI agents**, **FIM inline completions**, **Python debugger**, **git checkpoints**, **Jupyter kernels** beyond plain Python cells, **full-screen TUIs** (`vim`, `top`, …).
- **Arbitrary folders**: the workspace is app-private storage (`/him/workspace`). The folder picker browses inside it; real SD-card folders are not opened yet (Android scoped storage).
- `python3` is recognised as the first word of a command or an `&&` step; `cd x && python3 y.py` goes to `sh` and reports `python3: not found`.

---

## How it works

```
him-plus (upstream, unmodified)
   └─ npx vite build ──► dist/ ──(sync-web.mjs)──► app/src/main/assets/www/
                                                      │
   MainActivity.java  ── WebView + WebViewAssetLoader ─┤  https://appassets.androidplatform.net
   HimNative.java     ── @JavascriptInterface bridge ──┤  fs · HTTP/SSE · shell · Python · dialogs
   him-mobile.js      ── window.him (the HimApi contract)
   him-mobile-ui.js   ── drawers / backdrop / mode classes
   him-mobile.css     ── phone layout for the desktop chrome
   him_runner.py      ── CPython entry points via Chaquopy
```

- **Renderer**: the upstream `src/` is not edited. `him-mobile.js` implements the
  full `window.him` contract from `shared/types.ts` (≈120 methods) on top of
  `HimNative`; desktop-only namespaces return shape-correct "unavailable" results
  so the UI stays coherent and the agent loop keeps working with the file tools.
- **Providers**: `him.llm.start` streams SSE through `HttpURLConnection`
  (`Connection: close`, no pooling) and a JS port of the desktop SSE parser with
  the same retry/timeout policy, so provider CORS never applies.
- **Execution**: `HimNative.execRun` runs `/system/bin/sh -c` (toybox) for shell
  commands and routes `python`/`python3` commands to the embedded CPython
  (`him_runner.py` via Chaquopy, lazily started on first use). Virtual
  `/him/workspace/...` paths are mapped to real storage paths before handing
  them to Python.
- **Mobile layout**: `him-mobile.css` + `him-mobile-ui.js` turn the desktop chrome
  into a phone UI without touching React source — compact top bar (no window
  buttons), agent sidebar → left drawer (floating ☰ button), inspector →
  right sheet, IDE side panel → slide-over drawer, settings and other modals →
  full-screen with a horizontal tab strip.

## Repository layout

```
app/src/main/java/ai/himplus/ude/   MainActivity.java, HimNative.java
app/src/main/python/him_runner.py   CPython entry points (run_script, run_module, run_code, notebook_exec)
web/                                him-mobile.js, him-mobile-ui.js, him-mobile.css
sync-web.mjs                        copies ../him-plus/dist + injects the bridge into index.html
build.sh                            sync-web + gradle assembleRelease
keystore/him-plus-release.jks       self-signed dev key (alias himplus / himplus-android)
apk/                                prebuilt signed APK (the download above)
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
