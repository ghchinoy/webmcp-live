#!/usr/bin/env bash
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

# Provisions low-cardinality Cloud Logging metrics and a Cloud Monitoring
# dashboard for WebMCP x Gemini Live Studio. Idempotent: re-running updates
# existing metrics and the dashboard in place.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: ./scripts/observability.sh [options]

  --env-file FILE           Load defaults from an env file (default: ./.deploy.env if present).
                            Precedence: CLI flags > shell env > env file > script defaults.
  --project ID              Google Cloud project (env GOOGLE_CLOUD_PROJECT, or gcloud default)
  --service NAME            Cloud Run service name (env SERVICE_NAME, default webmcp-live)
  --metric-prefix PREFIX    Prefix for log-based metric names (default webmcp_live)
  --dry-run                 Print the plan and generated configs without mutating GCP
  -h, --help                Show this help

Creates/updates 5 log-based counter metrics:
  - <prefix>_page_loads             (label: surface)
  - <prefix>_page_tool_invocations  (labels: tool, caller, ok)
  - <prefix>_voice_sessions         (session_ended count)
  - <prefix>_image_generations      (labels: quality, path)
  - <prefix>_security_events        (label: event)

and a 3-row Cloud Monitoring dashboard ("WebMCP x Gemini Live (<service>)")
combining Cloud Run traffic/latency/instances/egress, WebMCP/Gemini charts,
and embedded Cloud Logging Logs Panels.
USAGE
}

die() { echo "error: $*" >&2; exit 1; }

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE=""
ARGS=("$@")
for ((i = 0; i < ${#ARGS[@]}; i++)); do
  if [[ "${ARGS[$i]}" == "--env-file" && $((i + 1)) -lt ${#ARGS[@]} ]]; then
    ENV_FILE="${ARGS[$((i + 1))]}"
  fi
done
if [[ -z "$ENV_FILE" && -f "${REPO_ROOT}/.deploy.env" ]]; then
  ENV_FILE="${REPO_ROOT}/.deploy.env"
fi

load_env_file() {
  local file="$1" line key val
  [[ -f "$file" ]] || die "env file not found: $file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ ( "$val" == \"*\" && "$val" == *\" ) || ( "$val" == \'*\' && "$val" == *\' ) ]]; then
      val="${val:1:${#val}-2}"
    fi
    if [[ -z "${!key+x}" ]]; then
      export "${key}=${val}"
    fi
  done < "$file"
}

[[ -n "$ENV_FILE" ]] && load_env_file "$ENV_FILE"

PROJECT="${GOOGLE_CLOUD_PROJECT:-}"
SERVICE="${SERVICE_NAME:-webmcp-live}"
METRIC_PREFIX="${OBSERVABILITY_METRIC_PREFIX:-webmcp_live}"
DRY_RUN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) shift 2 ;;
    --project) PROJECT="${2:?}"; shift 2 ;;
    --service) SERVICE="${2:?}"; shift 2 ;;
    --metric-prefix) METRIC_PREFIX="${2:?}"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

command -v gcloud >/dev/null || die "gcloud CLI is required"
if [[ -z "$PROJECT" ]]; then
  PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
fi
[[ -n "$PROJECT" && "$PROJECT" != "(unset)" ]] || die "set --project or GOOGLE_CLOUD_PROJECT"
[[ "$SERVICE" =~ ^[a-z0-9-]+$ ]] || die "invalid --service '${SERVICE}'"
[[ "$METRIC_PREFIX" =~ ^[a-z][a-z0-9_]*$ ]] || die "invalid --metric-prefix '${METRIC_PREFIX}'"

M_PAGE_LOADS="${METRIC_PREFIX}_page_loads"
M_TOOLS="${METRIC_PREFIX}_page_tool_invocations"
M_SESSIONS="${METRIC_PREFIX}_voice_sessions"
M_IMAGES="${METRIC_PREFIX}_image_generations"
M_SECURITY="${METRIC_PREFIX}_security_events"
DASHBOARD_TITLE="WebMCP × Gemini Live (${SERVICE})"

TMPDIR_OBS="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_OBS"' EXIT

BASE_FILTER='resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"'"${SERVICE}"'\"'

cat > "${TMPDIR_OBS}/${M_PAGE_LOADS}.json" <<EOF
{
  "name": "${M_PAGE_LOADS}",
  "description": "Browser studio page loads from GET /api/config carrying X-Session-Id or X-WebMCP-Surface.",
  "filter": "${BASE_FILTER} AND jsonPayload.event=\"page_loaded\"",
  "metricDescriptor": {
    "metricKind": "DELTA",
    "valueType": "INT64",
    "labels": [
      {
        "key": "surface",
        "valueType": "STRING",
        "description": "WebMCP discovery surface (window.toolManager, document.modelContext, fallback, or unknown)"
      }
    ]
  },
  "labelExtractors": {
    "surface": "EXTRACT(jsonPayload.surface)"
  }
}
EOF

cat > "${TMPDIR_OBS}/${M_TOOLS}.json" <<EOF
{
  "name": "${M_TOOLS}",
  "description": "Allowlisted WebMCP page tool invocations from POST /api/telemetry (app UI and external agents).",
  "filter": "${BASE_FILTER} AND jsonPayload.event=\"page_tool_invoked\"",
  "metricDescriptor": {
    "metricKind": "DELTA",
    "valueType": "INT64",
    "labels": [
      {
        "key": "tool",
        "valueType": "STRING",
        "description": "Allowlisted WebMCP tool name"
      },
      {
        "key": "caller",
        "valueType": "STRING",
        "description": "Invocation caller (app or other_agent)"
      },
      {
        "key": "ok",
        "valueType": "STRING",
        "description": "Tool execution success (true or false)"
      }
    ]
  },
  "labelExtractors": {
    "tool": "EXTRACT(jsonPayload.tool)",
    "caller": "EXTRACT(jsonPayload.caller)",
    "ok": "EXTRACT(jsonPayload.ok)"
  }
}
EOF

cat > "${TMPDIR_OBS}/${M_SESSIONS}.json" <<EOF
{
  "name": "${M_SESSIONS}",
  "description": "Completed Gemini Live voice sessions (session_ended events).",
  "filter": "${BASE_FILTER} AND jsonPayload.event=\"session_ended\"",
  "metricDescriptor": {
    "metricKind": "DELTA",
    "valueType": "INT64"
  }
}
EOF

cat > "${TMPDIR_OBS}/${M_IMAGES}.json" <<EOF
{
  "name": "${M_IMAGES}",
  "description": "Image generate/edit proxy completions (BYOK or server-key).",
  "filter": "${BASE_FILTER} AND jsonPayload.event=\"image_generated\"",
  "metricDescriptor": {
    "metricKind": "DELTA",
    "valueType": "INT64",
    "labels": [
      {
        "key": "quality",
        "valueType": "STRING",
        "description": "Image quality tier (fast or high)"
      },
      {
        "key": "path",
        "valueType": "STRING",
        "description": "API path (/api/images/generate or /api/images/edit)"
      }
    ]
  },
  "labelExtractors": {
    "quality": "EXTRACT(jsonPayload.quality)",
    "path": "EXTRACT(jsonPayload.path)"
  }
}
EOF

cat > "${TMPDIR_OBS}/${M_SECURITY}.json" <<EOF
{
  "name": "${M_SECURITY}",
  "description": "Guardrail and security rejection events (origin_rejected, rate_limited, session_cap_rejected, setup_timeout).",
  "filter": "${BASE_FILTER} AND jsonPayload.event=(\"origin_rejected\" OR \"rate_limited\" OR \"session_cap_rejected\" OR \"setup_timeout\")",
  "metricDescriptor": {
    "metricKind": "DELTA",
    "valueType": "INT64",
    "labels": [
      {
        "key": "event",
        "valueType": "STRING",
        "description": "Guardrail event type"
      }
    ]
  },
  "labelExtractors": {
    "event": "EXTRACT(jsonPayload.event)"
  }
}
EOF

write_dashboard_json() {
  local out="$1" etag="${2:-}" etag_field=""
  if [[ -n "$etag" ]]; then
    etag_field="\"etag\": \"${etag}\","
  fi
  cat > "$out" <<EOF
{
  "displayName": "${DASHBOARD_TITLE}",
  ${etag_field}
  "mosaicLayout": {
    "columns": 12,
    "tiles": [
      {
        "xPos": 0,
        "yPos": 0,
        "width": 12,
        "height": 2,
        "widget": {
          "title": "Dashboard Guide",
          "text": {
            "content": "**Funnel & Callers:** Browser tab visits (\`page_loaded\`) → *Studio Page Loads (by WebMCP surface)*. Voice sessions (\`/ws/live\`) → *Voice Sessions* & *Voice Session Summaries* (\`session_ended\`). App UI (\`app\`) & external WebMCP agents (\`other_agent\`, e.g. Riptide) → *Page Tool Invocations* & *Recent Tool Invocations* (\`page_tool_invoked\`). All image calls → *Image Generations & Edits*. Correlate a single tab visit via ephemeral \`jsonPayload.sid\` (zero cookies/PII). Full widget guide: [docs/observability.md](https://github.com/ghchinoy/webmcp-live/blob/main/docs/observability.md)",
            "format": "MARKDOWN"
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 2,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Cloud Run Request Count (by status class)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_BAR",
                "legendTemplate": "\${metric.labels.response_code_class}",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"run.googleapis.com/request_count\" resource.type=\"cloud_run_revision\" resource.label.\"service_name\"=\"${SERVICE}\"",
                    "aggregation": {
                      "alignmentPeriod": "60s",
                      "perSeriesAligner": "ALIGN_RATE",
                      "crossSeriesReducer": "REDUCE_SUM",
                      "groupByFields": ["metric.label.response_code_class"]
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "req/s", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 6,
        "yPos": 2,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Cloud Run Request Latency (p50 / p95)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "LINE",
                "legendTemplate": "p50",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"run.googleapis.com/request_latencies\" resource.type=\"cloud_run_revision\" resource.label.\"service_name\"=\"${SERVICE}\"",
                    "aggregation": {
                      "alignmentPeriod": "60s",
                      "perSeriesAligner": "ALIGN_DELTA",
                      "crossSeriesReducer": "REDUCE_PERCENTILE_50"
                    }
                  }
                }
              },
              {
                "plotType": "LINE",
                "legendTemplate": "p95",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"run.googleapis.com/request_latencies\" resource.type=\"cloud_run_revision\" resource.label.\"service_name\"=\"${SERVICE}\"",
                    "aggregation": {
                      "alignmentPeriod": "60s",
                      "perSeriesAligner": "ALIGN_DELTA",
                      "crossSeriesReducer": "REDUCE_PERCENTILE_95"
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "ms", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 6,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Container Instance Count (active vs idle)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_AREA",
                "legendTemplate": "\${metric.labels.state}",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"run.googleapis.com/container/instance_count\" resource.type=\"cloud_run_revision\" resource.label.\"service_name\"=\"${SERVICE}\"",
                    "aggregation": {
                      "alignmentPeriod": "60s",
                      "perSeriesAligner": "ALIGN_MAX",
                      "crossSeriesReducer": "REDUCE_SUM",
                      "groupByFields": ["metric.label.state"]
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "instances", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 6,
        "yPos": 6,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Network Egress Bytes (per 5m)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "LINE",
                "legendTemplate": "egress bytes",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"run.googleapis.com/container/network/sent_bytes_count\" resource.type=\"cloud_run_revision\" resource.label.\"service_name\"=\"${SERVICE}\"",
                    "aggregation": {
                      "alignmentPeriod": "300s",
                      "perSeriesAligner": "ALIGN_SUM",
                      "crossSeriesReducer": "REDUCE_SUM"
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "bytes", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 10,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Studio Page Loads (by WebMCP surface)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_BAR",
                "legendTemplate": "\${metric.labels.surface}",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"logging.googleapis.com/user/${M_PAGE_LOADS}\" resource.type=\"cloud_run_revision\"",
                    "aggregation": {
                      "alignmentPeriod": "300s",
                      "perSeriesAligner": "ALIGN_SUM",
                      "crossSeriesReducer": "REDUCE_SUM",
                      "groupByFields": ["metric.label.surface"]
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "loads", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 6,
        "yPos": 10,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Gemini Live Voice Sessions (completed)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_BAR",
                "legendTemplate": "voice sessions",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"logging.googleapis.com/user/${M_SESSIONS}\" resource.type=\"cloud_run_revision\"",
                    "aggregation": {
                      "alignmentPeriod": "300s",
                      "perSeriesAligner": "ALIGN_SUM",
                      "crossSeriesReducer": "REDUCE_SUM"
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "sessions", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 14,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "WebMCP Page Tool Invocations (by tool & caller)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_BAR",
                "legendTemplate": "\${metric.labels.tool} (\${metric.labels.caller})",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"logging.googleapis.com/user/${M_TOOLS}\" resource.type=\"cloud_run_revision\"",
                    "aggregation": {
                      "alignmentPeriod": "300s",
                      "perSeriesAligner": "ALIGN_SUM",
                      "crossSeriesReducer": "REDUCE_SUM",
                      "groupByFields": [
                        "metric.label.tool",
                        "metric.label.caller"
                      ]
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "calls", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 6,
        "yPos": 14,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Image Generations & Edits (by path & quality)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_BAR",
                "legendTemplate": "\${metric.labels.path} (\${metric.labels.quality})",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"logging.googleapis.com/user/${M_IMAGES}\" resource.type=\"cloud_run_revision\"",
                    "aggregation": {
                      "alignmentPeriod": "300s",
                      "perSeriesAligner": "ALIGN_SUM",
                      "crossSeriesReducer": "REDUCE_SUM",
                      "groupByFields": [
                        "metric.label.path",
                        "metric.label.quality"
                      ]
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "images", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 18,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Security & Guardrail Events (rejections / limits)",
          "xyChart": {
            "dataSets": [
              {
                "plotType": "STACKED_BAR",
                "legendTemplate": "\${metric.labels.event}",
                "timeSeriesQuery": {
                  "timeSeriesFilter": {
                    "filter": "metric.type=\"logging.googleapis.com/user/${M_SECURITY}\" resource.type=\"cloud_run_revision\"",
                    "aggregation": {
                      "alignmentPeriod": "300s",
                      "perSeriesAligner": "ALIGN_SUM",
                      "crossSeriesReducer": "REDUCE_SUM",
                      "groupByFields": ["metric.label.event"]
                    }
                  }
                }
              }
            ],
            "yAxis": { "label": "events", "scale": "LINEAR" }
          }
        }
      },
      {
        "xPos": 6,
        "yPos": 18,
        "width": 6,
        "height": 4,
        "widget": {
          "title": "Recent Studio Page Loads (page_loaded — sid & WebMCP surface)",
          "logsPanel": {
            "resourceNames": ["projects/${PROJECT}"],
            "filter": "${BASE_FILTER} AND jsonPayload.event=\"page_loaded\""
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 22,
        "width": 12,
        "height": 5,
        "widget": {
          "title": "Voice Session Summaries (session_ended — turns, toolCalls, toolCounts, durationMs)",
          "logsPanel": {
            "resourceNames": ["projects/${PROJECT}"],
            "filter": "${BASE_FILTER} AND jsonPayload.event=\"session_ended\""
          }
        }
      },
      {
        "xPos": 0,
        "yPos": 27,
        "width": 6,
        "height": 5,
        "widget": {
          "title": "Recent Tool Invocations (app & other_agent)",
          "logsPanel": {
            "resourceNames": ["projects/${PROJECT}"],
            "filter": "${BASE_FILTER} AND jsonPayload.event=\"page_tool_invoked\""
          }
        }
      },
      {
        "xPos": 6,
        "yPos": 27,
        "width": 6,
        "height": 5,
        "widget": {
          "title": "Warnings & Rejections (severity >= WARNING)",
          "logsPanel": {
            "resourceNames": ["projects/${PROJECT}"],
            "filter": "${BASE_FILTER} AND severity>=WARNING"
          }
        }
      }
    ]
  }
}
EOF
}

cat <<PLAN
WebMCP Live Cloud Observability plan
  Config file   : ${ENV_FILE:-none}
  Project       : ${PROJECT}
  Service       : ${SERVICE}
  Metrics (5)   : ${M_PAGE_LOADS}, ${M_TOOLS}, ${M_SESSIONS}, ${M_IMAGES}, ${M_SECURITY}
  Dashboard     : ${DASHBOARD_TITLE}
PLAN

if [[ "$DRY_RUN" == true ]]; then
  echo
  echo "Dry run complete (no GCP resources modified)."
  exit 0
fi

upsert_metric() {
  local name="$1" file="$2"
  if gcloud logging metrics describe "$name" --project="$PROJECT" >/dev/null 2>&1; then
    echo "Updating log-based metric ${name}..."
    gcloud logging metrics update "$name" --project="$PROJECT" --config-from-file="$file" >/dev/null
  else
    echo "Creating log-based metric ${name}..."
    gcloud logging metrics create "$name" --project="$PROJECT" --config-from-file="$file" >/dev/null
  fi
}

upsert_metric "$M_PAGE_LOADS" "${TMPDIR_OBS}/${M_PAGE_LOADS}.json"
upsert_metric "$M_TOOLS" "${TMPDIR_OBS}/${M_TOOLS}.json"
upsert_metric "$M_SESSIONS" "${TMPDIR_OBS}/${M_SESSIONS}.json"
upsert_metric "$M_IMAGES" "${TMPDIR_OBS}/${M_IMAGES}.json"
upsert_metric "$M_SECURITY" "${TMPDIR_OBS}/${M_SECURITY}.json"

EXISTING_DASH="$(gcloud monitoring dashboards list \
  --project="$PROJECT" \
  --filter="displayName=\"${DASHBOARD_TITLE}\"" \
  --format='value(name)' | head -n 1 || true)"

DASH_FILE="${TMPDIR_OBS}/dashboard.json"
if [[ -n "$EXISTING_DASH" ]]; then
  ETAG="$(gcloud monitoring dashboards describe "$EXISTING_DASH" --project="$PROJECT" --format='value(etag)')"
  write_dashboard_json "$DASH_FILE" "$ETAG"
  echo "Updating dashboard ${EXISTING_DASH}..."
  gcloud monitoring dashboards update "$EXISTING_DASH" --project="$PROJECT" --config-from-file="$DASH_FILE" >/dev/null
  DASH_NAME="$EXISTING_DASH"
else
  write_dashboard_json "$DASH_FILE" ""
  echo "Creating dashboard '${DASHBOARD_TITLE}'..."
  DASH_NAME="$(gcloud monitoring dashboards create --project="$PROJECT" --config-from-file="$DASH_FILE" --format='value(name)')"
fi

DASH_ID="${DASH_NAME##*/}"
echo
echo "Observability ready!"
echo "Dashboard URL: https://console.cloud.google.com/monitoring/dashboards/builder/${DASH_ID}?project=${PROJECT}"
