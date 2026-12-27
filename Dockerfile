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

# WebMCP x Gemini Live Studio. Built by scripts/deploy.sh with
# `gcloud run deploy --source .` from this directory.

# Stage 1: frontend (Lit + Vite; bundles the ffmpeg.wasm core)
# (docs/ is rendered into the /about view at build time.)
FROM node:24-alpine AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY docs/ /src/docs/
COPY frontend/ ./
RUN npm run build && node scripts/precompress.mjs dist/assets

# Stage 2: Go server
FROM golang:1.27.5-alpine AS backend
ARG APP_VERSION=""
ARG APP_COMMIT=""
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY VERSION *.go ./
RUN CGO_ENABLED=0 go build -trimpath \
    -ldflags="-s -w -X main.version=${APP_VERSION} -X main.commit=${APP_COMMIT}" \
    -o server .

# Stage 3: runtime
FROM alpine:3.22
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates && adduser -D -u 10001 app
WORKDIR /app
COPY --from=backend /app/server .
COPY --from=frontend /src/frontend/dist ./frontend/dist
USER app
ENV PORT=8080
ENV WEBMCP_AUTH_MODE=byok
EXPOSE 8080
CMD ["./server"]
