# Deploying `webmcp-live` to Cloud Run

This guide covers provisioning, deploying, mapping a custom domain (CNAME), configuring WebMCP Origin Trial tokens, and verifying origin security for `webmcp-live` on Google Cloud Run. For production hardening, monitoring/billing alerts, and the optional GCP Cloud CDN + Cloud Armor edge topology, see **[docs/production-deployment.md](production-deployment.md)**.

Deployment is split into two scripts under [`scripts/`](../scripts/):

| Script | Cadence | Privilege level | Responsibility |
| --- | --- | --- | --- |
| [`scripts/setup.sh`](../scripts/setup.sh) | Once per project / service | Project / IAM Admin | Enables required GCP APIs, creates a dedicated least-privilege runtime service account, and grants `roles/aiplatform.user` **only** for `vertex` mode (zero project roles for `byok`). |
| [`scripts/deploy.sh`](../scripts/deploy.sh) | Every release | Cloud Run Developer + SA User | Builds from [`Dockerfile`](../Dockerfile) via Cloud Build, deploys a Cloud Run revision, manages IAP grants, domain mappings, Origin Trial tokens, and `ALLOWED_ORIGINS`. |

Keeping one-time IAM/API setup out of `deploy.sh` prevents routine releases from requiring project IAM Admin privileges or accidentally mutating project-wide bindings. Both scripts are idempotent and support `--dry-run`.

---

## 1. Deployment Topologies

| Topology | Auth mode | Access | Default Live model | Runtime SA IAM | Typical use |
| --- | --- | --- | --- | --- | --- |
| **Internal Vertex (default)** | `vertex` | IAP (`--iap --no-allow-unauthenticated`) | `gemini-3.8-live` (`us-central1`) | `roles/aiplatform.user` | Internal team demo billed to the GCP project |
| **Internal BYOK** | `byok` | IAP (`--iap --no-allow-unauthenticated`) | `gemini-live-1` (`v1beta`) | **Zero project roles** | Internal team testing `gemini-live-1` / Developer API with personal keys |
| **Public BYOK** | `byok` | Public (`--public` → `--allow-unauthenticated`) | `gemini-live-1` (`v1beta`) | **Zero project roles** | External demo where every visitor supplies their own Gemini API key |

> **Safety guardrail:** [`scripts/deploy.sh`](../scripts/deploy.sh) rejects `--public` unless `--auth-mode byok` is set, so a server-credentialed (`vertex` or `gemini-api`) service can never be exposed unauthenticated.

In `byok` mode, [`main.go`](../main.go) constructs **zero server-side AI clients** (ignoring any ambient `GOOGLE_CLOUD_PROJECT`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`). Every visitor's key is stored only in their browser's isolated IndexedDB (`webmcp-live-keys`) and proxied per request/session to `generativelanguage.googleapis.com` (`v1beta`). See [docs/auth-modes.md](auth-modes.md) for the full auth contract.

---

## 2. One-Time Project & Service Account Setup

Run [`scripts/setup.sh`](../scripts/setup.sh) once per service to enable the required APIs and create a dedicated runtime service account (`<service>-run@<project>.iam.gserviceaccount.com` by default, or override with `--sa-name`).

### Public BYOK service (zero-IAM service account)

```bash
# Optional: copy .deploy.env.example -> .deploy.env (gitignored) so you don't repeat flags
cp .deploy.env.example .deploy.env

# Preview APIs and service account creation
./scripts/setup.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-live-byok \
  --auth-mode byok \
  --public \
  --dry-run

# Apply
./scripts/setup.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-live-byok \
  --auth-mode byok \
  --public
```

What this creates:
- Enables `run.googleapis.com`, `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com` (skips `aiplatform.googleapis.com` and `iap.googleapis.com`).
- Creates `webmcp-live-byok-run@<YOUR_PROJECT_ID>.iam.gserviceaccount.com` with **zero project-level IAM roles**. Even if someone attempted to misconfigure the container to use Vertex AI, the runtime identity has no permissions to call it.

### Internal Vertex + IAP service

```bash
./scripts/setup.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-lab \
  --auth-mode vertex \
  --dry-run
```

This additionally enables `aiplatform.googleapis.com` and `iap.googleapis.com`, and grants `roles/aiplatform.user` to `webmcp-lab-run@<YOUR_PROJECT_ID>.iam.gserviceaccount.com`.

---

## 3. Deploying to Cloud Run

Always run `--dry-run` first to inspect the exact `gcloud` commands and environment variables.

### Option A — Public BYOK

```bash
./scripts/deploy.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-live-byok \
  --auth-mode byok \
  --public \
  --service-account webmcp-live-byok-run@<YOUR_PROJECT_ID>.iam.gserviceaccount.com \
  --dry-run
```

Remove `--dry-run` to deploy. Key defaults applied automatically for `--auth-mode byok --public`:
- `WEBMCP_AUTH_MODE=byok`, `CLOUD_TRACE_PROJECT=<project>` (for Cloud Logging trace correlation only; `GOOGLE_CLOUD_PROJECT` is never set)
- `GEMINI_LIVE_MODEL=gemini-live-1` (override with `--live-model`)
- `GEMINI_IMAGE_MODEL=gemini-nano-banana-2.1`, `GEMINI_IMAGE_MODEL_HIGH=gemini-nano-banana-3`
- `--allow-unauthenticated`, `--cpu 1 --memory 512Mi --no-cpu-throttling --timeout 720 --concurrency 40 --max-instances 3` (right-sized for a pure Go proxy with 10-minute Live sessions; override with `--cpu`, `--memory`, `--timeout`, `--concurrency`, `--max-instances`)

### Option B — Internal BYOK behind IAP

```bash
./scripts/deploy.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-lab-byok \
  --auth-mode byok \
  --service-account webmcp-lab-byok-run@<YOUR_PROJECT_ID>.iam.gserviceaccount.com \
  --iap-group <YOUR_GOOGLE_GROUP> \
  --dry-run
```

### Option C — Internal Vertex behind IAP (default)

```bash
./scripts/deploy.sh --dry-run
# or via Makefile:
make deploy-dry-run
make deploy
```

> **Preserved variables on redeploy:** `deploy.sh` uses `--update-env-vars`, so `WEBMCP_OT_TOKEN` and `ALLOWED_ORIGINS` set on an earlier deploy survive subsequent code-only redeploys without re-passing them. Use `--clear-ot-token` or `--clear-allowed-origins` to explicitly remove them.

---

## 4. Custom Domain (CNAME), WebMCP Origin Trial & `ALLOWED_ORIGINS`

### 4.1 Pointing a CNAME to Cloud Run

1. Verify ownership of your domain for the deploying Google account (`gcloud domains verify <your-domain>` if not already verified).
2. Point a DNS `CNAME` record for `<your-cname>` (e.g., `studio.example.com`) at `ghs.googlehosted.com.`.
3. Pass `--domain studio.example.com` to `deploy.sh` to create (or check status of) the Cloud Run domain mapping:

```bash
./scripts/deploy.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-live-byok \
  --auth-mode byok \
  --public \
  --domain studio.example.com
```

Managed TLS certificate provisioning typically takes ~15–30 minutes after DNS propagates.

### 4.2 WebMCP Origin Trial Tokens (`WEBMCP_OT_TOKEN`)

Chrome's WebMCP Origin Trial (feature name `WebMCP`) binds each token cryptographically to **one exact origin** (`scheme://host[:port]`). A token registered for `https://webmcp-live-byok-….run.app` will **not** activate on `https://studio.example.com`.

1. Go to <https://developer.chrome.com/origintrials/> → **WebMCP** → **Register**.
2. Register one token per origin you want to serve WebMCP without `#enable-webmcp-testing`:
   - `https://<service>-….run.app` (printed by `deploy.sh`)
   - `https://studio.example.com` (leave *third-party matching* off; tick *match all subdomains* only if registering a parent domain like `https://example.com`)
3. Redeploy with one `--ot-token` flag per origin:

```bash
./scripts/deploy.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-live-byok \
  --auth-mode byok \
  --public \
  --domain studio.example.com \
  --ot-token <run-app-token> \
  --ot-token <cname-token>
```

[`withOriginTrial()`](../main.go) emits one `Origin-Trial` HTTP response header per token; Chrome automatically selects the token matching the page's origin. Tokens are redacted in `--dry-run` output and preserved across redeploys.

### 4.3 `ALLOWED_ORIGINS` — Direct Mapping vs. Reverse Proxy / CDN

[`OriginPolicy.Allows()`](../security.go) permits browser requests to `/api/*` and WebSocket upgrades on `/ws/live` when the request's `Origin` host matches the incoming HTTP `Host` header, **or** when `scheme://host[:port]` appears in `ALLOWED_ORIGINS`.

| CNAME architecture | `Host` header Cloud Run sees | Need `ALLOWED_ORIGINS`? |
| --- | --- | --- |
| **Cloud Run Domain Mapping** (`--domain studio.example.com`, CNAME → `ghs.googlehosted.com.`) or GCP External HTTPS LB preserving `Host` | `Host: studio.example.com` | **No** — `Origin` (`https://studio.example.com`) matches `Host`, so same-origin passes automatically. |
| **Reverse proxy / CDN** (Cloudflare orange-cloud, Fastly, Firebase Hosting rewrite, custom LB) that rewrites `Host` to `<service>-….run.app` | `Host: webmcp-live-byok-….run.app` | **Yes** — pass `--allowed-origins https://studio.example.com` (exact `scheme://host[:port]`, no trailing slash; comma-separated for multiple). Otherwise `/api/*` and `/ws/live` return `403 Forbidden`. |

```bash
# Only needed if a proxy/CDN rewrites Host:
./scripts/deploy.sh \
  --project <YOUR_PROJECT_ID> \
  --service webmcp-live-byok \
  --auth-mode byok \
  --public \
  --allowed-origins https://studio.example.com
```

---

## 5. Post-Deploy Verification Checklist

Run these checks against your `https://<host>` (`*.run.app` or CNAME) once deployment and TLS provisioning finish:

### 5.1 Verify BYOK runtime config

```bash
curl -sS https://studio.example.com/api/config | jq .
```

Expect for a BYOK service:
- `"authMode": "byok"`
- `"liveBackend": "gemini-api"`
- `"liveModel": "gemini-live-1"`
- `"requiresClientKey": true`, `"allowClientKey": true`

### 5.2 Verify `Origin-Trial` header and embedded token origin

```bash
# Confirm the Origin-Trial header(s) are emitted on the document response
curl -sI https://studio.example.com/ | grep -i '^origin-trial:'

# Inspect a token's embedded origin and expiry JSON locally (bytes 70+ of base64 payload)
echo '<cname-token>' | base64 -d | tail -c +70
```

Then verify in **Chrome** with `chrome://flags/#enable-webmcp-testing` **disabled**:
1. Open `https://studio.example.com`.
2. Open **DevTools → Application → Frames → top → Origin Trials**.
3. Confirm **WebMCP** shows status **`Enabled`** (Chrome explicitly reports `WrongOrigin` or `Expired` if the token does not match the CNAME).
4. In the DevTools Console, confirm `'modelContext' in document` (or `document.modelContext`, or `window.toolManager` on newer spec builds) is truthy.

### 5.3 Verify origin enforcement (`ALLOWED_ORIGINS` / same-origin gate)

```bash
# Legitimate origin — must return 200
curl -sS -o /dev/null -w "%{http_code}\n" \
  -H "Origin: https://studio.example.com" \
  https://studio.example.com/api/config

# Foreign origin — must return 403
curl -sS -o /dev/null -w "%{http_code}\n" \
  -H "Origin: https://evil.example" \
  https://studio.example.com/api/config
```

If the legitimate origin returns `403`, an upstream proxy or CDN is rewriting the `Host` header — redeploy with `--allowed-origins https://studio.example.com`.

### 5.4 Verify build-time Brotli/Gzip pre-compression on `/assets/*.wasm`

```bash
curl -sI -H "Accept-Encoding: br" https://studio.example.com/assets/ffmpeg-core-*.wasm \
  | grep -iE '^(content-encoding|content-type|content-length|vary|cache-control):'
```

Expect `content-encoding: br`, `content-type: application/wasm` (required by `WebAssembly.instantiateStreaming`), `vary: Accept-Encoding`, `cache-control: public, max-age=31536000, immutable`, and `content-length` ~8 MB (down from 32.2 MB uncompressed).

---

## 6. Cost, Security Guardrails & Cloud Logging Observability

- **Right-sized compute & connection caps:** Public BYOK defaults to `1 vCPU / 512 MiB`, `--timeout 720` (12 min), `--concurrency 40`, and `--max-instances 3` (scaling to 0 when idle). In-process Go guardrails enforce a **10-second WebSocket setup read deadline** (preventing idle pre-setup socket pinning), bounded **per-IP token-bucket rate limits** (`/ws/live`, `/api/images/*`, `/assets/*`), and **concurrent WS caps** (20/instance, 2/IP → `429`).
- **Build-time pre-compression (3–4× lower egress, zero server CPU):** `Dockerfile` Stage 1 pre-compresses hashed `/assets/*` into `.br` and `.gz` siblings (`frontend/scripts/precompress.mjs`), and `staticHandler()` negotiates `br` → `gzip` → raw with `Vary: Accept-Encoding`.
- **Zero-IAM runtime SA:** Always run [`scripts/setup.sh`](../scripts/setup.sh) and pass `--service-account` for `byok` deployments rather than using the default Compute Engine service account.
- **Page-level WebMCP defenses:** Every response sets `Permissions-Policy: tools=(self)`, strict CSP (`default-src 'self'`, `connect-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, and `Cross-Origin-Resource-Policy: same-origin`.
- **Structured security logs & Cloud Trace correlation:** On Cloud Run, `requestLogger()` extracts `X-Cloud-Trace-Context` into `logging.googleapis.com/trace` and logs `remoteIP` plus structured `event` fields (never logging API keys or prompts):

  ```text
  # Cloud Logging query — security / abuse events on webmcp-live-byok
  resource.type="cloud_run_revision"
  resource.labels.service_name="webmcp-live-byok"
  jsonPayload.event=("origin_rejected" OR "rate_limited" OR "setup_timeout" OR "session_cap_rejected" OR "missing_api_key")
  ```

  ```text
  # Cloud Logging query — Live session duration & concurrency telemetry
  resource.type="cloud_run_revision"
  resource.labels.service_name="webmcp-live-byok"
  jsonPayload.event=("session_started" OR "session_ended")
  ```

- **Recommended Cloud Monitoring alerts:**
  1. **Billing Budget alert** on the project (e.g. `$10` / `$25` / `$50` thresholds).
  2. **Egress spike alert** on Cloud Run metric `run.googleapis.com/container/network/sent_bytes_count` (catches `.wasm` scraping loops early).
  3. **Log-based metric alert** on `jsonPayload.event="rate_limited"` or `"setup_timeout"` exceeding e.g. 50/5m.
