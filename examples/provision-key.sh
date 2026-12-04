#!/usr/bin/env sh
set -eu
: "${ARIX_TOOL_BASE_URL:?Set ARIX_TOOL_BASE_URL}"
: "${ARIX_ADMIN_TOKEN:?Set ARIX_ADMIN_TOKEN}"
curl --fail-with-body --silent --show-error \
  -X POST "${ARIX_TOOL_BASE_URL%/}/api/v1/admin/keys" \
  -H "Authorization: Bearer ${ARIX_ADMIN_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{"label":"ArixAI service connector","networkAllowed":false,"allowedOrigins":[]}'
