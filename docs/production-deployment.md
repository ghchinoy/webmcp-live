# Production Deployment, Hardening, Alerts & Optional GCP Edge Guide

This guide complements [docs/deployment.md](deployment.md) with the full production operations playbook for hosting a **public Bring-Your-Own-Key (`--auth-mode byok --public`)** instance of `webmcp-live` on Google Cloud Run: security posture, configuration knobs, structured Cloud Logging & Cloud Trace observability, `$0` monitoring/billing alerts, and the **optional** Google Cloud CDN + Cloud Armor edge layer.

---

## 1. Production Architecture & Defense-in-Depth

### Default Topology: Direct Cloud Run (`$0/mo` idle baseline)

```text
Browser (Chrome 159+ WebMCP Origin Trial)
   │  HTTPS / WSS (TLS managed by Cloud Run domain mapping)
   ▼
Google Frontend (preserves Host: <custom-domain>, sets X-Forwarded-For + X-Cloud-Trace-Context)
   │
   ▼
Cloud Run: webmcp-live-byok (1 vCPU, 512 MiB, min=0, max=3, concurrency=40, timeout=720s)
   ├── Static /assets/*  ──► Pre-compressed .br (~8 MiB) / .gz (~10 MiB), Cache-Control: immutable
   ├── /api/images/*     ──► OriginPolicy + per-IP rate limit ──► Ephemeral Gemini API client (visitor key)
   └── /ws/live          ──► OriginPolicy + per-IP rate limit + 10s setup deadline + session cap ──► Gemini Live v1beta (visitor key)
```

### Zero-Gemini-Billing Guarantee (4 Independent Layers)
1. **No server credentials in env:** `scripts/deploy.sh --auth-mode byok` never sets `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `GOOGLE_CLOUD_PROJECT`.
2. **Code-level enforcement ([`main.go`](../main.go)):** `buildServerPools()` unconditionally returns `(nil, nil)` in `byok` mode, ignoring any ambient env or ADC. Missing client keys return `401` (REST) or WS close `1007`.
3. **Zero-IAM runtime service account ([`scripts/setup.sh`](../scripts/setup.sh)):** `<service>-run@<project>.iam.gserviceaccount.com` is created with **zero project-level IAM roles**.
4. **Vertex API disabled:** `scripts/setup.sh --auth-mode byok --public` does not enable `aiplatform.googleapis.com`.

### Visitor Key Privacy Guarantees
- Keys are stored strictly in the visitor's browser IndexedDB (`webmcp-live-keys`) behind strict CSP (`default-src 'self'`, `script-src 'self'`, zero third-party scripts) and `Permissions-Policy: tools=(self)`.
- On the Go server, every REST image request (`X-Gemini-Api-Key`) and Live session (initial `wss://` setup JSON) constructs an ephemeral `livebridge.NewGeminiAPIClientPool(clientKey, "")` that is discarded immediately after the request/session ends — never cached, persisted, or placed in URLs.
- Logs record only `"clientKeyProvided": true|false`; upstream error strings pass through `redactSecret(err, clientKey)` before logging or returning to the browser.

### In-Process DoS & Cost Guardrails
| Control | Default (`--public` BYOK) | Where | Purpose |
| --- | --- | --- | --- |
| Cloud Run scaling | `min=0`, `max=3`, `1 vCPU / 512 MiB` | [`scripts/deploy.sh`](../scripts/deploy.sh) | `$0` idle; worst-case pinned compute ceiling ~`$0.10/hr` (~`$2.40/day`) |
| Cloud Run request limits | `--timeout 720`, `--concurrency 40`, `--no-cpu-throttling` | [`scripts/deploy.sh`](../scripts/deploy.sh) | Covers 10-min Live sessions without allowing 1-hour idle socket holds |
| WS setup read deadline | `10 s` (`setupReadTimeout`, cleared after setup) | [`live.go`](../live.go) | Blocks slow/idle pre-setup WebSocket pinning |
| Concurrent WS session cap | `20` / instance, `2` / IP → `429` + `Retry-After` | [`security.go`](../security.go) | Caps active upstream relays per instance and per caller |
| Bounded per-IP rate limits | `/ws/live`: 6 burst (0.1/s); `/api/images/*`: 10 burst (0.5/s); `/assets/*`: 30 burst (1/s); max 4,096 tracked IPs | [`security.go`](../security.go), [`main.go`](../main.go) | Stops single-IP floods and `.wasm` scraping without risking OOM under spoofed-IP floods |
| Build-time pre-compression | `.br` (Brotli q9) + `.gz` (Gzip 9) at Docker build time | [`frontend/scripts/precompress.mjs`](../frontend/scripts/precompress.mjs), [`Dockerfile`](../Dockerfile) | Shrinks `ffmpeg-core-*.wasm` from `30.74 MiB` → `7.98 MiB` (**3.85× lower egress**, **3× faster cold load**, zero runtime CPU) |
| Origin enforcement | `OriginPolicy` (`Host` match, `Sec-Fetch-Site`, optional `ALLOWED_ORIGINS`) | [`security.go`](../security.go) | Rejects cross-site API & WebSocket hijacking with `403` |

### Why No reCAPTCHA?
- **No server-funded AI abuse target:** Every visitor brings their own Gemini API key, so bots cannot burn your LLM quota.
- **Preserves strict WebMCP script isolation:** Any third-party script permitted in `script-src` could register or hijack `document.modelContext` tools. Keeping `script-src 'self'` with zero external scripts is a core WebMCP security defense.
- **Keeps external WebMCP browser agents working:** Legitimate browser agents (Chrome's built-in agent, DevTools, or chromedp-based agents) can discover and exercise the 15 zero-key local tools without hitting a CAPTCHA wall.

---

## 2. Configuration Options Reference

### `scripts/deploy.sh` Flags

| Flag | Env var | Default (`--public` BYOK) | Default (IAP Vertex) | Notes |
| --- | --- | --- | --- | --- |
| `--env-file FILE` | — | `./.deploy.env` (if present) | `./.deploy.env` (if present) | Optional local deploy config (`CLI > env > file > defaults`) |
| `--project ID` | `GOOGLE_CLOUD_PROJECT` | `gcloud` default | `gcloud` default | Target GCP project |
| `--region REGION` | `GOOGLE_CLOUD_LOCATION` | `us-central1` | `us-central1` | Cloud Run region (+ Live region in `vertex` mode) |
| `--service NAME` | `SERVICE_NAME` | `webmcp-live` | `webmcp-live` | Target Cloud Run service name |
| `--auth-mode MODE` | `WEBMCP_AUTH_MODE` | `byok` | `byok` (pass `vertex` for Vertex AI) | `byok` (default), `vertex`, or `gemini-api` |
| `--public` | — | *(enabled)* | *(disabled)* | Hard-gated to `--auth-mode byok` |
| `--live-model MODEL` | `GEMINI_LIVE_MODEL` | `gemini-live-1` | `gemini-3.8-live` | Developer API `v1beta` vs. Vertex `v1beta1` |
| `--cpu N` | `CLOUD_RUN_CPU` | `1` | `2` | Pure Go proxy runs no local `ffmpeg` or AI |
| `--memory SIZE` | `CLOUD_RUN_MEMORY` | `512Mi` | `2G` | Sufficient for 40 concurrent proxies |
| `--timeout SECONDS` | `CLOUD_RUN_TIMEOUT` | `720` | `3600` | Matches 10-min `livebridge` `SessionCap` + margin |
| `--concurrency N` | `CLOUD_RUN_CONCURRENCY` | `40` | Cloud Run default | Bounds per-instance socket pressure |
| `--max-instances N` | `MAX_INSTANCES` | `3` | unset | Hard compute cost ceiling |
| `--service-account EMAIL` | `SERVICE_ACCOUNT` | *(recommended)* | *(optional)* | Use zero-IAM SA from `scripts/setup.sh` |
| `--domain HOST` | `WEBMCP_DOMAIN` | none | none | Creates/checks Cloud Run domain mapping |
| `--ot-token TOKEN` | `WEBMCP_OT_TOKEN` | preserved | preserved | Repeatable; one per origin (or subdomain wildcard token) |
| `--allowed-origins LIST` | `ALLOWED_ORIGINS` | preserved | preserved | Only needed if a proxy/CDN rewrites `Host` |

### Runtime Environment Variables (Container)
- `WEBMCP_AUTH_MODE`: `byok` | `vertex` | `gemini-api`
- `CLOUD_TRACE_PROJECT`: Used strictly to format `logging.googleapis.com/trace` for Cloud Logging correlation; never enables Vertex AI.
- `GEMINI_LIVE_MODEL`, `GEMINI_LIVE_VOICE` (default `Callirrhoe`), `GEMINI_LIVE_THINKING_LEVEL` (default `MINIMAL` on `gemini-live-1` / `gemini-4-live`)
- `GEMINI_IMAGE_MODEL` (`gemini-nano-banana-2.1`), `GEMINI_IMAGE_MODEL_HIGH` (`gemini-nano-banana-3`)
- `WEBMCP_OT_TOKEN`: Comma- or space-separated WebMCP Origin Trial tokens (emitted as individual `Origin-Trial` headers).
- `ALLOWED_ORIGINS`: Optional comma-separated `scheme://host[:port]` allowlist.
- `TRUSTED_PROXY_HOPS`: Non-negative integer count of trusted reverse proxies appending to `X-Forwarded-For` (`0` by default for local/direct runs, `1` for direct Cloud Run behind Google Frontend, `2` behind an external Cloud Load Balancer).
- `ENABLE_TOOL_TELEMETRY`: `true` (default) or `false`; controls the privacy-safe `POST /api/telemetry` beacon for non-Live (`app` / `other_agent`) tool invocations.
- `LOG_LEVEL`: `info` (default) or `debug` (adds per-turn audio telemetry).

> **Tip — Reusable Subdomain Origin Trial Token:** Registering `https://<parent-domain>` with *"Match all subdomains"* enabled covers every `https://*.<parent-domain>` demo with one token. Store a copy in your password manager (with the expiry date) or in **GCP Secret Manager** (`--set-secrets WEBMCP_OT_TOKEN=webmcp-ot-token:latest`) so multiple Cloud Run services share a single rotation point. Never commit tokens or personal domains to git.

---

## 3. Observability: Cloud Logging & Cloud Trace

On Cloud Run (`K_SERVICE != ""`), [`newLogger()`](../main.go) outputs Cloud Logging JSON (`severity`, `message`) to `stdout`. [`requestLogger()`](../security.go) attaches:
- `remoteIP` (`TRUSTED_PROXY_HOPS`-th entry from the right of `X-Forwarded-For` when `TRUSTED_PROXY_HOPS > 0`, fallback `RemoteAddr`)
- `path`
- `logging.googleapis.com/trace` (`projects/<CLOUD_TRACE_PROJECT>/traces/<TRACE_ID>`, parsed from `X-Cloud-Trace-Context` so Cloud Logging automatically promotes it to top-level `trace:` and links it to Google Frontend's `httpRequest` logs)

### Structured Security & Lifecycle Events (`jsonPayload.event`)
| Event | Severity | Meaning |
| --- | --- | --- |
| `origin_rejected` | `WARNING` | Cross-site `Origin` / `Sec-Fetch-Site` blocked (`403`) on `/api/*` or `/ws/live` |
| `rate_limited` | `WARNING` | Per-IP token bucket exceeded (`429`) on `bucket` (`ws_live`, `images`, `assets`) |
| `setup_timeout` | `WARNING` | Upgraded WebSocket failed to send `setupMessage` within `10 s` |
| `session_cap_rejected` | `WARNING` | Concurrent WS cap hit (`reason`: `ip_cap` or `instance_cap`, `429`) |
| `missing_api_key` | `WARNING` | Request/WS arrived without a client key in `byok` mode (`401` / WS `1007`) |
| `client_key_disabled` | `WARNING` | Client key sent to a server with BYOK disabled (`403` / WS `1008`) |
| `session_started` / `session_ended` | `INFO` | Live session lifecycle with `activeSessions`, `durationMs`, `turns`, `interruptedTurns`, `toolCalls`, `toolCancellations`, and `toolCounts` (via `livebridge v0.7.0`) |
| `page_tool_invoked` | `INFO` | Privacy-safe beacon (`POST /api/telemetry`) for local UI (`app`) and external WebMCP browser agents (`other_agent`): allowlisted `tool`, `caller`, `ok`, `ms` (zero args or PII) |
| `image_generated` / `image_call_failed` | `INFO` / `WARNING` | Image proxy timing/size and redacted upstream failures |

### Useful Cloud Logging Queries

```bash
# Security / abuse events in the last 24h
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND jsonPayload.event=("origin_rejected" OR "rate_limited" OR "setup_timeout" OR "session_cap_rejected")' \
  --project="<PROJECT_ID>" --limit=50 --format='table(timestamp,severity,jsonPayload.event,jsonPayload.remoteIP,jsonPayload.bucket,jsonPayload.path)'

# Live session turns, tool counts & duration
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND jsonPayload.event=("session_started" OR "session_ended")' \
  --project="<PROJECT_ID>" --limit=50 --format='table(timestamp,jsonPayload.event,jsonPayload.durationMs,jsonPayload.turns,jsonPayload.toolCalls,jsonPayload.toolCounts,jsonPayload.remoteIP)'

# External WebMCP agent & local UI tool usage (POST /api/telemetry beacon)
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND jsonPayload.event="page_tool_invoked"' \
  --project="<PROJECT_ID>" --limit=50 --format='table(timestamp,jsonPayload.caller,jsonPayload.tool,jsonPayload.ok,jsonPayload.ms,jsonPayload.remoteIP)'

# Top .wasm egress hits (automatic Google Frontend httpRequest logs)
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND httpRequest.requestUrl:"ffmpeg-core"' \
  --project="<PROJECT_ID>" --limit=50 --format='table(timestamp,httpRequest.status,httpRequest.responseSize,httpRequest.remoteIp)'
```

### Cloud Monitoring Dashboard & Log-Based Metrics (`scripts/observability.sh`)

To visualize traffic, latency, egress, WebMCP tool calls (`app` vs `other_agent`), voice sessions, image generations, and guardrail rejections in one Cloud Console dashboard, run the idempotent observability bootstrap script (loads `.deploy.env` automatically):

```bash
./scripts/observability.sh --dry-run
./scripts/observability.sh
```

This creates (or updates in place):

- **4 low-cardinality log-based counter metrics** (`webmcp_live_page_tool_invocations`, `webmcp_live_voice_sessions`, `webmcp_live_image_generations`, `webmcp_live_security_events`)
- **A 3-row Cloud Monitoring dashboard** (`WebMCP × Gemini Live (<service>)`) combining built-in Cloud Run charts (request rate by status, p50/p95 latency, instance count, 5m egress bytes), the 4 WebMCP/Gemini charts, and 3 embedded Cloud Logging Logs Panels (`session_ended`, `page_tool_invoked`, `severity>=WARNING`), printing the direct Cloud Console URL on completion.

See [**Cloud Observability Dashboard & Session Guide**](observability.md) for a widget-by-widget walkthrough, how Voice vs. App UI vs. External Agents map to each chart, and how to trace unique tab sessions via the ephemeral per-tab `sid`.

---

## 4. Alerts & Billing Guardrails (`$0` Setup — Do Before Public Launch)

Compute is hard-capped by `--max-instances 3`, so the only theoretically uncapped line item on direct Cloud Run is **distributed multi-IP egress** (a botnet across hundreds of IPs scraping the 8 MiB `.wasm` in parallel). Configure these three `$0` alerts before announcing the URL widely:

### 4.1 Create an Email Notification Channel (Required!)

> **Important:** A Cloud Monitoring alert policy created without `notificationChannels` opens incidents silently in Cloud Console **without sending any email**. Always create and attach a notification channel.

```bash
CHANNEL=$(gcloud beta monitoring channels create \
  --project="<PROJECT_ID>" \
  --display-name="Production Alerts Email" \
  --type=email \
  --channel-labels="email_address=<ALERT_EMAIL>" \
  --format='value(name)')
echo "Notification channel: ${CHANNEL}"
```

### 4.2 Cloud Run Network Egress Alert (> 50 GB/hr ≈ $6 egress)

```bash
gcloud monitoring policies create \
  --project="<PROJECT_ID>" \
  --policy="{
    \"displayName\": \"Cloud Run Network Egress Exceeds 50 GB/hr\",
    \"combiner\": \"OR\",
    \"notificationChannels\": [\"${CHANNEL}\"],
    \"conditions\": [
      {
        \"displayName\": \"Cloud Run Egress > 50 GB/hr\",
        \"conditionThreshold\": {
          \"filter\": \"resource.type = \\\"cloud_run_revision\\\" AND metric.type = \\\"run.googleapis.com/container/network/sent_bytes_count\\\"\",
          \"aggregations\": [
            {
              \"alignmentPeriod\": \"3600s\",
              \"perSeriesAligner\": \"ALIGN_SUM\",
              \"crossSeriesReducer\": \"REDUCE_SUM\"
            }
          ],
          \"comparison\": \"COMPARISON_GT\",
          \"thresholdValue\": 50000000000,
          \"duration\": \"0s\",
          \"trigger\": { \"count\": 1 }
        }
      }
    ],
    \"enabled\": true
  }"
```

*(To scope strictly to `webmcp-live-byok` instead of all Cloud Run services in the project, add `AND resource.labels.service_name = \"webmcp-live-byok\"` to the `filter`.)*

### 4.3 Optional Log-Based Security Spike Alert (`rate_limited` / `setup_timeout`)

```bash
# 1. Create a counter log-based metric
gcloud logging metrics create webmcp_security_events \
  --project="<PROJECT_ID>" \
  --description="Rate-limit, setup-timeout, and session-cap rejections on webmcp-live-byok" \
  --log-filter='resource.type="cloud_run_revision" AND resource.labels.service_name="webmcp-live-byok" AND jsonPayload.event=("rate_limited" OR "setup_timeout" OR "session_cap_rejected")'

# 2. Alert if > 50 rejections occur in a 5-minute window
gcloud monitoring policies create \
  --project="<PROJECT_ID>" \
  --policy="{
    \"displayName\": \"webmcp-live-byok Security Rejections > 50 / 5m\",
    \"combiner\": \"OR\",
    \"notificationChannels\": [\"${CHANNEL}\"],
    \"conditions\": [
      {
        \"displayName\": \"Security rejections > 50 in 5m\",
        \"conditionThreshold\": {
          \"filter\": \"resource.type = \\\"cloud_run_revision\\\" AND metric.type = \\\"logging.googleapis.com/user/webmcp_security_events\\\"\",
          \"aggregations\": [
            {
              \"alignmentPeriod\": \"300s\",
              \"perSeriesAligner\": \"ALIGN_SUM\",
              \"crossSeriesReducer\": \"REDUCE_SUM\"
            }
          ],
          \"comparison\": \"COMPARISON_GT\",
          \"thresholdValue\": 50,
          \"duration\": \"0s\",
          \"trigger\": { \"count\": 1 }
        }
      }
    ],
    \"enabled\": true
  }"
```

### 4.4 GCP Monthly Billing Budget Alert

Cloud Billing Budgets with default `notificationsRule` automatically email Billing Account Administrators and Billing Account Users:

```bash
gcloud billing budgets create \
  --billing-account="<BILLING_ACCOUNT_ID>" \
  --display-name="<PROJECT_ID>-monthly-budget" \
  --budget-amount=50USD \
  --calendar-period=month \
  --filter-projects="projects/<PROJECT_ID>" \
  --threshold-rule=percent=0.20 \
  --threshold-rule=percent=0.50 \
  --threshold-rule=percent=1.00 \
  --project="<PROJECT_ID>"
```

---

## 5. Optional GCP Edge Defense: GCLB + Serverless NEG + Cloud CDN + Cloud Armor

> **Optional — NOT enabled by default.** Unlike direct Cloud Run (`$0/mo` at rest), a Global External Application Load Balancer + Cloud Armor Standard policy carries a fixed baseline of roughly **`$23–25/month`** (~`$18/mo` forwarding rule + ~`$5/mo` Cloud Armor policy + `$1/rule`). Keep this off unless traffic or abuse justifies it.

### Why GCLB + Serverless NEG?
Cloud Run's built-in domain mapping (`CNAME → ghs.googlehosted.com.`) does not expose a programmable WAF or edge cache. In Google Cloud:
- **Global External Application Load Balancer (GCLB)** terminates HTTPS at Google's global edge and is the attachment point for both **Cloud CDN** and **Cloud Armor**.
- **Serverless Network Endpoint Group (Serverless NEG)** is the adapter that connects a GCLB backend service to your regional Cloud Run service (`webmcp-live-byok`).

### When to Turn It On
| Signal | Stay on Direct Cloud Run (`$0` idle) | Upgrade to GCLB + Cloud CDN + Cloud Armor (`~$25/mo`) |
| --- | --- | --- |
| Traffic profile | Personal demo, blog launch, tens–hundreds of visitors/day | Thousands of fresh visitors/day downloading `/assets/ffmpeg-core-*.wasm` |
| Abuse posture | Occasional single-IP probes (stopped by Go `ipRateLimiter`) | Distributed multi-IP botnet triggering your 50 GB/hr egress alert |
| Direct `*.run.app` exposure | Acceptable with Go rate limits + `max-instances=3` | Must block direct `*.run.app` bypass via `--ingress internal-and-cloud-load-balancing` |

### Reference Setup Commands (Google Cloud Native)

```bash
PROJECT="<PROJECT_ID>"
REGION="us-central1"
SERVICE="webmcp-live-byok"
DOMAIN="<CUSTOM_DOMAIN>" # e.g. webmcp-live.example.com

# 1. Serverless NEG pointing at Cloud Run
gcloud compute network-endpoint-groups create "${SERVICE}-neg" \
  --project="$PROJECT" --region="$REGION" \
  --network-endpoint-type=serverless \
  --cloud-run-service="$SERVICE"

# 2. Cloud Armor security policy (edge rate-based ban + OWASP baseline)
gcloud compute security-policies create "${SERVICE}-armor" \
  --project="$PROJECT" \
  --description="Edge rate-limiting for ${SERVICE}"

# Throttle/ban IPs hammering /assets/* (e.g. > 60 req/min -> 10 min ban)
gcloud compute security-policies rules create 1000 \
  --project="$PROJECT" --security-policy="${SERVICE}-armor" \
  --expression="request.path.matches('^/assets/')" \
  --action=rate-based-ban \
  --rate-limit-threshold-count=60 --rate-limit-threshold-interval-sec=60 \
  --ban-duration-sec=600 --conform-action=allow --exceed-action=deny-429 \
  --enforce-on-key=IP

# Throttle IPs hammering /ws/live or /api/images/* (> 30 req/min -> 429)
gcloud compute security-policies rules create 1100 \
  --project="$PROJECT" --security-policy="${SERVICE}-armor" \
  --expression="request.path.matches('^/(ws/live|api/images/)')" \
  --action=throttle \
  --rate-limit-threshold-count=30 --rate-limit-threshold-interval-sec=60 \
  --conform-action=allow --exceed-action=deny-429 \
  --enforce-on-key=IP

# 3. Backend service with Cloud CDN (honors Cache-Control: immutable + Vary: Accept-Encoding)
#    and Cloud Armor attached. Note: timeout 720s matches Cloud Run WS timeout.
gcloud compute backend-services create "${SERVICE}-backend" \
  --project="$PROJECT" --global \
  --load-balancing-scheme=EXTERNAL_MANAGED \
  --enable-cdn \
  --cache-mode=USE_ORIGIN_HEADERS \
  --security-policy="${SERVICE}-armor"

gcloud compute backend-services add-backend "${SERVICE}-backend" \
  --project="$PROJECT" --global \
  --network-endpoint-group="${SERVICE}-neg" \
  --network-endpoint-group-region="$REGION"

# 4. Global static IP, Google-managed SSL cert, URL map, HTTPS proxy, forwarding rule
gcloud compute addresses create "${SERVICE}-ip" --project="$PROJECT" --global --ip-version=IPV4
gcloud compute ssl-certificates create "${SERVICE}-cert" --project="$PROJECT" --global --domains="$DOMAIN"
gcloud compute url-maps create "${SERVICE}-urlmap" --project="$PROJECT" --global --default-service="${SERVICE}-backend"
gcloud compute target-https-proxies create "${SERVICE}-proxy" \
  --project="$PROJECT" --global --url-map="${SERVICE}-urlmap" --ssl-certificates="${SERVICE}-cert"
gcloud compute forwarding-rules create "${SERVICE}-https" \
  --project="$PROJECT" --global --load-balancing-scheme=EXTERNAL_MANAGED \
  --address="${SERVICE}-ip" --target-https-proxy="${SERVICE}-proxy" --ports=443

# 5. Point DNS A record for $DOMAIN to the static IP from:
gcloud compute addresses describe "${SERVICE}-ip" --project="$PROJECT" --global --format='value(address)'

# 6. Once the managed cert is ACTIVE and DNS cutover is verified, remove the old
#    Cloud Run domain mapping and lock Cloud Run ingress so bots cannot bypass Cloud Armor:
gcloud run services update "$SERVICE" \
  --project="$PROJECT" --region="$REGION" \
  --ingress=internal-and-cloud-load-balancing
```

> **Note on `Host` header & WebSockets with GCLB:** GCLB preserves `Host: <CUSTOM_DOMAIN>` and supports WebSockets natively (`wss://`), so `ALLOWED_ORIGINS` is still not required. Because Cloud CDN is set to `--cache-mode=USE_ORIGIN_HEADERS`, `/assets/*` (`public, max-age=31536000, immutable` + `Vary: Accept-Encoding`) is cached at Google's edge while `/`, `/about`, `/api/*` (`no-cache` / `no-store`), and `/ws/live` always pass through to Cloud Run.

---

## 6. Quick Incident Response Runbook

If an egress or security-rejection alert fires:

1. **Inspect who and what in Cloud Logging** using the three queries in [§3](#useful-cloud-logging-queries).
2. **Tighten compute ceiling immediately (10 s):**
   ```bash
   gcloud run services update webmcp-live-byok \
     --project="<PROJECT_ID>" --region="us-central1" \
     --max-instances=1 --concurrency=20
   ```
3. **Emergency kill switch (takes service offline without deleting it or losing env vars/domain):**
   ```bash
   gcloud run services update webmcp-live-byok \
     --project="<PROJECT_ID>" --region="us-central1" \
     --ingress=internal
   ```
   *(Restore later with `--ingress=all` or `--ingress=internal-and-cloud-load-balancing` if fronted by GCLB + Cloud Armor.)*
