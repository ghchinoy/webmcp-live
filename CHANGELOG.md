# Changelog

All notable changes to `webmcp-live` (`WebMCP × Gemini Live Studio`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.1] - 2026-12-27

### Added

- **Live Voice Search Grounding Citations (`frontend/src/live-client.ts`, `frontend/src/app.ts`):**
  - Handled `grounding_metadata` frames relayed by `livebridge v0.15.0`, extracting deduplicated, HTTP(S)-sanitized source links and search queries and rendering clickable source pills directly beneath grounded model transcript bubbles in the Conversation pane.
- **Browser `requestUserInteraction` Forwarding (`frontend/src/registry.ts`, `frontend/src/tools.ts`, `frontend/src/app.ts`):**
  - Forwarded `WebmcpToolHost`'s browser-supplied `requestUserInteraction` callback into `ToolContext` and wrapped `upload_image`'s file picker so external WebMCP callers get clean user-activation handling.

### Changed

- **Upgraded `livebridge` to `v0.15.0` (`go.mod`, `frontend/package.json`, `main.go`, `live.go`, `frontend/src/app.ts`, `docs/webmcp.md`):**
  - Inherited per-call `OwnCallToken` outputMeta isolation, W3C WebMCP PR `#435` `ToolSource` discovery (with `this.host.close()` cleanup on unmount), PR `#439` `exposedToOrigins`/`composedUnderAncestorOrigins`, PR `#438` non-`EventTarget` `ToolManager` support, and PR `#423` `ToolExecutionError.cause` extraction.
  - Updated `Permissions-Policy` in `main.go` to `tools=(self), tool-composition=(self)` (`livebridge.DefaultWebmcpPermissionsPolicy` + `livebridge.ToolCompositionPermissionsPolicy`, PR `#433`).
  - Delegated non-`invalid_api_key` Live dial failures in `live.go` to `livebridge.ClassifyConnectError(err)` for accurate RFC 6455 close codes (`1003`/`1007`/`1008`/`1013`).
  - Refreshed the **What is WebMCP?** tab (`docs/webmcp.md`) with late-December 2026 W3C WebMCP draft updates, the `OffscreenCanvas` vs `ffmpeg.wasm` split, Search grounding citations, and the zero-key sample image / floating toolbar walkthrough.

## [0.3.0] - 2026-12-26

### Added

- **Zero-Key Demo UX & Floating Stage Toolbar (`frontend/src/app.ts`):**
  - Added a one-click **"try with a sample image"** CTA on the empty stage that synthesizes a crisp 960×720 *Harbor Dusk* poster locally on `OffscreenCanvas` (zero network requests, no API key required).
  - Added a persistent Luminous floating pill toolbar (`.stage-toolbar`, `role="toolbar"`) for still images — **Crop 1:1**, **Rotate 90°**, **Filter…**, **Add text** (inline caption popover), and **Animate** — working live or offline, with or without an API key, and routing every click through `ToolHost.call()` (WebMCP) so actions appear in the Tool Calls log.
  - Stopped auto-expanding the API key panel on initial empty page loads in BYOK mode (keeping the amber `Set Gemini API key` header pill and defaulting **Run a tool by hand** to `filter_image` when no key is saved).
- **Web & Image Search Grounding Citations (`images.go`, `frontend/src/board.ts`, `frontend/src/tools.ts`, `frontend/src/app.ts`):**
  - Extracted bounded, deduplicated `web_queries`, `image_queries`, and HTTP(S)-sanitized `sources` from `GroundingMetadata` (`Web` and `Image` chunks) in `images.go` and returned them via `imageResponse.grounding` and `AI_IMAGE_OUTPUT`.
  - Persisted `grounded` and `grounding` on IndexedDB `Asset` records, preserved `ground_with_search: true` on **Redo in high quality**, and rendered a **Search-grounded** badge (with query tooltip) and clickable source pills under the stage caption.
- **Developer & Diagnostics Polish (`frontend/src/app.ts`, `Dockerfile`, `docs/deployment.md`):**
  - Auto-populated per-tool sample JSON arguments in **Run a tool by hand** when switching tools, and added an expandable **Registered tool schemas** inspector inside **WebMCP diagnostics** showing each tool's annotations, `inputSchema`, and `outputSchema`.
  - Defaulted `ENV WEBMCP_AUTH_MODE=byok` in `Dockerfile` and fixed a stale `navigator.modelContext` reference in `docs/deployment.md`.

### Changed

- **Native `OffscreenCanvas` Pipeline & Bundle Splitting (`frontend/src/canvas-ops.ts`, `frontend/src/media.ts`, `frontend/src/image-ops.ts`, `frontend/src/tools.ts`, `frontend/src/app.ts`):**
  - Moved `crop_image`, `resize_image`, `rotate_flip_image`, `combine_images`, and `convert_image` from `ffmpeg.wasm` to native browser `OffscreenCanvas` (`canvas_ms` schema), eliminating the 8 MiB Brotli WASM download for basic geometry, collage, and format conversions. Only `filter_image`, `adjust_image`, and `make_animation` now load `ffmpeg.wasm`.
  - Added header-only binary dimension parsing (`parseImageHeaderSize` for PNG, JPEG, WebP, and GIF) in `frontend/src/media.ts` before falling back to `createImageBitmap`.
  - Optimized `animationJob` in `frontend/src/image-ops.ts` to scale and pad each still frame once before `loop=loop=…:size=1:start=0` rather than repeating per output frame.
  - Lazy-loaded `about-view.ts` on `/about` navigation, splitting 46.6 kB (`16.3 kB` gzip) out of the initial studio bundle.

## [0.2.3] - 2026-12-26

### Added

- **Security, Memory & Session Reliability Hardening (`main.go`, `security.go`, `images.go`, `live.go`, `frontend/src/app.ts`):**
  - Upgraded `livebridge` (`github.com/ghchinoy/livebridge` & `@ghchinoy/livebridge`) to **`v0.14.0`** (strict canonical & TLS scheme origin validation in `OriginPolicy`, non-blocking `SafeConn.WriteJSON`, FIFO `pageResultLoop`).
  - Rate-limited `GET /api/config` and `OPTIONS /api/*` preflight routes, truncated logged `Origin`/`Host` values (`128` runes), echoed canonicalized `Access-Control-Allow-Origin`, and added `Strict-Transport-Security` on HTTPS requests.
  - Enabled `ContextWindowCompression` (`SlidingWindow`) and bounded upstream `liveConnectTimeout` (`15s`) in `live.go`, released decoded base64 `imageRequest` buffers before upstream image calls in `images.go`, and revoked deleted/cleared Blob object URLs in `frontend/src/app.ts`.

### Fixed

- **WCAG 2.2 Accessibility Polish (`frontend/src/app.ts`, `frontend/src/board-thumbs.ts`, `frontend/src/about-view.ts`, `docs/webmcp.md`):**
  - Added visible `:focus-within` / inverted high-contrast focus rings on file uploads, dark toast buttons, and code copy buttons; raised interactive control border contrast to `--outline` (≥3:1); added `tabindex="0"` to scrollable transcript, tool log, and manual output panes.
  - Added native playback `controls` and `prefers-reduced-motion` gating on looping stage `<video>` animations; fixed narrow-viewport / 400%-zoom collapse (`min-height: 100dvh`) and long URL wrapping on `/about`.
  - Moved `<webmcp-about>` inside `<main>` with a skip link, dynamic `document.title`, single `<h1>`, unique table region labels, and non-empty table headers; wired `aria-describedby` on settings/API-key notes, persistent `role="status"` announcements, Clear Board focus management, and `MP4`/`anim` visible-text labels on thumbnails.

## [0.2.2] - 2026-12-24

### Added

- **Page-Load Funnel, WebMCP Surface & Structured Error Telemetry (`main.go`, `security.go`, `images.go`, `live.go`, `frontend/src/app.ts`, `scripts/observability.sh`, `docs/observability.md`):**
  - Attached `X-Session-Id` and `X-WebMCP-Surface` (`window.toolManager` | `document.modelContext` | `fallback`) on `GET /api/config` (and allowed `X-WebMCP-Surface` in CORS preflights), emitting a zero-PII `page_loaded` event for real browser app loads (excluding bare `curl`/health probes).
  - Added low-cardinality `reason` enum (`invalid_api_key` | `timeout` | `canceled` | `upstream_error`) to `image_call_failed` and `live_connect_failed`, plus structured `image_bad_request` (`status`, `reason`, zero prompt text) on `/api/images/*` `400`/`413` rejections.
  - Added the 5th Cloud Logging counter metric (`webmcp_live_page_loads`, labeled by `surface`), **Studio Page Loads (by WebMCP surface)** chart, and **Recent Studio Page Loads** Logs Panel to `scripts/observability.sh`.

### Changed

- **Upgraded `livebridge` to `v0.12.0` (`go.mod`, `frontend/package.json`, `frontend/src/registry.ts`, `live.go`):**
  - Removed the temporary `ToolHost` ref-counted `running` workaround in `frontend/src/registry.ts` now that `@ghchinoy/livebridge` `v0.12.0` fixes the Chrome 159 post-completion `toolactivated` leak and ref-counts concurrent executions natively (regression test retained).
  - Replaced local `supportsThinkingLevel` in `live.go` with `livebridge.SupportsThinkingLevel(model, "")`.

## [0.2.1] - 2026-12-23

### Fixed

- **Stuck `"Running list_assets…"` Badge on Chrome 159 (`frontend/src/registry.ts`, `frontend/src/registry.test.ts`):**
  - Tracked ref-counted active tool executions inside `ToolHost` and scrubbed stale `running` entries re-added when Chrome 159 dispatches `toolactivated` asynchronously after fast microtask tools (such as `list_assets`) have already resolved (upstream tracked in `livebridge-5uy`).

## [0.2.0] - 2026-12-23

### Added

- **Opt-In Search Grounding in Experiment Settings (`live.go`, `images.go`, `frontend/src/app.ts`, `frontend/src/live-client.ts`, `frontend/src/tools.ts`):**
  - Added an opt-in **Google Search for Live voice** toggle (off by default to preserve BYOK quota/latency) wiring `setup.googleSearch` to `&genai.GoogleSearch{}` alongside the 17 WebMCP `FunctionDeclarations`.
  - Added an opt-in **Web & Image Search for image generation & edits** toggle (off by default) and optional `ground_with_search` boolean on `generate_image` / `edit_image`, wiring `SearchTypes{WebSearch, ImageSearch}` on Nano Banana 2.1 / 3 and surfacing `grounded: true` in tool responses and privacy-safe `image_generated` logs.
- **Diagnostics Listed Tool Count (`frontend/src/app.ts`):**
  - Added a `Listed tools` row in **WebMCP diagnostics** updated on **Re-list tools**.

### Changed

- **`livebridge` `v0.11.0` & `gemini-live-1` Default (`go.mod`, `frontend/package.json`, `main.go`, `live.go`, `scripts/deploy.sh`):**
  - Upgraded `github.com/ghchinoy/livebridge` and `@ghchinoy/livebridge` from `v0.9.0` to `v0.11.0`.
  - Switched the default Gemini Developer API / BYOK Live model from `gemini-4-live` to `livebridge.DefaultGeminiAPIModel` (`gemini-live-1`), broadened thinking-level support (`MINIMAL` default + `OmitScheduling` on deep thinking) across `gemini-live-*` and `gemini-4-live`, and updated deployment defaults and docs.

## [0.1.3] - 2026-12-23

### Added

- **WebMCP `outputSchema` Definitions for All 17 Tools (`frontend/src/tools.ts`, `frontend/src/tools.test.ts`, `frontend/src/app.ts`, PR #11):**
  - Added reusable JSON Schema `outputSchema` definitions (`assetSummaryOutputSchema`, `boardStateOutputSchema`, `mutationOutputSchema`, `downloadOutputSchema`) to all 17 studio tools so external WebMCP browser agents and hosts can statically inspect tool return shapes.
  - Added automated schema hygiene and runtime return-shape parity tests across all 17 tools.
- **API CORS Headers & `OPTIONS` Preflight Handling (`security.go`, `main.go`, `main_test.go`, PR #12):**
  - Emitted `Vary: Origin`, `Access-Control-Allow-Origin`, and `Cross-Origin-Resource-Policy: cross-origin` on allowlisted cross-origin `/api/*` requests (`ALLOWED_ORIGINS` / loopback dev), while rejecting disallowed origins with `403` and no CORS headers.
  - Answered allowlisted `OPTIONS` preflights on `/api/config`, `/api/telemetry`, `/api/images/generate`, and `/api/images/edit` with `204 No Content`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, X-Gemini-Api-Key, X-Session-Id`, and `Access-Control-Max-Age: 600` without consuming per-IP image rate-limit tokens.

## [0.1.2] - 2026-12-21

### Changed

- **Multi-File Upload Performance (`frontend/src/board.ts`, `frontend/src/media.ts`, `frontend/src/app.ts`, `frontend/src/tools.ts`, PR #10):**
  - Added `Board.addMany()` to persist multi-file uploads in a single atomic `readwrite` IndexedDB transaction with collision-safe IDs, strict `createdAt` ordering, rollback on abort, and a single `change` event (3.9× faster on 12 × 1024² PNG uploads).
  - Added `decodeImageSizes(blobs, concurrency = 4)` for bounded parallel image dimension decoding across both drag-and-drop and the `upload_image` WebMCP tool.

### Fixed

- **Shared WebMCP Safety Metadata Parity (`frontend/src/tools.ts`, `FINDINGS.md`, PR #9):**
  - Restored agent-agnostic `"Confirm with the user first."` instructions on `delete_asset` and `clear_board` so external WebMCP browser agents (which do not read `live.go`'s `systemInstruction`) receive explicit confirmation guidance alongside `consequentialHint: true`.
  - Added `untrusted: true` (`untrustedContentHint: true`) to `add_text` and added automated contract tests in `frontend/src/tools.test.ts` and `frontend/src/registry.test.ts`.

## [0.1.1] - 2026-12-21

### Added

- **Cloud Observability Dashboard & Log-Based Metrics (`scripts/observability.sh`, `docs/observability.md`, `Makefile`):**
  - Added idempotent `./scripts/observability.sh` (`make observability`) provisioning 4 low-cardinality Cloud Logging counter metrics (`webmcp_live_page_tool_invocations`, `webmcp_live_voice_sessions`, `webmcp_live_image_generations`, `webmcp_live_security_events`) and a 3-row Cloud Monitoring dashboard with an embedded Markdown **Dashboard Guide** card and 3 live Logs Panels.
  - Authored `docs/observability.md` walking through every widget, caller-to-chart mappings (`Voice` vs `app` vs `other_agent`), and copy-paste session queries.
- **Ephemeral Per-Tab Session Correlation (`frontend/src/key-store.ts`, `security.go`, `main.go`, `live.go`):**
  - Generated an in-memory 8-hex per-tab `sid` (`TAB_SESSION_ID`, never persisted to cookies/storage, resets on reload) attached via `X-Session-Id` on `/api/images/*` and `sid` on `POST /api/telemetry` and `/ws/live` setup, validated strictly on the server via `normalizeSessionID()` and surfaced in **WebMCP diagnostics** (`Tab session`).
- **Agent Acceptance Scenarios (`tests/agent-scenarios/`):**
  - Added Gherkin (BDD) contract scenarios (`webmcp-studio.feature`: `@creative`, `@matrix` 16/17 tools, `@safety`) and candidate LTL / Bombadil temporal invariants (`README.md`) for external WebMCP browser agents such as Riptide.

### Fixed

- **Actionable Invalid/Revoked Gemini API Key Errors (`live.go`, `images.go`, `frontend/src/live-client.ts`, `frontend/src/app.ts`):**
  - Classified safe upstream API-key rejection errors (`API key not valid`, `API_KEY_INVALID`, expired/leaked keys) to emit a structured JSON `{"type":"error","code":"invalid_api_key",...}` frame + `1008` close with clean handshake drain on `/ws/live` (instead of dropping as generic `Connection lost (1006)`) and `HTTP 401` on `/api/images/*` without leaking raw upstream errors or secrets.
  - Auto-opened the **API key settings** panel with an inline notice and direct link to `https://aistudio.google.com/api-keys`, clearing the error banner automatically once a new key is saved.
- **Test Stability (`frontend/src/views.test.ts`):**
  - Replaced a flaky 30 ms `setTimeout` before `upload_image` registration with `vi.waitFor(...)`.

## [0.1.0] - 2026-12-20

### Added

- **Standalone Public Release & BYOK Studio (`main.go`, `live.go`, `images.go`, `frontend/`):**
  - Voice-driven image studio exposing 17 WebMCP tools (board management, generative image creation/editing via Nano Banana 2.1 / 3, local Canvas text, and `ffmpeg.wasm` edits) to both an in-page Gemini Live voice agent and external browser agents.
  - Three auth modes (`WEBMCP_AUTH_MODE=byok|gemini-api|vertex`): public Bring-Your-Own-Key mode (keys stored only in browser IndexedDB and forwarded per request, zero-IAM runtime service account, `gemini-4-live` on `v1beta`), server-key Developer API mode, and IAP-protected Vertex AI mode (`gemini-3.8-live` on `v1beta1`).
  - Selectable voice in Experiment settings (`Callirrhoe` default) and multi-origin `WEBMCP_OT_TOKEN` `Origin-Trial` response header injection.
- **Dual-Surface W3C WebMCP via `livebridge` `v0.9.0` (`frontend/src/registry.ts`, `frontend/src/app.ts`):**
  - Supports both the Dec 2026 W3C WebMCP CG draft (`window.toolManager`, `naturalLanguageProperties`, `Tool.execute()`, `toolactivated`/`toolcancel`) and Chrome 154–159 Origin Trial (`document.modelContext`, `executeTool()`), plus an in-app fallback registry.
  - External browser agent attribution (`other agent`) verified end-to-end with headless `Riptide` and Chrome 159 Origin Trial (flag-off).
- **Same-Turn Visual Results & Native Session Resumption (`live.go`, `frontend/src/live-client.ts`):**
  - Inline `FunctionResponse.Parts` snapshots (`VisualResultInlineParts`) so the Live model inspects edited images in the same turn.
  - Native Gemini Developer API `v1beta` `session_resumption_update` handle persistence and proactive `go_away` reconnect (deferring until active tools finish, with automatic fresh-session fallback).
- **Privacy-Safe Telemetry & Versioning (`version.go`, `main.go`, `live.go`):**
  - `livebridge` `SessionStats` (`turns`, `interruptedTurns`, `toolCalls`, `toolCancellations`, `toolCounts`) on `session_ended` Cloud Logging events (zero prompts/args/transcripts).
  - Fire-and-forget `POST /api/telemetry` beacon (`ENABLE_TOOL_TELEMETRY`, default `true`) recording allowlisted tool names, caller (`app` | `other_agent`), status, and duration.
  - SemVer versioning via embedded `VERSION` + `-ldflags`/`APP_COMMIT` surfaced in startup logs, `GET /api/config`, and the WebMCP diagnostics panel.
- **Performance, Security, Accessibility & Operations (`security.go`, `scripts/`, `docs/`):**
  - Build-time Brotli/Gzip pre-compression (`frontend/scripts/precompress.mjs`) shrinking `ffmpeg-core.wasm` from 30.74 MiB to 7.98 MiB over the wire (~725 ms cold load on Cloud Run).
  - Right-to-left `X-Forwarded-For` resolution via `TRUSTED_PROXY_HOPS` (`0` local, `1` Cloud Run), strict 32-hex `X-Cloud-Trace-Context` validation, bounded per-IP rate limiters, concurrent WebSocket session caps (20/instance, 2/IP), 10 s WS setup deadline, generic 502 image errors with variadic key redaction, `noDirListingFS` (no `/assets/` directory listings), and AI crawler `robots.txt`.
  - WCAG 2.2 `<board-thumbs>` semantic `<ul>` with 24×24 px sibling `<button>` delete controls and updated `/about` ("What is WebMCP?") explainer with canonical GitHub `FINDINGS.md` links.
  - One-time GCP bootstrap (`scripts/setup.sh`), Cloud Run deployment script (`scripts/deploy.sh`), deployment/production guides (`docs/deployment.md`, `docs/production-deployment.md`), and GitHub Actions CI.

[Unreleased]: https://github.com/ghchinoy/webmcp-live/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/ghchinoy/webmcp-live/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/ghchinoy/webmcp-live/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/ghchinoy/webmcp-live/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/ghchinoy/webmcp-live/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/ghchinoy/webmcp-live/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/ghchinoy/webmcp-live/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/ghchinoy/webmcp-live/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/ghchinoy/webmcp-live/releases/tag/v0.1.0
