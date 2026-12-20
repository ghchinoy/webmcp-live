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
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"google.golang.org/genai"
)

func TestToolDeclarations_Validation(t *testing.T) {
	obj := json.RawMessage(`{"type":"object"}`)
	tools := []pageTool{
		{Name: "crop_image", Description: "ok", InputSchema: obj},
		{Name: "list_assets", Description: "no schema"},
		{Name: "clear_board", Description: "page tool added later", InputSchema: obj},
		{Name: "crop_image", Description: "dup", InputSchema: obj},
		{Name: "unknown_tool", Description: "x", InputSchema: obj},
		{Name: "Bad-Name", Description: "x"},
		{Name: "resize_image", Description: strings.Repeat("x", maxDescriptionRunes+1)},
		{Name: "rotate_flip_image", InputSchema: json.RawMessage(`{"type":"string"}`)},
		{Name: "adjust_image", InputSchema: json.RawMessage(`[1]`)},
		// Chrome 154 getTools() shape: the schema as a JSON string.
		{Name: "filter_image", Description: "string schema", InputSchema: json.RawMessage(`"{\"type\":\"object\",\"properties\":{\"filter\":{\"type\":\"string\"}}}"`)},
		{Name: "add_text", Description: "string non-object", InputSchema: json.RawMessage(`"[1]"`)},
	}
	decls, rejected := toolDeclarations(tools)
	if len(decls) != 4 || decls[0].Name != "crop_image" || decls[1].Name != "list_assets" || decls[2].Name != "clear_board" || decls[3].Name != "filter_image" {
		t.Fatalf("decls = %v", decls)
	}
	if props, _ := decls[3].ParametersJsonSchema.(map[string]any)["properties"].(map[string]any); props["filter"] == nil {
		t.Errorf("string schema not unwrapped: %#v", decls[3].ParametersJsonSchema)
	}
	if decls[1].ParametersJsonSchema != nil {
		t.Error("tool without schema should have no parameters")
	}
	if len(rejected) != 7 {
		t.Errorf("rejected = %v", rejected)
	}
}

func TestImageHandlers(t *testing.T) {
	var gotParts []*genai.Part
	var gotAspect, gotModel string
	svc := &imageService{model: "fast-model", highModel: "high-model", generate: func(_ context.Context, model string, parts []*genai.Part, aspect string) (*genai.Blob, error) {
		gotParts, gotAspect, gotModel = parts, aspect, model
		return &genai.Blob{MIMEType: "image/jpeg", Data: []byte("jpg")}, nil
	}}
	do := func(h http.HandlerFunc, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h(w, httptest.NewRequest(http.MethodPost, "/", bytes.NewBufferString(body)))
		return w
	}

	w := do(svc.handleGenerate, `{"prompt":"a fox","aspect_ratio":"16:9"}`)
	var resp imageResponse
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resp) != nil || resp.MIMEType != "image/jpeg" || resp.Data != "anBn" {
		t.Fatalf("generate: %d %s", w.Code, w.Body)
	}
	if len(gotParts) != 1 || gotParts[0].Text != "a fox" || gotAspect != "16:9" || gotModel != "fast-model" || resp.Quality != "fast" || resp.Model != "fast-model" {
		t.Errorf("generate parts = %+v aspect=%q model=%q resp=%+v", gotParts, gotAspect, gotModel, resp)
	}

	// quality "high" maps to the high model and allows its extra ratios.
	w = do(svc.handleGenerate, `{"prompt":"a fox","aspect_ratio":"21:9","quality":"high"}`)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resp) != nil || resp.Model != "high-model" || resp.Quality != "high" || gotModel != "high-model" || gotAspect != "21:9" {
		t.Fatalf("high: %d %s model=%q", w.Code, w.Body, gotModel)
	}

	if w := do(svc.handleEdit, `{"instruction":"make it night","image":"`+pngURL+`"}`); w.Code != 200 {
		t.Fatalf("edit: %d %s", w.Code, w.Body)
	}
	if len(gotParts) != 2 || gotParts[0].InlineData == nil || gotParts[1].Text != "make it night" {
		t.Errorf("edit parts = %+v", gotParts)
	}

	// Reference images in generate and edit.
	if w := do(svc.handleGenerate, `{"prompt":"in this style","images":["`+pngURL+`"]}`); w.Code != 200 {
		t.Fatalf("generate with reference: %d %s", w.Code, w.Body)
	}
	if len(gotParts) != 2 || gotParts[0].InlineData == nil || gotParts[1].Text != "in this style" {
		t.Errorf("generate with reference parts = %+v", gotParts)
	}
	if w := do(svc.handleEdit, `{"instruction":"match the palette","image":"`+pngURL+`","images":["`+pngURL+`"]}`); w.Code != 200 {
		t.Fatalf("edit with extra reference: %d %s", w.Code, w.Body)
	}
	if len(gotParts) != 3 || gotParts[0].InlineData == nil || gotParts[1].InlineData == nil || gotParts[2].Text != "match the palette" {
		t.Errorf("edit with reference parts = %+v", gotParts)
	}

	for name, tc := range map[string]struct {
		h    http.HandlerFunc
		body string
	}{
		"empty prompt":     {svc.handleGenerate, `{"prompt":" "}`},
		"bad aspect":       {svc.handleGenerate, `{"prompt":"x","aspect_ratio":"2:1"}`},
		"long prompt":      {svc.handleGenerate, `{"prompt":"` + strings.Repeat("p", maxPromptRunes+1) + `"}`},
		"too many refs":    {svc.handleGenerate, `{"prompt":"x","images":["` + pngURL + `","` + pngURL + `","` + pngURL + `","` + pngURL + `","` + pngURL + `"]}`},
		"bad ref image":    {svc.handleGenerate, `{"prompt":"x","images":["data:image/gif;base64,AAAA"]}`},
		"edit no image":    {svc.handleEdit, `{"instruction":"x"}`},
		"edit gif":         {svc.handleEdit, `{"instruction":"x","image":"data:image/gif;base64,AAAA"}`},
		"edit no instruct": {svc.handleEdit, `{"image":"` + pngURL + `"}`},
		"unknown quality":  {svc.handleGenerate, `{"prompt":"x","quality":"ultra"}`},
		"model name":       {svc.handleGenerate, `{"prompt":"x","quality":"gemini-3-pro-image"}`},
		"high-only ratio":  {svc.handleGenerate, `{"prompt":"x","aspect_ratio":"21:9"}`},
	} {
		if w := do(tc.h, tc.body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: code %d", name, w.Code)
		}
	}
}

func TestFirstInlineImage_SkipsThoughtParts(t *testing.T) {
	resp := &genai.GenerateContentResponse{
		Candidates: []*genai.Candidate{{
			Content: &genai.Content{
				Parts: []*genai.Part{
					nil,
					{Thought: true, InlineData: &genai.Blob{MIMEType: "image/png", Data: []byte("draft")}},
					{InlineData: &genai.Blob{MIMEType: "image/jpeg", Data: []byte("final")}},
				},
			},
		}},
	}
	got := firstInlineImage(resp)
	if got == nil || got.MIMEType != "image/jpeg" || string(got.Data) != "final" {
		t.Fatalf("firstInlineImage = %+v, want final image/jpeg", got)
	}
}

func TestOriginTrialHeaders(t *testing.T) {
	for _, tc := range []struct {
		env  string
		want []string
	}{
		{"", nil},
		{"TOKEN", []string{"TOKEN"}},
		{"AAA,BBB", []string{"AAA", "BBB"}},
		{" AAA ,\nBBB  CCC, ", []string{"AAA", "BBB", "CCC"}},
	} {
		h := withOriginTrial(splitTokens(tc.env), http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
		got := w.Header().Values("Origin-Trial")
		if strings.Join(got, "|") != strings.Join(tc.want, "|") {
			t.Errorf("%q: Origin-Trial = %v, want %v", tc.env, got, tc.want)
		}
	}
}
