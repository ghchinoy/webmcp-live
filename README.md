# WebMCP × Gemini Live Studio

A voice-driven browser image studio whose 17 capabilities are registered once as
[WebMCP](https://github.com/webmachinelearning/webmcp) tools (`window.toolManager` on Dec 2026 CG draft browsers or `document.modelContext` on Chrome 154–159 Origin Trial)
and bridged to **Gemini Live** (`gemini-4-live` / `gemini-3.8-live`) through
[`github.com/ghchinoy/livebridge`](https://github.com/ghchinoy/livebridge) and
[`@ghchinoy/livebridge`](https://www.npmjs.com/package/@ghchinoy/livebridge).

Live hosted BYOK demo: **[https://webmcp-live.ghc.wtf/](https://webmcp-live.ghc.wtf/)** *(15 of 17 local board, `OffscreenCanvas`, and `ffmpeg.wasm` tools work with zero API key; bring a Gemini Developer API key for real-time voice & AI image generation)*.

- **[WebMCP in 12 minutes](docs/webmcp.md)**: the explainer, also served by
  the app at `/about` ("What is WebMCP?" in the header). It covers what WebMCP
  is, how this app uses it, and a practical guide to making an app agent-capable.
- **[Authentication modes](docs/auth-modes.md)**: full reference for `byok`
  (IndexedDB key UI), `gemini-api`, and `vertex`, defaults, fallbacks, status
  codes, and security model.
- **[Deployment guide](docs/deployment.md)** & **[Production hardening](docs/production-deployment.md)**:
  Cloud Run bootstrap, right-sized BYOK deploys, Brotli pre-compression, custom
  CNAMEs, WebMCP Origin Trial tokens, Cloud Logging/Monitoring alerts, and
  optional GCP Cloud CDN + Cloud Armor edge defense.
- **[Demo script](docs/demo-script.md)**: a 7-minute core talk track with
  optional beats, troubleshooting, and a printable prompt cheat sheet.
- **[FINDINGS.md](FINDINGS.md)**: empirical latency, multimodal tool response,
  Origin Trial, and Brotli `ffmpeg.wasm` measurements.

![WebMCP × Gemini Live studio architecture and tool loop](docs/webmcp-architecture-light.webp)

1. On load the page registers its 17 tools with `window.toolManager.registerTool`
   (Dec 2026 CG draft, with `naturalLanguageProperties`) or
   `document.modelContext.registerTool` (Chrome 154–159 Origin Trial), or with
   an in-app registry with the same behaviour.
2. **Start voice session** discovers the tools with `getTools()` and sends them
   in the first WebSocket message. The server validates them (name allowlist,
   caps on count/description/schema size) and declares them to Live.
3. Each Live `toolCall` goes to the page, which runs it with `tool.execute()`
   (Dec 2026 CG draft) or `executeTool()` (Chrome 154–159 Origin Trial).
   The JSON result goes back as a `FunctionResponse`. With **see results** on, the
   result image is attached inline inside `FunctionResponse.Parts` so the model
   can describe or check its own output in the same turn.

## Run locally

```bash
cp .env.example .env   # optional: configure WEBMCP_AUTH_MODE, GEMINI_API_KEY, or GOOGLE_CLOUD_PROJECT
make dev               # Go server (:8090) + Vite with hot reload (http://localhost:5173; defaults to byok)
# or build and serve the single binary on http://localhost:8090:
make run
```

To use real WebMCP, open the page in Chrome 154+ with
`chrome://flags/#enable-webmcp-testing` enabled, on a Chrome 159+ Origin Trial
origin, or on an upcoming browser implementing `window.toolManager`. The header
badge reports the active surface (**WebMCP: window.toolManager** or
**WebMCP: document.modelContext**). Without WebMCP it reads **in-app registry**,
and everything still works the same way. **WebMCP diagnostics** in the side
panel shows the detected surface, execution mode (`Tool.execute()` or
`executeTool()`), and argument form (`object` or `string`).

| Env var | Default | |
| --- | --- | --- |
| `WEBMCP_AUTH_MODE` | *(auto)* | Startup auth mode: `vertex` (GCP ADC), `gemini-api` (server `GEMINI_API_KEY`), or `byok` (browser-stored IndexedDB key, no server credentials needed; defaults Live to `gemini-4-live`) |
| `ALLOW_CLIENT_API_KEY` | `false` | Optional hybrid switch (`true`) allowing a browser-stored IndexedDB key alongside a server-configured backend; always `true` in `byok` mode |
| `GOOGLE_CLOUD_PROJECT` | *(required for Vertex)* | ADC for Vertex AI Live (`gemini-3.8-live`) and image models (`global`) |
| `GEMINI_API_KEY` | | Gemini Developer API (`v1beta`) key; auto-selected when `GEMINI_LIVE_MODEL=gemini-4-live`, `GOOGLE_GENAI_USE_VERTEXAI=false`, or `GOOGLE_CLOUD_PROJECT` is unset |
| `GEMINI_LIVE_BACKEND` | *(auto)* | Optional override: `vertex` or `gemini-api` |
| `GOOGLE_CLOUD_LOCATION` | `us-central1` | Vertex AI Live location (`gemini-3.8-live` is not on `global`) |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | `gemini-3.8-live` (Vertex / API key) or `gemini-4-live` (Gemini Developer API `v1beta`) |
| `GEMINI_LIVE_VOICE` | `Callirrhoe` | Default prebuilt voice (`Callirrhoe` works on both Vertex AI and Developer API; selectable in Experiment settings) |
| `GEMINI_LIVE_THINKING_LEVEL` | `MINIMAL` *(on 4 Live)* | Unified thinking level for `gemini-4-live`: `MINIMAL` (lowest latency), `LOW`, `MEDIUM`, `HIGH` |
| `GEMINI_IMAGE_LOCATION` | `global` | |
| `GEMINI_IMAGE_MODEL` | `gemini-nano-banana-2.1` | `quality: "fast"` (default, Nano Banana 2.1) |
| `GEMINI_IMAGE_MODEL_HIGH` | `gemini-nano-banana-3` | `quality: "high"` (Nano Banana 3) |
| `LOG_LEVEL` | `info` | Set `debug` for per-turn audio telemetry (`chunks`, `bytes`, `mimeType`, `sampleRate`, `approxMs`) |
| `PORT` | `8090` | |
| `WEBMCP_OT_TOKEN` | | WebMCP Origin Trial token, sent as an `Origin-Trial` header (deployed origin) |

To test **`gemini-4-live`** (`v1beta`) for Live voice while keeping image generation on Vertex AI `global`:

```bash
GEMINI_API_KEY="your-key" GEMINI_LIVE_MODEL=gemini-4-live LOG_LEVEL=debug make dev
```

To run in **strict BYOK (Bring Your Own Key)** mode — end-user Gemini Developer API key is the **only** credential accepted (ambient server `GEMINI_API_KEY` and `GOOGLE_CLOUD_PROJECT` are ignored), stored in browser IndexedDB (`webmcp-live-keys`) and sent per request via `X-Gemini-Api-Key` / initial WS setup JSON (never in URLs or logs):

```bash
WEBMCP_AUTH_MODE=byok make dev
```

See **[docs/auth-modes.md](docs/auth-modes.md)** for the complete defaults, precedence, fallback rules, and HTTP/WS enforcement matrix.

## Deploy (Cloud Run)

Deployment is split into one-time GCP project/SA bootstrap
([`scripts/setup.sh`](scripts/setup.sh)) and repeatable Cloud Run releases
([`scripts/deploy.sh`](scripts/deploy.sh)). Put your personal target settings
in a gitignored `.deploy.env` (see `.deploy.env.example`), or pass CLI flags:

```bash
cp .deploy.env.example .deploy.env   # fill in your GCP project, service, domain (gitignored)

# 1. One-time API + least-privilege service account bootstrap (idempotent)
./scripts/setup.sh --dry-run
./scripts/setup.sh

# 2. Build and deploy to Cloud Run
./scripts/deploy.sh --dry-run        # or: make deploy-dry-run
./scripts/deploy.sh                  # or: make deploy
```

**BYOK-only Cloud Run deployments (IAP or public):**

```bash
# Public / external BYOK (zero-IAM SA, --public gated to byok, caps --max-instances 5)
./scripts/setup.sh --service webmcp-live-byok --auth-mode byok --public --dry-run
./scripts/deploy.sh --service webmcp-live-byok --auth-mode byok --public \
  --service-account webmcp-live-byok-run@<project>.iam.gserviceaccount.com --dry-run

# Internal BYOK behind IAP (defaults to gemini-4-live)
./scripts/deploy.sh --service webmcp-lab-byok --auth-mode byok --dry-run
```

See **[docs/deployment.md](docs/deployment.md)** for the Cloud Run setup &
deploy guide (topologies, least-privilege service accounts, custom CNAMEs,
multi-origin WebMCP Origin Trial tokens, and `ALLOWED_ORIGINS`), and
**[docs/production-deployment.md](docs/production-deployment.md)** for
production hardening, Cloud Logging/Monitoring/Billing alerts, and the optional
GCP Cloud CDN + Cloud Armor edge layer.

Hashed `/assets/*` (including the 32 MB ffmpeg.wasm core, ~10 MB gzipped) are
served with `Cache-Control: immutable`, so only the first visit downloads them.

## Tools

All tools reference images by asset ID (default: the selected asset) and
return small JSON (`asset_id`, size, parents, timing). Pixels never go through
tool arguments.

| Group | Tools | Runs |
| --- | --- | --- |
| Board | `list_assets`, `describe_board`, `select_asset`, `upload_image`, `delete_asset`, `clear_board` | page (IndexedDB + file picker / drop); deletes can be undone for 6 s |
| Image model | `generate_image`, `edit_image` | server → `quality: "fast"` `gemini-nano-banana-2.1` (Nano Banana 2.1) or `"high"` `gemini-nano-banana-3` (Nano Banana 3, extra ratios 2:3 3:2 4:5 5:4 21:9). Both accept optional `reference_asset_ids` from the board (for style, character or composition reference). The agent picks a tier, never a model name. |
| ffmpeg edits | `crop_image`, `resize_image`, `rotate_flip_image`, `adjust_image`, `filter_image`, `combine_images`, `make_animation` (GIF/MP4/WebP), `convert_image` | ffmpeg.wasm 0.12 single-thread core, bundled (no CDN, no COOP/COEP) |
| | `add_text` | `OffscreenCanvas` (no font files or `drawtext` escaping) |

The model never passes raw ffmpeg arguments. `image-ops.ts` builds every
command from range-checked numbers and enum values.

**Experiment settings** (side panel):
- **Let the agent see results**: turns the result frames on or off.
- **When tools change mid-session**: keep the advertised superset (tools
  that were turned off return an error), or reconnect Live with the new list.
- **Registered tool groups**: unregister and re-register groups, which fires
  WebMCP `toolchange`.

**Security:** see [the explainer, section 6](docs/webmcp.md#6-how-webmcp-is-secured-and-what-it-doesnt-do-for-you).
In short: tools run in the visitor's own tab; the server is the boundary (IAP,
same-origin, caps); the page forwards only its own tools (name, description and
schema checked, and a name hijack blocks the session); CSP plus
`Permissions-Policy: tools=(self)`; untrusted-content hints for output injection.

**Quality on the stage:** the caption shows which model and tier made the
selected image (*Nano Banana 2.1 · fast* / *Nano Banana 3 · high*), and
**✦ Redo in high quality** reruns a fast generate or edit with Nano Banana 3
through the same tool path, adding the result next to the original for
comparison.

**Who called a tool:** the Tool calls log tags runs that didn't come from the
Live agent: *app UI* (Run a tool by hand, Redo) or **other agent** (anything
calling `document.modelContext` directly: Chrome's built-in agent, DevTools,
an extension, the console). WebMCP diagnostics counts the latter.

**Run a tool by hand** calls a tool through the same registry path, without
a voice session.

## WebSocket protocol (`/ws/live`)

| Direction | Message |
| --- | --- |
| page → server | first message `{voice, tools: [{name, description, inputSchema}], seeResults}` |
| page → server | `{type:"audio", data, mimeType:"audio/pcm;rate=16000"}`, `{type:"text", data}`, `{type:"see_results", enabled}`, `{type:"tool_result", id, name, result, image?, execMs}` |
| server → page | `ready {model, tools, rejected}`, `audio_config {mimeType}`, binary PCM, `input_transcript`/`output_transcript {text, finished}`, `interrupted`, `turn_complete`, `tool_call {id, name, args}`, `tool_cancel {ids, reason: "model"\|"timeout"}`, `tool_timing {roundTripMs, execMs}`, `status` |

Close codes: `1000` ended, `1007` bad setup, `1009` too large, `1011` Live
failed. A tool that doesn't answer within 2 minutes is cancelled and the model
gets an error.

## Tests

```bash
make test   # Go (-race, fake Live session) + Vitest in headless Chromium (real ffmpeg.wasm, IndexedDB,
            # spec and Chrome 154 fake modelContext, thumbnail strip, /about view)
make lint
```

Use `CHROMIUM_PATH=/usr/bin/chromium` in the container. Results so far are in
[FINDINGS.md](FINDINGS.md).
