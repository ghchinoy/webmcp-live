// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Command webmcp-live is an experimental voice image studio. The page
// registers its capabilities as WebMCP tools; this server bridges them to a
// Gemini Live session and generates and edits images with Gemini Image.
package main

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"

	"github.com/ghchinoy/livebridge"
)

const (
	authModeVertex    = "vertex"
	authModeGeminiAPI = "gemini-api"
	authModeBYOK      = "byok"
)

type config struct {
	authMode          string
	allowClientAPIKey bool
	projectID         string
	apiKey            string
	liveBackend       string
	useVertexEnv      string
	liveLocation      string
	liveModel         string
	liveModelExplicit bool
	liveVoice         string
	thinkingLevel     string
	imageLocation     string
	imageModel        string
	imageModelHigh    string
	port              string
	otTokens          []string
	distDir           string
	disableTelemetry  bool
	trustedProxyHops  int
}

func loadConfig() (config, error) {
	trustedHops, err := parseTrustedProxyHops(os.Getenv("TRUSTED_PROXY_HOPS"))
	if err != nil {
		return config{}, err
	}
	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("GOOGLE_API_KEY"))
	}
	rawLiveModel := strings.TrimSpace(os.Getenv("GEMINI_LIVE_MODEL"))
	liveModel := rawLiveModel
	if liveModel == "" {
		liveModel = livebridge.DefaultVertexAIModel
	}
	return config{
		authMode:          strings.ToLower(strings.TrimSpace(os.Getenv("WEBMCP_AUTH_MODE"))),
		allowClientAPIKey: parseBoolEnv(os.Getenv("ALLOW_CLIENT_API_KEY")),
		projectID:         strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")),
		apiKey:            apiKey,
		liveBackend:       strings.TrimSpace(os.Getenv("GEMINI_LIVE_BACKEND")),
		useVertexEnv:      strings.TrimSpace(os.Getenv("GOOGLE_GENAI_USE_VERTEXAI")),
		liveLocation:      envOr("GOOGLE_CLOUD_LOCATION", "us-central1"),
		liveModel:         liveModel,
		liveModelExplicit: rawLiveModel != "",
		liveVoice:         envOr("GEMINI_LIVE_VOICE", defaultVoice),
		thinkingLevel:     strings.TrimSpace(os.Getenv("GEMINI_LIVE_THINKING_LEVEL")),
		imageLocation:     envOr("GEMINI_IMAGE_LOCATION", "global"),
		// quality "fast": Nano Banana 2.1 (Vertex global & Developer API v1beta).
		imageModel: envOr("GEMINI_IMAGE_MODEL", "gemini-nano-banana-2.1"),
		// quality "high": Nano Banana 3 (Vertex global & Developer API v1beta).
		imageModelHigh: envOr("GEMINI_IMAGE_MODEL_HIGH", "gemini-nano-banana-3"),
		port:           envOr("PORT", "8090"),
		// WebMCP Origin Trial token for the deployed origin (Chrome); sent as
		// an Origin-Trial header so no token is committed.
		// One token per origin (run.app URL, custom domain): Chrome uses the
		// one matching the page's origin. Comma- or space-separated.
		otTokens:         splitTokens(os.Getenv("WEBMCP_OT_TOKEN")),
		distDir:          envOr("DIST_DIR", "frontend/dist"),
		disableTelemetry: !parseBoolEnvDefault(os.Getenv("ENABLE_TOOL_TELEMETRY"), true),
		trustedProxyHops: trustedHops,
	}, nil
}

func parseTrustedProxyHops(v string) (int, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("invalid TRUSTED_PROXY_HOPS %q: must be a non-negative integer", v)
	}
	return n, nil
}

func parseBoolEnv(v string) bool {
	return parseBoolEnvDefault(v, false)
}

func parseBoolEnvDefault(v string, fallback bool) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

type resolvedAuth struct {
	authMode       string
	liveBackend    string
	allowClientKey bool
	liveModel      string
}

func resolveAuthMode(cfg config) (resolvedAuth, error) {
	liveModel := cfg.liveModel
	if liveModel == "" {
		liveModel = livebridge.DefaultVertexAIModel
	}
	mode := strings.ToLower(strings.TrimSpace(cfg.authMode))
	switch mode {
	case authModeBYOK:
		if !cfg.liveModelExplicit {
			liveModel = livebridge.DefaultGeminiAPIModel
		}
		return resolvedAuth{
			authMode:       authModeBYOK,
			liveBackend:    backendGeminiAPI,
			allowClientKey: true,
			liveModel:      liveModel,
		}, nil
	case authModeGeminiAPI:
		if cfg.apiKey == "" && !cfg.allowClientAPIKey {
			return resolvedAuth{}, os.ErrInvalid
		}
		if !cfg.liveModelExplicit {
			liveModel = livebridge.DefaultGeminiAPIModel
		}
		return resolvedAuth{
			authMode:       authModeGeminiAPI,
			liveBackend:    backendGeminiAPI,
			allowClientKey: cfg.allowClientAPIKey,
			liveModel:      liveModel,
		}, nil
	case authModeVertex:
		if cfg.projectID == "" {
			return resolvedAuth{}, os.ErrInvalid
		}
		return resolvedAuth{
			authMode:       authModeVertex,
			liveBackend:    backendVertex,
			allowClientKey: cfg.allowClientAPIKey,
			liveModel:      liveModel,
		}, nil
	case "":
		backend, err := resolveLiveBackend(cfg)
		if err != nil {
			if cfg.allowClientAPIKey {
				if !cfg.liveModelExplicit {
					liveModel = livebridge.DefaultGeminiAPIModel
				}
				return resolvedAuth{
					authMode:       authModeBYOK,
					liveBackend:    backendGeminiAPI,
					allowClientKey: true,
					liveModel:      liveModel,
				}, nil
			}
			return resolvedAuth{}, err
		}
		inferredMode := authModeVertex
		if backend == backendGeminiAPI {
			inferredMode = authModeGeminiAPI
			if !cfg.liveModelExplicit {
				liveModel = livebridge.DefaultGeminiAPIModel
			}
		}
		return resolvedAuth{
			authMode:       inferredMode,
			liveBackend:    backend,
			allowClientKey: cfg.allowClientAPIKey,
			liveModel:      liveModel,
		}, nil
	default:
		return resolvedAuth{}, os.ErrInvalid
	}
}

func resolveLiveBackend(cfg config) (string, error) {
	backend := strings.ToLower(strings.TrimSpace(cfg.liveBackend))
	if backend == "" {
		if strings.EqualFold(cfg.useVertexEnv, "false") ||
			isGeminiAPIOnlyLiveModel(cfg.liveModel) ||
			(cfg.projectID == "" && cfg.apiKey != "") {
			backend = backendGeminiAPI
		} else {
			backend = backendVertex
		}
	}
	switch backend {
	case backendGeminiAPI:
		if cfg.apiKey == "" {
			return "", os.ErrInvalid
		}
		return backendGeminiAPI, nil
	case backendVertex:
		if cfg.projectID == "" {
			return "", os.ErrInvalid
		}
		return backendVertex, nil
	default:
		return "", os.ErrInvalid
	}
}

func buildServerPools(cfg config, auth resolvedAuth) (liveClients, imageClients *livebridge.ClientPool, imageBackend string) {
	if auth.authMode == authModeBYOK {
		// Strict end-user BYOK: ignore any ambient server credentials
		// (GEMINI_API_KEY, GOOGLE_API_KEY, or GOOGLE_CLOUD_PROJECT).
		return nil, nil, backendGeminiAPI
	}
	switch {
	case auth.liveBackend == backendGeminiAPI && cfg.apiKey != "":
		liveClients = livebridge.NewGeminiAPIClientPool(cfg.apiKey, "")
	case auth.liveBackend == backendVertex && cfg.projectID != "":
		liveClients = livebridge.NewClientPool(cfg.projectID, "")
	}

	// Keep image generation on Vertex AI global when GOOGLE_CLOUD_PROJECT is
	// configured alongside a server-side Gemini API Live session.
	imageClients = liveClients
	imageBackend = auth.liveBackend
	if cfg.projectID != "" && auth.liveBackend != backendVertex {
		imageClients = livebridge.NewClientPool(cfg.projectID, "")
		imageBackend = backendVertex
	}
	return liveClients, imageClients, imageBackend
}

func main() {
	slog.SetDefault(newLogger())
	cfg, err := loadConfig()
	if err != nil {
		slog.Error("invalid configuration", "err", err)
		os.Exit(1)
	}
	setTrustedProxyHops(cfg.trustedProxyHops)
	auth, err := resolveAuthMode(cfg)
	if err != nil {
		slog.Error("invalid backend credentials", "authMode", cfg.authMode, "liveModel", cfg.liveModel, "liveBackend", cfg.liveBackend, "hint", "set GOOGLE_CLOUD_PROJECT for Vertex AI (vertex), GEMINI_API_KEY for Developer API (gemini-api), or WEBMCP_AUTH_MODE=byok for browser-stored API keys")
		os.Exit(1)
	}
	cfg.authMode = auth.authMode
	cfg.allowClientAPIKey = auth.allowClientKey
	cfg.liveModel = auth.liveModel
	liveBackend := auth.liveBackend

	liveClients, imageClients, imageBackend := buildServerPools(cfg, auth)

	var liveConn liveConnector
	if liveClients != nil {
		liveConn = liveClients
	}
	images := &imageService{
		clients:        imageClients,
		authMode:       auth.authMode,
		allowClientKey: auth.allowClientKey,
		serverAPIKey:   cfg.apiKey,
		location:       cfg.imageLocation,
		model:          cfg.imageModel,
		highModel:      cfg.imageModelHigh,
	}
	live := &liveBridge{
		connector:      liveConn,
		sessions:       newSessionLimiter(defaultMaxTotalSessions, defaultMaxSessionsPerIP),
		authMode:       auth.authMode,
		allowClientKey: auth.allowClientKey,
		serverAPIKey:   cfg.apiKey,
		backend:        liveBackend,
		model:          cfg.liveModel,
		location:       cfg.liveLocation,
		defaultVoice:   cfg.liveVoice,
		thinkingLevel:  cfg.thinkingLevel,
	}

	slog.Info("webmcp-live configured",
		"version", appVersion(),
		"commit", appCommit(),
		"authMode", auth.authMode,
		"allowClientKey", auth.allowClientKey,
		"liveBackend", liveBackend,
		"liveModel", cfg.liveModel,
		"liveVoice", cfg.liveVoice,
		"thinkingLevel", effectiveThinkingLevel(cfg.liveModel, cfg.thinkingLevel),
		"imageBackend", imageBackend,
		"imageModel", cfg.imageModel,
		"imageModelHigh", cfg.imageModelHigh,
		"originTrialTokens", len(cfg.otTokens),
		"trustedProxyHops", cfg.trustedProxyHops,
	)
	srv := livebridge.NewHTTPServer(":"+cfg.port, newMux(cfg, images, live))
	slog.Info("listening", "url", "http://localhost:"+cfg.port)
	if err := srv.ListenAndServe(); err != nil {
		slog.Error("server stopped", "err", err)
		os.Exit(1)
	}
}

type clientConfigResponse struct {
	Version           string `json:"version"`
	Commit            string `json:"commit,omitempty"`
	AuthMode          string `json:"authMode"`
	LiveBackend       string `json:"liveBackend"`
	LiveModel         string `json:"liveModel"`
	LiveVoice         string `json:"liveVoice"`
	ImageModel        string `json:"imageModel"`
	ImageModelHigh    string `json:"imageModelHigh"`
	RequiresClientKey bool   `json:"requiresClientKey"`
	AllowClientKey    bool   `json:"allowClientKey"`
	Telemetry         bool   `json:"telemetry"`
}

func handleClientConfig(cfg config, live *liveBridge) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		sid := normalizeSessionID(r.Header.Get(sessionIDHeader))
		surface := normalizeWebMCPSurface(r.Header.Get(webmcpSurfaceHeader))
		if sid != "" || surface != "" {
			if surface == "" {
				surface = "unknown"
			}
			requestLogger(r).Info("studio page loaded",
				"event", "page_loaded",
				"surface", surface,
			)
		}
		mode := cfg.authMode
		if mode == "" {
			mode = authModeVertex
		}
		backend := backendVertex
		requiresKey := false
		if live != nil {
			backend = live.effectiveBackend()
			requiresKey = mode == authModeBYOK && live.connector == nil
		}
		voice := cfg.liveVoice
		if voice == "" {
			voice = defaultVoice
		}
		_ = json.NewEncoder(w).Encode(clientConfigResponse{
			Version:           appVersion(),
			Commit:            appCommit(),
			AuthMode:          mode,
			LiveBackend:       backend,
			LiveModel:         cfg.liveModel,
			LiveVoice:         voice,
			ImageModel:        cfg.imageModel,
			ImageModelHigh:    cfg.imageModelHigh,
			RequiresClientKey: requiresKey,
			AllowClientKey:    cfg.allowClientAPIKey || mode == authModeBYOK,
			Telemetry:         !cfg.disableTelemetry,
		})
	}
}

const (
	maxTelemetryBodyBytes = 4 << 10
	maxTelemetryMs        = 600_000
)

type toolTelemetryEvent struct {
	Tool   string `json:"tool"`
	Caller string `json:"caller"`
	OK     bool   `json:"ok"`
	Ms     int64  `json:"ms"`
	SID    string `json:"sid,omitempty"`
}

// handleToolTelemetry accepts privacy-safe, allowlisted page-tool usage beacons
// (tool name, caller type, ok, elapsed ms; zero arguments or media) so local
// UI and external WebMCP agent invocations are observable in Cloud Logging.
func handleToolTelemetry(cfg config) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if cfg.disableTelemetry {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxTelemetryBodyBytes)
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		var ev toolTelemetryEvent
		if err := dec.Decode(&ev); err != nil {
			http.Error(w, "invalid telemetry payload", http.StatusBadRequest)
			return
		}
		if !allowedTools[ev.Tool] {
			http.Error(w, "unknown tool", http.StatusBadRequest)
			return
		}
		if ev.Caller != "app" && ev.Caller != "other_agent" {
			http.Error(w, "invalid caller", http.StatusBadRequest)
			return
		}
		if ev.Ms < 0 {
			ev.Ms = 0
		} else if ev.Ms > maxTelemetryMs {
			ev.Ms = maxTelemetryMs
		}
		log := requestLogger(r)
		if sid := normalizeSessionID(ev.SID); sid != "" && normalizeSessionID(r.Header.Get(sessionIDHeader)) == "" {
			log = log.With("sid", sid)
		}
		log.Info("page tool invoked",
			"event", "page_tool_invoked",
			"tool", ev.Tool,
			"caller", ev.Caller,
			"ok", ev.OK,
			"ms", ev.Ms,
		)
		w.WriteHeader(http.StatusNoContent)
	}
}

func newMux(cfg config, images *imageService, live *liveBridge) http.Handler {
	mux := http.NewServeMux()
	imgLimit := newIPRateLimiter(0.5, 10, defaultMaxRateLimitEntries)
	wsLimit := newIPRateLimiter(0.1, 6, defaultMaxRateLimitEntries)
	configLimit := newIPRateLimiter(2.0, 30, defaultMaxRateLimitEntries)
	preflightLimit := newIPRateLimiter(4.0, 60, defaultMaxRateLimitEntries)
	telemetryLimit := newIPRateLimiter(2.0, 30, defaultMaxRateLimitEntries)
	assetLimit := newIPRateLimiter(1.0, 30, defaultMaxRateLimitEntries)
	pageLimit := newIPRateLimiter(2.0, 40, defaultMaxRateLimitEntries)
	static := staticHandler(cfg.distDir)

	preflight := preflightLimit.wrapFunc("preflight", sameOrigin(nil))
	mux.HandleFunc("GET /api/config", configLimit.wrapFunc("config", sameOrigin(handleClientConfig(cfg, live))))
	mux.HandleFunc("OPTIONS /api/config", preflight)
	mux.HandleFunc("POST /api/telemetry", telemetryLimit.wrapFunc("telemetry", sameOrigin(handleToolTelemetry(cfg))))
	mux.HandleFunc("OPTIONS /api/telemetry", preflight)
	mux.HandleFunc("POST /api/images/generate", imgLimit.wrapFunc("images", sameOrigin(images.handleGenerate)))
	mux.HandleFunc("OPTIONS /api/images/generate", preflight)
	mux.HandleFunc("POST /api/images/edit", imgLimit.wrapFunc("images", sameOrigin(images.handleEdit)))
	mux.HandleFunc("OPTIONS /api/images/edit", preflight)
	mux.HandleFunc("GET /ws/live", wsLimit.wrapFunc("ws_live", live.handle))
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("OK")) })
	mux.Handle("/assets/", assetLimit.wrap("assets", static))
	mux.Handle("/", pageLimit.wrap("pages", static))
	return withSecurityHeaders(withOriginTrial(cfg.otTokens, mux))
}

// contentSecurityPolicy keeps foreign scripts off the page: every script that
// runs here could register WebMCP tools or call ours, so only same-origin code
// is allowed. 'wasm-unsafe-eval' compiles the ffmpeg.wasm core; blob: scripts
// are the PCM AudioWorklet; images and video come from blob:/data: URLs;
// Lit sets a few inline style attributes, hence 'unsafe-inline' for styles.
const contentSecurityPolicy = "default-src 'self'; " +
	"script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; " +
	"connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

// withSecurityHeaders adds the page-level defences for WebMCP:
//   - Permissions-Policy tools=(self): only this origin's documents may use
//     document.modelContext; cross-origin frames can't register or call tools
//     (WebMCP spec 4.5 and 6.4.1);
//   - a strict CSP, so injected or third-party scripts can't run here;
//   - companion clickjacking and cross-origin isolation headers (X-Frame-Options,
//     COOP, CORP).
func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Permissions-Policy", livebridge.DefaultWebmcpPermissionsPolicy+", "+livebridge.ToolCompositionPermissionsPolicy)
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Referrer-Policy", "same-origin")
		if r.TLS != nil || strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
			h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		next.ServeHTTP(w, r)
	})
}

// spaRoutes are client-side views served by index.html.
var spaRoutes = map[string]bool{"/": true, "/about": true}

// noDirListingFS wraps an http.FileSystem and hides directories so
// http.FileServer returns 404 instead of an HTML directory listing for paths
// such as /assets/.
type noDirListingFS struct{ fs http.FileSystem }

func (n noDirListingFS) Open(name string) (http.File, error) {
	f, err := n.fs.Open(name)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		_ = f.Close()
		return nil, os.ErrNotExist
	}
	return f, nil
}

// staticHandler serves the built frontend. Vite's hashed /assets/* files
// (including the 32 MB ffmpeg.wasm core) are cached for a year and served from
// build-time pre-compressed .br / .gz siblings when accepted by the browser;
// index.html and SPA routes are revalidated so a deploy shows up immediately.
func staticHandler(dir string) http.Handler {
	files := http.FileServer(noDirListingFS{http.Dir(dir)})
	index := filepath.Join(dir, "index.html")
	favicon := filepath.Join(dir, "favicon.svg")
	cleanDir := filepath.Clean(dir)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimSuffix(r.URL.Path, "/")
		if p == "" {
			p = "/"
		}
		switch {
		case spaRoutes[p]:
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeFile(w, r, index)
		case r.URL.Path == "/favicon.ico" || r.URL.Path == "/favicon.svg":
			w.Header().Set("Content-Type", "image/svg+xml")
			w.Header().Set("Cache-Control", "public, max-age=86400")
			http.ServeFile(w, r, favicon)
		case r.URL.Path == "/robots.txt":
			w.Header().Set("Cache-Control", "public, max-age=86400")
			files.ServeHTTP(w, r)
		case strings.HasPrefix(r.URL.Path, "/assets/"):
			if strings.HasSuffix(r.URL.Path, "/") {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			w.Header().Add("Vary", "Accept-Encoding")
			if servePrecompressedAsset(w, r, cleanDir) {
				return
			}
			files.ServeHTTP(w, r)
		default:
			w.Header().Set("Cache-Control", "no-cache")
			files.ServeHTTP(w, r)
		}
	})
}

func servePrecompressedAsset(w http.ResponseWriter, r *http.Request, cleanDir string) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	cleanURLPath := path.Clean("/" + r.URL.Path)
	if !strings.HasPrefix(cleanURLPath, "/assets/") || strings.HasSuffix(cleanURLPath, ".br") || strings.HasSuffix(cleanURLPath, ".gz") {
		return false
	}
	rel := strings.TrimPrefix(cleanURLPath, "/")
	fullPath := filepath.Join(cleanDir, filepath.FromSlash(rel))
	if relCheck, err := filepath.Rel(cleanDir, fullPath); err != nil || strings.HasPrefix(relCheck, "..") {
		return false
	}

	ae := r.Header.Get("Accept-Encoding")
	type candidate struct {
		encoding string
		ext      string
	}
	for _, c := range []candidate{
		{encoding: "br", ext: ".br"},
		{encoding: "gzip", ext: ".gz"},
	} {
		if !acceptsEncoding(ae, c.encoding) {
			continue
		}
		compressedPath := fullPath + c.ext
		info, err := os.Stat(compressedPath)
		if err != nil || info.IsDir() {
			continue
		}
		if ct := assetContentType(filepath.Ext(fullPath)); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
		w.Header().Set("Content-Encoding", c.encoding)
		http.ServeFile(w, r, compressedPath)
		return true
	}
	return false
}

func acceptsEncoding(header, target string) bool {
	for _, part := range strings.Split(header, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		coding, params, hasParams := strings.Cut(part, ";")
		coding = strings.ToLower(strings.TrimSpace(coding))
		if coding != target {
			continue
		}
		if !hasParams {
			return true
		}
		q := 1.0
		for _, param := range strings.Split(params, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
			if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
					q = parsed
				}
			}
		}
		if q > 0 {
			return true
		}
	}
	return false
}

func assetContentType(ext string) string {
	switch strings.ToLower(ext) {
	case ".wasm":
		return "application/wasm"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json; charset=utf-8"
	default:
		return mime.TypeByExtension(ext)
	}
}

// splitTokens splits a list of Origin Trial tokens on commas and whitespace
// (tokens are base64, so neither appears inside one).
func splitTokens(v string) []string {
	return strings.FieldsFunc(v, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
}

// withOriginTrial sends each WebMCP Origin Trial token as its own
// Origin-Trial header (Chrome reads them from the document response and
// enables the trial for the token whose origin matches the page).
func withOriginTrial(tokens []string, next http.Handler) http.Handler {
	if len(tokens) == 0 {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, t := range tokens {
			w.Header().Add("Origin-Trial", t)
		}
		next.ServeHTTP(w, r)
	})
}

func newLogger() *slog.Logger {
	opts := &slog.HandlerOptions{Level: slog.LevelInfo}
	if strings.EqualFold(os.Getenv("LOG_LEVEL"), "debug") {
		opts.Level = slog.LevelDebug
	}
	if os.Getenv("K_SERVICE") != "" {
		opts.ReplaceAttr = func(groups []string, a slog.Attr) slog.Attr {
			if len(groups) == 0 && a.Key == slog.LevelKey {
				a.Key = "severity"
			} else if len(groups) == 0 && a.Key == slog.MessageKey {
				a.Key = "message"
			}
			return a
		}
		return slog.New(slog.NewJSONHandler(os.Stdout, opts))
	}
	return slog.New(slog.NewTextHandler(os.Stderr, opts))
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
