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

# Deploys WebMCP x Gemini Live Studio to Google Cloud Run.
# Defaults to --auth-mode byok; supports --public (BYOK only) or IAP-protected
# vertex / gemini-api / byok deployments. Run from anywhere.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: ./scripts/deploy.sh [options]

  --env-file FILE           Load defaults from an env file (default: ./.deploy.env if present).
                            Precedence: CLI flags > shell env > env file > script defaults.
  --project ID              Google Cloud project (env GOOGLE_CLOUD_PROJECT, or gcloud default)
  --region REGION           Cloud Run region and Live location (default us-central1)
  --service NAME            Cloud Run service (default webmcp-live)
  --auth-mode MODE          Auth mode: byok (default), vertex, or gemini-api
  --live-model MODEL        Gemini Live model (env GEMINI_LIVE_MODEL; defaults to gemini-live-1
                            in byok / gemini-api mode, gemini-3.8-live in vertex mode)
  --public                  Deploy without IAP (--allow-unauthenticated). Only allowed with
                            --auth-mode byok. Defaults to 1 vCPU, 512Mi, timeout 720s,
                            concurrency 40, and --max-instances 3.
  --cpu N                   Cloud Run vCPU limit (default 1 with --public, 2 otherwise)
  --memory SIZE             Cloud Run memory limit (default 512Mi with --public, 2G otherwise)
  --timeout SECONDS         Cloud Run request timeout (default 720 with --public, 3600 otherwise)
  --concurrency N           Cloud Run max concurrent requests per instance (default 40 with --public)
  --max-instances N         Cloud Run max instances cap (default 3 with --public; unset otherwise)
  --service-account EMAIL   Cloud Run runtime service account (recommended zero-IAM SA for byok)
  --iap-group LIST          Google group(s) granted IAP access, comma-separated (ignored with --public)
  --iap-users LIST          User email(s) granted IAP access, comma-separated (incompatible with --public)
  --allowed-origins LIST    Comma-separated extra allowed origins (scheme://host[:port]; env
                            ALLOWED_ORIGINS). Only needed if a proxy/CDN rewrites the Host header
                            (Cloud Run domain mappings preserve Host). Kept across redeploys when omitted.
  --clear-allowed-origins   Remove ALLOWED_ORIGINS from the service
  --trusted-proxy-hops N    Trusted reverse proxies appending to X-Forwarded-For (env
                            TRUSTED_PROXY_HOPS; default 1 for direct Cloud Run behind Google
                            Frontend, set to 2 behind an external Cloud Load Balancer).
  --ot-token TOKEN          WebMCP Origin Trial token; repeat once per origin (run.app URL, custom
                            domain). Env WEBMCP_OT_TOKEN takes a comma-separated list. Replaces
                            the stored list; kept across redeploys when omitted.
  --clear-ot-token          Remove the Origin Trial tokens from the service
  --domain HOST             Custom domain for the service (env WEBMCP_DOMAIN). Creates the Cloud
                            Run domain mapping if missing, otherwise shows its status.
  --dry-run                 Print the plan and commands, then exit
  -y, --yes                 Deploy without asking
  -h, --help                Show this help

Without --public, the service is deployed behind IAP (--iap --no-allow-unauthenticated)
and IAP grants are only ever added. --public is strictly gated to --auth-mode byok so a
server-credentialed service can never be exposed unauthenticated.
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
REGION="${GOOGLE_CLOUD_LOCATION:-us-central1}"
SERVICE="${SERVICE_NAME:-webmcp-live}"
AUTH_MODE="${WEBMCP_AUTH_MODE:-byok}"
PUBLIC=false
case "${WEBMCP_PUBLIC:-false}" in
  1|true|TRUE|yes|YES) PUBLIC=true ;;
esac
CPU="${CLOUD_RUN_CPU:-}"
MEMORY="${CLOUD_RUN_MEMORY:-}"
TIMEOUT="${CLOUD_RUN_TIMEOUT:-}"
CONCURRENCY="${CLOUD_RUN_CONCURRENCY:-}"
MAX_INSTANCES="${MAX_INSTANCES:-}"
SERVICE_ACCOUNT="${SERVICE_ACCOUNT:-}"
IAP_GROUP="${IAP_GROUP:-}"
IAP_USERS="${IAP_USERS:-}"
IAP_USERS_EXPLICIT=false
ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-}"
CLEAR_ALLOWED_ORIGINS=false
TRUSTED_PROXY_HOPS="${TRUSTED_PROXY_HOPS:-1}"
OT_TOKENS=()
if [[ -n "${WEBMCP_OT_TOKEN:-}" ]]; then
  # shellcheck disable=SC2206 # split on commas/whitespace
  OT_TOKENS=(${WEBMCP_OT_TOKEN//,/ })
fi
DOMAIN="${WEBMCP_DOMAIN:-}"
CLEAR_OT=false
DRY_RUN=false
ASSUME_YES=false
LIVE_MODEL="${GEMINI_LIVE_MODEL:-}"
IMAGE_MODEL="${GEMINI_IMAGE_MODEL:-gemini-nano-banana-2.1}"
IMAGE_MODEL_HIGH="${GEMINI_IMAGE_MODEL_HIGH:-gemini-nano-banana-3}"
IMAGE_LOCATION="${GEMINI_IMAGE_LOCATION:-global}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) shift 2 ;;
    --project) PROJECT="${2:?}"; shift 2 ;;
    --region) REGION="${2:?}"; shift 2 ;;
    --service) SERVICE="${2:?}"; shift 2 ;;
    --auth-mode) AUTH_MODE="${2:?}"; shift 2 ;;
    --live-model) LIVE_MODEL="${2:?}"; shift 2 ;;
    --public) PUBLIC=true; shift ;;
    --cpu) CPU="${2:?}"; shift 2 ;;
    --memory) MEMORY="${2:?}"; shift 2 ;;
    --timeout) TIMEOUT="${2:?}"; shift 2 ;;
    --concurrency) CONCURRENCY="${2:?}"; shift 2 ;;
    --max-instances) MAX_INSTANCES="${2:?}"; shift 2 ;;
    --service-account) SERVICE_ACCOUNT="${2:?}"; shift 2 ;;
    --iap-group) IAP_GROUP="${2-}"; shift 2 ;;
    --iap-users) IAP_USERS="${2-}"; IAP_USERS_EXPLICIT=true; shift 2 ;;
    --allowed-origins) ALLOWED_ORIGINS="${2:?}"; shift 2 ;;
    --clear-allowed-origins) CLEAR_ALLOWED_ORIGINS=true; shift ;;
    --trusted-proxy-hops) TRUSTED_PROXY_HOPS="${2:?}"; shift 2 ;;
    --ot-token) OT_TOKENS+=("${2:?}"); shift 2 ;;
    --domain) DOMAIN="${2:?}"; shift 2 ;;
    --clear-ot-token) CLEAR_OT=true; shift ;;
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
  die "--public is only allowed with --auth-mode byok (refusing to expose server-funded ${AUTH_MODE} credentials)"
fi
if [[ "$PUBLIC" == true && "$IAP_USERS_EXPLICIT" == true ]]; then
  die "--public and --iap-users are incompatible"
fi
if [[ "$PUBLIC" == true ]]; then
  : "${CPU:=1}"
  : "${MEMORY:=512Mi}"
  : "${TIMEOUT:=720}"
  : "${CONCURRENCY:=40}"
  : "${MAX_INSTANCES:=3}"
else
  : "${CPU:=2}"
  : "${MEMORY:=2G}"
  : "${TIMEOUT:=3600}"
fi
if [[ -n "$MAX_INSTANCES" && ! "$MAX_INSTANCES" =~ ^[1-9][0-9]*$ ]]; then
  die "--max-instances must be a positive integer (got '${MAX_INSTANCES}')"
fi
if [[ -n "$CONCURRENCY" && ! "$CONCURRENCY" =~ ^[1-9][0-9]*$ ]]; then
  die "--concurrency must be a positive integer (got '${CONCURRENCY}')"
fi
if [[ ! "$TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  die "--timeout must be a positive integer (got '${TIMEOUT}')"
fi
if [[ ! "$TRUSTED_PROXY_HOPS" =~ ^[0-9]+$ ]]; then
  die "--trusted-proxy-hops must be a non-negative integer (got '${TRUSTED_PROXY_HOPS}')"
fi
if [[ -z "$LIVE_MODEL" ]]; then
  if [[ "$AUTH_MODE" == "byok" || "$AUTH_MODE" == "gemini-api" ]]; then
    LIVE_MODEL="gemini-live-1"
  else
    LIVE_MODEL="gemini-3.8-live"
  fi
fi

[[ "$CLEAR_OT" == true && ${#OT_TOKENS[@]} -gt 0 ]] && die "--ot-token and --clear-ot-token are exclusive"
[[ "$CLEAR_ALLOWED_ORIGINS" == true && -n "$ALLOWED_ORIGINS" ]] && die "--allowed-origins and --clear-allowed-origins are exclusive"
command -v gcloud >/dev/null || die "gcloud is not installed"

if [[ -z "$PROJECT" ]]; then
  PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
  [[ "$PROJECT" == "(unset)" ]] && PROJECT=""
fi
[[ -n "$PROJECT" ]] || die "no GCP project set; pass --project ID, set GOOGLE_CLOUD_PROJECT, or configure .deploy.env"

cd "$REPO_ROOT"

MEMBERS=()
add_members() {
  local kind="$1" list="$2" item
  local IFS=','
  for item in $list; do
    item="$(echo "$item" | tr -d '[:space:]')"
    [[ -n "$item" ]] && MEMBERS+=("${kind}:${item}")
  done
  return 0
}
if [[ "$PUBLIC" != true ]]; then
  add_members group "$IAP_GROUP"
  add_members user "$IAP_USERS"
fi

# --update-env-vars keeps variables not listed here, so Origin Trial tokens and
# ALLOWED_ORIGINS set on an earlier deploy survive a redeploy without re-passing them.
# gcloud's ^@^ prefix makes '@' the list separator, so base64 tokens and
# comma-separated lists pass through untouched.
ENV_VARS="^@^WEBMCP_AUTH_MODE=${AUTH_MODE}"
if [[ "$AUTH_MODE" == "byok" ]]; then
  # Used strictly to format logging.googleapis.com/trace; never enables Vertex AI.
  ENV_VARS+="@CLOUD_TRACE_PROJECT=${PROJECT}"
else
  ENV_VARS+="@GOOGLE_CLOUD_PROJECT=${PROJECT}@GOOGLE_CLOUD_LOCATION=${REGION}@GEMINI_IMAGE_LOCATION=${IMAGE_LOCATION}"
fi
ENV_VARS+="@GEMINI_LIVE_MODEL=${LIVE_MODEL}@GEMINI_IMAGE_MODEL=${IMAGE_MODEL}@GEMINI_IMAGE_MODEL_HIGH=${IMAGE_MODEL_HIGH}@TRUSTED_PROXY_HOPS=${TRUSTED_PROXY_HOPS}"

APP_VERSION="dev"
if [[ -f "${REPO_ROOT}/VERSION" ]]; then
  APP_VERSION="v$(tr -d '[:space:]' < "${REPO_ROOT}/VERSION")"
fi
APP_COMMIT="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || true)"
if [[ -n "$APP_COMMIT" ]]; then
  ENV_VARS+="@APP_COMMIT=${APP_COMMIT}"
fi

OT_DESC="unchanged"
if [[ ${#OT_TOKENS[@]} -gt 0 ]]; then
  OT_JOINED="$(IFS=,; echo "${OT_TOKENS[*]}")"
  ENV_VARS+="@WEBMCP_OT_TOKEN=${OT_JOINED}"
  OT_DESC="set (${#OT_TOKENS[@]} token(s))"
fi

ALLOWED_ORIGINS_DESC="unchanged (same-origin always allowed)"
if [[ -n "$ALLOWED_ORIGINS" ]]; then
  ENV_VARS+="@ALLOWED_ORIGINS=${ALLOWED_ORIGINS}"
  ALLOWED_ORIGINS_DESC="set (${ALLOWED_ORIGINS})"
fi

REMOVE_VARS=()
if [[ "$CLEAR_OT" == true ]]; then
  REMOVE_VARS+=(WEBMCP_OT_TOKEN)
  OT_DESC="removed"
fi
if [[ "$CLEAR_ALLOWED_ORIGINS" == true ]]; then
  REMOVE_VARS+=(ALLOWED_ORIGINS)
  ALLOWED_ORIGINS_DESC="removed (same-origin only)"
fi

DEPLOY_CMD=(gcloud run deploy "$SERVICE"
  --source .
  --project "$PROJECT"
  --region "$REGION")
if [[ "$PUBLIC" == true ]]; then
  DEPLOY_CMD+=(--allow-unauthenticated)
else
  DEPLOY_CMD+=(--iap --no-allow-unauthenticated)
fi
DEPLOY_CMD+=(--cpu "$CPU" --memory "$MEMORY" --no-cpu-throttling --timeout "$TIMEOUT")
if [[ -n "$CONCURRENCY" ]]; then
  DEPLOY_CMD+=(--concurrency "$CONCURRENCY")
fi
if [[ -n "$MAX_INSTANCES" ]]; then
  DEPLOY_CMD+=(--max-instances "$MAX_INSTANCES")
fi
if [[ -n "$SERVICE_ACCOUNT" ]]; then
  DEPLOY_CMD+=(--service-account "$SERVICE_ACCOUNT")
fi
DEPLOY_CMD+=(--update-env-vars "$ENV_VARS")
if [[ ${#REMOVE_VARS[@]} -gt 0 ]]; then
  REMOVE_JOINED="$(IFS=,; echo "${REMOVE_VARS[*]}")"
  DEPLOY_CMD+=(--remove-env-vars "$REMOVE_JOINED")
fi

IAP_ARGS=(--role=roles/iap.httpsResourceAccessor --resource-type=cloud-run
  --region="$REGION" --service="$SERVICE" --project="$PROJECT")

EXISTING_URL="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --format='value(status.url)' 2>/dev/null || true)"
CURRENT_IAP=""
if [[ "$PUBLIC" != true && -n "$EXISTING_URL" ]]; then
  CURRENT_IAP="$(gcloud iap web get-iam-policy "${IAP_ARGS[@]:1}" \
    --flatten='bindings[].members' --filter='bindings.role=roles/iap.httpsResourceAccessor' \
    --format='value(bindings.members)' 2>/dev/null | paste -sd' ' - || true)"
fi

# Runtime service account (only needs roles/aiplatform.user in vertex mode).
SA="$SERVICE_ACCOUNT"
if [[ -z "$SA" ]]; then
  SA="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" \
    --format='value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)"
fi
if [[ -z "$SA" ]]; then
  NUM="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)' 2>/dev/null || true)"
  [[ -n "$NUM" ]] && SA="${NUM}-compute@developer.gserviceaccount.com"
fi
SA_NOTE="unknown"
if [[ "$AUTH_MODE" == "byok" ]]; then
  if [[ -n "$SERVICE_ACCOUNT" ]]; then
    SA_NOTE="${SA} (explicit; no Vertex AI IAM needed in byok mode)"
  else
    SA_NOTE="${SA:-default} (no Vertex AI IAM needed; run ./scripts/setup.sh --project ${PROJECT} --service ${SERVICE} --auth-mode byok to create a zero-IAM SA)"
  fi
elif [[ -n "$SA" ]]; then
  if gcloud projects get-iam-policy "$PROJECT" --flatten='bindings[].members' \
      --filter="bindings.members:serviceAccount:${SA} AND bindings.role=roles/aiplatform.user" \
      --format='value(bindings.role)' 2>/dev/null | grep -q aiplatform; then
    SA_NOTE="${SA} (has roles/aiplatform.user)"
  else
    SA_NOTE="${SA} (roles/aiplatform.user NOT found; run ./scripts/setup.sh --project ${PROJECT} --service ${SERVICE} --auth-mode ${AUTH_MODE}
                    or grant: gcloud projects add-iam-policy-binding ${PROJECT} --member=serviceAccount:${SA} --role=roles/aiplatform.user)"
  fi
fi

DOMAIN_DESC="not checked (pass --domain HOST)"
DOMAIN_EXISTS=false
if [[ -n "$DOMAIN" ]]; then
  DM="$(gcloud beta run domain-mappings describe --domain "$DOMAIN" --project "$PROJECT" --region "$REGION" \
    --format='value(spec.routeName,status.conditions[0].type,status.conditions[0].status,status.conditions[0].message)' 2>/dev/null || true)"
  if [[ -n "$DM" ]]; then
    DOMAIN_EXISTS=true
    DOMAIN_DESC="mapped -> $(echo "$DM" | cut -f1); $(echo "$DM" | cut -f2)=$(echo "$DM" | cut -f3) $(echo "$DM" | cut -f4)"
  else
    DOMAIN_DESC="no mapping yet; will create it after deploying"
  fi
fi

if [[ "$PUBLIC" == true ]]; then
  ACCESS_DESC="Public (--allow-unauthenticated, BYOK only)"
else
  ACCESS_DESC="IAP only; adding: ${MEMBERS[*]:-nobody}"
fi
LIVE_LOC_DESC="v1beta (client key)"
if [[ "$AUTH_MODE" == "vertex" ]]; then
  LIVE_LOC_DESC="${REGION}"
elif [[ "$AUTH_MODE" == "gemini-api" ]]; then
  LIVE_LOC_DESC="v1beta (server key)"
fi
IMAGE_LOC_DESC="v1beta (client key)"
if [[ "$AUTH_MODE" != "byok" ]]; then
  IMAGE_LOC_DESC="${IMAGE_LOCATION}"
fi

cat <<PLAN
WebMCP Live deployment plan
  Version         : ${APP_VERSION}${APP_COMMIT:+ (${APP_COMMIT})}
  Config file     : ${ENV_FILE:-none}
  Project         : ${PROJECT}
  Region          : ${REGION}
  Service         : ${SERVICE}${EXISTING_URL:+ (exists: ${EXISTING_URL})}
  Auth mode       : ${AUTH_MODE}
  Live model      : ${LIVE_MODEL} (${LIVE_LOC_DESC})
  Image models    : fast ${IMAGE_MODEL}, high ${IMAGE_MODEL_HIGH} (${IMAGE_LOC_DESC})
  Access          : ${ACCESS_DESC}
  Resources       : ${CPU} vCPU, ${MEMORY}, timeout ${TIMEOUT}s, concurrency ${CONCURRENCY:-default}, max-instances ${MAX_INSTANCES:-default}
  Allowed origins : ${ALLOWED_ORIGINS_DESC}
  Trusted proxies : ${TRUSTED_PROXY_HOPS} hop(s)
  Origin Trial    : ${OT_DESC}
  Custom domain   : ${DOMAIN:-none}${DOMAIN:+ (${DOMAIN_DESC})}
  Service account : ${SA_NOTE}
PLAN
if [[ "$PUBLIC" != true ]]; then
  echo "  Current IAP     : ${CURRENT_IAP:-none}"
fi

print_cmd() {
  printf '  '
  local a
  for a in "$@"; do
    # Never echo the token.
    for t in ${OT_TOKENS[@]+"${OT_TOKENS[@]}"}; do a="${a//$t/<token>}"; done
    printf '%q ' "$a"
  done
  printf '\n'
}

if [[ "$DRY_RUN" == true ]]; then
  echo
  echo "Dry run. These commands would run:"
  print_cmd "${DEPLOY_CMD[@]}"
  for m in ${MEMBERS[@]+"${MEMBERS[@]}"}; do
    print_cmd gcloud iap web add-iam-policy-binding --member="$m" "${IAP_ARGS[@]}" --condition=None --quiet
  done
  if [[ -n "$DOMAIN" && "$DOMAIN_EXISTS" != true ]]; then
    print_cmd gcloud beta run domain-mappings create --service "$SERVICE" --domain "$DOMAIN" --project "$PROJECT" --region "$REGION"
  fi
  exit 0
fi

if [[ "$ASSUME_YES" != true ]]; then
  [[ -t 0 ]] || die "not running interactively; pass --yes"
  read -r -p "Deploy? [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 1; }
fi

echo "Deploying from source (Cloud Build)..."
"${DEPLOY_CMD[@]}"

for m in ${MEMBERS[@]+"${MEMBERS[@]}"}; do
  echo "Granting IAP access to ${m}..."
  gcloud iap web add-iam-policy-binding --member="$m" "${IAP_ARGS[@]}" --condition=None --quiet >/dev/null
done

if [[ -n "$DOMAIN" && "$DOMAIN_EXISTS" != true ]]; then
  echo "Creating domain mapping for ${DOMAIN}..."
  gcloud beta run domain-mappings create --service "$SERVICE" --domain "$DOMAIN" --project "$PROJECT" --region "$REGION" ||
    echo "warning: domain mapping failed. The deploying account must be a verified owner of the domain
         (gcloud domains verify <domain>); then rerun with --domain ${DOMAIN}." >&2
fi

URL="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')"
NOW_IAP=""
if [[ "$PUBLIC" != true ]]; then
  NOW_IAP="$(gcloud iap web get-iam-policy "${IAP_ARGS[@]:1}" \
    --flatten='bindings[].members' --filter='bindings.role=roles/iap.httpsResourceAccessor' \
    --format='value(bindings.members)' 2>/dev/null | paste -sd' ' - || true)"
fi
ORIGINS="  ${URL}"
if [[ -n "$DOMAIN" ]]; then
  ORIGINS+="
  https://${DOMAIN}"
  DSTATE="$(gcloud beta run domain-mappings describe --domain "$DOMAIN" --project "$PROJECT" --region "$REGION" \
    --format='value(status.conditions[0].type,status.conditions[0].status,status.conditions[0].message)' 2>/dev/null || true)"
fi
cat <<DONE

Deployed: ${URL}${DOMAIN:+
Domain:   https://${DOMAIN} (${DSTATE:-status unknown; certificates can take up to ~15-30 min})}
Access:   $(if [[ "$PUBLIC" == true ]]; then echo "Public (--allow-unauthenticated, BYOK only)"; else echo "IAP (${NOW_IAP:-none})"; fi)

WebMCP Origin Trial: register one token per origin (Chrome Origin Trials, feature "WebMCP"):
${ORIGINS}
then redeploy with one --ot-token per origin, e.g.:
  ./scripts/deploy.sh --service ${SERVICE} --auth-mode ${AUTH_MODE}$(if [[ "$PUBLIC" == true ]]; then echo " --public"; fi)${DOMAIN:+ --domain ${DOMAIN}} --ot-token <token-1>${DOMAIN:+ --ot-token <token-2>}
DONE
