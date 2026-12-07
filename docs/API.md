# Arix Tool API

Base URL examples below use `https://YOUR-ARIX-TOOL.vercel.app`.

## Authentication

Authenticated endpoints require:

```http
Authorization: Bearer arix_live_YOUR_KEY
Content-Type: application/json
```

Never send keys in query parameters. Use server-to-server requests for production integrations. Browser requests require the origin to be permitted both in `ARIX_CORS_ORIGINS` and in the API key's `allowedOrigins` (same-origin dashboard calls are accepted automatically).

## Discover tools

```http
GET /api/v1/tools
```

Returns all 33 tools, their descriptions, categories, input JSON Schemas and whether a connected Docker worker is required.

## Invoke a tool

```http
POST /api/v1/tools/file_system_manager
Authorization: Bearer arix_live_...
Content-Type: application/json

{
  "action": "write",
  "projectId": "website",
  "path": "src/message.txt",
  "content": "Created by the AI agent"
}
```

Direct tools return HTTP 200. Worker-backed tools return HTTP 202 with a `jobId` and `statusUrl`:

```json
{
  "success": true,
  "tool": "javascript_runtime",
  "jobId": "...",
  "status": "queued",
  "statusUrl": "/api/v1/jobs/..."
}
```

Poll until `completed` or `failed`:

```http
GET /api/v1/jobs/JOB_ID
Authorization: Bearer arix_live_...
```

Only the API key that created the job can read its status/result. Job records expire after `ARIX_JOB_TTL_SECONDS` (default 86400).

## Admin key provisioning

```http
POST /api/v1/admin/keys
Content-Type: application/json

{
  "label": "ArixAI production connector",
  "allowedOrigins": ["https://your-app.example"],
  "networkAllowed": false
}
```

The response includes the full API key once. Only the SHA-256 digest is retained. The admin token is a provisioning secret and must never be given to an agent or browser. `networkAllowed: true` grants that key permission to request network-enabled worker jobs; it does not make network the default.

Other admin endpoints:

- `GET /api/v1/admin/keys`
- `POST /api/v1/admin/keys/{keyId}/revoke`

## Tool action contracts

All worker tools accept common optional fields:

- `projectId`: project workspace (default `default`)
- `timeoutMs`: 1,000–60,000 milliseconds (default 30,000)
- `allowNetwork`: request outbound network; requires admin permission on that key
- `code` and `filename`/`path`: convenience input for language tools; files are persisted back to the workspace

### 43. `file_system_manager`

Synchronous, Redis-backed workspace operations:

```json
{"action":"list","projectId":"website","prefix":"src"}
{"action":"read","projectId":"website","path":"src/index.js"}
{"action":"write","projectId":"website","path":"src/index.js","content":"console.log('hello')"}
{"action":"move","projectId":"website","from":"src/index.js","to":"src/main.js"}
{"action":"delete","projectId":"website","path":"src/main.js"}
{"action":"stat","projectId":"website","path":"src/main.js"}
```

Workspace safety limits are configurable: default 256 KB per file, 2 MB total, and 1,000 files. Absolute paths and `..` traversal are rejected.

### 44. `terminal_executor`

```json
{"action":"run","projectId":"website","command":"node --version && ls -la"}
```

The command runs in `/workspace` inside the sandbox. Network is disabled unless explicitly allowed. It cannot access the host filesystem or host Docker socket.

### 45. `process_manager`

```json
{"action":"start","projectId":"website","command":"node server.js"}
{"action":"status","processId":"PROCESS_ID"}
{"action":"list"}
{"action":"stop","processId":"PROCESS_ID"}
```

Processes run as restricted containers and remain available while the worker host and Docker daemon remain available. A process uses the current project workspace. Stop unused processes to release resources.

### 46. `sandbox_runtime`

```json
{"action":"run","language":"javascript","code":"console.log(6 * 7)"}
{"action":"run","language":"python","code":"print(6 * 7)"}
```

### 47. `container_runtime`

```json
{"action":"capabilities"}
{"action":"create","processId":"web-preview","command":"node server.js"}
{"action":"list"}
{"action":"status","processId":"web-preview"}
{"action":"stop","processId":"web-preview"}
{"action":"run","command":"node --version"}
```

`create` starts a persistent managed sandbox using the project workspace and resource limits; `list`, `status` and `stop` manage it. `run` creates a short-lived sandbox. The service deliberately exposes its managed sandbox image, not arbitrary privileged Docker or host operations.

### 48–49. `python_runtime`, `javascript_runtime`

```json
{"action":"run","code":"print('hello')","filename":"main.py"}
{"action":"run","code":"console.log('hello')","filename":"main.js"}
```

### 50. `browser_runtime`

```json
{"action":"navigate","url":"http://127.0.0.1:3000","waitUntil":"domcontentloaded","screenshot":true}
```

Uses Playwright + Chromium. Local URLs work with network disabled; external hosts require `allowNetwork: true` and a key granted that permission. HTTP(S) subrequests and redirects are checked for private/metadata destinations. To launch a local development server first, include `command`, for example `{"action":"navigate","url":"http://127.0.0.1:3000","command":"npm run dev -- --host 127.0.0.1","screenshot":true}`. Optional `selector` returns a locator count.

### 51. `compiler_engine`

```json
{"action":"check","language":"typescript","path":"src/main.ts"}
{"action":"compile","language":"cpp","path":"src/main.cpp","outDir":"build"}
```

Languages: `javascript`, `typescript`, `python`, `java`, `c`, `cpp`. JavaScript is syntax-checked (Node.js uses JIT compilation); the other supported languages can compile or check their source. Compiled files are kept in the runner workspace.

### 52. `transpiler`

```json
{"action":"transpile","path":"src/main.ts","outDir":"dist"}
```

TypeScript is compiled to JavaScript using the installed TypeScript compiler.

### 53. `package_manager`

```json
{"action":"install","manager":"npm","packages":["zod"] ,"allowNetwork":true}
{"action":"remove","manager":"pip","packages":["requests"],"allowNetwork":true}
{"action":"list","manager":"npm"}
{"action":"ci","manager":"npm","allowNetwork":true}
```

Managers: `npm`, `pip`. Install/remove/ci require network permission. Installed dependencies and project caches persist on the worker host; package manifests/lockfiles are synced to Redis.

### 54. `dependency_resolver`

```json
{"action":"resolve","manager":"npm","allowNetwork":true}
{"action":"resolve","manager":"pip","manifest":"requirements.txt","allowNetwork":true}
{"action":"resolve","manager":"pip","packages":["fastapi>=0.110","uvicorn"],"allowNetwork":true}
{"action":"check","manager":"npm"}
```

`resolve` calculates compatible versions using the real npm/pip resolver and requires network permission; npm updates the lockfile without running package install scripts, while pip uses a dry-run report. `check` inspects currently installed dependencies without registry access.

### 55. `code_formatter`

```json
{"action":"format","language":"javascript","files":["src/main.js","src/helper.js"]}
{"action":"check","language":"python","files":["src/main.py"]}
```

Uses Prettier for JS/TS/JSON/CSS/HTML and Ruff for Python.

### 56. `code_linter`

```json
{"action":"lint","language":"javascript","files":["src/main.js"]}
{"action":"lint","language":"python","files":["src/main.py"]}
```

### 57. `type_checker`

```json
{"action":"check","language":"typescript","files":["src/main.ts"]}
{"action":"check","language":"python","files":["src/main.py"]}
```

### 58. `static_code_analyzer`

```json
{"action":"analyze","language":"javascript","files":["src/main.js"]}
{"action":"analyze","language":"python","files":["src/main.py"]}
```

Runs ESLint rules with a TypeScript parser for TypeScript or Bandit for Python.

### 59–61. Test runners

```json
{"action":"run","language":"javascript"}
{"action":"run","language":"python"}
{"action":"run","script":"test:integration"}
{"action":"run","command":"npm run test:integration"}
{"action":"run","args":["tests/smoke.spec.js"]}
```

Unit runs `node --test` or `pytest`; integration may run a named npm script or an explicit command; end-to-end uses Playwright Test or a supplied command.

### 62. `debugger`

```json
{"action":"debug","language":"javascript","path":"src/main.js"}
{"action":"debug","language":"python","path":"src/main.py"}
```

Non-interactive Node trace flags or Python development diagnostics are used. This is not a paused remote IDE debugger.

### 63. `git_engine`

Actions: `init`, `status`, `diff`, `log`, `add`, `commit`.

```json
{"action":"init"}
{"action":"status"}
{"action":"commit","message":"Add generated feature"}
```

Git metadata persists on the runner host in the project cache. Remote push/clone is not exposed.

### 64. `code_diff_engine`

```json
{"action":"diff","before":"const x = 1;\n","after":"const x = 2;\n"}
```

### 65. `build_engine`

```json
{"action":"build","language":"node"}
{"action":"build","language":"typescript"}
{"action":"build","language":"python"}
{"action":"build","command":"npm run build"}
```

### 66. `api_testing_engine`

```json
{"action":"request","url":"https://api.example.com/health","method":"GET","expectedStatus":200,"allowNetwork":true}
```

Supported methods: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS. Request headers/body can be supplied. Network permission is required.

### 67. `database_testing_client`

```json
{"action":"connect","database":"sqlite","path":"data/app.db"}
{"action":"connect","database":"postgres","connectionString":"postgresql://user:pass@host:5432/db","allowNetwork":true}
{"action":"connect","database":"mysql","connectionString":"mysql://user:pass@host:3306/db","allowNetwork":true}
```

Only a read-only `SELECT 1` connectivity check is executed. Remote database credentials are transient job input; do not put them in source files or logs.

### 68. `code_coverage_analyzer`

```json
{"action":"coverage","language":"javascript"}
{"action":"coverage","language":"python"}
```

### 69. `performance_profiler`

```json
{"action":"profile","language":"javascript","path":"src/main.js"}
{"action":"profile","language":"python","path":"src/main.py"}
```

### 70. `dependency_vulnerability_scanner`

```json
{"action":"scan","manager":"npm","allowNetwork":true}
{"action":"scan","manager":"pip","allowNetwork":true}
```

Uses npm audit or pip-audit advisory data. Network permission is required for current advisory lookups.

### 71. `secret_scanner`

```json
{"action":"scan"}
```

Runs detect-secrets over the workspace. The scanner is configured to return detector/file/line metadata rather than intentionally echoing detected secret values.

### 72. `software_license_scanner`

```json
{"action":"scan","manager":"npm"}
{"action":"scan","manager":"pip"}
```

### 73. `sbom_generator`

```json
{"action":"generate","manager":"npm"}
{"action":"generate","manager":"pip"}
```

Generates CycloneDX JSON files in the project workspace.

### 74. `code_signing_integrity_checker`

Synchronous server-side HMAC-SHA256 signing:

```json
{"action":"sign","files":{"src/main.js":"console.log('hello')"}}
```

Verification:

```json
{"action":"verify","files":{"src/main.js":"console.log('hello')"},"signature":"SIGNATURE_FROM_SIGN_OPERATION"}
```

Requires `ARIX_SIGNING_SECRET`. This is an HMAC integrity/signature service for connected applications, not a public-key code-signing certificate or OS trust-chain signature.

### 75. `multi_language_runtime_manager`

```json
{"action":"list"}
```

Reports the installed runtime/toolchain versions from the current sandbox image.

## MCP

`POST /api/mcp` accepts JSON-RPC requests with the same bearer authentication. Supported methods include `initialize`, `ping`, `tools/list`, and `tools/call`. The extra tool `arix_job_status` polls asynchronous job results. `tools/call` returns a queued job ID for worker-backed operations; the agent should poll using `arix_job_status`.

## Errors

Errors use a stable envelope:

```json
{
  "error": {
    "code": "RUNNER_OFFLINE",
    "message": "Execution worker is offline. Start the Docker worker on an always-on Docker host with npm run runner:up. Vercel Functions cannot start the persistent Docker worker. No job was queued or charged.",
    "setupCommand": "npm run runner:up",
    "noJobQueued": true,
    "charged": false,
    "requestId": "..."
  }
}
```

Common codes: `UNAUTHORIZED`, `INVALID_API_KEY`, `ORIGIN_NOT_ALLOWED`, `RATE_LIMITED`, `MONTHLY_QUOTA_EXCEEDED`, `RUNNER_OFFLINE`, `NETWORK_PERMISSION_REQUIRED`, `UNKNOWN_TOOL`, `JOB_NOT_FOUND`, `WORKSPACE_SIZE_LIMIT`.
