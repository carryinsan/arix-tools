# Security and deployment notes

Arix Tool executes user-supplied code. Treat its worker as a high-risk execution service and isolate it accordingly.

## Required controls included

- API keys are cryptographically random and only stored as SHA-256 digests.
- Admin provisioning is separate from developer API authentication.
- Keys can be revoked; each job and workspace is scoped to a key ID.
- Redis stores workspaces, queues, heartbeat, job status and quota counters.
- Monthly quota and per-minute request gates use Redis Lua scripts to update counters atomically.
- Worker-backed calls fail before quota consumption when the worker heartbeat is stale.
- Browser CORS is origin-configurable; API-key origin allowlists are checked at authentication.
- Workspace paths reject absolute paths and parent-directory traversal.
- Request bodies, file sizes, workspace size, file count, tool timeout and output sizes are bounded.
- Containers default to no network, a read-only root filesystem, no-new-privileges, all Linux capabilities dropped, CPU/memory/PID/file-descriptor limits and a writable workspace mount only.
- Arbitrary privileged Docker operations and user-provided Dockerfiles are not exposed.

## Deployment hardening checklist

1. Run the worker on a dedicated VM/host, not on the Vercel function host.
2. Do not expose `/var/run/docker.sock` outside the worker machine. Docker daemon access is effectively host-root access.
3. Use a dedicated Redis database for Arix Tool. The worker has a Standard REST token because it must pop queue items and write job results; keep this token private.
4. Set a unique, high-entropy `ARIX_ADMIN_TOKEN` and a different `ARIX_SIGNING_SECRET`.
5. Set `ARIX_CORS_ORIGINS` to explicit origins. Avoid `*` in production.
6. Issue network-disabled API keys by default. Grant network permission only to trusted projects and agents.
7. Treat code/database/API-testing jobs as untrusted. Network-enabled containers can make outbound requests; isolate the worker host from internal networks and cloud metadata endpoints.
8. Keep worker host firewall rules restrictive. Allow only required access to Upstash and package registries/approved destinations.
9. Back up `.runner-data` securely. It contains project caches, local Git metadata and potentially source code/secrets.
10. Rotate/revoke leaked API keys and Upstash tokens promptly. Never log raw Authorization headers or database connection strings.
11. Monitor Vercel and Upstash usage separately. The application quota does not override provider-level free-tier quotas.
12. For production, add external monitoring/alerting and routine dependency/image updates.

## Important limitations

- A Docker container is a useful isolation layer, not a perfect security boundary against kernel or Docker vulnerabilities. Do not use this setup as a public multi-tenant hostile-code execution platform without stronger isolation (for example, dedicated disposable VMs or a hardened microVM runtime).
- Network-enabled jobs are powerful and should be granted carefully. The default is `--network none`. Browser requests and the API tester reject private/metadata destinations, but a general network-enabled command can still reach outbound destinations; grant network permission only to trusted keys.
- The code signing tool uses HMAC-SHA256 with a shared secret. It is not an asymmetric signing certificate and does not establish a public software publisher identity.
- The debugger offers non-interactive trace output only.
- One worker instance per Redis database is required in this release; multi-worker lease coordination is not implemented.
- The API tester is intended for an application's own APIs. It resolves and pins public destinations to reduce DNS-rebinding/SSRF exposure. Browser automation checks the destination and each HTTP(S) request, but browser DNS is not pinned at the socket layer. Grant network permission only to trusted callers and use a dedicated worker network.
- Vercel Hobby is documented for non-commercial personal use. Confirm plan eligibility for the intended production workload.
