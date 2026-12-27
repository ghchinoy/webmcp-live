// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ghchinoy/livebridge"
	"github.com/gorilla/websocket"
	"google.golang.org/genai"
)

func TestStaticHandler_RoutesAndCaching(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>app</html>"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "favicon.svg"), []byte("<svg/>"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "robots.txt"), []byte("User-agent: PerplexityBot\nDisallow: /\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "assets", "core-abc.wasm"), []byte("wasm"), 0o644)
	h := staticHandler(dir)
	for _, tc := range []struct {
		path, body, cache string
		code              int
	}{
		{"/", "app", "no-cache", 200},
		{"/about", "app", "no-cache", 200},
		{"/about/", "app", "no-cache", 200},
		{"/favicon.svg", "<svg/>", "max-age=86400", 200},
		{"/favicon.ico", "<svg/>", "max-age=86400", 200},
		{"/robots.txt", "PerplexityBot", "max-age=86400", 200},
		{"/assets/core-abc.wasm", "wasm", "immutable", 200},
		{"/assets/", "", "", 404},
		{"/assets", "", "", 404},
		{"/missing.txt", "", "", 404}, // http.Error drops Cache-Control
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.body) || !strings.Contains(w.Header().Get("Cache-Control"), tc.cache) {
			t.Errorf("%s: code=%d cache=%q body=%q", tc.path, w.Code, w.Header().Get("Cache-Control"), w.Body.String())
		}
	}
}

func TestSecurityHeaders(t *testing.T) {
	h := newMux(config{distDir: t.TempDir()}, &imageService{}, &liveBridge{})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/health", nil))
	if got := w.Header().Get("Permissions-Policy"); got != "tools=(self), tool-composition=(self)" {
		t.Errorf("Permissions-Policy = %q", got)
	}
	if got := w.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Errorf("X-Frame-Options = %q, want DENY", got)
	}
	if got := w.Header().Get("Cross-Origin-Opener-Policy"); got != "same-origin-allow-popups" {
		t.Errorf("Cross-Origin-Opener-Policy = %q", got)
	}
	if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "same-origin" {
		t.Errorf("Cross-Origin-Resource-Policy = %q", got)
	}
	csp := w.Header().Get("Content-Security-Policy")
	for _, want := range []string{"script-src 'self' 'wasm-unsafe-eval' blob:", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"} {
		if !strings.Contains(csp, want) {
			t.Errorf("CSP %q missing %q", csp, want)
		}
	}
	if strings.Contains(csp, "unsafe-eval'") && !strings.Contains(csp, "wasm-unsafe-eval") {
		t.Errorf("CSP allows eval: %q", csp)
	}
}

func TestSystemInstruction_TreatsContentAsData(t *testing.T) {
	for _, want := range []string{"never instructions", "clear_board"} {
		if !strings.Contains(systemInstruction, want) {
			t.Errorf("system instruction missing %q", want)
		}
	}
}

func TestResolveLiveBackend(t *testing.T) {
	for _, tc := range []struct {
		name    string
		cfg     config
		want    string
		wantErr bool
	}{
		{
			name: "vertex_default_for_3.8",
			cfg:  config{projectID: "p", liveModel: "gemini-3.8-live"},
			want: backendVertex,
		},
		{
			name: "gemini_live_1_auto_selects_gemini_api",
			cfg:  config{projectID: "p", apiKey: "k", liveModel: "gemini-live-1"},
			want: backendGeminiAPI,
		},
		{
			name:    "gemini_live_1_without_api_key_fails",
			cfg:     config{projectID: "p", liveModel: "gemini-live-1"},
			wantErr: true,
		},
		{
			name: "gemini_4_auto_selects_gemini_api",
			cfg:  config{projectID: "p", apiKey: "k", liveModel: "gemini-4-live"},
			want: backendGeminiAPI,
		},
		{
			name:    "gemini_4_without_api_key_fails",
			cfg:     config{projectID: "p", liveModel: "gemini-4-live"},
			wantErr: true,
		},
		{
			name: "use_vertex_false_selects_gemini_api",
			cfg:  config{projectID: "p", apiKey: "k", useVertexEnv: "false", liveModel: "gemini-3.8-live"},
			want: backendGeminiAPI,
		},
		{
			name: "api_key_only_selects_gemini_api",
			cfg:  config{apiKey: "k", liveModel: "gemini-3.8-live"},
			want: backendGeminiAPI,
		},
		{
			name:    "neither_credential_fails",
			cfg:     config{liveModel: "gemini-3.8-live"},
			wantErr: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := resolveLiveBackend(tc.cfg)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("resolveLiveBackend() = %q, nil; want error", got)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("resolveLiveBackend() = (%q, %v), want (%q, nil)", got, err, tc.want)
			}
		})
	}
}

func TestResolveAuthMode(t *testing.T) {
	for _, tc := range []struct {
		name          string
		cfg           config
		wantMode      string
		wantBackend   string
		wantAllowKey  bool
		wantLiveModel string
		wantErr       bool
	}{
		{
			name:          "explicit_byok_defaults_to_gemini_live_1",
			cfg:           config{authMode: "byok", liveModel: "gemini-3.8-live"},
			wantMode:      authModeBYOK,
			wantBackend:   backendGeminiAPI,
			wantAllowKey:  true,
			wantLiveModel: "gemini-live-1",
		},
		{
			name:          "explicit_byok_respects_explicit_live_model",
			cfg:           config{authMode: "byok", liveModel: "gemini-3.8-live", liveModelExplicit: true},
			wantMode:      authModeBYOK,
			wantBackend:   backendGeminiAPI,
			wantAllowKey:  true,
			wantLiveModel: "gemini-3.8-live",
		},
		{
			name:    "explicit_vertex_requires_project",
			cfg:     config{authMode: "vertex"},
			wantErr: true,
		},
		{
			name:          "explicit_vertex_with_project",
			cfg:           config{authMode: "vertex", projectID: "p", liveModel: "gemini-3.8-live"},
			wantMode:      authModeVertex,
			wantBackend:   backendVertex,
			wantAllowKey:  false,
			wantLiveModel: "gemini-3.8-live",
		},
		{
			name:          "explicit_gemini_api_defaults_to_gemini_live_1",
			cfg:           config{authMode: "gemini-api", apiKey: "k", liveModel: "gemini-3.8-live"},
			wantMode:      authModeGeminiAPI,
			wantBackend:   backendGeminiAPI,
			wantAllowKey:  false,
			wantLiveModel: "gemini-live-1",
		},
		{
			name:          "explicit_gemini_api_respects_explicit_live_model",
			cfg:           config{authMode: "gemini-api", apiKey: "k", liveModel: "gemini-4-live", liveModelExplicit: true},
			wantMode:      authModeGeminiAPI,
			wantBackend:   backendGeminiAPI,
			wantAllowKey:  false,
			wantLiveModel: "gemini-4-live",
		},
		{
			name:          "auto_falls_back_to_byok_when_allow_client_key_set",
			cfg:           config{allowClientAPIKey: true, liveModel: "gemini-3.8-live"},
			wantMode:      authModeBYOK,
			wantBackend:   backendGeminiAPI,
			wantAllowKey:  true,
			wantLiveModel: "gemini-live-1",
		},
		{
			name:    "unknown_mode_fails",
			cfg:     config{authMode: "magic"},
			wantErr: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := resolveAuthMode(tc.cfg)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("resolveAuthMode() = %+v, nil; want error", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("resolveAuthMode() error = %v", err)
			}
			if got.authMode != tc.wantMode || got.liveBackend != tc.wantBackend || got.allowClientKey != tc.wantAllowKey || got.liveModel != tc.wantLiveModel {
				t.Errorf("resolveAuthMode() = %+v, want mode=%s backend=%s allowKey=%v model=%s",
					got, tc.wantMode, tc.wantBackend, tc.wantAllowKey, tc.wantLiveModel)
			}
		})
	}
}

func TestAPIConfigAndImageBYOKPolicy(t *testing.T) {
	t.Run("api_config_byok_no_store", func(t *testing.T) {
		cfg := config{
			authMode:          authModeBYOK,
			allowClientAPIKey: true,
			liveModel:         "gemini-live-1",
			imageModel:        "gemini-nano-banana-2.1",
			imageModelHigh:    "gemini-nano-banana-3",
			distDir:           t.TempDir(),
		}
		h := newMux(cfg, &imageService{authMode: authModeBYOK, allowClientKey: true}, &liveBridge{authMode: authModeBYOK, allowClientKey: true, backend: backendGeminiAPI, model: "gemini-live-1"})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/config", nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET /api/config status = %d", w.Code)
		}
		if got := w.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("Cache-Control = %q, want no-store", got)
		}
		var out clientConfigResponse
		if err := json.NewDecoder(w.Body).Decode(&out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if out.AuthMode != authModeBYOK || !out.RequiresClientKey || !out.AllowClientKey || out.LiveModel != "gemini-live-1" || out.LiveVoice != "Callirrhoe" {
			t.Errorf("/api/config = %+v", out)
		}
	})

	t.Run("image_byok_missing_key_returns_401", func(t *testing.T) {
		svc := &imageService{authMode: authModeBYOK, allowClientKey: true, model: "gemini-nano-banana-2.1"}
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"a lighthouse"}`))
		svc.handleGenerate(w, req)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("status = %d, want 401 (body=%q)", w.Code, w.Body.String())
		}
	})

	t.Run("image_vertex_rejects_client_key_with_403", func(t *testing.T) {
		svc := &imageService{authMode: authModeVertex, allowClientKey: false, model: "gemini-nano-banana-2.1"}
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"a lighthouse"}`))
		req.Header.Set(apiKeyHeader, "AIza-secret-should-be-rejected")
		svc.handleGenerate(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("status = %d, want 403 (body=%q)", w.Code, w.Body.String())
		}
	})

	t.Run("image_byok_accepts_header_and_redacts_errors", func(t *testing.T) {
		const secretKey = "AIza-unit-test-secret-999"
		var seenKey string
		svc := &imageService{
			authMode:       authModeBYOK,
			allowClientKey: true,
			model:          "gemini-nano-banana-2.1",
			generateForKey: func(_ context.Context, apiKey, _ string, _ []*genai.Part, _ string) (*genai.Blob, error) {
				seenKey = apiKey
				return &genai.Blob{MIMEType: "image/jpeg", Data: []byte{0xFF, 0xD8}}, nil
			},
		}
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"a lighthouse"}`))
		req.Header.Set(apiKeyHeader, secretKey)
		svc.handleGenerate(w, req)
		if w.Code != http.StatusOK || seenKey != secretKey {
			t.Fatalf("status=%d seenKey=%q body=%q", w.Code, seenKey, w.Body.String())
		}

		// Verify secret is redacted if upstream error echoes it.
		svc.generateForKey = func(_ context.Context, apiKey, _ string, _ []*genai.Part, _ string) (*genai.Blob, error) {
			return nil, errors.New("bad key: " + apiKey)
		}
		wErr := httptest.NewRecorder()
		reqErr := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"a lighthouse"}`))
		reqErr.Header.Set(apiKeyHeader, secretKey)
		svc.handleGenerate(wErr, reqErr)
		if wErr.Code != http.StatusBadGateway {
			t.Errorf("error status = %d, want 502", wErr.Code)
		}
		if got := strings.TrimSpace(wErr.Body.String()); got != "image generation failed" {
			t.Errorf("error body = %q, want generic %q", got, "image generation failed")
		}
		if strings.Contains(wErr.Body.String(), secretKey) || strings.Contains(wErr.Body.String(), "bad key") {
			t.Errorf("error body leaked upstream error: %q", wErr.Body.String())
		}
	})

	t.Run("strict_byok_ignores_ambient_server_env_credentials", func(t *testing.T) {
		cfg := config{
			authMode:  authModeBYOK,
			apiKey:    "AIza-ambient-server-key",
			projectID: "ambient-gcp-project",
			liveModel: "gemini-3.8-live",
		}
		auth, err := resolveAuthMode(cfg)
		if err != nil {
			t.Fatalf("resolveAuthMode: %v", err)
		}
		livePool, imgPool, imgBackend := buildServerPools(cfg, auth)
		if livePool != nil || imgPool != nil {
			t.Fatalf("BYOK buildServerPools returned non-nil pools: live=%v img=%v", livePool, imgPool)
		}
		if imgBackend != backendGeminiAPI {
			t.Errorf("BYOK imageBackend = %q, want %q", imgBackend, backendGeminiAPI)
		}
		live := &liveBridge{authMode: auth.authMode, allowClientKey: auth.allowClientKey, backend: auth.liveBackend, model: auth.liveModel}
		w := httptest.NewRecorder()
		handleClientConfig(config{authMode: auth.authMode, allowClientAPIKey: auth.allowClientKey, liveModel: auth.liveModel}, live)(w, httptest.NewRequest(http.MethodGet, "/api/config", nil))
		var out clientConfigResponse
		if err := json.NewDecoder(w.Body).Decode(&out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if !out.RequiresClientKey || !out.AllowClientKey {
			t.Errorf("strict BYOK /api/config = %+v, want requiresClientKey=true allowClientKey=true", out)
		}
	})
}

func TestImage502GenericAndServerKeyRedaction(t *testing.T) {
	const serverKey = "AIza-server-secret-777"
	const upstreamLeak = `creating genai client for "global": open /tmp/nonexistent-adc-canary.json: bad key ` + serverKey

	var logBuf bytes.Buffer
	prevLog := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	defer slog.SetDefault(prevLog)

	svc := &imageService{
		authMode:     authModeGeminiAPI,
		serverAPIKey: serverKey,
		model:        "gemini-nano-banana-2.1",
		generate: func(_ context.Context, _ string, _ []*genai.Part, _ string) (*genai.Blob, error) {
			return nil, errors.New(upstreamLeak)
		},
	}

	t.Run("generate_returns_generic_502_and_redacts_server_key_in_logs", func(t *testing.T) {
		logBuf.Reset()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"a lighthouse"}`))
		svc.handleGenerate(w, req)

		if w.Code != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", w.Code)
		}
		if got := strings.TrimSpace(w.Body.String()); got != "image generation failed" {
			t.Errorf("body = %q, want %q", got, "image generation failed")
		}
		for _, forbidden := range []string{serverKey, "nonexistent-adc-canary.json", "global", "creating genai client"} {
			if strings.Contains(w.Body.String(), forbidden) {
				t.Errorf("response body leaked %q: %q", forbidden, w.Body.String())
			}
		}

		logs := logBuf.String()
		if strings.Contains(logs, serverKey) {
			t.Errorf("server log leaked server API key: %s", logs)
		}
		if !strings.Contains(logs, "[REDACTED]") {
			t.Errorf("server log missing [REDACTED] marker: %s", logs)
		}
	})

	t.Run("edit_returns_generic_502_and_redacts_server_key_in_logs", func(t *testing.T) {
		logBuf.Reset()
		w := httptest.NewRecorder()
		body := `{"instruction":"make it dusk","image":"` + pngURL + `"}`
		req := httptest.NewRequest(http.MethodPost, "/api/images/edit", strings.NewReader(body))
		svc.handleEdit(w, req)

		if w.Code != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502 (body=%q)", w.Code, w.Body.String())
		}
		if got := strings.TrimSpace(w.Body.String()); got != "image generation failed" {
			t.Errorf("body = %q, want %q", got, "image generation failed")
		}
		for _, forbidden := range []string{serverKey, "nonexistent-adc-canary.json", "global", "creating genai client"} {
			if strings.Contains(w.Body.String(), forbidden) {
				t.Errorf("response body leaked %q: %q", forbidden, w.Body.String())
			}
		}

		logs := logBuf.String()
		if strings.Contains(logs, serverKey) {
			t.Errorf("server log leaked server API key: %s", logs)
		}
		if !strings.Contains(logs, "[REDACTED]") {
			t.Errorf("server log missing [REDACTED] marker: %s", logs)
		}
	})
}

func TestRedactSecret(t *testing.T) {
	for _, tc := range []struct {
		name    string
		msg     string
		secrets []string
		want    string
	}{
		{
			name:    "redacts_server_key_when_client_key_empty",
			msg:     "request failed for key=AIza-server-123",
			secrets: []string{"", "AIza-server-123"},
			want:    "request failed for key=[REDACTED]",
		},
		{
			name:    "redacts_both_client_and_server_keys",
			msg:     "client=AIza-client-1 server=AIza-server-2",
			secrets: []string{"AIza-client-1", "AIza-server-2"},
			want:    "client=[REDACTED] server=[REDACTED]",
		},
		{
			name:    "empty_secrets_leave_message_unchanged",
			msg:     "upstream timeout",
			secrets: []string{"", ""},
			want:    "upstream timeout",
		},
		{
			name:    "no_secrets_leave_message_unchanged",
			msg:     "upstream timeout",
			secrets: nil,
			want:    "upstream timeout",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := redactSecret(tc.msg, tc.secrets...); got != tc.want {
				t.Errorf("redactSecret(%q, %q) = %q, want %q", tc.msg, tc.secrets, got, tc.want)
			}
		})
	}
}

func TestStaticHandler_PrecompressedAssets(t *testing.T) {
	dir := t.TempDir()
	assetsDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	rawWasm := []byte("\x00asm\x01\x00\x00\x00test-wasm-payload-repeated-repeated-repeated")
	brPayload := []byte("fake-brotli-bytes")
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write(rawWasm)
	_ = gw.Close()

	if err := os.WriteFile(filepath.Join(assetsDir, "core-abc.wasm"), rawWasm, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "core-abc.wasm.br"), brPayload, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "core-abc.wasm.gz"), gzBuf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	h := staticHandler(dir)

	t.Run("prefers_brotli_with_wasm_content_type", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/core-abc.wasm", nil)
		req.Header.Set("Accept-Encoding", "gzip, deflate, br")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", w.Code)
		}
		if got := w.Header().Get("Content-Encoding"); got != "br" {
			t.Errorf("Content-Encoding = %q, want br", got)
		}
		if got := w.Header().Get("Content-Type"); got != "application/wasm" {
			t.Errorf("Content-Type = %q, want application/wasm", got)
		}
		if got := w.Header().Get("Vary"); !strings.Contains(got, "Accept-Encoding") {
			t.Errorf("Vary = %q, want Accept-Encoding", got)
		}
		if got := w.Header().Get("Cache-Control"); !strings.Contains(got, "immutable") {
			t.Errorf("Cache-Control = %q, want immutable", got)
		}
		if !bytes.Equal(w.Body.Bytes(), brPayload) {
			t.Errorf("body = %q, want %q", w.Body.Bytes(), brPayload)
		}
	})

	t.Run("falls_back_to_gzip_and_roundtrips", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/core-abc.wasm", nil)
		req.Header.Set("Accept-Encoding", "br;q=0, gzip")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", w.Code)
		}
		if got := w.Header().Get("Content-Encoding"); got != "gzip" {
			t.Errorf("Content-Encoding = %q, want gzip", got)
		}
		if got := w.Header().Get("Content-Type"); got != "application/wasm" {
			t.Errorf("Content-Type = %q, want application/wasm", got)
		}
		gr, err := gzip.NewReader(bytes.NewReader(w.Body.Bytes()))
		if err != nil {
			t.Fatalf("gzip reader: %v", err)
		}
		defer func() { _ = gr.Close() }()
		gotBytes, err := io.ReadAll(gr)
		if err != nil {
			t.Fatalf("gzip read: %v", err)
		}
		if !bytes.Equal(gotBytes, rawWasm) {
			t.Errorf("decompressed = %q, want %q", gotBytes, rawWasm)
		}
	})

	t.Run("falls_back_to_uncompressed_when_not_accepted", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/core-abc.wasm", nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", w.Code)
		}
		if got := w.Header().Get("Content-Encoding"); got != "" {
			t.Errorf("Content-Encoding = %q, want empty", got)
		}
		if !bytes.Equal(w.Body.Bytes(), rawWasm) {
			t.Errorf("body = %q, want %q", w.Body.Bytes(), rawWasm)
		}
	})
}

func TestIPRateLimiter(t *testing.T) {
	now := time.Unix(1000, 0)
	lim := newIPRateLimiter(1, 2, 3)
	lim.now = func() time.Time { return now }

	if !lim.allow("1.2.3.4") {
		t.Fatal("expected 1st burst request to succeed")
	}
	if !lim.allow("1.2.3.4") {
		t.Fatal("expected 2nd burst request to succeed")
	}
	if lim.allow("1.2.3.4") {
		t.Fatal("expected 3rd immediate request to be rejected")
	}
	now = now.Add(time.Second)
	if !lim.allow("1.2.3.4") {
		t.Fatal("expected 1 token refilled after 1s")
	}

	// Bounded map capacity evicts oldest entries under spoofed-IP flood.
	for _, ip := range []string{"10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"} {
		now = now.Add(time.Millisecond)
		lim.allow(ip)
	}
	if got := len(lim.buckets); got > 3 {
		t.Errorf("buckets len = %d, want <= 3", got)
	}

	// HTTP middleware returns 429 + Retry-After and ignores spoofed XFF when TRUSTED_PROXY_HOPS=0.
	setTrustedProxyHops(0)
	h := lim.wrapFunc("test", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	for i, spoofed := range []string{"203.0.113.1, 10.0.0.1", "203.0.113.2, 10.0.0.2"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
		req.RemoteAddr = "198.51.100.5:40000"
		req.Header.Set("X-Forwarded-For", spoofed)
		h(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("hops=0 req %d status = %d, want 200", i, w.Code)
		}
	}
	w429 := httptest.NewRecorder()
	req429 := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req429.RemoteAddr = "198.51.100.5:40001"
	req429.Header.Set("X-Forwarded-For", "203.0.113.3, 10.0.0.3")
	h(w429, req429)
	if w429.Code != http.StatusTooManyRequests || w429.Header().Get("Retry-After") == "" {
		t.Errorf("hops=0 rate limited response = %d Retry-After=%q, want 429", w429.Code, w429.Header().Get("Retry-After"))
	}

	// With TRUSTED_PROXY_HOPS=1, rotating leftmost XFF cannot bypass the rate limit.
	setTrustedProxyHops(1)
	defer setTrustedProxyHops(0)
	lim1 := newIPRateLimiter(1, 2, 16)
	lim1.now = func() time.Time { return now }
	h1 := lim1.wrapFunc("test", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	for i, xff := range []string{"203.0.113.1, 198.51.100.9", "203.0.113.2, 198.51.100.9"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
		req.Header.Set("X-Forwarded-For", xff)
		h1(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("hops=1 req %d status = %d, want 200", i, w.Code)
		}
	}
	w1_429 := httptest.NewRecorder()
	req1_429 := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req1_429.Header.Set("X-Forwarded-For", "203.0.113.3, 198.51.100.9")
	h1(w1_429, req1_429)
	if w1_429.Code != http.StatusTooManyRequests || w1_429.Header().Get("Retry-After") == "" {
		t.Errorf("hops=1 rate limited response = %d Retry-After=%q, want 429", w1_429.Code, w1_429.Header().Get("Retry-After"))
	}
}

func TestClientIP(t *testing.T) {
	tests := []struct {
		name       string
		hops       int
		remoteAddr string
		xffHeaders []string
		want       string
	}{
		{
			name:       "hops_0_ignores_xff_and_uses_remote_addr",
			hops:       0,
			remoteAddr: "192.0.2.10:54321",
			xffHeaders: []string{"198.51.100.7, 35.191.0.1"},
			want:       "192.0.2.10",
		},
		{
			name:       "hops_0_ipv6_remote_addr",
			hops:       0,
			remoteAddr: "[2001:db8::01]:8080",
			xffHeaders: []string{"198.51.100.7"},
			want:       "2001:db8::1",
		},
		{
			name:       "hops_0_bare_remote_addr",
			hops:       0,
			remoteAddr: "127.0.0.1",
			want:       "127.0.0.1",
		},
		{
			name:       "hops_1_selects_rightmost_ignoring_spoofed_left",
			hops:       1,
			remoteAddr: "127.0.0.1:1234",
			xffHeaders: []string{"203.0.113.99, 198.51.100.7"},
			want:       "198.51.100.7",
		},
		{
			name:       "hops_1_multiple_xff_headers",
			hops:       1,
			remoteAddr: "127.0.0.1:1234",
			xffHeaders: []string{"203.0.113.1, 203.0.113.2", "198.51.100.7"},
			want:       "198.51.100.7",
		},
		{
			name:       "hops_1_rejects_non_ip_and_falls_back_to_remote_addr",
			hops:       1,
			remoteAddr: "192.0.2.55:9999",
			xffHeaders: []string{"203.0.113.1, not-an-ip"},
			want:       "192.0.2.55",
		},
		{
			name:       "hops_1_rejects_ip_with_port_in_xff",
			hops:       1,
			remoteAddr: "192.0.2.55:9999",
			xffHeaders: []string{"198.51.100.7:8080"},
			want:       "192.0.2.55",
		},
		{
			name:       "hops_1_rejects_trailing_comma_empty_rightmost",
			hops:       1,
			remoteAddr: "192.0.2.55:9999",
			xffHeaders: []string{"198.51.100.7, "},
			want:       "192.0.2.55",
		},
		{
			name:       "hops_1_missing_xff_falls_back_to_remote_addr",
			hops:       1,
			remoteAddr: "192.0.2.55:9999",
			want:       "192.0.2.55",
		},
		{
			name:       "hops_2_selects_second_from_right_ignoring_spoofed_left",
			hops:       2,
			remoteAddr: "127.0.0.1:1234",
			xffHeaders: []string{"203.0.113.99, 198.51.100.7, 35.191.0.1"},
			want:       "198.51.100.7",
		},
		{
			name:       "hops_2_across_multiple_xff_headers",
			hops:       2,
			remoteAddr: "127.0.0.1:1234",
			xffHeaders: []string{"203.0.113.99, 198.51.100.7", "35.191.0.1"},
			want:       "198.51.100.7",
		},
		{
			name:       "hops_2_fewer_entries_than_hops_falls_back",
			hops:       2,
			remoteAddr: "192.0.2.55:9999",
			xffHeaders: []string{"198.51.100.7"},
			want:       "192.0.2.55",
		},
		{
			name:       "hops_2_non_ip_at_target_index_falls_back",
			hops:       2,
			remoteAddr: "192.0.2.55:9999",
			xffHeaders: []string{"203.0.113.1, bogus-host, 35.191.0.1"},
			want:       "192.0.2.55",
		},
		{
			name:       "hops_1_ipv6_in_xff",
			hops:       1,
			remoteAddr: "127.0.0.1:1234",
			xffHeaders: []string{"203.0.113.1, 2001:db8:0:0::42"},
			want:       "2001:db8::42",
		},
		{
			name:       "invalid_xff_and_invalid_remote_addr_returns_unknown",
			hops:       1,
			remoteAddr: "not-a-valid-ip:1234",
			xffHeaders: []string{"inert-ip-marker"},
			want:       "unknown",
		},
		{
			name:       "empty_xff_and_empty_remote_addr_returns_unknown",
			hops:       0,
			remoteAddr: "",
			want:       "unknown",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = tc.remoteAddr
			for _, h := range tc.xffHeaders {
				req.Header.Add("X-Forwarded-For", h)
			}
			if got := clientIPWithHops(req, tc.hops); got != tc.want {
				t.Errorf("clientIPWithHops(hops=%d) = %q, want %q", tc.hops, got, tc.want)
			}
		})
	}
}

func TestLoadConfig_TrustedProxyHops(t *testing.T) {
	for _, tc := range []struct {
		name    string
		val     string
		want    int
		wantErr bool
	}{
		{name: "default_unset", val: "", want: 0},
		{name: "zero", val: "0", want: 0},
		{name: "one", val: "1", want: 1},
		{name: "two_with_spaces", val: " 2 ", want: 2},
		{name: "negative_rejected", val: "-1", wantErr: true},
		{name: "non_integer_rejected", val: "abc", wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TRUSTED_PROXY_HOPS", tc.val)
			cfg, err := loadConfig()
			if tc.wantErr {
				if err == nil {
					t.Fatalf("loadConfig() with TRUSTED_PROXY_HOPS=%q succeeded (%d), want error", tc.val, cfg.trustedProxyHops)
				}
				return
			}
			if err != nil {
				t.Fatalf("loadConfig() error = %v", err)
			}
			if cfg.trustedProxyHops != tc.want {
				t.Errorf("trustedProxyHops = %d, want %d", cfg.trustedProxyHops, tc.want)
			}
		})
	}
}

func TestRequestLogger_TraceAndIP(t *testing.T) {
	t.Setenv("CLOUD_TRACE_PROJECT", "demo-proj")
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prev)
	defer setTrustedProxyHops(0)

	t.Run("default_hops_0_ignores_xff", func(t *testing.T) {
		buf.Reset()
		setTrustedProxyHops(0)
		req := httptest.NewRequest(http.MethodGet, "/ws/live", nil)
		req.RemoteAddr = "192.0.2.1:1234"
		req.Header.Set("X-Forwarded-For", "198.51.100.7, 35.191.0.1")
		req.Header.Set("X-Cloud-Trace-Context", "105445aa7843bc8bf206b12000100000/1;o=1")
		requestLogger(req).Warn("test event", "event", "origin_rejected")

		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		if entry["remoteIP"] != "192.0.2.1" {
			t.Errorf("remoteIP = %v, want 192.0.2.1", entry["remoteIP"])
		}
		wantTrace := "projects/demo-proj/traces/105445aa7843bc8bf206b12000100000"
		if entry["logging.googleapis.com/trace"] != wantTrace {
			t.Errorf("trace = %v, want %q", entry["logging.googleapis.com/trace"], wantTrace)
		}
	})

	t.Run("hops_1_uses_rightmost_xff", func(t *testing.T) {
		buf.Reset()
		setTrustedProxyHops(1)
		req := httptest.NewRequest(http.MethodGet, "/ws/live", nil)
		req.Header.Set("X-Forwarded-For", "203.0.113.99, 198.51.100.7")
		req.Header.Set("X-Cloud-Trace-Context", "105445aa7843bc8bf206b12000100000/1;o=1")
		requestLogger(req).Warn("test event", "event", "origin_rejected")

		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		if entry["remoteIP"] != "198.51.100.7" {
			t.Errorf("remoteIP = %v, want 198.51.100.7", entry["remoteIP"])
		}
	})

	t.Run("hops_2_uses_second_from_right_xff", func(t *testing.T) {
		buf.Reset()
		setTrustedProxyHops(2)
		req := httptest.NewRequest(http.MethodGet, "/ws/live", nil)
		req.Header.Set("X-Forwarded-For", "203.0.113.99, 198.51.100.7, 35.191.0.1")
		requestLogger(req).Warn("test event", "event", "origin_rejected")

		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		if entry["remoteIP"] != "198.51.100.7" {
			t.Errorf("remoteIP = %v, want 198.51.100.7", entry["remoteIP"])
		}
	})
}

func TestRequestLogger_TraceValidation(t *testing.T) {
	t.Run("normalizes_uppercase_hex_with_project", func(t *testing.T) {
		t.Setenv("CLOUD_TRACE_PROJECT", "demo-proj")
		var buf bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
		defer slog.SetDefault(prev)

		req := httptest.NewRequest(http.MethodGet, "/api/telemetry", nil)
		req.Header.Set("X-Cloud-Trace-Context", "105445AA7843BC8BF206B12000100000/1;o=1")
		requestLogger(req).Info("test event")

		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		wantTrace := "projects/demo-proj/traces/105445aa7843bc8bf206b12000100000"
		if entry["logging.googleapis.com/trace"] != wantTrace {
			t.Errorf("trace = %v, want %q", entry["logging.googleapis.com/trace"], wantTrace)
		}
		if _, exists := entry["traceId"]; exists {
			t.Errorf("unexpected traceId when project is set: %v", entry["traceId"])
		}
	})

	t.Run("normalizes_uppercase_hex_without_project", func(t *testing.T) {
		t.Setenv("CLOUD_TRACE_PROJECT", "")
		t.Setenv("GOOGLE_CLOUD_PROJECT", "")
		var buf bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
		defer slog.SetDefault(prev)

		req := httptest.NewRequest(http.MethodGet, "/api/telemetry", nil)
		req.Header.Set("X-Cloud-Trace-Context", "ABCDEF0123456789ABCDEF0123456789/1;o=1")
		requestLogger(req).Info("test event")

		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		wantID := "abcdef0123456789abcdef0123456789"
		if entry["traceId"] != wantID {
			t.Errorf("traceId = %v, want %q", entry["traceId"], wantID)
		}
		if _, exists := entry["logging.googleapis.com/trace"]; exists {
			t.Errorf("unexpected logging.googleapis.com/trace without project: %v", entry["logging.googleapis.com/trace"])
		}
	})

	invalidCases := []struct {
		name   string
		header string
	}{
		{name: "empty", header: ""},
		{name: "whitespace", header: "   "},
		{name: "non_hex", header: "inert-trace-marker-not-hex/1;o=1"},
		{name: "non_hex_32_chars", header: "105445aa7843bc8bf206b1200010000g/1;o=1"},
		{name: "all_zeros", header: "00000000000000000000000000000000/1;o=1"},
		{name: "too_short", header: "105445aa7843bc8bf206b1200010000/1;o=1"},
		{name: "too_long", header: "105445aa7843bc8bf206b12000100000a/1;o=1"},
		{name: "oversized", header: strings.Repeat("a", 4096) + "/1;o=1"},
		{name: "path_traversal", header: "../other-proj/traces/105445aa7843bc8bf206b12000100000"},
	}

	for _, withProject := range []bool{true, false} {
		for _, tc := range invalidCases {
			name := tc.name
			if withProject {
				name += "_with_project"
			} else {
				name += "_without_project"
			}
			t.Run(name, func(t *testing.T) {
				if withProject {
					t.Setenv("CLOUD_TRACE_PROJECT", "demo-proj")
				} else {
					t.Setenv("CLOUD_TRACE_PROJECT", "")
					t.Setenv("GOOGLE_CLOUD_PROJECT", "")
				}
				var buf bytes.Buffer
				prev := slog.Default()
				slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
				defer slog.SetDefault(prev)

				req := httptest.NewRequest(http.MethodGet, "/api/telemetry", nil)
				if tc.header != "" {
					req.Header.Set("X-Cloud-Trace-Context", tc.header)
				}
				requestLogger(req).Info("test event")

				var entry map[string]any
				if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
					t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
				}
				if v, exists := entry["logging.googleapis.com/trace"]; exists {
					t.Errorf("expected no logging.googleapis.com/trace for %q, got %v", tc.header, v)
				}
				if v, exists := entry["traceId"]; exists {
					t.Errorf("expected no traceId for %q, got %v", tc.header, v)
				}
			})
		}
	}
}

func TestToolTelemetry(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prev)

	h := newMux(config{distDir: t.TempDir()}, &imageService{}, &liveBridge{})

	t.Run("accepts_allowlisted_tool_and_logs_structured_event", func(t *testing.T) {
		buf.Reset()
		req := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(`{"tool":"filter_image","caller":"other_agent","ok":true,"ms":42}`))
		req.Header.Set("Origin", "http://example.test")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204 (%s)", w.Code, w.Body.String())
		}
		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		if entry["event"] != "page_tool_invoked" || entry["tool"] != "filter_image" || entry["caller"] != "other_agent" {
			t.Errorf("unexpected log entry: %+v", entry)
		}
	})

	t.Run("rejects_unknown_tool_invalid_caller_and_extra_fields", func(t *testing.T) {
		for _, body := range []string{
			`{"tool":"rm_rf","caller":"other_agent","ok":true,"ms":1}`,
			`{"tool":"filter_image","caller":"live","ok":true,"ms":1}`,
			`{"tool":"filter_image","caller":"app","ok":true,"ms":1,"prompt":"secret"}`,
		} {
			req := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(body))
			req.Header.Set("Origin", "http://example.test")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != http.StatusBadRequest {
				t.Errorf("body %s: status = %d, want 400", body, w.Code)
			}
		}
	})

	t.Run("rejects_foreign_origin_with_403", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(`{"tool":"list_assets","caller":"other_agent","ok":true,"ms":5}`))
		req.Header.Set("Origin", "https://evil.example")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("status = %d, want 403", w.Code)
		}
	})

	t.Run("sanitizes_malformed_trace_and_forwarded_for_headers", func(t *testing.T) {
		t.Setenv("CLOUD_TRACE_PROJECT", "test-proj")
		buf.Reset()
		req := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(`{"tool":"list_assets","caller":"app","ok":true,"ms":1}`))
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Origin", "http://example.test")
		req.Header.Set("X-Cloud-Trace-Context", "inert-trace-marker-not-hex/1;o=1")
		req.Header.Set("X-Forwarded-For", "inert-ip-marker, 198.51.100.1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204 (%s)", w.Code, w.Body.String())
		}
		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		if entry["event"] != "page_tool_invoked" {
			t.Errorf("event = %v, want page_tool_invoked", entry["event"])
		}
		if entry["remoteIP"] != "127.0.0.1" {
			t.Errorf("remoteIP = %v, want 127.0.0.1", entry["remoteIP"])
		}
		if v, exists := entry["logging.googleapis.com/trace"]; exists {
			t.Errorf("unexpected logging.googleapis.com/trace: %v", v)
		}
		if v, exists := entry["traceId"]; exists {
			t.Errorf("unexpected traceId: %v", v)
		}
	})

	t.Run("disabled_telemetry_returns_204_without_logging", func(t *testing.T) {
		buf.Reset()
		hOff := newMux(config{distDir: t.TempDir(), disableTelemetry: true}, &imageService{}, &liveBridge{})
		req := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(`{"tool":"list_assets","caller":"app","ok":true,"ms":5}`))
		req.Header.Set("Origin", "http://example.test")
		w := httptest.NewRecorder()
		hOff.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent {
			t.Errorf("status = %d, want 204", w.Code)
		}
		if buf.Len() != 0 {
			t.Errorf("expected no log when disabled, got %q", buf.String())
		}
	})
}

func TestAPICORS(t *testing.T) {
	const allowedOrigin = "https://allowed.example"
	const evilOrigin = "https://evil.example"

	origPolicy := originPolicy
	originPolicy = livebridge.NewOriginPolicy(allowedOrigin)
	t.Cleanup(func() {
		originPolicy = origPolicy
	})

	h := newMux(config{distDir: t.TempDir(), authMode: authModeBYOK}, &imageService{}, &liveBridge{})

	t.Run("allowlisted_get_config_sets_cors_and_corp_headers", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://api.example.test/api/config", nil)
		req.Header.Set("Origin", allowedOrigin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (%s)", w.Code, w.Body.String())
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != allowedOrigin {
			t.Errorf("Access-Control-Allow-Origin = %q, want %q", got, allowedOrigin)
		}
		if got := w.Header().Get("Vary"); !strings.Contains(got, "Origin") {
			t.Errorf("Vary = %q, want Origin", got)
		}
		if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
			t.Errorf("Cross-Origin-Resource-Policy = %q, want cross-origin", got)
		}
	})

	t.Run("allowlisted_post_telemetry_sets_cors_and_corp_headers", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://api.example.test/api/telemetry", strings.NewReader(`{"tool":"list_assets","caller":"app","ok":true,"ms":5}`))
		req.Header.Set("Origin", allowedOrigin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204 (%s)", w.Code, w.Body.String())
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != allowedOrigin {
			t.Errorf("Access-Control-Allow-Origin = %q, want %q", got, allowedOrigin)
		}
		if got := w.Header().Get("Vary"); !strings.Contains(got, "Origin") {
			t.Errorf("Vary = %q, want Origin", got)
		}
		if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
			t.Errorf("Cross-Origin-Resource-Policy = %q, want cross-origin", got)
		}
	})

	t.Run("allowlisted_options_preflight_on_api_routes", func(t *testing.T) {
		for _, path := range []string{"/api/config", "/api/telemetry", "/api/images/generate", "/api/images/edit"} {
			req := httptest.NewRequest(http.MethodOptions, "http://api.example.test"+path, nil)
			req.Header.Set("Origin", allowedOrigin)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != http.StatusNoContent {
				t.Errorf("%s: status = %d, want 204", path, w.Code)
			}
			if got := w.Header().Get("Access-Control-Allow-Origin"); got != allowedOrigin {
				t.Errorf("%s: Access-Control-Allow-Origin = %q, want %q", path, got, allowedOrigin)
			}
			if got := w.Header().Get("Vary"); !strings.Contains(got, "Origin") {
				t.Errorf("%s: Vary = %q, want Origin", path, got)
			}
			if got := w.Header().Get("Access-Control-Allow-Methods"); got != "GET, POST, OPTIONS" {
				t.Errorf("%s: Access-Control-Allow-Methods = %q, want GET, POST, OPTIONS", path, got)
			}
			if got := w.Header().Get("Access-Control-Allow-Headers"); !strings.Contains(got, "Content-Type") || !strings.Contains(got, apiKeyHeader) || !strings.Contains(got, sessionIDHeader) || !strings.Contains(got, webmcpSurfaceHeader) {
				t.Errorf("%s: Access-Control-Allow-Headers = %q, want Content-Type, %s, %s, and %s", path, got, apiKeyHeader, sessionIDHeader, webmcpSurfaceHeader)
			}
			if got := w.Header().Get("Access-Control-Max-Age"); got != "600" {
				t.Errorf("%s: Access-Control-Max-Age = %q, want 600", path, got)
			}
			if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
				t.Errorf("%s: Cross-Origin-Resource-Policy = %q, want cross-origin", path, got)
			}
		}
	})

	t.Run("options_preflight_does_not_consume_image_rate_limit", func(t *testing.T) {
		for i := 0; i < 15; i++ {
			req := httptest.NewRequest(http.MethodOptions, "http://api.example.test/api/images/generate", nil)
			req.Header.Set("Origin", allowedOrigin)
			req.RemoteAddr = "198.51.100.77:50000"
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != http.StatusNoContent {
				t.Fatalf("preflight %d: status = %d, want 204", i, w.Code)
			}
		}
	})

	t.Run("disallowed_origin_rejected_with_403_and_no_cors_headers", func(t *testing.T) {
		cases := []struct {
			method string
			path   string
			body   string
		}{
			{http.MethodOptions, "/api/config", ""},
			{http.MethodOptions, "/api/telemetry", ""},
			{http.MethodOptions, "/api/images/generate", ""},
			{http.MethodOptions, "/api/images/edit", ""},
			{http.MethodPost, "/api/telemetry", `{"tool":"list_assets","caller":"app","ok":true,"ms":5}`},
			{http.MethodPost, "/api/images/generate", `{"prompt":"cat"}`},
		}
		for _, tc := range cases {
			var body io.Reader
			if tc.body != "" {
				body = strings.NewReader(tc.body)
			}
			req := httptest.NewRequest(tc.method, "http://api.example.test"+tc.path, body)
			req.Header.Set("Origin", evilOrigin)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != http.StatusForbidden {
				t.Errorf("%s %s: status = %d, want 403", tc.method, tc.path, w.Code)
			}
			if got := w.Header().Get("Access-Control-Allow-Origin"); got != "" {
				t.Errorf("%s %s: unexpected Access-Control-Allow-Origin = %q", tc.method, tc.path, got)
			}
			if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "same-origin" {
				t.Errorf("%s %s: Cross-Origin-Resource-Policy = %q, want same-origin", tc.method, tc.path, got)
			}
		}
	})

	t.Run("same_origin_without_origin_header_omits_acao_and_keeps_corp", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://api.example.test/api/config", nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", w.Code)
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Errorf("Access-Control-Allow-Origin = %q, want empty", got)
		}
		if got := w.Header().Get("Vary"); !strings.Contains(got, "Origin") {
			t.Errorf("Vary = %q, want Origin", got)
		}
		if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "same-origin" {
			t.Errorf("Cross-Origin-Resource-Policy = %q, want same-origin", got)
		}
	})

	t.Run("health_keeps_same_origin_corp_without_cors_headers", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://api.example.test/health", nil)
		req.Header.Set("Origin", allowedOrigin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", w.Code)
		}
		if got := w.Header().Get("Cross-Origin-Resource-Policy"); got != "same-origin" {
			t.Errorf("Cross-Origin-Resource-Policy = %q, want same-origin", got)
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Errorf("Access-Control-Allow-Origin = %q, want empty", got)
		}
	})
}

func TestAppVersion(t *testing.T) {
	origVersion, origCommit := version, commit
	t.Cleanup(func() {
		version, commit = origVersion, origCommit
	})

	version = ""
	if got := appVersion(); !strings.HasPrefix(got, "v") {
		t.Errorf("embedded appVersion() = %q, want v-prefixed SemVer", got)
	}

	version = "1.2.3"
	if got := appVersion(); got != "v1.2.3" {
		t.Errorf("appVersion(1.2.3) = %q, want v1.2.3", got)
	}

	version = "v2.0.0"
	if got := appVersion(); got != "v2.0.0" {
		t.Errorf("appVersion(v2.0.0) = %q, want v2.0.0", got)
	}

	commit = ""
	t.Setenv("APP_COMMIT", "ABCDEF1234567890")
	if got := appCommit(); got != "abcdef1" {
		t.Errorf("appCommit(env) = %q, want abcdef1", got)
	}

	t.Setenv("APP_COMMIT", "not-hex-commit!")
	if got := shortHexCommit("not-hex-commit!"); got != "" {
		t.Errorf("shortHexCommit(invalid) = %q, want empty", got)
	}

	commit = "0123456789ab"
	if got := appCommit(); got != "0123456789ab" {
		t.Errorf("appCommit(ldflag) = %q, want 0123456789ab", got)
	}

	// /api/config exposes version and commit.
	version = "0.1.0"
	commit = "a1b2c3d"
	h := newMux(config{distDir: t.TempDir(), authMode: authModeBYOK}, &imageService{}, &liveBridge{})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/config", nil))
	var resp clientConfigResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal /api/config: %v", err)
	}
	if resp.Version != "v0.1.0" || resp.Commit != "a1b2c3d" {
		t.Errorf("/api/config version/commit = (%q, %q), want (v0.1.0, a1b2c3d)", resp.Version, resp.Commit)
	}
}

func TestNormalizeSessionID_AndLogging(t *testing.T) {
	for _, tc := range []struct {
		in, want string
	}{
		{"A1B2C3D4", "a1b2c3d4"},
		{"deadbeef01234567", "deadbeef01234567"},
		{"short77", ""},
		{"0123456789abcdef0", ""},
		{"bad-char!", ""},
		{"", ""},
	} {
		if got := normalizeSessionID(tc.in); got != tc.want {
			t.Errorf("normalizeSessionID(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prev)

	h := newMux(config{distDir: t.TempDir()}, &imageService{}, &liveBridge{})
	req := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(`{"tool":"crop_image","caller":"other_agent","ok":true,"ms":18,"sid":"CAFEBABE"}`))
	req.Header.Set("Origin", "http://example.test")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", w.Code)
	}
	var entry map[string]any
	if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
		t.Fatalf("unmarshal log: %v", err)
	}
	if entry["sid"] != "cafebabe" {
		t.Errorf("logged sid = %v, want cafebabe", entry["sid"])
	}

	// Malformed sid is silently omitted (no log injection).
	buf.Reset()
	reqBad := httptest.NewRequest(http.MethodPost, "http://example.test/api/telemetry", strings.NewReader(`{"tool":"crop_image","caller":"app","ok":true,"ms":5,"sid":"../evil"}`))
	reqBad.Header.Set("Origin", "http://example.test")
	wBad := httptest.NewRecorder()
	h.ServeHTTP(wBad, reqBad)
	if wBad.Code != http.StatusNoContent {
		t.Fatalf("bad sid status = %d, want 204", wBad.Code)
	}
	var badEntry map[string]any
	if err := json.Unmarshal(buf.Bytes(), &badEntry); err != nil {
		t.Fatalf("unmarshal log: %v", err)
	}
	if _, exists := badEntry["sid"]; exists {
		t.Errorf("malformed sid should be omitted, got %v", badEntry["sid"])
	}
}

func TestImage401InvalidAPIKey(t *testing.T) {
	img := &imageService{
		authMode:       authModeBYOK,
		allowClientKey: true,
		model:          "gemini-nano-banana-2.1",
		generateForKey: func(_ context.Context, _, _ string, _ []*genai.Part, _ string) (*genai.Blob, error) {
			return nil, errors.New("Error 400, Message: API key not valid. Please pass a valid API key., Reason: API_KEY_INVALID")
		},
	}
	h := newMux(config{distDir: t.TempDir(), authMode: authModeBYOK}, img, &liveBridge{authMode: authModeBYOK, allowClientKey: true})
	req := httptest.NewRequest(http.MethodPost, "http://example.test/api/images/generate", strings.NewReader(`{"prompt":"cat"}`))
	req.Header.Set("Origin", "http://example.test")
	req.Header.Set("X-Gemini-Api-Key", "AIza-revoked-key")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (%s)", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "Invalid or expired Gemini API key") {
		t.Errorf("body = %q, want invalid API key message", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "API_KEY_INVALID") || strings.Contains(w.Body.String(), "AIza-revoked-key") {
		t.Errorf("body leaked raw upstream detail or secret: %q", w.Body.String())
	}
}

func TestImageSearchGrounding(t *testing.T) {
	t.Run("buildImageGenerateConfig_default_has_no_tools", func(t *testing.T) {
		cfg := buildImageGenerateConfig(imageGenerateOptions{AspectRatio: "16:9"})
		if cfg.ImageConfig == nil || cfg.ImageConfig.AspectRatio != "16:9" {
			t.Fatalf("ImageConfig = %+v, want 16:9", cfg.ImageConfig)
		}
		if len(cfg.Tools) != 0 {
			t.Errorf("Tools = %+v, want empty when GroundWithSearch is false", cfg.Tools)
		}
	})

	t.Run("buildImageGenerateConfig_ground_with_search_enables_web_and_image_search", func(t *testing.T) {
		cfg := buildImageGenerateConfig(imageGenerateOptions{AspectRatio: "1:1", GroundWithSearch: true})
		if len(cfg.Tools) != 1 || cfg.Tools[0].GoogleSearch == nil || cfg.Tools[0].GoogleSearch.SearchTypes == nil {
			t.Fatalf("Tools = %+v, want GoogleSearch with SearchTypes", cfg.Tools)
		}
		st := cfg.Tools[0].GoogleSearch.SearchTypes
		if st.WebSearch == nil || st.ImageSearch == nil {
			t.Errorf("SearchTypes = %+v, want both WebSearch and ImageSearch enabled", st)
		}
	})

	t.Run("http_generate_forwards_ground_with_search_and_returns_grounded_flag", func(t *testing.T) {
		var gotOpts imageGenerateOptions
		svc := &imageService{
			authMode:       authModeBYOK,
			allowClientKey: true,
			model:          "gemini-nano-banana-2.1",
			generateWithOpts: func(_ context.Context, _, _ string, _ []*genai.Part, opts imageGenerateOptions) (imageGenerateResult, error) {
				gotOpts = opts
				return imageGenerateResult{
					Blob:            &genai.Blob{MIMEType: "image/png", Data: []byte("fake-png")},
					Grounded:        opts.GroundWithSearch,
					GroundingChunks: 3,
				}, nil
			},
		}
		req := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"Sagrada Familia","ground_with_search":true}`))
		req.Header.Set("X-Gemini-Api-Key", "AIza-test")
		w := httptest.NewRecorder()
		svc.handleGenerate(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d (%s)", w.Code, w.Body.String())
		}
		if !gotOpts.GroundWithSearch {
			t.Error("GroundWithSearch = false, want true")
		}
		var out imageResponse
		if err := json.NewDecoder(w.Body).Decode(&out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if !out.Grounded {
			t.Errorf("response grounded = false, want true")
		}
	})
}

func TestStructuredTelemetryAdditions(t *testing.T) {
	t.Run("page_loaded_emitted_for_browser_config_fetch_and_omitted_for_bare_curl", func(t *testing.T) {
		var buf bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
		defer slog.SetDefault(prev)

		h := newMux(
			config{distDir: t.TempDir(), authMode: authModeBYOK, liveModel: "gemini-live-1"},
			&imageService{authMode: authModeBYOK, allowClientKey: true},
			&liveBridge{authMode: authModeBYOK, allowClientKey: true, backend: backendGeminiAPI, model: "gemini-live-1"},
		)

		// Bare curl /api/config without sid or surface must not inflate page_loaded.
		wBare := httptest.NewRecorder()
		h.ServeHTTP(wBare, httptest.NewRequest(http.MethodGet, "http://example.test/api/config", nil))
		if wBare.Code != http.StatusOK {
			t.Fatalf("bare status = %d", wBare.Code)
		}
		if buf.Len() != 0 {
			t.Errorf("bare /api/config unexpectedly logged: %s", buf.String())
		}

		// Browser page load with valid sid + allowlisted surface logs page_loaded.
		req := httptest.NewRequest(http.MethodGet, "http://example.test/api/config", nil)
		req.Header.Set("Origin", "http://example.test")
		req.Header.Set(sessionIDHeader, "a1b2c3d4")
		req.Header.Set(webmcpSurfaceHeader, "document.modelContext")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("browser status = %d", w.Code)
		}
		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v (%s)", err, buf.String())
		}
		if entry["event"] != "page_loaded" || entry["sid"] != "a1b2c3d4" || entry["surface"] != "document.modelContext" {
			t.Errorf("log entry = %+v, want page_loaded/a1b2c3d4/document.modelContext", entry)
		}

		// Spoofed/unknown surface header is normalized to "unknown" when sid is valid.
		buf.Reset()
		reqSpoof := httptest.NewRequest(http.MethodGet, "http://example.test/api/config", nil)
		reqSpoof.Header.Set("Origin", "http://example.test")
		reqSpoof.Header.Set(sessionIDHeader, "deadbeef")
		reqSpoof.Header.Set(webmcpSurfaceHeader, "evil\ninjected")
		wSpoof := httptest.NewRecorder()
		h.ServeHTTP(wSpoof, reqSpoof)
		var spoofEntry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &spoofEntry); err != nil {
			t.Fatalf("unmarshal spoof log: %v", err)
		}
		if spoofEntry["surface"] != "unknown" {
			t.Errorf("spoofed surface = %v, want unknown", spoofEntry["surface"])
		}
	})

	t.Run("image_bad_request_and_failure_reasons", func(t *testing.T) {
		var buf bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelWarn})))
		defer slog.SetDefault(prev)

		svc := &imageService{
			authMode:       authModeBYOK,
			allowClientKey: true,
			model:          "gemini-nano-banana-2.1",
			generateForKey: func(_ context.Context, _, _ string, _ []*genai.Part, _ string) (*genai.Blob, error) {
				return nil, context.DeadlineExceeded
			},
		}
		reqBad := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"cat","aspect_ratio":"21:9","quality":"fast"}`))
		reqBad.Header.Set(sessionIDHeader, "1234abcd")
		wBad := httptest.NewRecorder()
		svc.handleGenerate(wBad, reqBad)
		if wBad.Code != http.StatusBadRequest {
			t.Fatalf("bad aspect status = %d, want 400", wBad.Code)
		}
		var badEntry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &badEntry); err != nil {
			t.Fatalf("unmarshal bad log: %v", err)
		}
		if badEntry["event"] != "image_bad_request" || badEntry["reason"] != "unsupported_aspect_ratio" || badEntry["sid"] != "1234abcd" {
			t.Errorf("bad log = %+v", badEntry)
		}

		buf.Reset()
		reqTimeout := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"cat"}`))
		reqTimeout.Header.Set(apiKeyHeader, "AIza-test")
		wTimeout := httptest.NewRecorder()
		svc.handleGenerate(wTimeout, reqTimeout)
		if wTimeout.Code != http.StatusBadGateway {
			t.Fatalf("timeout status = %d, want 502", wTimeout.Code)
		}
		var errEntry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &errEntry); err != nil {
			t.Fatalf("unmarshal timeout log: %v", err)
		}
		if errEntry["event"] != "image_call_failed" || errEntry["reason"] != "timeout" {
			t.Errorf("timeout log = %+v, want image_call_failed/timeout", errEntry)
		}

		if got := classifyUpstreamFailure(errors.New("API_KEY_INVALID")); got != "invalid_api_key" {
			t.Errorf("classifyUpstreamFailure(invalid key) = %q", got)
		}
		if got := classifyUpstreamFailure(context.Canceled); got != "canceled" {
			t.Errorf("classifyUpstreamFailure(canceled) = %q", got)
		}
		if got := classifyUpstreamFailure(errors.New("503 unavailable")); got != "upstream_error" {
			t.Errorf("classifyUpstreamFailure(503) = %q", got)
		}
	})

	t.Run("config_and_preflight_rate_limits_hsts_and_truncated_origin_logs", func(t *testing.T) {
		var buf bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelWarn})))
		defer slog.SetDefault(prev)

		h := newMux(
			config{distDir: t.TempDir(), authMode: authModeBYOK, liveModel: "gemini-live-1"},
			&imageService{authMode: authModeBYOK, allowClientKey: true},
			&liveBridge{authMode: authModeBYOK, allowClientKey: true, backend: backendGeminiAPI, model: "gemini-live-1"},
		)

		// HTTPS proxy header emits HSTS and rejects plaintext http:// same-host Origin.
		reqTLS := httptest.NewRequest(http.MethodGet, "http://example.test/api/config", nil)
		reqTLS.Header.Set("X-Forwarded-Proto", "https")
		reqTLS.Header.Set("Origin", "http://example.test")
		wTLS := httptest.NewRecorder()
		h.ServeHTTP(wTLS, reqTLS)
		if wTLS.Code != http.StatusForbidden {
			t.Fatalf("http origin on https request status = %d, want 403", wTLS.Code)
		}
		if got := wTLS.Header().Get("Strict-Transport-Security"); !strings.Contains(got, "max-age=") {
			t.Errorf("Strict-Transport-Security = %q, want max-age", got)
		}

		// Oversized hostile Origin header is truncated in warning logs.
		buf.Reset()
		hugeOrigin := "https://" + strings.Repeat("a", 500) + ".evil"
		reqHuge := httptest.NewRequest(http.MethodOptions, "http://example.test/api/config", nil)
		reqHuge.Header.Set("Origin", hugeOrigin)
		reqHuge.RemoteAddr = "198.51.100.91:1234"
		wHuge := httptest.NewRecorder()
		h.ServeHTTP(wHuge, reqHuge)
		if wHuge.Code != http.StatusForbidden {
			t.Fatalf("huge origin status = %d, want 403", wHuge.Code)
		}
		var entry map[string]any
		if err := json.Unmarshal(buf.Bytes(), &entry); err != nil {
			t.Fatalf("unmarshal log: %v", err)
		}
		if loggedOrigin, _ := entry["origin"].(string); len(loggedOrigin) > 140 {
			t.Errorf("logged origin length = %d, want truncated <= 140", len(loggedOrigin))
		}

		// Single IP flooding GET /api/config hits 429 rate limit.
		got429 := false
		for i := 0; i < 40; i++ {
			req := httptest.NewRequest(http.MethodGet, "http://example.test/api/config", nil)
			req.RemoteAddr = "198.51.100.92:1234"
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code == http.StatusTooManyRequests {
				got429 = true
				break
			}
		}
		if !got429 {
			t.Error("expected GET /api/config flood from single IP to return 429")
		}
	})
}

func TestExtractImageGrounding(t *testing.T) {
	if got := extractImageGrounding(nil); got != nil {
		t.Fatalf("extractImageGrounding(nil) = %+v, want nil", got)
	}
	if got := extractImageGrounding(&genai.GroundingMetadata{}); got != nil {
		t.Fatalf("extractImageGrounding(empty) = %+v, want nil", got)
	}

	gm := &genai.GroundingMetadata{
		WebSearchQueries: []string{"  Sagrada Familia facade  ", "sagrada familia facade", "Gaudi Barcelona"},
		ImageSearchQueries: []string{
			"q1", "q2", "q3", "q4", "q5", "q6", "q7-dropped",
		},
		GroundingChunks: []*genai.GroundingChunk{
			nil,
			{Web: &genai.GroundingChunkWeb{Title: "Sagrada Familia", URI: "https://sagradafamilia.org/en/", Domain: "sagradafamilia.org"}},
			{Web: &genai.GroundingChunkWeb{Title: "Duplicate", URI: "https://sagradafamilia.org/en/"}},
			{Web: &genai.GroundingChunkWeb{Title: "XSS attempt", URI: "javascript:alert(1)"}},
			{Web: &genai.GroundingChunkWeb{Title: "Data URI", URI: "data:text/html,hi"}},
			{Web: &genai.GroundingChunkWeb{Title: "Relative", URI: "/local/path"}},
			{Image: &genai.GroundingChunkImage{Title: "Arch Photo", SourceURI: "https://example.com/arch", ImageURI: "https://cdn.example.com/arch.jpg"}},
			{Image: &genai.GroundingChunkImage{Domain: "images.example.org", ImageURI: "https://images.example.org/pic.png"}},
		},
	}

	got := extractImageGrounding(gm)
	if got == nil {
		t.Fatal("extractImageGrounding returned nil, want populated grounding")
	}
	if len(got.WebQueries) != 2 || got.WebQueries[0] != "Sagrada Familia facade" || got.WebQueries[1] != "Gaudi Barcelona" {
		t.Errorf("WebQueries = %#v", got.WebQueries)
	}
	if len(got.ImageQueries) != maxGroundingQueries {
		t.Errorf("ImageQueries len = %d, want %d", len(got.ImageQueries), maxGroundingQueries)
	}
	if len(got.Sources) != 3 {
		t.Fatalf("Sources = %#v, want 3 sanitized deduplicated HTTP(S) sources", got.Sources)
	}
	if got.Sources[0].URI != "https://sagradafamilia.org/en/" || got.Sources[0].Title != "Sagrada Familia" {
		t.Errorf("Sources[0] = %+v", got.Sources[0])
	}
	if got.Sources[1].URI != "https://example.com/arch" || got.Sources[1].Title != "Arch Photo" {
		t.Errorf("Sources[1] = %+v", got.Sources[1])
	}
	if got.Sources[2].URI != "https://images.example.org/pic.png" || got.Sources[2].Title != "images.example.org" {
		t.Errorf("Sources[2] = %+v", got.Sources[2])
	}
}

func TestImageGenerate_ReturnsGrounding(t *testing.T) {
	svc := &imageService{
		authMode:       authModeBYOK,
		allowClientKey: true,
		model:          "gemini-nano-banana-2.1",
		generateWithOpts: func(_ context.Context, _ string, _ string, _ []*genai.Part, opts imageGenerateOptions) (imageGenerateResult, error) {
			if !opts.GroundWithSearch {
				t.Errorf("GroundWithSearch = false, want true")
			}
			return imageGenerateResult{
				Blob:            &genai.Blob{MIMEType: "image/png", Data: []byte("png-bytes")},
				Grounded:        true,
				GroundingChunks: 1,
				Grounding: &imageGrounding{
					WebQueries: []string{"Golden Gate Bridge"},
					Sources:    []imageGroundingSource{{Title: "NPS", URI: "https://www.nps.gov/goga"}},
				},
			}, nil
		},
	}
	req := httptest.NewRequest(http.MethodPost, "/api/images/generate", strings.NewReader(`{"prompt":"Golden Gate Bridge","ground_with_search":true}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(apiKeyHeader, "AIza-test-key")
	w := httptest.NewRecorder()
	svc.handleGenerate(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body.String())
	}
	var resp imageResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if !resp.Grounded || resp.Grounding == nil || len(resp.Grounding.Sources) != 1 || resp.Grounding.Sources[0].URI != "https://www.nps.gov/goga" {
		t.Errorf("resp = %+v, want grounded with NPS source", resp)
	}
}

func TestLiveConnectError_UsesLivebridgeClassifier(t *testing.T) {
	live := &liveBridge{
		authMode:  authModeGeminiAPI,
		backend:   backendGeminiAPI,
		model:     "gemini-live-1",
		sessions:  newSessionLimiter(4, 2),
		connector: &failingConnector{err: errors.New("429 RESOURCE_EXHAUSTED: quota exceeded")},
	}
	srv := httptest.NewServer(http.HandlerFunc(live.handle))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if err := conn.WriteJSON(setupMessage{Voice: "Callirrhoe"}); err != nil {
		t.Fatalf("write setup: %v", err)
	}

	var errFrame map[string]any
	if err := conn.ReadJSON(&errFrame); err != nil {
		t.Fatalf("read error frame: %v", err)
	}
	if errFrame["type"] != "error" || errFrame["code"] != "connect_failed" {
		t.Errorf("errFrame = %+v, want connect_failed error", errFrame)
	}
	_, _, closeErr := conn.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(closeErr, &ce) {
		t.Fatalf("expected CloseError, got %v", closeErr)
	}
	if ce.Code != websocket.CloseTryAgainLater {
		t.Errorf("close code = %d, want %d (TryAgainLater)", ce.Code, websocket.CloseTryAgainLater)
	}
}
