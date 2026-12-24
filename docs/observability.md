# Cloud Observability Dashboard & Session Guide

`webmcp-live` emits privacy-safe structured JSON logs (zero prompts, arguments, media, API keys, or persistent user tracking cookies) and ships an idempotent [`scripts/observability.sh`](../scripts/observability.sh) bootstrap script that creates **5 low-cardinality Cloud Logging metrics** and a **Cloud Monitoring dashboard** (`WebMCP × Gemini Live (<service>)`).

```bash
./scripts/observability.sh --dry-run
./scripts/observability.sh
```

---

## 1. Understanding Unique Sessions (`sid`)

Every browser tab load generates an **ephemeral 8-character hex `sid`** in JavaScript memory (`TAB_SESSION_ID` in [`frontend/src/key-store.ts`](../frontend/src/key-store.ts)):

- **Zero persistence, zero PII:** Never written to cookies, `localStorage`, or IndexedDB; refreshing the page generates a brand-new `sid`.
- **Validated server-side:** [`normalizeSessionID()`](../security.go) accepts only 8–16 ASCII hex characters and omits anything else (preventing log injection).
- **Attached everywhere one tab talks to the server:**
  - `GET /api/config` (`X-Session-Id` + `X-WebMCP-Surface` headers → `page_loaded` event recording browser WebMCP surface: `window.toolManager`, `document.modelContext`, `fallback`, or `unknown`; bare `curl` / health checks without these headers do not emit `page_loaded`)
  - `POST /api/telemetry` (`jsonPayload.sid`) — local UI (`app`) and external WebMCP browser agents (`other_agent`, e.g. Riptide)
  - `POST /api/images/generate` and `POST /api/images/edit` (`X-Session-Id` header → `jsonPayload.sid`)
  - `GET /ws/live` (`setupMessage.sid` → `session_started`, tool logs, and `session_ended`)
- **Visible in the UI:** Open **WebMCP diagnostics** in the studio to see your current tab's `Tab session` ID.

This lets you distinguish **how many distinct tab sessions** ran concurrently (for example, two separate Riptide runs or a human visitor alongside an agent) and trace the exact sequence of tools each session executed.

---

## 2. How the Three Caller Types Map to Charts

| Caller | How It Runs | Where It Appears on the Dashboard |
| --- | --- | --- |
| **Gemini Live voice session** (`/ws/live`) | Model invokes tools over WebSocket | **Gemini Live Voice Sessions**, **Voice Session Summaries** (`session_ended` with `turns`, `toolCalls`, `toolCounts`, `durationMs`), and **Image Generations & Edits** (when calling `generate_image`/`edit_image`). Not duplicated in `WebMCP Page Tool Invocations`. |
| **Human App UI** (`caller = app`) | Clicking **Run a tool by hand**, **Redo in high quality**, or board delete | **WebMCP Page Tool Invocations (`tool (app)`)**, **Recent Tool Invocations**, and **Image Generations & Edits**. |
| **External WebMCP Agent** (`caller = other_agent`) | Chrome's built-in agent, DevTools, or a headless browser driver like [Riptide](https://github.com/ghchinoy/riptide) calling `document.modelContext` / `window.toolManager` | **WebMCP Page Tool Invocations (`tool (other_agent)`)**, **Recent Tool Invocations**, and **Image Generations & Edits**. |

---

## 3. Widget-by-Widget Guide

### Quick-Reference Header Card
Summarizes the caller-to-chart mapping and links back to this guide directly inside Cloud Console.

### Row 1 — Traffic, Latency, Scaling & Egress (built-in Cloud Run metrics, free)

1. **Cloud Run Request Count (by status class):**
   All HTTP hits grouped by `2xx` / `4xx` / `5xx`. Short bursts of `4xx` are typically automated internet scanners probing `.env`, `.git`, or PHP paths (blocked with `404`). Steady `2xx` traffic corresponds to real page loads, static assets, `/api/config`, `/api/images/*`, and `/api/telemetry`.
2. **Cloud Run Request Latency (p50 / p95):**
   Static pages and telemetry return in **< 50 ms**. Latency spikes to **8–12 s** specifically when a session runs `generate_image` or `edit_image` against Gemini Nano Banana models.
3. **Container Instance Count (active vs idle):**
   Shows Cloud Run scaling (`0` at rest, `1` under normal use, hard-capped at `max-instances: 3` in public BYOK mode).
4. **Network Egress Bytes (per 5m):**
   Tracks outbound bytes (`sent_bytes_count`). A normal page visit transfers ~200 KB; a cold `ffmpeg.wasm` load transfers **~8 MB** (Brotli pre-compressed, cached `immutable` for 1 year); each generated/edited image transfers ~800 KB–1 MB. Pairs with the **50 GB/hr egress alert** in [Production Deployment](production-deployment.md#4-alerts--billing-guardrails-0-setup--do-before-public-launch).

### Row 2 — WebMCP & Gemini Usage (5 log-based counter metrics + Page Loads stream)

> **Note:** Log-based metrics count events emitted **after** the metric was created (`./scripts/observability.sh`). Historical events from before creation remain queryable in the Logs Panels below.

5. **Studio Page Loads (by WebMCP surface)** (`logging.googleapis.com/user/webmcp_live_page_loads`):
   Stacked bar count of browser app initializations (`page_loaded` from `GET /api/config` with `X-Session-Id` / `X-WebMCP-Surface`), grouped by the 3-value allowlisted WebMCP surface (`window.toolManager`, `document.modelContext`, `fallback`, or `unknown`). Measures real browser visits and WebMCP Origin Trial adoption while ignoring bare `curl` probes.
6. **Gemini Live Voice Sessions (completed)** (`logging.googleapis.com/user/webmcp_live_voice_sessions`):
   Counts `session_ended` events—each unit represents **1 completed voice session**.
7. **WebMCP Page Tool Invocations (by tool & caller)** (`logging.googleapis.com/user/webmcp_live_page_tool_invocations`):
   Stacked bar count of every `POST /api/telemetry` beacon, labeled `${tool} (${caller})` (e.g. `crop_image (other_agent)` or `filter_image (app)`). Labels are strictly bounded to the 17-tool allowlist and 2 caller values to keep metric cardinality tiny.
8. **Image Generations & Edits (by path & quality)** (`logging.googleapis.com/user/webmcp_live_image_generations`):
   Counts every completed `/api/images/generate` and `/api/images/edit` call, split by `fast` (Nano Banana 2.1) and `high` (Nano Banana 3). Covers **all** callers (voice, app UI, and external agents).
9. **Security & Guardrail Events** (`logging.googleapis.com/user/webmcp_live_security_events`):
   Counts `origin_rejected` (`403`), `rate_limited` (`429`), `session_cap_rejected` (`429`), and `setup_timeout`. Should remain **0** during normal usage; spikes highlight abuse or misconfigured `ALLOWED_ORIGINS`.
10. **Recent Studio Page Loads (`page_loaded`):**
    Live stream of browser app boots showing `sid`, `surface` (`document.modelContext` / `window.toolManager` / `fallback`), and `remoteIP`.

### Row 3 — Live Event Streams (embedded Cloud Logging Logs Panels, free)

11. **Voice Session Summaries (`session_ended`):**
    **One row per completed voice session.** Expand any row to inspect `sid`, `durationMs`, `turns`, `interruptedTurns`, `toolCalls`, `toolCounts` (exact tool histogram for that voice session), and `remoteIP`.
12. **Recent Tool Invocations (`page_tool_invoked`):**
    Chronological stream of `app` and `other_agent` tool invocations showing `sid`, `tool`, `caller`, `ms`, `ok`, and `remoteIP`.
13. **Warnings & Rejections (`severity >= WARNING`):**
    Shows upstream API failures (`image_call_failed`, `live_connect_failed`—with keys redacted and low-cardinality `reason`: `invalid_api_key` | `timeout` | `canceled` | `upstream_error`), validation rejections (`image_bad_request` with `reason`), missing BYOK keys (`missing_api_key`), and blocked requests (`origin_rejected`, `rate_limited`).

---

## 4. Useful Session Queries (`gcloud logging read`)

### Inspect everything one tab session (`sid`) did

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND jsonPayload.sid="<SID>"' \
  --project="<PROJECT_ID>" \
  --limit=100 \
  --order=asc \
  --format='table(timestamp,jsonPayload.event,jsonPayload.caller,jsonPayload.tool,jsonPayload.ms,jsonPayload.turns,jsonPayload.toolCalls,jsonPayload.ok)'
```

### List recent unique tab sessions and their activity

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND jsonPayload.event=("session_ended" OR "page_tool_invoked" OR "image_generated")' \
  --project="<PROJECT_ID>" \
  --limit=100 \
  --format='table(timestamp,jsonPayload.sid,jsonPayload.event,jsonPayload.caller,jsonPayload.tool,jsonPayload.turns,jsonPayload.toolCalls,jsonPayload.ms,jsonPayload.remoteIP)'
```

### Check which app version (`VERSION` + commit) is serving

```bash
curl -sS https://webmcp-live.ghc.wtf/api/config | jq '{version, commit, liveModel, telemetry}'
```
