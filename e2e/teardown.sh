#!/usr/bin/env bash
# Removes every version of the module and the base infrastructure. Uses the same RESTATE_* variables as e2e/run.ts. The
# Restate environment itself is left as it is.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${RESTATE_ENVIRONMENT_ID:?}" "${RESTATE_REGION:?}" "${RESTATE_SIGNING_PUBLIC_KEY:?}"
: "${RESTATE_ADMIN_API_KEY:?}" "${RESTATE_TUNNEL_API_KEY:?}"
export TF_VAR_restate_admin_api_key="$RESTATE_ADMIN_API_KEY"

if [[ -f .e2e/last-apply.json ]]; then
  vars=(
    $(jq -r 'if .version == null then empty else "-var=service_version=\(.version)" end' .e2e/last-apply.json)
    -var="image=$(jq -r .image .e2e/last-apply.json)"
    -var="restate_environment_id=${RESTATE_ENVIRONMENT_ID}"
    -var="restate_region=${RESTATE_REGION}"
    -var="restate_signing_public_key=${RESTATE_SIGNING_PUBLIC_KEY}"
  )
  [[ -z "${RESTATE_PROXY_BASE_URL:-}" ]] || vars+=(-var="proxy_base_url=${RESTATE_PROXY_BASE_URL}")
  terraform -chdir=infra/service init -input=false -upgrade >/dev/null

  # Without force_destroy, a destroy must refuse to deregister the current version and keep its ECS service.
  version="$(terraform -chdir=infra/service output -raw current_version)"
  current="probe-${version}"
  cluster="$(terraform -chdir=infra/base output -raw cluster_arn)"
  if refusal="$(terraform -chdir=infra/service destroy -auto-approve -input=false -no-color "${vars[@]}" 2>&1)"; then
    echo "FAIL: destroy without force_destroy succeeded" >&2
    exit 1
  fi
  grep -q "Refusing to remove probe version ${version}" <<<"$refusal" || { echo "FAIL: destroy failed for another reason:" >&2; tail -30 <<<"$refusal" >&2; exit 1; }
  status="$(aws ecs describe-services --cluster "$cluster" --services "$current" --query 'services[0].status' --output text)"
  [[ "$status" == ACTIVE ]] || { echo "FAIL: ${current} is ${status} after the refused destroy" >&2; exit 1; }
  echo "PASS destroy without force_destroy refused and kept ${current}"

  # A destroy reads force_destroy from state, so it has to be applied first.
  terraform -chdir=infra/service apply -auto-approve -input=false -var=force_destroy=true "${vars[@]}"
  terraform -chdir=infra/service destroy -auto-approve -input=false -var=force_destroy=true "${vars[@]}"
  rm .e2e/last-apply.json
fi

TF_VAR_tunnel_api_key="$RESTATE_TUNNEL_API_KEY" terraform -chdir=infra/base destroy -auto-approve -input=false
