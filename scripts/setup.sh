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

# One-time GCP project & least-privilege service account bootstrap for
# WebMCP x Gemini Live on Cloud Run. Idempotent; safe to re-run.
# Separates admin IAM/API setup from repeatable ./scripts/deploy.sh releases.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: ./scripts/setup.sh [options]

  --env-file FILE     Load defaults from an env file (default: ./.deploy.env if present).
                      Precedence: CLI flags > shell env > env file > script defaults.
  --project ID        Google Cloud project (env GOOGLE_CLOUD_PROJECT, or gcloud default)
  --region REGION     Cloud Run region (default us-central1; used in printed deploy command)
  --service NAME      Cloud Run service name (default webmcp-live)
  --auth-mode MODE    Auth mode: byok (default), vertex, or gemini-api
  --public            Prepare for public BYOK deployment (only allowed with --auth-mode byok;
                      skips enabling iap.googleapis.com)
  --sa-name ID        Runtime service account ID (6-30 lowercase letters/digits/hyphens, without
                      @<project>.iam.gserviceaccount.com; default: <service>-run)
  --dry-run           Print the plan and commands, then exit
  -y, --yes           Apply without asking
  -h, --help          Show this help

What this script does:
  1. Enables required GCP APIs (Cloud Run, Cloud Build, Artifact Registry, plus
     Vertex AI for --auth-mode vertex and IAP unless --public).
  2. Creates a dedicated Cloud Run runtime service account if it does not exist.
  3. Grants roles/aiplatform.user ONLY for --auth-mode vertex. For --auth-mode byok
     and gemini-api, the service account is intentionally left with ZERO project-level
     IAM roles (defense-in-depth).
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
    # Never override variables already set in the caller's shell environment.
    if [[ -z "${!key+x}" ]]; then
      export "${key}=${val}"
    fi
  done < "$file"
}

[[ -n "$ENV_FILE" ]] && load_env_file "$ENV_FILE"

PROJECT="${GOOGLE_CLOUD_PROJECT:-}"
REGION="${GOOGLE_CLOUD_LOCATION:-us-central1}"
SERVICE="${SERVICE_NAME:-webmcp-live}"
AUTH_MODE="${WEBMCP_AUTH_MODE:-byok}"
PUBLIC=false
case "${WEBMCP_PUBLIC:-false}" in
  1|true|TRUE|yes|YES) PUBLIC=true ;;
esac
SA_NAME="${SERVICE_ACCOUNT_NAME:-}"
DRY_RUN=false
ASSUME_YES=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) shift 2 ;;
    --project) PROJECT="${2:?}"; shift 2 ;;
    --region) REGION="${2:?}"; shift 2 ;;
    --service) SERVICE="${2:?}"; shift 2 ;;
    --auth-mode) AUTH_MODE="${2:?}"; shift 2 ;;
    --public) PUBLIC=true; shift ;;
    --sa-name) SA_NAME="${2:?}"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -y|--yes) ASSUME_YES=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

case "$AUTH_MODE" in
  vertex|gemini-api|byok) ;;
  *) die "invalid --auth-mode '${AUTH_MODE}' (expected byok, vertex, or gemini-api)" ;;
esac

if [[ "$PUBLIC" == true && "$AUTH_MODE" != "byok" ]]; then
  die "--public is only allowed with --auth-mode byok"
fi

command -v gcloud >/dev/null || die "gcloud is not installed"
if [[ -z "$PROJECT" ]]; then
  PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
  [[ "$PROJECT" == "(unset)" ]] && PROJECT=""
fi
[[ -n "$PROJECT" ]] || die "no GCP project set; pass --project ID, set GOOGLE_CLOUD_PROJECT, or configure .deploy.env"

if [[ -z "$SA_NAME" ]]; then
  # Derive a GCP-valid 6-30 char SA ID from the service name.
  base="$(printf '%s' "$SERVICE" | tr '[:upper:]_' '[:lower:]-' | tr -cd 'a-z0-9-' | sed 's/^-*//; s/-*$//')"
  base="${base:0:26}"
  base="${base%-}"
  SA_NAME="${base}-run"
fi

if [[ ! "$SA_NAME" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  die "invalid --sa-name '${SA_NAME}' (GCP requires 6-30 chars: lowercase letters, digits, hyphens, starting with a letter and ending with a letter or digit)"
fi

SA_EMAIL="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
SA_DISPLAY="WebMCP Live (${SERVICE}, ${AUTH_MODE})"

APIS=(
  run.googleapis.com
  cloudbuild.googleapis.com
  artifactregistry.googleapis.com
)
if [[ "$AUTH_MODE" == "vertex" ]]; then
  APIS+=(aiplatform.googleapis.com)
fi
if [[ "$PUBLIC" != true ]]; then
  APIS+=(iap.googleapis.com)
fi

SA_EXISTS=false
if gcloud iam service-accounts describe "$SA_EMAIL" --project "$PROJECT" >/dev/null 2>&1; then
  SA_EXISTS=true
fi

SA_ROLES=""
if [[ "$SA_EXISTS" == true ]]; then
  SA_ROLES="$(gcloud projects get-iam-policy "$PROJECT" \
    --flatten='bindings[].members' \
    --filter="bindings.members:serviceAccount:${SA_EMAIL}" \
    --format='value(bindings.role)' 2>/dev/null | paste -sd', ' - || true)"
fi

NEED_VERTEX_ROLE=false
IAM_PLAN="none (zero project-level IAM roles; defense-in-depth)"
if [[ "$AUTH_MODE" == "vertex" ]]; then
  if printf '%s' "$SA_ROLES" | grep -q 'roles/aiplatform.user'; then
    IAM_PLAN="already has roles/aiplatform.user"
  else
    NEED_VERTEX_ROLE=true
    IAM_PLAN="grant roles/aiplatform.user"
  fi
elif [[ -n "$SA_ROLES" ]]; then
  IAM_PLAN="WARNING: existing project roles found (${SA_ROLES}); ${AUTH_MODE} needs none"
fi

SA_STATUS="will create"
if [[ "$SA_EXISTS" == true ]]; then
  SA_STATUS="exists"
fi

cat <<PLAN
WebMCP Live GCP bootstrap plan
  Config file     : ${ENV_FILE:-none}
  Project         : ${PROJECT}
  Service         : ${SERVICE}
  Auth mode       : ${AUTH_MODE}$(if [[ "$PUBLIC" == true ]]; then echo " (public)"; else echo " (IAP)"; fi)
  APIs to enable  : ${APIS[*]}
  Service account : ${SA_EMAIL} (${SA_STATUS})
  Project IAM     : ${IAM_PLAN}
PLAN

print_cmd() {
  printf '  '
  local a
  for a in "$@"; do
    printf '%q ' "$a"
  done
  printf '\n'
}

ENABLE_CMD=(gcloud services enable "${APIS[@]}" --project "$PROJECT")
CREATE_SA_CMD=(gcloud iam service-accounts create "$SA_NAME"
  --project "$PROJECT"
  --display-name "$SA_DISPLAY"
  --description "Least-privilege Cloud Run runtime SA for ${SERVICE} (${AUTH_MODE})")
GRANT_VERTEX_CMD=(gcloud projects add-iam-policy-binding "$PROJECT"
  --member "serviceAccount:${SA_EMAIL}"
  --role roles/aiplatform.user
  --condition=None
  --quiet)

if [[ "$DRY_RUN" == true ]]; then
  echo
  echo "Dry run. These commands would run:"
  print_cmd "${ENABLE_CMD[@]}"
  if [[ "$SA_EXISTS" != true ]]; then
    print_cmd "${CREATE_SA_CMD[@]}"
  fi
  if [[ "$NEED_VERTEX_ROLE" == true ]]; then
    print_cmd "${GRANT_VERTEX_CMD[@]}"
  fi
  exit 0
fi

if [[ "$ASSUME_YES" != true ]]; then
  [[ -t 0 ]] || die "not running interactively; pass --yes"
  read -r -p "Apply bootstrap? [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 1; }
fi

echo "Enabling required APIs..."
"${ENABLE_CMD[@]}"

if [[ "$SA_EXISTS" != true ]]; then
  echo "Creating service account ${SA_EMAIL}..."
  "${CREATE_SA_CMD[@]}"
else
  echo "Service account ${SA_EMAIL} already exists; skipping creation."
fi

if [[ "$NEED_VERTEX_ROLE" == true ]]; then
  echo "Granting roles/aiplatform.user to ${SA_EMAIL}..."
  "${GRANT_VERTEX_CMD[@]}" >/dev/null
fi

cat <<DONE

Bootstrap complete.
  Service account: ${SA_EMAIL}

Next step — preview and deploy the Cloud Run service:
  ./scripts/deploy.sh --project ${PROJECT} --region ${REGION} --service ${SERVICE} --auth-mode ${AUTH_MODE}$(if [[ "$PUBLIC" == true ]]; then echo " --public"; fi) --service-account ${SA_EMAIL} --dry-run
DONE
