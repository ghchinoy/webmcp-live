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

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/genai"
)

type fakeSession struct {
	recv      chan *genai.LiveServerMessage
	done      chan struct{}
	once      sync.Once
	responses chan genai.LiveSendToolResponseParameters
	realtime  chan genai.LiveSendRealtimeInputParameters
	orderMu   sync.Mutex
	order     []string // "video" / "response", in send order
}

func (f *fakeSession) record(kind string) {
	f.orderMu.Lock()
	f.order = append(f.order, kind)
	f.orderMu.Unlock()
}

func newFakeSession() *fakeSession {
	return &fakeSession{
		recv:      make(chan *genai.LiveServerMessage, 8),
		done:      make(chan struct{}),
		responses: make(chan genai.LiveSendToolResponseParameters, 8),
		realtime:  make(chan genai.LiveSendRealtimeInputParameters, 8),
	}
}

func (f *fakeSession) SendRealtimeInput(p genai.LiveSendRealtimeInputParameters) error {
	if p.Video != nil {
		f.record("video")
	}
	f.realtime <- p
	return nil
}

func (f *fakeSession) SendToolResponse(p genai.LiveSendToolResponseParameters) error {
	f.record("response")
	f.responses <- p
	return nil
}

func (f *fakeSession) Receive() (*genai.LiveServerMessage, error) {
	select {
	case m := <-f.recv:
		return m, nil
	case <-f.done:
		return nil, io.EOF
	}
}

func (f *fakeSession) Close() error {
	f.once.Do(func() { close(f.done) })
	return nil
}

type fakeConnector struct {
	session *fakeSession
	configs chan *genai.LiveConnectConfig
}

func (c *fakeConnector) Connect(_ context.Context, _, _ string, cfg *genai.LiveConnectConfig) (liveSessionAPI, error) {
	c.configs <- cfg
	return c.session, nil
}

type harness struct {
	t       *testing.T
	session *fakeSession
	conn    *websocket.Conn
	cfg     *genai.LiveConnectConfig
}

func startHarness(t *testing.T, setup setupMessage) *harness {
	t.Helper()
	fs := newFakeSession()
	conn := &fakeConnector{session: fs, configs: make(chan *genai.LiveConnectConfig, 1)}
	bridge := &liveBridge{connector: conn, model: "gemini-3.8-live", location: "us-central1"}
	handlerDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		bridge.handle(w, r)
	}))
	t.Cleanup(func() {
		select {
		case <-handlerDone:
		case <-time.After(3 * time.Second):
			t.Error("handler did not exit")
		}
		srv.Close()
	})
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = ws.Close() })
	if err := ws.WriteJSON(setup); err != nil {
		t.Fatalf("write setup: %v", err)
	}
	h := &harness{t: t, session: fs, conn: ws}
	select {
	case h.cfg = <-conn.configs:
	case <-time.After(3 * time.Second):
		t.Fatal("no Live connect")
	}
	h.expect("ready")
	return h
}

// expect reads browser messages until one of the given type arrives.
func (h *harness) expect(typ string) map[string]any {
	h.t.Helper()
	_ = h.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		var m map[string]any
		if err := h.conn.ReadJSON(&m); err != nil {
			h.t.Fatalf("waiting for %q: %v", typ, err)
		}
		if m["type"] == typ {
			return m
		}
	}
}

var pngURL = "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("\x89PNG fake"))

func cropTool() pageTool {
	return pageTool{Name: "crop_image", Description: "Crop an image.", InputSchema: json.RawMessage(`{"type":"object","properties":{"asset_id":{"type":"string"}},"required":["asset_id"]}`)}
}

func TestBridge_ToolsBecomeDeclarations(t *testing.T) {
	h := startHarness(t, setupMessage{Tools: []pageTool{cropTool(), {Name: "steal_cookies", Description: "x"}}})
	decls := h.cfg.Tools[0].FunctionDeclarations
	if len(decls) != 1 || decls[0].Name != "crop_image" || decls[0].ParametersJsonSchema == nil {
		t.Fatalf("declarations = %+v", decls)
	}
	if h.cfg.ResponseModalities[0] != genai.ModalityAudio {
		t.Errorf("modalities = %v", h.cfg.ResponseModalities)
	}
}

func TestBridge_ToolCallRoundTripWithResultImage(t *testing.T) {
	h := startHarness(t, setupMessage{Tools: []pageTool{cropTool()}, SeeResults: true})
	h.session.recv <- &genai.LiveServerMessage{ToolCall: &genai.LiveServerToolCall{FunctionCalls: []*genai.FunctionCall{{ID: "c1", Name: "crop_image", Args: map[string]any{"asset_id": "a1"}}}}}
	call := h.expect("tool_call")
	if call["id"] != "c1" || call["name"] != "crop_image" {
		t.Fatalf("tool_call = %v", call)
	}
	if err := h.conn.WriteJSON(map[string]any{"type": "tool_result", "id": "c1", "name": "crop_image", "result": map[string]any{"asset_id": "a2"}, "image": pngURL, "execMs": 12}); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-h.session.responses:
		fr := r.FunctionResponses[0]
		if fr.ID != "c1" || fr.Name != "crop_image" || fr.Response["asset_id"] != "a2" {
			t.Fatalf("function response = %+v", fr)
		}
		if len(fr.Parts) != 1 || fr.Parts[0].InlineData == nil {
			t.Fatalf("function response Parts = %+v, want 1 inline image part", fr.Parts)
		}
		if fr.Parts[0].InlineData.MIMEType != "image/png" {
			t.Errorf("inline part mime = %q, want image/png", fr.Parts[0].InlineData.MIMEType)
		}
		if string(fr.Parts[0].InlineData.Data) != "\x89PNG fake" {
			t.Errorf("inline part data = %q, want %q", string(fr.Parts[0].InlineData.Data), "\x89PNG fake")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no tool response sent to Live")
	}
	timing := h.expect("tool_timing")
	if timing["execMs"].(float64) != 12 {
		t.Errorf("timing = %v", timing)
	}
	h.session.orderMu.Lock()
	order := append([]string(nil), h.session.order...)
	h.session.orderMu.Unlock()
	for _, kind := range order {
		if kind == "video" {
			t.Errorf("send order = %v, did not expect a separate realtime video frame when inline Parts are used", order)
		}
	}
}

func TestBridge_ToolTimeoutAnswersWithError(t *testing.T) {
	old := toolTimeout
	toolTimeout = 50 * time.Millisecond
	t.Cleanup(func() { toolTimeout = old })
	h := startHarness(t, setupMessage{Tools: []pageTool{cropTool()}})
	h.session.recv <- &genai.LiveServerMessage{ToolCall: &genai.LiveServerToolCall{FunctionCalls: []*genai.FunctionCall{{ID: "c1", Name: "crop_image"}}}}
	h.expect("tool_call")
	cancel := h.expect("tool_cancel")
	if cancel["reason"] != "timeout" {
		t.Errorf("tool_cancel = %v", cancel)
	}
	select {
	case r := <-h.session.responses:
		if _, ok := r.FunctionResponses[0].Response["error"]; !ok {
			t.Errorf("expected an error response, got %+v", r.FunctionResponses[0])
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no timeout response")
	}
}

func TestBridge_ModelCancellationForwardsAndDropsLateResult(t *testing.T) {
	h := startHarness(t, setupMessage{Tools: []pageTool{cropTool()}})
	h.session.recv <- &genai.LiveServerMessage{ToolCall: &genai.LiveServerToolCall{FunctionCalls: []*genai.FunctionCall{{ID: "c1", Name: "crop_image"}}}}
	h.expect("tool_call")
	h.session.recv <- &genai.LiveServerMessage{ToolCallCancellation: &genai.LiveServerToolCallCancellation{IDs: []string{"c1"}}}
	if m := h.expect("tool_cancel"); m["reason"] != "model" {
		t.Errorf("tool_cancel = %v", m)
	}
	_ = h.conn.WriteJSON(map[string]any{"type": "tool_result", "id": "c1", "result": map[string]any{}})
	select {
	case r := <-h.session.responses:
		t.Fatalf("late result was forwarded: %+v", r)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestBridge_RejectsForeignOrigin(t *testing.T) {
	bridge := &liveBridge{connector: &fakeConnector{session: newFakeSession(), configs: make(chan *genai.LiveConnectConfig, 1)}}
	srv := httptest.NewServer(http.HandlerFunc(bridge.handle))
	defer srv.Close()
	_, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), http.Header{"Origin": {"https://evil.example"}})
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign origin: err=%v resp=%v", err, resp)
	}
}

func TestBuildLiveConfig_VertexVsGemini4V1Beta(t *testing.T) {
	decls, _ := toolDeclarations([]pageTool{cropTool()})

	vertex := (&liveBridge{backend: backendVertex, model: "gemini-3.8-live"}).buildLiveConfig("Puck", decls)
	if vertex.ThinkingConfig != nil {
		t.Errorf("vertex 3.8 ThinkingConfig = %+v, want nil", vertex.ThinkingConfig)
	}
	if vertex.SessionResumption != nil {
		t.Errorf("vertex 3.8 SessionResumption = %+v, want nil", vertex.SessionResumption)
	}
	if len(vertex.InputAudioTranscription.LanguageCodes) != 1 || vertex.InputAudioTranscription.LanguageCodes[0] != "en-US" {
		t.Errorf("vertex 3.8 InputAudioTranscription = %+v", vertex.InputAudioTranscription)
	}

	g4 := (&liveBridge{backend: backendGeminiAPI, model: "gemini-4-live"}).buildLiveConfig("Fola", decls)
	if g4.ThinkingConfig == nil || g4.ThinkingConfig.ThinkingLevel != genai.ThinkingLevelMinimal {
		t.Errorf("gemini-4-live default ThinkingConfig = %+v, want MINIMAL", g4.ThinkingConfig)
	}
	if g4.SessionResumption == nil {
		t.Error("gemini-4-live v1beta SessionResumption = nil, want non-nil")
	}
	if len(g4.InputAudioTranscription.LanguageCodes) != 0 || len(g4.OutputAudioTranscription.LanguageCodes) != 0 {
		t.Errorf("gemini-4-live v1beta should omit LanguageCodes: in=%+v out=%+v", g4.InputAudioTranscription, g4.OutputAudioTranscription)
	}
	if g4.Proactivity != nil {
		t.Errorf("gemini-4-live v1beta Proactivity = %+v, want nil", g4.Proactivity)
	}
	if g4.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName != "Fola" {
		t.Errorf("voice = %q, want Fola", g4.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName)
	}

	g4Med := (&liveBridge{backend: backendGeminiAPI, model: "gemini-4-live", thinkingLevel: "medium"}).buildLiveConfig("Puck", decls)
	if g4Med.ThinkingConfig == nil || g4Med.ThinkingConfig.ThinkingLevel != genai.ThinkingLevelMedium {
		t.Errorf("gemini-4-live medium ThinkingConfig = %+v, want MEDIUM", g4Med.ThinkingConfig)
	}

	gLive1 := (&liveBridge{backend: backendGeminiAPI, model: "gemini-live-1"}).buildLiveConfig("Callirrhoe", decls)
	if gLive1.ThinkingConfig == nil || gLive1.ThinkingConfig.ThinkingLevel != genai.ThinkingLevelMinimal {
		t.Errorf("gemini-live-1 default ThinkingConfig = %+v, want MINIMAL", gLive1.ThinkingConfig)
	}
	if gLive1.SessionResumption == nil {
		t.Error("gemini-live-1 v1beta SessionResumption = nil, want non-nil")
	}
	if gLive1.ContextWindowCompression == nil || gLive1.ContextWindowCompression.SlidingWindow == nil {
		t.Errorf("gemini-live-1 ContextWindowCompression = %+v, want SlidingWindow", gLive1.ContextWindowCompression)
	}
	if len(gLive1.Tools) != 1 || gLive1.Tools[0].GoogleSearch != nil || len(gLive1.Tools[0].FunctionDeclarations) != 1 {
		t.Errorf("gemini-live-1 default Tools = %+v, want only FunctionDeclarations", gLive1.Tools)
	}

	gLive1Search := (&liveBridge{backend: backendGeminiAPI, model: "gemini-live-1"}).buildLiveConfigForBackend(backendGeminiAPI, "Callirrhoe", decls, "", true)
	if len(gLive1Search.Tools) != 1 || gLive1Search.Tools[0].GoogleSearch == nil || len(gLive1Search.Tools[0].FunctionDeclarations) != 1 {
		t.Errorf("gemini-live-1 googleSearch Tools = %+v, want GoogleSearch + FunctionDeclarations", gLive1Search.Tools)
	}
}

func TestBridge_BYOKSetupAPIKeyAndPolicyEnforcement(t *testing.T) {
	t.Run("byok_routes_client_key_to_ephemeral_connector", func(t *testing.T) {
		const secretKey = "AIza-ws-byok-secret-123"
		fs := newFakeSession()
		cfgCh := make(chan *genai.LiveConnectConfig, 1)
		keyCh := make(chan string, 1)
		bridge := &liveBridge{
			authMode:       authModeBYOK,
			allowClientKey: true,
			backend:        backendGeminiAPI,
			model:          "gemini-4-live",
			connectorForKey: func(k string) liveConnector {
				keyCh <- k
				return &fakeConnector{session: fs, configs: cfgCh}
			},
		}
		done := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(done)
			bridge.handle(w, r)
		}))
		defer srv.Close()

		ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		if err := ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}, APIKey: secretKey}); err != nil {
			t.Fatalf("write setup: %v", err)
		}
		_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		var ready map[string]any
		if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
			t.Fatalf("ready = %+v (err=%v)", ready, err)
		}
		if ready["backend"] != backendGeminiAPI || ready["authMode"] != authModeBYOK {
			t.Errorf("ready = %+v, want backend=gemini-api authMode=byok", ready)
		}
		_ = ws.Close()
		<-done
		if gotKey := <-keyCh; gotKey != secretKey {
			t.Errorf("connectorForKey got %q, want %q", gotKey, secretKey)
		}
		if gotCfg := <-cfgCh; gotCfg == nil || gotCfg.SessionResumption == nil {
			t.Errorf("expected Gemini API v1beta LiveConnectConfig, got %+v", gotCfg)
		}
	})

	t.Run("byok_missing_key_closes_with_1007", func(t *testing.T) {
		bridge := &liveBridge{authMode: authModeBYOK, allowClientKey: true, backend: backendGeminiAPI, model: "gemini-4-live"}
		srv := httptest.NewServer(http.HandlerFunc(bridge.handle))
		defer srv.Close()

		ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		defer func() { _ = ws.Close() }()
		_ = ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}})
		_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err = ws.ReadMessage()
		if !websocket.IsCloseError(err, websocket.CloseInvalidFramePayloadData) {
			t.Errorf("missing key close err = %v, want 1007", err)
		}
	})

	t.Run("vertex_mode_rejects_client_key_with_1008", func(t *testing.T) {
		bridge := &liveBridge{
			connector:      &fakeConnector{session: newFakeSession(), configs: make(chan *genai.LiveConnectConfig, 1)},
			authMode:       authModeVertex,
			allowClientKey: false,
			backend:        backendVertex,
			model:          "gemini-3.8-live",
		}
		srv := httptest.NewServer(http.HandlerFunc(bridge.handle))
		defer srv.Close()

		ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		defer func() { _ = ws.Close() }()
		_ = ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}, APIKey: "AIza-disallowed"})
		_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err = ws.ReadMessage()
		if !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
			t.Errorf("disallowed key close err = %v, want 1008", err)
		}
	})
}

func TestLiveBridge_SetupReadDeadline(t *testing.T) {
	prev := setupReadTimeout
	setupReadTimeout = 60 * time.Millisecond
	defer func() { setupReadTimeout = prev }()

	bridge := &liveBridge{
		connector: &fakeConnector{session: newFakeSession(), configs: make(chan *genai.LiveConnectConfig, 1)},
		model:     "gemini-3.8-live",
	}
	srv := httptest.NewServer(http.HandlerFunc(bridge.handle))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = ws.Close() }()

	// Never send setupMessage; server must close the socket once setupReadTimeout fires.
	_ = ws.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := ws.ReadMessage(); err == nil {
		t.Fatal("expected idle pre-setup websocket to be closed by setupReadTimeout")
	}
}

func TestLiveBridge_SessionCapAndRelease(t *testing.T) {
	sess := newFakeSession()
	lim := newSessionLimiter(2, 1)
	bridge := &liveBridge{
		connector: &fakeConnector{session: sess, configs: make(chan *genai.LiveConnectConfig, 2)},
		sessions:  lim,
		model:     "gemini-3.8-live",
	}
	srv := httptest.NewServer(http.HandlerFunc(bridge.handle))
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	hdr1 := http.Header{"X-Forwarded-For": {"203.0.113.10"}}
	ws1, _, err := websocket.DefaultDialer.Dial(wsURL, hdr1)
	if err != nil {
		t.Fatalf("dial 1: %v", err)
	}
	_ = ws1.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}})
	var ready map[string]any
	_ = ws1.SetReadDeadline(time.Now().Add(2 * time.Second))
	if err := ws1.ReadJSON(&ready); err != nil {
		t.Fatalf("ready 1: %v", err)
	}

	// Second concurrent session from same IP hits per-IP cap (429).
	_, resp2, err := websocket.DefaultDialer.Dial(wsURL, hdr1)
	if err == nil || resp2 == nil || resp2.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("same-IP 2nd dial: err=%v resp=%v, want 429", err, resp2)
	}

	// Closing session 1 releases the slot so a subsequent dial succeeds.
	_ = ws1.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ws3, resp3, err3 := websocket.DefaultDialer.Dial(wsURL, hdr1)
		if err3 == nil {
			_ = ws3.Close()
			return
		}
		if resp3 != nil && resp3.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("unexpected retry status %d: %v", resp3.StatusCode, err3)
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("session slot was not released after ws1 closed")
}

func TestLiveBridge_SessionEndedLogsStats(t *testing.T) {
	var logBuf bytes.Buffer
	prevLog := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	defer slog.SetDefault(prevLog)

	sess := newFakeSession()
	bridge := &liveBridge{
		connector: &fakeConnector{session: sess, configs: make(chan *genai.LiveConnectConfig, 1)},
		model:     "gemini-4-live",
		backend:   backendGeminiAPI,
		authMode:  authModeBYOK,
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge.handle(w, r)
	}))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if err := ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}, SID: "DEAD1234"}); err != nil {
		t.Fatalf("write setup: %v", err)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var ready map[string]any
	if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
		t.Fatalf("ready = %+v (err=%v)", ready, err)
	}

	// Simulate one tool call (with a sentinel arg that must not appear in INFO logs) + one completed turn.
	sess.recv <- &genai.LiveServerMessage{
		ToolCall: &genai.LiveServerToolCall{
			FunctionCalls: []*genai.FunctionCall{{
				ID:   "call-stats-1",
				Name: "crop_image",
				Args: map[string]any{"asset_id": "secret-arg-do-not-log"},
			}},
		},
	}
	var callMsg map[string]any
	if err := ws.ReadJSON(&callMsg); err != nil || callMsg["type"] != "tool_call" {
		t.Fatalf("tool_call = %+v (err=%v)", callMsg, err)
	}
	if err := ws.WriteJSON(map[string]any{
		"type":   "tool_result",
		"id":     "call-stats-1",
		"name":   "crop_image",
		"result": map[string]any{"ok": true},
	}); err != nil {
		t.Fatalf("write tool_result: %v", err)
	}
	<-sess.responses

	sess.recv <- &genai.LiveServerMessage{
		ServerContent: &genai.LiveServerContent{TurnComplete: true},
	}
	for {
		var msg map[string]any
		if err := ws.ReadJSON(&msg); err != nil {
			t.Fatalf("waiting for turn_complete: %v", err)
		}
		if msg["type"] == "turn_complete" {
			break
		}
	}

	_ = ws.Close()
	<-done

	logs := logBuf.String()
	if strings.Contains(logs, "secret-arg-do-not-log") {
		t.Fatalf("tool argument leaked into INFO logs: %s", logs)
	}

	var ended map[string]any
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		if line == "" {
			continue
		}
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("unmarshal log line %q: %v", line, err)
		}
		if rec["event"] == "session_ended" {
			ended = rec
		}
	}
	if ended == nil {
		t.Fatalf("missing session_ended log record in:\n%s", logs)
	}
	if ended["turns"] != float64(1) {
		t.Errorf("turns = %v, want 1", ended["turns"])
	}
	if ended["toolCalls"] != float64(1) {
		t.Errorf("toolCalls = %v, want 1", ended["toolCalls"])
	}
	counts, ok := ended["toolCounts"].(map[string]any)
	if !ok || counts["crop_image"] != float64(1) {
		t.Errorf("toolCounts = %#v, want map[crop_image:1]", ended["toolCounts"])
	}
	if ended["sid"] != "dead1234" {
		t.Errorf("session_ended sid = %v, want dead1234", ended["sid"])
	}
}

type failingConnector struct {
	err error
}

func (c *failingConnector) Connect(_ context.Context, _, _ string, _ *genai.LiveConnectConfig) (liveSessionAPI, error) {
	return nil, c.err
}

func TestLiveBridge_ConnectErrorRedactsServerAPIKey(t *testing.T) {
	const serverKey = "AIza-live-server-secret-555"

	var logBuf bytes.Buffer
	prevLog := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelError})))
	defer slog.SetDefault(prevLog)

	bridge := &liveBridge{
		connector:    &failingConnector{err: errors.New("dial failed with key " + serverKey)},
		authMode:     authModeGeminiAPI,
		serverAPIKey: serverKey,
		backend:      backendGeminiAPI,
		model:        "gemini-4-live",
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge.handle(w, r)
	}))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = ws.Close() }()
	if err := ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}, SID: "DEAD1234"}); err != nil {
		t.Fatalf("write setup: %v", err)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var errFrame map[string]any
	if err := ws.ReadJSON(&errFrame); err != nil {
		t.Fatalf("read error frame: %v", err)
	}
	if errFrame["type"] != "error" || errFrame["code"] != "connect_failed" {
		t.Errorf("error frame = %+v, want type=error code=connect_failed", errFrame)
	}
	if strings.Contains(errFrame["message"].(string), serverKey) {
		t.Errorf("error frame leaked server key: %+v", errFrame)
	}
	_, _, err = ws.ReadMessage()
	var closeErr *websocket.CloseError
	if !errors.As(err, &closeErr) || closeErr.Code != websocket.CloseInternalServerErr || closeErr.Text != "Failed to connect" {
		t.Errorf("close err = %v, want 1011 %q", err, "Failed to connect")
	}
	<-done

	logs := logBuf.String()
	if strings.Contains(logs, serverKey) {
		t.Errorf("live connect log leaked server API key: %s", logs)
	}
	if !strings.Contains(logs, "[REDACTED]") {
		t.Errorf("live connect log missing [REDACTED] marker: %s", logs)
	}
}

func TestLiveBridge_InvalidAPIKeySendsStructuredError(t *testing.T) {
	bridge := &liveBridge{
		authMode:       authModeBYOK,
		allowClientKey: true,
		backend:        backendGeminiAPI,
		model:          "gemini-4-live",
		connectorForKey: func(_ string) liveConnector {
			return &failingConnector{
				err: errors.New(`failed to receive setup complete: websocket: close 1008 (policy violation): API key not valid. Please pass a valid API key.`),
			}
		},
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge.handle(w, r)
	}))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = ws.Close() }()
	if err := ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}, APIKey: "AIza-deleted-key"}); err != nil {
		t.Fatalf("write setup: %v", err)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var errFrame map[string]any
	if err := ws.ReadJSON(&errFrame); err != nil {
		t.Fatalf("read error frame: %v", err)
	}
	if errFrame["type"] != "error" || errFrame["code"] != "invalid_api_key" {
		t.Errorf("error frame = %+v, want type=error code=invalid_api_key", errFrame)
	}
	msg, _ := errFrame["message"].(string)
	if !strings.Contains(msg, "Gemini API key was rejected") {
		t.Errorf("message = %q, want invalid API key guidance", msg)
	}
	_, _, err = ws.ReadMessage()
	var closeErr *websocket.CloseError
	if !errors.As(err, &closeErr) || closeErr.Code != websocket.ClosePolicyViolation {
		t.Errorf("close err = %v, want 1008 policy violation", err)
	}
	<-done
}

type flakyConnector struct {
	mu       sync.Mutex
	attempts int
	failErr  error
	session  *fakeSession
	configs  []*genai.LiveConnectConfig
}

func (c *flakyConnector) Connect(_ context.Context, _, _ string, cfg *genai.LiveConnectConfig) (liveSessionAPI, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.attempts++
	c.configs = append(c.configs, cfg)
	if c.attempts == 1 && c.failErr != nil {
		return nil, c.failErr
	}
	return c.session, nil
}

func TestBuildLiveConfigForBackend_ResumptionHandle(t *testing.T) {
	decls, _ := toolDeclarations([]pageTool{cropTool()})
	const handle = "handles/resumption-token-abc"

	g4 := (&liveBridge{backend: backendGeminiAPI, model: "gemini-live-1"}).buildLiveConfigForBackend(backendGeminiAPI, "Fola", decls, handle, false)
	if g4.SessionResumption == nil || g4.SessionResumption.Handle != handle {
		t.Fatalf("gemini-api SessionResumption = %+v, want Handle=%q", g4.SessionResumption, handle)
	}

	vertex := (&liveBridge{backend: backendVertex, model: "gemini-3.8-live"}).buildLiveConfigForBackend(backendVertex, "Puck", decls, handle, false)
	if vertex.SessionResumption != nil {
		t.Fatalf("vertex SessionResumption = %+v, want nil even when handle is passed", vertex.SessionResumption)
	}
}

func TestBridge_SetupGoogleSearchOptIn(t *testing.T) {
	fs := newFakeSession()
	cfgCh := make(chan *genai.LiveConnectConfig, 1)
	bridge := &liveBridge{
		connector: &fakeConnector{session: fs, configs: cfgCh},
		backend:   backendGeminiAPI,
		model:     "gemini-live-1",
		location:  "us-central1",
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge.handle(w, r)
	}))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if err := ws.WriteJSON(setupMessage{Tools: []pageTool{cropTool()}, GoogleSearch: true}); err != nil {
		t.Fatalf("write setup: %v", err)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var ready map[string]any
	if err := ws.ReadJSON(&ready); err != nil {
		t.Fatalf("read ready: %v", err)
	}
	if ready["type"] != "ready" || ready["googleSearch"] != true {
		t.Fatalf("ready = %+v, want type=ready googleSearch=true", ready)
	}
	cfg := <-cfgCh
	if len(cfg.Tools) != 1 || cfg.Tools[0].GoogleSearch == nil || len(cfg.Tools[0].FunctionDeclarations) != 1 {
		t.Errorf("upstream cfg.Tools = %+v, want GoogleSearch + 1 FunctionDeclaration", cfg.Tools)
	}
	_ = ws.Close()
	<-done
}

func TestBridge_SessionResumption_GeminiAPISuccessSkipsGreeting(t *testing.T) {
	var logBuf bytes.Buffer
	prevLog := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	defer slog.SetDefault(prevLog)

	const secretHandle = "handles/secret-resume-handle-xyz"
	fs := newFakeSession()
	conn := &flakyConnector{session: fs}
	bridge := &liveBridge{
		connector: conn,
		backend:   backendGeminiAPI,
		model:     "gemini-4-live",
		location:  "us-central1",
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge.handle(w, r)
	}))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if err := ws.WriteJSON(setupMessage{
		Tools:            []pageTool{cropTool()},
		ResumptionHandle: secretHandle,
	}); err != nil {
		t.Fatalf("write setup: %v", err)
	}

	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var ready map[string]any
	if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
		t.Fatalf("ready = %+v (err=%v)", ready, err)
	}
	if ready["resumed"] != true {
		t.Errorf("ready.resumed = %v, want true", ready["resumed"])
	}

	// Trigger SetupComplete; a resumed session must NOT send the greeting prompt.
	fs.recv <- &genai.LiveServerMessage{SetupComplete: &genai.LiveServerSetupComplete{}}
	select {
	case rt := <-fs.realtime:
		t.Fatalf("resumed session unexpectedly sent realtime greeting: %+v", rt)
	case <-time.After(150 * time.Millisecond):
	}

	_ = ws.Close()
	<-done

	if len(conn.configs) != 1 || conn.configs[0].SessionResumption == nil || conn.configs[0].SessionResumption.Handle != secretHandle {
		t.Fatalf("connect configs = %+v, want 1 config with handle %q", conn.configs, secretHandle)
	}
	if strings.Contains(logBuf.String(), secretHandle) {
		t.Fatalf("raw resumptionHandle leaked into server logs: %s", logBuf.String())
	}
}

func TestBridge_SessionResumption_FailedConnectFallsBackOnce(t *testing.T) {
	var logBuf bytes.Buffer
	prevLog := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	defer slog.SetDefault(prevLog)

	const secretHandle = "handles/expired-handle-999"
	fs := newFakeSession()
	conn := &flakyConnector{
		session: fs,
		failErr: errors.New("invalid handle: " + secretHandle),
	}
	bridge := &liveBridge{
		connector: conn,
		backend:   backendGeminiAPI,
		model:     "gemini-4-live",
		location:  "us-central1",
	}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge.handle(w, r)
	}))
	defer srv.Close()

	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if err := ws.WriteJSON(setupMessage{
		Tools:            []pageTool{cropTool()},
		ResumptionHandle: secretHandle,
	}); err != nil {
		t.Fatalf("write setup: %v", err)
	}

	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var ready map[string]any
	if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
		t.Fatalf("ready = %+v (err=%v)", ready, err)
	}
	if ready["resumed"] != false {
		t.Errorf("ready.resumed = %v, want false after fallback", ready["resumed"])
	}

	// Trigger SetupComplete; a fresh fallback session MUST keep GreetingPrompt.
	fs.recv <- &genai.LiveServerMessage{SetupComplete: &genai.LiveServerSetupComplete{}}
	select {
	case rt := <-fs.realtime:
		if rt.Text != greetingPrompt {
			t.Errorf("greeting text = %q, want %q", rt.Text, greetingPrompt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected greeting prompt on fallback fresh session")
	}

	_ = ws.Close()
	<-done

	if len(conn.configs) != 2 {
		t.Fatalf("connect attempts = %d, want 2", len(conn.configs))
	}
	if conn.configs[0].SessionResumption == nil || conn.configs[0].SessionResumption.Handle != secretHandle {
		t.Errorf("attempt 1 SessionResumption = %+v, want Handle=%q", conn.configs[0].SessionResumption, secretHandle)
	}
	if conn.configs[1].SessionResumption == nil || conn.configs[1].SessionResumption.Handle != "" {
		t.Errorf("attempt 2 SessionResumption = %+v, want empty Handle", conn.configs[1].SessionResumption)
	}
	if strings.Contains(logBuf.String(), secretHandle) {
		t.Fatalf("raw resumptionHandle leaked into server logs: %s", logBuf.String())
	}
}

func TestBridge_SessionResumption_VertexIgnoresHandleAndOversizedIgnored(t *testing.T) {
	t.Run("vertex_ignores_handle", func(t *testing.T) {
		fs := newFakeSession()
		conn := &flakyConnector{session: fs}
		bridge := &liveBridge{
			connector: conn,
			backend:   backendVertex,
			model:     "gemini-3.8-live",
			location:  "us-central1",
		}
		done := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(done)
			bridge.handle(w, r)
		}))
		defer srv.Close()

		ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		if err := ws.WriteJSON(setupMessage{
			Tools:            []pageTool{cropTool()},
			ResumptionHandle: "handles/ignored-on-vertex",
		}); err != nil {
			t.Fatalf("write setup: %v", err)
		}
		_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		var ready map[string]any
		if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
			t.Fatalf("ready = %+v (err=%v)", ready, err)
		}
		if ready["resumed"] != false {
			t.Errorf("vertex ready.resumed = %v, want false", ready["resumed"])
		}
		fs.recv <- &genai.LiveServerMessage{SetupComplete: &genai.LiveServerSetupComplete{}}
		select {
		case rt := <-fs.realtime:
			if rt.Text != greetingPrompt {
				t.Errorf("vertex greeting text = %q, want %q", rt.Text, greetingPrompt)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("expected greeting prompt on vertex")
		}
		_ = ws.Close()
		<-done

		if len(conn.configs) != 1 || conn.configs[0].SessionResumption != nil {
			t.Fatalf("vertex SessionResumption = %+v, want nil", conn.configs[0].SessionResumption)
		}
	})

	t.Run("oversized_handle_ignored", func(t *testing.T) {
		fs := newFakeSession()
		conn := &flakyConnector{session: fs}
		bridge := &liveBridge{
			connector: conn,
			backend:   backendGeminiAPI,
			model:     "gemini-4-live",
		}
		done := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(done)
			bridge.handle(w, r)
		}))
		defer srv.Close()

		ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		if err := ws.WriteJSON(setupMessage{
			Tools:            []pageTool{cropTool()},
			ResumptionHandle: strings.Repeat("a", maxResumptionHandleBytes+1),
		}); err != nil {
			t.Fatalf("write setup: %v", err)
		}
		_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		var ready map[string]any
		if err := ws.ReadJSON(&ready); err != nil || ready["type"] != "ready" {
			t.Fatalf("ready = %+v (err=%v)", ready, err)
		}
		if ready["resumed"] != false {
			t.Errorf("oversized handle ready.resumed = %v, want false", ready["resumed"])
		}
		_ = ws.Close()
		<-done

		if len(conn.configs) != 1 || conn.configs[0].SessionResumption == nil || conn.configs[0].SessionResumption.Handle != "" {
			t.Fatalf("oversized handle SessionResumption = %+v, want empty Handle", conn.configs[0].SessionResumption)
		}
	})
}
