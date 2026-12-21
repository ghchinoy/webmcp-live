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
	_ "embed"
	"os"
	"runtime/debug"
	"strings"
)

//go:embed VERSION
var embeddedVersion string

// Overridable via -ldflags "-X main.version=v0.1.0 -X main.commit=abc1234".
var (
	version string
	commit  string
)

// appVersion returns the normalized SemVer string (e.g. "v0.1.0"), preferring
// build-time -ldflags over the embedded VERSION file.
func appVersion() string {
	v := strings.TrimSpace(version)
	if v == "" {
		v = strings.TrimSpace(embeddedVersion)
	}
	if v == "" {
		return "dev"
	}
	if !strings.HasPrefix(v, "v") && v != "dev" {
		return "v" + v
	}
	return v
}

// appCommit returns the short VCS revision from -ldflags, APP_COMMIT (set by
// scripts/deploy.sh for source-based Cloud Build deploys where .git is absent),
// or Go's embedded VCS build info.
func appCommit() string {
	if c := shortHexCommit(commit); c != "" {
		return c
	}
	if c := shortHexCommit(os.Getenv("APP_COMMIT")); c != "" {
		return c
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			if s.Key == "vcs.revision" {
				return shortHexCommit(s.Value)
			}
		}
	}
	return ""
}

func shortHexCommit(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) < 7 {
		return ""
	}
	if len(s) > 12 {
		s = s[:7]
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
			return ""
		}
	}
	return strings.ToLower(s)
}
