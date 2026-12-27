# qq-bridge · tainiu666 fork

[Chinese](README.md) · [Documentation index](docs/README.md) · [Issues](https://github.com/tainiu666/qq-bridge/issues) · [Upstream project](https://github.com/Derpyu520/qq-bridge)

A local message bridge that connects the **OneBot v11 interfaces provided by SnowLuma** with [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness): QQ group and private-chat events become DSH agent prompts, and replies, images, voice and videos are sent back to QQ.

This repository is the personal enhanced fork **tainiu666/qq-bridge**. The upstream project [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) was archived at `v0.2.2-final`; this fork continues maintenance on the default sync branch `local-sync-20261215`, with work focused on multi-session chat, media delivery, voice/singing, local ComfyUI image generation and operations.

> [!IMPORTANT]
> **qq-bridge is independently maintained. It is not a SnowLuma subproject and is not affiliated with SnowLuma, DeepSeek, or Tencent / QQ.**
> It communicates through the **OneBot v11 interfaces** exposed by SnowLuma. The bridge and the SnowLuma backend are deployed and maintained independently, without affiliation, partnership, or endorsement. OneBot v11 is a public protocol, not a proprietary SnowLuma protocol.

```text
QQ ↔ SnowLuma ↔ qq-bridge ↔ DeepSeek Harness ↔ Model provider
             OneBot v11
```

## Features

| Use case | Capability |
| --- | --- |
| Message bridge | Separate sessions for groups and private chats; presets `qq-chat-v2` / `qq-chat-v2-owner`, plus `chat`, `reserved` / `reserved2` and owner-only `closed-agent`; text, images, quoted replies, stickers, voice and video; messages arriving during long tasks are caught up after a turn; unconfirmed delivery receipts ask for verification instead of silent resends |
| Group chat and memory | Group context, reply-origin tracking, group memory, wake scheduling, per-group member aliases with locked entries, meme wiki `state/memewiki/memes.db` (`qq_meme_search` / `qq_meme_add`), and per-person emotion profiles |
| Media | Bilibili video parsing and download (official direct / yt-dlp / dyx fallbacks), X / Douyin and generic link parsing, galleries, frame extraction, GIF conversion, ffprobe audio verification, and deduplication by conversation / source / position; video goes through the video channel, images and GIFs through the image channel |
| Voice and singing | TTS profiles (`daily` / `sweet` / `spicy` / `explain`), `[voice:...]` background queue and mark whitelist, lazy clone-TTS startup with idle shutdown, `[sing:...]` queue and ASMR tools; one GPU lease (`state/gpu-lease.json`) arbitrates TTS, singing and drawing |
| Local image generation (ComfyUI) | Local-first illustrated SDXL text-to-image (`draw_hq2.py` / `comfy_flow.py`) and Qwen `qwen21` image-to-image / reference editing; LoRA base-mismatch guard; reference library `tools/refs.py` (search / stage / pose-lock); ControlNet canny / depth / openpose conventions; recipe v2 reuse and lint; automatic technical retry and draft-candidate selection (`--draft-variants`); quality gates and visual review; identity and fidelity checks; GPU lease, single-flight waiting, job ledger and timeout reconciliation; resident QA worker; cloud fallback images also pass the send-time quality gate |
| DSH and MCP | `node scripts/setup-dsh.mjs` installs chat presets and MCP tools; local MCP servers cover ComfyUI drawing (`mcp-comfy.js`), references (`mcp-refs.js`), SnowLuma-safe forwarding (`mcp-snowluma-safe.js`) and web search (`mcp-web-search-safe.js`); `dsh-dispatch.mjs` supports task dispatch |
| Console and operations | Full console on port 3100 (modes, allowlists, config, logs, meme wiki, usage) and a lightweight operations console on port 7799; lifecycle scripts `start-lifecycle.mjs`, `restart-all.mjs`, `stop-targets.ps1`; resident `lora_watch.py` / `refs_watch.py`; guard and TTS watchdogs |
| Quality and tests | `scripts/test-all.mjs` layered tests: offline by default, `--online` adds read-only network cases, `--live` requires `QQ_BRIDGE_TEST_LIVE=1`; key regressions via `npm test`; 149 offline cases as of 2026-12-20 |

### Main changes since upstream (as of 2026-12-20)

- **Modularization**: message, media, video, voice, group-chat, console and drawing-routing modules were split out of the monolithic `src/bridge.js`; shared config/role storage, ffmpeg paths and helper functions were unified.
- **Voice and GPU arbitration**: TTS profiles are wired in, clone TTS stops when idle, singing has its own queue and review flow, and `src/gpu-lease.js` / `tools/gpu_lease.py` make `draw` / `tts` / `sing` share one lease so drawing no longer fights singing or TTS for VRAM.
- **Drawing pipeline upgrade (2026-12-20)**: GPU lease, single-flight waiting, job ledger `state/draw-jobs.jsonl` with timeout reconciliation (`tools/draw_jobs.py`); resident QA worker (`tools/qa_worker.py`); identity check (`tools/identity_check.py`) and extra fidelity metrics; draft candidate selection; recipe v2 + lint; cloud provenance detection (`src/cloud-provenance.js`) and send-time gate; OpenPose skeleton convention, `pose_fill.py` and `refs_watch.py`. See [upgrade and acceptance notes (2026-12-20)](docs/archive/audit-fixes-2026-12-20.md).
- **Media and group chat**: Bilibili / X / Douyin video and gallery pipelines, receipt deduplication, catch-up of messages arriving during long tasks, stickers, meme wiki and aliases, and tool switches.
- **Operations and tests**: token-protected actions on the 7799 console, `refs_watch` wired into lifecycle scripts, offline/online/live test tiers, and drawing-pipeline regressions.

## Quick start

Requirements: **Windows 10 / 11, Node.js ≥ 22.15**, plus two services running independently:

- **DSH**: Desktop or Web edition. This fork is currently maintained on DSH Desktop `0.3.0-rc.4`; see the [setup guide](docs/guides/DSH_SETUP.md#兼容范围) for version compatibility notes.
- **SnowLuma**: install, start and sign in following the [upstream instructions](https://github.com/SnowLuma/SnowLuma), and enable its OneBot **WebSocket server** and **HTTP API**.
- **Optional**: local ComfyUI (default `http://127.0.0.1:8188`) and Python with numpy / Pillow for local drawing; `ffmpeg` for media processing.

### 1. Get the project

Run in PowerShell:

```powershell
git clone https://github.com/tainiu666/qq-bridge.git
cd qq-bridge
npm install
Copy-Item config.example.json config.json
```

The clone lands on `local-sync-20261215` (this fork's sync branch). `origin/main` keeps the archived upstream code and is not the deployment branch for this fork.

### 2. Configure

Edit `config.json` and check at least these fields (see the [configuration reference](docs/config-reference.md) for all fields):

| Field | Value |
| --- | --- |
| `dsh.baseUrl` | DSH Web address, default `http://127.0.0.1:3080`; select a provider and model available in DSH |
| `snowluma.wsUrl` / `httpUrl` | OneBot WebSocket / HTTP addresses, for example `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`; keep the ports separate |
| `snowluma.accessToken` / `homeDir` | Your token and SnowLuma installation directory; when HTTP and WS use different tokens, the bridge must be able to discover both from that directory |
| `ownerQQ` | Your administrator QQ ID |
| `allow.private` / `allow.groups` | Allowed QQ IDs / group IDs; empty allowlists accept no conversations by default |

When running on the same machine, normally leave `dsh.authToken` empty so the bridge authenticates using local DSH credentials. See the [setup guide](docs/guides/DSH_SETUP.md) for details and troubleshooting.

### 3. Install DSH plugins

```powershell
node scripts/setup-dsh.mjs
```

This installs the chat presets (`qq-chat-v2` / `qq-chat-v2-owner`) and MCP tools into DSH. **It is required for a fresh installation.** Restart DSH afterwards; for other profiles or Desktop port discovery, see the [setup guide](docs/guides/DSH_SETUP.md#安装步骤).

### 4. Start and test

```powershell
npm start
```

Open the [local console](http://127.0.0.1:3100) and sign in with the token printed at startup; automatically generated tokens are stored in `state/console-token`. New installations default to second-generation simulation (`reserved2`), which speaks selectively; switch to `chat` for an initial message test from an allowed conversation.

On Windows, `start.bat` runs the bridge with automatic restart; closing its window stops it. The lightweight operations console is at [http://127.0.0.1:7799](http://127.0.0.1:7799) (`scripts/console-ui.mjs` / `scripts/start-console.ps1`); start/stop actions require the `x-console-token` token.

### 5. Optional: local drawing

Drawing is local-first through ComfyUI (models, LoRAs and parameters follow the [SDXL guide](docs/DRAW-SDXL.md), [Qwen guide](docs/DRAW-QWEN21.md) and [reference guide](docs/DRAW-REFS.md)):

- Text-to-image defaults to Illustrated `waiIllustriousSDXL_v170`; image-to-image and reference editing default to Qwen `qwen21`. Explicit `--base illustrious` / `--denoise` / ControlNet / `--ckpt` switches to SDXL img2img.
- Submissions acquire the `draw` GPU lease and write a job ledger; after a timeout use `$PY tools/draw_jobs.py pending` / `reconcile` to recover results, and do not submit duplicates.
- The resident QA worker starts on first quality check; `NEED_EYES` results require viewing the contact sheet and confirming via `comfy_audit(confirm=true)` before sending; cloud fallback images (`generate_image` / `edit_image`) pass the same send-time quality gate.
- See the three guides for commands and the parameter quick-reference table; `$PY` means your local Python interpreter.

## Documentation and development

Most detailed documentation is currently in Chinese.

| Task | Documentation |
| --- | --- |
| Install, upgrade, or troubleshoot | [DSH setup](docs/guides/DSH_SETUP.md) |
| Modes, permissions, and commands | [Usage rules](RULES.md) |
| Drawing prompts, parameters and pose control | [SDXL guide](docs/DRAW-SDXL.md) · [Qwen guide](docs/DRAW-QWEN21.md) · [Reference library](docs/DRAW-REFS.md) |
| Drawing tool parameters and debugging | [ComfyUI tools](docs/guides/COMFY-FLOW.md) |
| Drawing pipeline upgrade acceptance (2026-12-20) | [Upgrade and acceptance notes](docs/archive/audit-fixes-2026-12-20.md) |
| Repository conventions, test tiers and layout | [AGENTS.md](AGENTS.md) |
| Model usage and cost estimates | [Usage dashboard](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| Contribute | [Contributing](CONTRIBUTING.md) · [Security baseline](docs/guides/SECURITY_BASELINE.md) |
| Report a vulnerability | [Security policy](SECURITY.md) |
| Find other documentation | [Documentation index](docs/README.md) |

Run offline regressions before development and submission (they do not touch live services):

```powershell
node scripts/test-all.mjs --list          # list tiers and cases
node scripts/test-all.mjs                 # offline only
node scripts/test-all.mjs --online        # add read-only network cases
$env:QQ_BRIDGE_TEST_LIVE='1'; node scripts/test-all.mjs --live   # explicit opt-in for live state
npm test                                  # key regression set
```

## Usage boundaries and license

- Use only in conversations where participants are informed and use is permitted. Follow platform rules; using an unofficial QQ backend may lead to account restrictions.
- DSH sends chat content to your configured model provider. Automatic slang research is enabled by default and may send extracted keywords to search services. See [NOTICE](NOTICE.md#四数据传输) for data flows and controls.
- Protect `config.json`, `state/`, and console tokens. Keep services accessible only locally; `state/`, logs and runtime data are not committed.
- The bridge does not implement QQ login or its underlying protocol, or install, bundle, start, or stop the SnowLuma backend. It currently uses client packages including `@snowluma/sdk`; third-party terms apply separately.

The current code is available under [PolyForm Noncommercial 1.0.0](LICENSE) for noncommercial use; upstream releases up to and including `v0.2.1-r1` retain their original MIT license. See [NOTICE](NOTICE.md) for upstream attribution, third-party components, project independence, and usage risks.
