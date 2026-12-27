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
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"google.golang.org/genai"

	"github.com/ghchinoy/livebridge"
)

const (
	maxImageBody       = 16 << 20
	maxPromptRunes     = 4000
	maxReferenceImages = 4
	imageCallTimeout   = 90 * time.Second
	apiKeyHeader       = "X-Gemini-Api-Key"
)

// Image quality tiers. The page (and so the agent) picks a tier, never a
// model name; the server maps it to a model from its own configuration.
const (
	qualityFast = "fast" // default: gemini-nano-banana-2.1
	qualityHigh = "high" // default: gemini-nano-banana-3
)

var (
	fastAspectRatios = map[string]bool{"1:1": true, "3:4": true, "4:3": true, "9:16": true, "16:9": true}
	// Nano Banana 3 supports 14 ratios (all except 9:21); these are the useful ones here.
	highAspectRatios = map[string]bool{
		"1:1": true, "3:4": true, "4:3": true, "9:16": true, "16:9": true,
		"2:3": true, "3:2": true, "4:5": true, "5:4": true, "21:9": true,
	}
)

func aspectRatiosFor(quality string) map[string]bool {
	if quality == qualityHigh {
		return highAspectRatios
	}
	return fastAspectRatios
}

// imageGenerator is the model call, swappable in tests.
type imageGenerator func(ctx context.Context, model string, parts []*genai.Part, aspectRatio string) (*genai.Blob, error)

type imageGenerateOptions struct {
	AspectRatio      string
	GroundWithSearch bool
}

type imageGroundingSource struct {
	Title string `json:"title,omitempty"`
	URI   string `json:"uri"`
}

type imageGrounding struct {
	WebQueries   []string               `json:"web_queries,omitempty"`
	ImageQueries []string               `json:"image_queries,omitempty"`
	Sources      []imageGroundingSource `json:"sources,omitempty"`
}

type imageGenerateResult struct {
	Blob            *genai.Blob
	Grounded        bool
	GroundingChunks int
	Grounding       *imageGrounding
}

type imageService struct {
	clients          *livebridge.ClientPool
	authMode         string
	allowClientKey   bool
	serverAPIKey     string
	location         string
	model            string         // quality "fast" (default)
	highModel        string         // quality "high"; empty: fall back to model
	generate         imageGenerator // nil: call Gemini Image
	generateForKey   func(ctx context.Context, apiKey, model string, parts []*genai.Part, aspectRatio string) (*genai.Blob, error)
	generateWithOpts func(ctx context.Context, apiKey, model string, parts []*genai.Part, opts imageGenerateOptions) (imageGenerateResult, error)
}

type imageRequest struct {
	Prompt           string   `json:"prompt"`
	Instruction      string   `json:"instruction"`
	Image            string   `json:"image"`  // data URL (edit target)
	Images           []string `json:"images"` // optional reference image data URLs (style/subject references)
	AspectRatio      string   `json:"aspect_ratio"`
	Quality          string   `json:"quality"` // "fast" (default) or "high"
	GroundWithSearch bool     `json:"ground_with_search,omitempty"`
}

// modelFor maps a validated quality tier to the configured model.
func (s *imageService) modelFor(quality string) string {
	if quality == qualityHigh && s.highModel != "" {
		return s.highModel
	}
	return s.model
}

type imageResponse struct {
	MIMEType  string          `json:"mime_type"`
	Data      string          `json:"data"` // base64
	Model     string          `json:"model"`
	Quality   string          `json:"quality"`
	Millis    int64           `json:"millis"`
	Grounded  bool            `json:"grounded,omitempty"`
	Grounding *imageGrounding `json:"grounding,omitempty"`
}

func rejectImageRequest(w http.ResponseWriter, r *http.Request, status int, reason, msg string) {
	requestLogger(r).Warn("image request rejected",
		"event", "image_bad_request",
		"status", status,
		"reason", reason,
	)
	http.Error(w, msg, status)
}

func (s *imageService) handleGenerate(w http.ResponseWriter, r *http.Request) {
	req, ok := decodeImageRequest(w, r)
	if !ok {
		return
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		rejectImageRequest(w, r, http.StatusBadRequest, "missing_prompt", "prompt is required")
		return
	}
	if len(req.Images) > maxReferenceImages {
		rejectImageRequest(w, r, http.StatusBadRequest, "too_many_references", fmt.Sprintf("at most %d reference images allowed", maxReferenceImages))
		return
	}
	parts := make([]*genai.Part, 0, len(req.Images)+1)
	for _, raw := range req.Images {
		mimeType, data, err := parseImageDataURL(raw)
		if err != nil {
			rejectImageRequest(w, r, http.StatusBadRequest, "invalid_reference_image", "invalid reference image: "+err.Error())
			return
		}
		parts = append(parts, &genai.Part{InlineData: &genai.Blob{MIMEType: mimeType, Data: data}})
	}
	parts = append(parts, &genai.Part{Text: prompt})
	quality, opts := req.Quality, imageGenerateOptions{
		AspectRatio:      req.AspectRatio,
		GroundWithSearch: req.GroundWithSearch,
	}
	req = imageRequest{} // release decoded base64 strings before upstream model wait
	s.respond(w, r, quality, opts, parts)
}

func (s *imageService) handleEdit(w http.ResponseWriter, r *http.Request) {
	req, ok := decodeImageRequest(w, r)
	if !ok {
		return
	}
	instruction := strings.TrimSpace(req.Instruction)
	if instruction == "" {
		rejectImageRequest(w, r, http.StatusBadRequest, "missing_instruction", "instruction is required")
		return
	}
	mimeType, data, err := parseImageDataURL(req.Image)
	if err != nil {
		rejectImageRequest(w, r, http.StatusBadRequest, "invalid_image", "invalid image: "+err.Error())
		return
	}
	if len(req.Images) > maxReferenceImages-1 {
		rejectImageRequest(w, r, http.StatusBadRequest, "too_many_references", fmt.Sprintf("at most %d extra reference images allowed", maxReferenceImages-1))
		return
	}
	parts := make([]*genai.Part, 0, len(req.Images)+2)
	parts = append(parts, &genai.Part{InlineData: &genai.Blob{MIMEType: mimeType, Data: data}})
	for _, raw := range req.Images {
		refMime, refData, err := parseImageDataURL(raw)
		if err != nil {
			rejectImageRequest(w, r, http.StatusBadRequest, "invalid_reference_image", "invalid reference image: "+err.Error())
			return
		}
		parts = append(parts, &genai.Part{InlineData: &genai.Blob{MIMEType: refMime, Data: refData}})
	}
	parts = append(parts, &genai.Part{Text: instruction})
	quality, opts := req.Quality, imageGenerateOptions{
		AspectRatio:      req.AspectRatio,
		GroundWithSearch: req.GroundWithSearch,
	}
	req = imageRequest{} // release decoded base64 strings before upstream model wait
	s.respond(w, r, quality, opts, parts)
}

func decodeImageRequest(w http.ResponseWriter, r *http.Request) (imageRequest, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, maxImageBody)
	var req imageRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			rejectImageRequest(w, r, http.StatusRequestEntityTooLarge, "body_too_large", "request too large")
		} else {
			rejectImageRequest(w, r, http.StatusBadRequest, "invalid_json", "invalid request body")
		}
		return req, false
	}
	if utf8.RuneCountInString(req.Prompt)+utf8.RuneCountInString(req.Instruction) > maxPromptRunes {
		rejectImageRequest(w, r, http.StatusBadRequest, "prompt_too_long", fmt.Sprintf("prompt exceeds %d characters", maxPromptRunes))
		return req, false
	}
	switch req.Quality {
	case "":
		req.Quality = qualityFast
	case qualityFast, qualityHigh:
	default:
		rejectImageRequest(w, r, http.StatusBadRequest, "invalid_quality", `quality must be "fast" or "high"`)
		return req, false
	}
	if req.AspectRatio != "" && !aspectRatiosFor(req.Quality)[req.AspectRatio] {
		rejectImageRequest(w, r, http.StatusBadRequest, "unsupported_aspect_ratio", "unsupported aspect_ratio for quality "+req.Quality)
		return req, false
	}
	return req, true
}

func (s *imageService) respond(w http.ResponseWriter, r *http.Request, quality string, opts imageGenerateOptions, parts []*genai.Part) {
	reqLog := requestLogger(r)
	w.Header().Set("Cache-Control", "no-store")
	clientKey := strings.TrimSpace(r.Header.Get(apiKeyHeader))
	if clientKey != "" && !s.allowClientKey {
		reqLog.Warn("rejecting client API key on server with BYOK disabled", "event", "client_key_disabled")
		http.Error(w, "client API keys are disabled on this server", http.StatusForbidden)
		return
	}
	if clientKey == "" && s.generate == nil && s.generateWithOpts == nil && s.clients == nil {
		reqLog.Warn("missing API key for image request", "event", "missing_api_key", "authMode", s.authMode)
		http.Error(w, "Gemini API key required: enter your key in API key settings", http.StatusUnauthorized)
		return
	}

	model := s.modelFor(quality)
	ctx, cancel := context.WithTimeout(r.Context(), imageCallTimeout)
	defer cancel()
	start := time.Now()

	var (
		res imageGenerateResult
		err error
	)
	if s.generateWithOpts != nil {
		res, err = s.generateWithOpts(ctx, clientKey, model, parts, opts)
	} else if clientKey != "" {
		if s.generateForKey != nil {
			res.Blob, err = s.generateForKey(ctx, clientKey, model, parts, opts.AspectRatio)
		} else {
			res, err = s.callModelWithPool(ctx, livebridge.NewGeminiAPIClientPool(clientKey, ""), model, parts, opts)
		}
	} else if s.generate != nil {
		res.Blob, err = s.generate(ctx, model, parts, opts.AspectRatio)
	} else {
		res, err = s.callModelWithPool(ctx, s.clients, model, parts, opts)
	}
	if err != nil {
		safeErr := redactSecret(err.Error(), clientKey, s.serverAPIKey)
		reason := classifyUpstreamFailure(err)
		reqLog.Warn("image call failed", "event", "image_call_failed", "reason", reason, "model", model, "clientKeyProvided", clientKey != "", "searchRequested", opts.GroundWithSearch, "err", safeErr)
		if reason == "invalid_api_key" {
			http.Error(w, "Invalid or expired Gemini API key. Update your key in API key settings.", http.StatusUnauthorized)
			return
		}
		http.Error(w, "image generation failed", http.StatusBadGateway)
		return
	}
	millis := time.Since(start).Milliseconds()
	reqLog.Info("image generated",
		"event", "image_generated",
		"model", model,
		"quality", quality,
		"bytes", len(res.Blob.Data),
		"millis", millis,
		"clientKeyProvided", clientKey != "",
		"searchRequested", opts.GroundWithSearch,
		"grounded", res.Grounded,
		"groundingChunks", res.GroundingChunks,
	)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(imageResponse{
		MIMEType:  res.Blob.MIMEType,
		Data:      base64.StdEncoding.EncodeToString(res.Blob.Data),
		Model:     model,
		Quality:   quality,
		Millis:    millis,
		Grounded:  res.Grounded,
		Grounding: res.Grounding,
	})
}

func buildImageGenerateConfig(opts imageGenerateOptions) *genai.GenerateContentConfig {
	cfg := &genai.GenerateContentConfig{}
	if opts.AspectRatio != "" {
		cfg.ImageConfig = &genai.ImageConfig{AspectRatio: opts.AspectRatio}
	}
	if opts.GroundWithSearch {
		// Combine WebSearch and ImageSearch so both Nano Banana 2.1 and 3 ground
		// prompts with live text and visual references.
		cfg.Tools = []*genai.Tool{{
			GoogleSearch: &genai.GoogleSearch{
				SearchTypes: &genai.SearchTypes{
					WebSearch:   &genai.WebSearch{},
					ImageSearch: &genai.ImageSearch{},
				},
			},
		}}
	}
	return cfg
}

func (s *imageService) callModelWithPool(ctx context.Context, pool *livebridge.ClientPool, model string, parts []*genai.Part, opts imageGenerateOptions) (imageGenerateResult, error) {
	if pool == nil {
		return imageGenerateResult{}, errors.New("no image backend configured")
	}
	client, err := pool.ClientFor(s.location)
	if err != nil {
		return imageGenerateResult{}, err
	}
	cfg := buildImageGenerateConfig(opts)
	resp, err := client.Models.GenerateContent(ctx, model, []*genai.Content{{Role: "user", Parts: parts}}, cfg)
	if err != nil {
		return imageGenerateResult{}, err
	}
	blob := firstInlineImage(resp)
	if blob == nil {
		return imageGenerateResult{}, fmt.Errorf("model returned no image (text: %q)", truncate(resp.Text(), 200))
	}
	var grounded bool
	var chunks int
	var grounding *imageGrounding
	if len(resp.Candidates) > 0 && resp.Candidates[0].GroundingMetadata != nil {
		gm := resp.Candidates[0].GroundingMetadata
		chunks = len(gm.GroundingChunks)
		grounding = extractImageGrounding(gm)
		grounded = chunks > 0 || grounding != nil
	}
	return imageGenerateResult{
		Blob:            blob,
		Grounded:        grounded,
		GroundingChunks: chunks,
		Grounding:       grounding,
	}, nil
}

const (
	maxGroundingQueries = 6
	maxGroundingSources = 8
)

// extractImageGrounding extracts bounded, sanitized web/image search queries
// and HTTP(S) source citations from Gemini GroundingMetadata.
func extractImageGrounding(gm *genai.GroundingMetadata) *imageGrounding {
	if gm == nil {
		return nil
	}
	webQueries := dedupeGroundingStrings(gm.WebSearchQueries, maxGroundingQueries, 160)
	imageQueries := dedupeGroundingStrings(gm.ImageSearchQueries, maxGroundingQueries, 160)

	var sources []imageGroundingSource
	seenURI := make(map[string]bool)
	addSource := func(rawURI, title, domain string) {
		if len(sources) >= maxGroundingSources {
			return
		}
		uri, host := sanitizeGroundingURI(rawURI)
		if uri == "" || seenURI[uri] {
			return
		}
		seenURI[uri] = true
		label := strings.TrimSpace(title)
		if label == "" {
			label = strings.TrimSpace(domain)
		}
		if label == "" {
			label = host
		}
		sources = append(sources, imageGroundingSource{
			Title: truncate(label, 120),
			URI:   uri,
		})
	}

	for _, chunk := range gm.GroundingChunks {
		if chunk == nil {
			continue
		}
		if chunk.Web != nil {
			addSource(chunk.Web.URI, chunk.Web.Title, chunk.Web.Domain)
		}
		if chunk.Image != nil {
			rawURI := chunk.Image.SourceURI
			if strings.TrimSpace(rawURI) == "" {
				rawURI = chunk.Image.ImageURI
			}
			addSource(rawURI, chunk.Image.Title, chunk.Image.Domain)
		}
	}

	if len(webQueries) == 0 && len(imageQueries) == 0 && len(sources) == 0 {
		return nil
	}
	return &imageGrounding{
		WebQueries:   webQueries,
		ImageQueries: imageQueries,
		Sources:      sources,
	}
}

func dedupeGroundingStrings(in []string, maxItems, maxRunes int) []string {
	var out []string
	seen := make(map[string]bool)
	for _, s := range in {
		if len(out) >= maxItems {
			break
		}
		clean := strings.TrimSpace(s)
		if clean == "" {
			continue
		}
		key := strings.ToLower(clean)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, truncate(clean, maxRunes))
	}
	return out
}

func sanitizeGroundingURI(raw string) (string, string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 {
		return "", ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", ""
	}
	return u.String(), u.Hostname()
}

func redactSecret(msg string, secrets ...string) string {
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		msg = strings.ReplaceAll(msg, secret, "[REDACTED]")
	}
	return msg
}

// classifyUpstreamFailure maps an upstream Gemini API error onto a bounded
// low-cardinality reason enum for Cloud Logging / Monitoring dashboards.
func classifyUpstreamFailure(err error) string {
	switch {
	case isInvalidAPIKeyError(err):
		return "invalid_api_key"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	default:
		return "upstream_error"
	}
}

// isInvalidAPIKeyError reports whether an upstream Gemini API error indicates
// a missing, invalid, deleted, expired, or leaked API key so callers can be
// shown a safe, actionable message without forwarding raw upstream errors.
func isInvalidAPIKeyError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	for _, marker := range []string{
		"api key not valid",
		"api_key_invalid",
		"api key expired",
		"api key has expired",
		"api_key_expired",
		"reported as leaked",
		"api key not found",
	} {
		if strings.Contains(msg, marker) {
			return true
		}
	}
	return false
}

// firstInlineImage returns the first non-thought, non-empty inline image blob.
// Thinking image models (Nano Banana 2.1 / 3) may emit 1K draft images in
// thought parts before the final image.
func firstInlineImage(resp *genai.GenerateContentResponse) *genai.Blob {
	if resp == nil || len(resp.Candidates) == 0 || resp.Candidates[0].Content == nil {
		return nil
	}
	for _, p := range resp.Candidates[0].Content.Parts {
		if p == nil || p.Thought {
			continue
		}
		if p.InlineData != nil && len(p.InlineData.Data) > 0 {
			return p.InlineData
		}
	}
	return nil
}

func parseImageDataURL(s string) (string, []byte, error) {
	rest, ok := strings.CutPrefix(s, "data:")
	if !ok {
		return "", nil, errors.New("expected a data URL")
	}
	header, payload, ok := strings.Cut(rest, ";base64,")
	if !ok {
		return "", nil, errors.New("expected a base64 data URL")
	}
	switch header {
	case "image/png", "image/jpeg", "image/webp":
	default:
		return "", nil, fmt.Errorf("unsupported image type %q", header)
	}
	data, err := base64.StdEncoding.DecodeString(payload)
	if err != nil || len(data) == 0 {
		return "", nil, errors.New("invalid base64 image")
	}
	return header, data, nil
}

func truncate(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n]) + "…"
}
