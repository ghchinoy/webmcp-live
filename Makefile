# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# WebMCP x Gemini Live Studio. See README.md.

.PHONY: help build run dev run-backend run-frontend test test-go test-frontend lint clean setup setup-dry-run deploy deploy-dry-run observability diagrams

help:
	@echo "make build          - frontend (npm ci first) + Go server"
	@echo "make run            - build, then serve on :8090 (loads .env if present; defaults to WEBMCP_AUTH_MODE=byok)"
	@echo "make dev            - start Go server (:8090) and Vite (:5173) together"
	@echo "make run-backend    - start only the Go server on :8090"
	@echo "make run-frontend   - start only Vite on :5173 (proxies /api and /ws to :8090)"
	@echo "make test           - Go tests (-race) + frontend Vitest (headless Chromium; CHROMIUM_PATH)"
	@echo "make lint           - gofmt, go vet, golangci-lint, tsc, prettier, shellcheck"
	@echo "make diagrams       - render docs/*.dot to light/dark WebP via ../graphviz-style"
	@echo "make setup          - one-time GCP APIs + least-privilege service account (see ./scripts/setup.sh --help)"
	@echo "make deploy         - Cloud Run deploy (see ./scripts/deploy.sh --help; loads .deploy.env if present)"
	@echo "make observability  - provision Cloud Logging metrics + Cloud Monitoring dashboard (./scripts/observability.sh)"

frontend/node_modules:
	cd frontend && npm ci

build: frontend/node_modules
	cd frontend && npm run build && npm run precompress
	go build -ldflags "-X main.commit=$$(git rev-parse --short HEAD 2>/dev/null || true)" -o webmcp-live .

run: build
	@set -a; [ -f .env ] && . ./.env; set +a; \
	WEBMCP_AUTH_MODE="$${WEBMCP_AUTH_MODE:-byok}" ./webmcp-live

dev: frontend/node_modules
	@$(MAKE) -j2 run-backend run-frontend

run-backend:
	@set -a; [ -f .env ] && . ./.env; set +a; \
	WEBMCP_AUTH_MODE="$${WEBMCP_AUTH_MODE:-byok}" go run .

run-frontend: frontend/node_modules
	cd frontend && npm run dev

test: test-go test-frontend

test-go:
	go vet . && go test -race -count=1 .

test-frontend: frontend/node_modules
	cd frontend && npm test

lint: frontend/node_modules
	@test -z "$$(gofmt -s -l .)" || { gofmt -s -l .; exit 1; }
	go vet .
	@if command -v golangci-lint >/dev/null; then golangci-lint run .; else echo "golangci-lint not installed; skipping"; fi
	@if command -v shellcheck >/dev/null; then shellcheck scripts/setup.sh scripts/deploy.sh scripts/observability.sh; else echo "shellcheck not installed; skipping"; fi
	cd frontend && npm run lint

setup:
	./scripts/setup.sh $(ARGS)

setup-dry-run:
	./scripts/setup.sh --dry-run $(ARGS)

deploy:
	./scripts/deploy.sh $(ARGS)

deploy-dry-run:
	./scripts/deploy.sh --dry-run $(ARGS)

observability:
	./scripts/observability.sh $(ARGS)

diagrams:
	@for f in $(abspath $(wildcard docs/*.dot)); do \
		$(MAKE) -C ../graphviz-style FILE="$$f" one; \
	done

clean:
	rm -rf webmcp-live frontend/dist
