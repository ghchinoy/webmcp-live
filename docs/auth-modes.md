# Authentication Modes: Vertex AI, Server API Key, and BYOK

`webmcp-live` runs from a single Go + Lit codebase across three startup authentication modes controlled by **`WEBMCP_AUTH_MODE`**:

| Mode | `WEBMCP_AUTH_MODE` | Credentials | Live default | Image backend | Browser key UI |
| --- | --- | --- | --- | --- | --- |
| **Enterprise Cloud (Vertex AI)** | `vertex` | Server ADC (`GOOGLE_CLOUD_PROJECT`) | `gemini-3.8-live` (`us-central1`) | Vertex AI (`global`) | Hidden |
| **Server Developer API** | `gemini-api` | Server `GEMINI_API_KEY` | `gemini-live-1` (or `gemini-4-live` / `gemini-3.8-live`) on `v1beta` | Developer API `v1beta` (or Vertex `global` if `GOOGLE_CLOUD_PROJECT` is also set) | Hidden |
| **End-User BYOK (Strict)** | `byok` | **Browser-only** `GEMINI_API_KEY` stored in IndexedDB | `gemini-live-1` (`v1beta`) | Developer API `v1beta` | Shown (auto-opens when empty) |

---

## Credential Boundaries

```mermaid
flowchart LR
  subgraph Vertex["Mode A · vertex (Cloud Run + IAP)"]
    direction LR
    VB["Browser tab<br/>(no API key UI)"] -- "WS /ws/live + POST /api/images/*" --> VS["Go server<br/>(IAP + ADC)"]
    VS -- "Application Default Credentials" --> VAPI["Vertex AI v1beta1<br/>gemini-3.8-live · Nano Banana 2.1 / 3"]
  end

  subgraph BYOK["Mode B · byok (End-User IndexedDB Key Only)"]
    direction LR
    BB["Browser tab<br/>IndexedDB: webmcp-live-keys"] -- "WS setupMessage.apiKey (wss://)<br/>REST X-Gemini-Api-Key header" --> BS["Go server<br/>(zero server credentials;<br/>ephemeral per-session pool)"]
    BS -- "User's GEMINI_API_KEY" --> DAPI["Gemini Developer API v1beta<br/>gemini-live-1 · Nano Banana 2.1 / 3"]
  end
```

> Graphviz source for the Luminous-themed light/dark WebP render lives in [`webmcp-auth-modes.dot`](webmcp-auth-modes.dot) (`make diagrams` when `graphviz-style` is available).

---

## Strict End-User Key Only (`byok`)

To guarantee that **only** a visitor-provided Gemini Developer API key is accepted — with **zero** fallback to ambient server environment variables (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `GOOGLE_CLOUD_PROJECT`, including the `GOOGLE_CLOUD_PROJECT` passed automatically by `make dev`) — set a single env var:

```bash
WEBMCP_AUTH_MODE=byok make dev
```

Or for Cloud Run:

```bash
./scripts/setup.sh --service webmcp-lab-byok --auth-mode byok --dry-run
./scripts/deploy.sh --service webmcp-lab-byok --auth-mode byok --dry-run
```

See **[docs/deployment.md](deployment.md)** for full Cloud Run setup, zero-IAM service accounts, `--public`, custom CNAMEs, Origin Trial tokens, and `ALLOWED_ORIGINS`.

In `byok` mode:
- `buildServerPools()` always leaves server Live and Image client pools `nil` regardless of host environment variables.
- `GET /api/config` returns `{"authMode":"byok","requiresClientKey":true,"allowClientKey":true,...}` with `Cache-Control: no-store`.
- If `GEMINI_LIVE_MODEL` is not explicitly set, Live defaults to **`gemini-live-1`** (`v1beta`, `ThinkingLevel: MINIMAL`). Both `gemini-nano-banana-2.1` (`fast`) and `gemini-nano-banana-3` (`high`) run natively on Developer API `v1beta`.

---

## Defaults, Auto-Inference Precedence, and Fallbacks

### Defaults

| Env var | Default | Notes |
| --- | --- | --- |
| `WEBMCP_AUTH_MODE` | `""` *(auto)* | `vertex`, `gemini-api`, or `byok` |
| `ALLOW_CLIENT_API_KEY` | `false` | Optional hybrid switch (`true`/`1`) allowing a browser key alongside a server-configured backend; implicitly `true` in `byok` |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` (`gemini-live-1` in `byok` / `gemini-api`) | Explicit `GEMINI_LIVE_MODEL` always wins |
| `GEMINI_LIVE_THINKING_LEVEL` | `MINIMAL` *(on `gemini-live-1` / `gemini-4-live`)* | `MINIMAL`, `LOW`, `MEDIUM`, `HIGH` (omitted on `gemini-3.8-live`) |
| `GEMINI_LIVE_VOICE` | `Callirrhoe` | Prebuilt voice (`v1beta` also accepts extended voices from `GET /v1beta/voices?type=prebuilt`) |
| `GEMINI_IMAGE_MODEL` | `gemini-nano-banana-2.1` | `quality: "fast"` |
| `GEMINI_IMAGE_MODEL_HIGH` | `gemini-nano-banana-3` | `quality: "high"` |
| `GOOGLE_CLOUD_LOCATION` | `us-central1` | Vertex Live region (ignored on Developer API `v1beta`) |
| `GEMINI_IMAGE_LOCATION` | `global` | Vertex image region (ignored on Developer API `v1beta`) |

### Auto-Inference Precedence (when `WEBMCP_AUTH_MODE` is unset)

1. If `GEMINI_LIVE_BACKEND` is explicitly set (`vertex` or `gemini-api`), validate its required credential (`GOOGLE_CLOUD_PROJECT` or `GEMINI_API_KEY`) and use it.
2. Else if `GOOGLE_GENAI_USE_VERTEXAI=false`, OR `GEMINI_LIVE_MODEL` starts with `gemini-live-` (non-duplex) / `gemini-4-live`, OR (`GOOGLE_CLOUD_PROJECT == ""` and `GEMINI_API_KEY != ""`) → **`gemini-api`** (defaults Live to `gemini-live-1`, requires `GEMINI_API_KEY`; if `GOOGLE_CLOUD_PROJECT` is *also* set, image calls still route to Vertex `global`).
3. Else if `GOOGLE_CLOUD_PROJECT != ""` → **`vertex`** (both Live and Image use Vertex ADC).
4. Else if `ALLOW_CLIENT_API_KEY=true` → falls back to **`byok`** (`gemini-live-1`, browser key required).
5. Else → server exits on startup with `invalid backend credentials`.

---

## Policy Constraints & Error Codes

| Scenario | `POST /api/images/{generate,edit}` | `GET /ws/live` |
| --- | --- | --- |
| Client supplies key when `allowClientKey == false` (`vertex` or `gemini-api` without `ALLOW_CLIENT_API_KEY`) | **`403 Forbidden`** | Closes **`1008`** (`ClosePolicyViolation`) |
| Client omits key when no server pool exists (`byok`) | **`401 Unauthorized`** | Closes **`1007`** (`CloseInvalidFramePayloadData`) |
| Upstream API returns an error echoing the key | Key replaced with `[REDACTED]` in logs and `502` body | Key replaced with `[REDACTED]` in logs; closes **`1011`** |
| Foreign `Origin` / cross-site `Sec-Fetch-Site` | **`403 Forbidden`** | **`403 Forbidden`** on HTTP upgrade |

---

## Browser Storage & Security Model (BYOK)

- **Isolated IndexedDB database:** Keys are stored in a dedicated IndexedDB database (`webmcp-live-keys`, object store `secrets`), separate from the `webmcp-live` image asset board and never written to `localStorage` or cookies.
- **Transport without URL leakage:**
  - REST image calls send the key in the `X-Gemini-Api-Key` header via [`withApiKeyHeader()`](../frontend/src/key-store.ts), restricted strictly to same-origin `/api/images/*` paths.
  - Live sessions send `apiKey` inside the first JSON `setupMessage` over `wss://`.
  - Keys never appear in URL query strings, browser history, proxy access logs, or `slog` output (only the boolean `clientKeyProvided` is logged).
- **Per-session / per-request isolation:** Every BYOK WebSocket session and image request constructs an ephemeral `livebridge.NewGeminiAPIClientPool(clientKey, "")` (`BackendGeminiAPI`, `v1beta`) — no cross-visitor cache or shared credential state.
- **Page-level defences:** Strict CSP (`default-src 'self'`, `connect-src 'self'`, no third-party scripts), `Permissions-Policy: tools=(self)`, and `Cache-Control: no-store` on `/api/config` and `/api/images/*`.
