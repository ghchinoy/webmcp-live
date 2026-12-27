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
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ghchinoy/livebridge"
)

const (
	defaultMaxRateLimitEntries = 4096
	staleBucketAge             = 5 * time.Minute
	defaultMaxTotalSessions    = 20
	defaultMaxSessionsPerIP    = 2
	sessionIDHeader            = "X-Session-Id"
	webmcpSurfaceHeader        = "X-WebMCP-Surface"
)

var (
	originPolicy     = livebridge.NewOriginPolicyFromEnv()
	trustedProxyHops atomic.Int64
)

func setTrustedProxyHops(hops int) {
	if hops < 0 {
		hops = 0
	}
	trustedProxyHops.Store(int64(hops))
}

// allowOrigin accepts same-origin requests, requests without a cross-site
// Sec-Fetch-Site header, ALLOWED_ORIGINS entries, and loopback pages talking to
// a loopback server (Vite dev server).
func allowOrigin(r *http.Request) bool {
	return originPolicy.Allows(r)
}

// canonicalOrigin parses raw as a strict HTTP(S) origin with no userinfo,
// path, query, or fragment and returns its canonical lowercase scheme://host.
func canonicalOrigin(raw string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", false
	}
	if u.User != nil || u.Path != "" || u.RawPath != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host), true
}

// sameOrigin validates the request origin against originPolicy, rejecting
// disallowed origins with 403 Forbidden (without CORS headers). For allowed
// requests carrying a non-empty Origin header it emits canonical CORS response
// headers and overrides Cross-Origin-Resource-Policy to cross-origin so
// browsers can read the response body. OPTIONS preflight requests are answered
// directly with 204 No Content.
func sameOrigin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Vary", "Origin")
		if !allowOrigin(r) {
			requestLogger(r).Warn("origin rejected",
				"event", "origin_rejected",
				"origin", livebridge.TruncateRunes(r.Header.Get("Origin"), 128),
				"host", livebridge.TruncateRunes(r.Host, 128),
			)
			http.Error(w, "Origin not allowed", http.StatusForbidden)
			return
		}
		if origin, ok := canonicalOrigin(r.Header.Get("Origin")); ok {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
		}
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, "+apiKeyHeader+", "+sessionIDHeader+", "+webmcpSurfaceHeader)
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if next != nil {
			next(w, r)
		}
	}
}

// clientIP extracts the caller IP. When TRUSTED_PROXY_HOPS is 0 (the default),
// X-Forwarded-For is ignored and the parsed IP from r.RemoteAddr is returned.
// When TRUSTED_PROXY_HOPS is N > 0, all X-Forwarded-For header values are split
// on commas, trimmed, and the N-th entry from the right is validated with
// net.ParseIP; invalid or insufficient entries fall back to r.RemoteAddr, or
// "unknown" if neither yields a valid IP address.
func clientIP(r *http.Request) string {
	return clientIPWithHops(r, int(trustedProxyHops.Load()))
}

func clientIPWithHops(r *http.Request, hops int) string {
	if hops > 0 {
		var parts []string
		for _, hdr := range r.Header.Values("X-Forwarded-For") {
			for _, part := range strings.Split(hdr, ",") {
				parts = append(parts, strings.TrimSpace(part))
			}
		}
		if len(parts) >= hops {
			candidate := parts[len(parts)-hops]
			if ip := net.ParseIP(candidate); ip != nil {
				return ip.String()
			}
		}
	}
	return remoteAddrIP(r.RemoteAddr)
}

func remoteAddrIP(remoteAddr string) string {
	raw := strings.TrimSpace(remoteAddr)
	if raw == "" {
		return "unknown"
	}
	host := raw
	if h, _, err := net.SplitHostPort(raw); err == nil && h != "" {
		host = strings.TrimSpace(h)
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return "unknown"
}

// normalizeTraceID validates that raw is a 32-character non-zero hexadecimal
// Cloud Trace ID and returns it normalized to lowercase ASCII hex.
func normalizeTraceID(raw string) (string, bool) {
	if len(raw) != 32 {
		return "", false
	}
	var buf [32]byte
	nonZero := false
	for i := 0; i < 32; i++ {
		c := raw[i]
		switch {
		case c >= '0' && c <= '9':
			if c != '0' {
				nonZero = true
			}
			buf[i] = c
		case c >= 'a' && c <= 'f':
			nonZero = true
			buf[i] = c
		case c >= 'A' && c <= 'F':
			nonZero = true
			buf[i] = c + ('a' - 'A')
		default:
			return "", false
		}
	}
	if !nonZero {
		return "", false
	}
	return string(buf[:]), true
}

// normalizeSessionID validates an ephemeral per-tab session ID (8–16 ASCII hex
// characters, generated in browser memory per page load) and returns it
// lowercased. Invalid or oversized values return "".
func normalizeSessionID(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) < 8 || len(s) > 16 {
		return ""
	}
	var buf [16]byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9', c >= 'a' && c <= 'f':
			buf[i] = c
		case c >= 'A' && c <= 'F':
			buf[i] = c + ('a' - 'A')
		default:
			return ""
		}
	}
	return string(buf[:len(s)])
}

// normalizeWebMCPSurface validates an optional X-WebMCP-Surface header against
// the bounded 3-value WebMCP discovery surface allowlist to keep Cloud Logging
// metric cardinality strictly low and prevent log injection.
func normalizeWebMCPSurface(raw string) string {
	switch strings.TrimSpace(raw) {
	case "window.toolManager", "document.modelContext", "fallback":
		return strings.TrimSpace(raw)
	default:
		return ""
	}
}

// requestLogger returns a slog.Logger enriched with remoteIP, path, optional
// ephemeral per-tab sid (X-Session-Id), and Cloud Trace correlation fields
// extracted from X-Cloud-Trace-Context when present and valid.
func requestLogger(r *http.Request) *slog.Logger {
	attrs := []any{
		"remoteIP", clientIP(r),
		"path", r.URL.Path,
	}
	if sid := normalizeSessionID(r.Header.Get(sessionIDHeader)); sid != "" {
		attrs = append(attrs, "sid", sid)
	}
	if traceHeader := strings.TrimSpace(r.Header.Get("X-Cloud-Trace-Context")); traceHeader != "" {
		traceID, _, _ := strings.Cut(traceHeader, "/")
		if traceID, ok := normalizeTraceID(strings.TrimSpace(traceID)); ok {
			proj := traceProjectID()
			if proj != "" {
				attrs = append(attrs, "logging.googleapis.com/trace", "projects/"+proj+"/traces/"+traceID)
			} else {
				attrs = append(attrs, "traceId", traceID)
			}
		}
	}
	return slog.Default().With(attrs...)
}

func traceProjectID() string {
	if p := strings.TrimSpace(os.Getenv("CLOUD_TRACE_PROJECT")); p != "" {
		return p
	}
	return strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT"))
}

type tokenBucket struct {
	tokens float64
	last   time.Time
}

// ipRateLimiter is a zero-dependency bounded per-IP token bucket limiter.
// Bounded capacity prevents spoofed-IP floods from exhausting container memory.
type ipRateLimiter struct {
	mu           sync.Mutex
	refillPerSec float64
	burst        float64
	maxEntries   int
	now          func() time.Time
	buckets      map[string]*tokenBucket
}

func newIPRateLimiter(refillPerSec, burst float64, maxEntries int) *ipRateLimiter {
	if maxEntries <= 0 {
		maxEntries = defaultMaxRateLimitEntries
	}
	return &ipRateLimiter{
		refillPerSec: refillPerSec,
		burst:        burst,
		maxEntries:   maxEntries,
		now:          time.Now,
		buckets:      make(map[string]*tokenBucket),
	}
}

func (l *ipRateLimiter) allow(ip string) bool {
	if l == nil || l.burst <= 0 {
		return true
	}
	if ip == "" {
		ip = "unknown"
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	b, ok := l.buckets[ip]
	if !ok {
		if len(l.buckets) >= l.maxEntries {
			l.evictLocked(now)
		}
		l.buckets[ip] = &tokenBucket{tokens: l.burst - 1, last: now}
		return true
	}
	elapsed := now.Sub(b.last).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * l.refillPerSec
		if b.tokens > l.burst {
			b.tokens = l.burst
		}
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (l *ipRateLimiter) evictLocked(now time.Time) {
	cutoff := now.Add(-staleBucketAge)
	for k, b := range l.buckets {
		if b.last.Before(cutoff) {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) < l.maxEntries {
		return
	}
	// Still at capacity: drop the single oldest entry.
	var oldestKey string
	var oldestTime time.Time
	for k, b := range l.buckets {
		if oldestKey == "" || b.last.Before(oldestTime) {
			oldestKey = k
			oldestTime = b.last
		}
	}
	if oldestKey != "" {
		delete(l.buckets, oldestKey)
	}
}

func (l *ipRateLimiter) wrap(bucketName string, next http.Handler) http.Handler {
	if l == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !l.allow(clientIP(r)) {
			requestLogger(r).Warn("rate limit exceeded",
				"event", "rate_limited",
				"bucket", bucketName,
			)
			w.Header().Set("Retry-After", "5")
			http.Error(w, "Too many requests; please retry shortly", http.StatusTooManyRequests)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (l *ipRateLimiter) wrapFunc(bucketName string, next http.HandlerFunc) http.HandlerFunc {
	return l.wrap(bucketName, next).ServeHTTP
}

// sessionLimiter enforces concurrent Live WebSocket caps per instance and per IP.
type sessionLimiter struct {
	mu       sync.Mutex
	maxTotal int
	maxPerIP int
	total    int
	byIP     map[string]int
}

func newSessionLimiter(maxTotal, maxPerIP int) *sessionLimiter {
	if maxTotal <= 0 {
		maxTotal = defaultMaxTotalSessions
	}
	if maxPerIP <= 0 {
		maxPerIP = defaultMaxSessionsPerIP
	}
	return &sessionLimiter{
		maxTotal: maxTotal,
		maxPerIP: maxPerIP,
		byIP:     make(map[string]int),
	}
}

func (s *sessionLimiter) acquire(ip string) (active int, reason string, ok bool) {
	if s == nil {
		return 0, "", true
	}
	if ip == "" {
		ip = "unknown"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.total >= s.maxTotal {
		return s.total, "instance_cap", false
	}
	if s.byIP[ip] >= s.maxPerIP {
		return s.total, "ip_cap", false
	}
	s.total++
	s.byIP[ip]++
	return s.total, "", true
}

func (s *sessionLimiter) release(ip string) int {
	if s == nil {
		return 0
	}
	if ip == "" {
		ip = "unknown"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.total > 0 {
		s.total--
	}
	if n := s.byIP[ip]; n <= 1 {
		delete(s.byIP, ip)
	} else {
		s.byIP[ip] = n - 1
	}
	return s.total
}
