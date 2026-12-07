# Arix Tool execution worker setup

## Why the worker error appears

The API/control plane runs as a Vercel Function. The 31 execution capabilities that need real operating-system processes, toolchains, Chromium, Git, database drivers or containers are executed by a separate, persistent Docker worker. Vercel Functions cannot keep that worker running or provide its Docker daemon. When the worker heartbeat is missing or stale, the API rejects the call **before queueing the job and before charging tool quota**.

This is an infrastructure requirement, not an API-key problem. The runner uses the existing Redis defaults in `lib/redis.js`; setup does not require another third-party API key.

## Start the worker (Windows / macOS / Linux)

Requirements:

- Docker Desktop (Windows/macOS) or Docker Engine (Linux)
- Node.js 20 or newer (already required by this project)
- The Docker daemon must be running
- This repository checked out on the Docker host

From the repository root:

```bash
npm run runner:up
npm run runner:status
npm run runner:logs
```

The first command builds the sandbox image, then starts a detached Node.js supervisor on the Docker host. The supervisor restarts the worker if it exits unexpectedly. It runs in the background; run `npm run runner:up` again after a machine reboot unless you configure your operating system to launch the supervisor at sign-in/startup. The worker refreshes its heartbeat every ten seconds. The API will show it online after the heartbeat is visible in Redis. The worker runs directly on the host so Docker can mount the correct project workspace into each sandbox container on Windows, macOS and Linux.

Stop it with:

```bash
npm run runner:down
```

## Production availability

For continuously available execution, run the supervisor on an always-on Docker host. A personal computer works for testing, but jobs cannot execute while that computer is asleep, shut down, disconnected from the internet, or while Docker is stopped. Vercel deployment alone cannot provide 24/7 worker availability. Do not remove the heartbeat check or enqueue jobs while offline: that would create stuck jobs and misleading usage charges.

The worker uses the host Docker daemon, which grants it host-level control of Docker. Keep the Docker host private and only run the supervisor on a machine you administer. The worker exposes no public listening port.

## Verify

Open `https://YOUR-ARIX-TOOL.vercel.app/api/v1/health`. Check:

- `redis` is `PONG`.
- `runner.online` is `true`.
- `runner.state` is `online`.
- `runner.runnerId` is `arix-docker-worker` (or your configured runner ID).

If the worker is not online, inspect `npm run runner:logs`. Common causes are Docker Desktop not running, the Docker daemon unavailable, failure to build the sandbox image, or the hardcoded Redis endpoint being unreachable from the worker host.

## Capabilities without the Docker worker

The Redis-backed file manager and HMAC code-signing tool execute directly in the API. A limited JavaScript VM fallback, JavaScript syntax check, text diff, and runtime capability report are also available. The VM fallback is not a substitute for the Docker isolation boundary and does not turn Vercel into a general-purpose shell. Python, browser automation, dependency installation, real containers/processes, Git, database drivers, full test suites, profiling and native toolchains require the Docker worker.
