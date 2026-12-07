#!/usr/bin/env sh
set -eu
: "${ARIX_TOOL_BASE_URL:?Set ARIX_TOOL_BASE_URL}"
curl --fail-with-body --silent --show-error \
  -X POST "${ARIX_TOOL_BASE_URL%/}/api/v1/admin/keys" \
  -H 'Content-Type: application/json' \
  --data '{"label":"ArixAI service connector","networkAllowed":false,"allowedOrigins":[]}'
