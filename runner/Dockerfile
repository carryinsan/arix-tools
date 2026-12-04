FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PATH="/opt/pytools/bin:${PATH}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv python3-pip python3-dev \
    build-essential default-jdk-headless git diffutils chromium \
    ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN npm install --global --no-audit --no-fund \
    typescript prettier eslint @typescript-eslint/parser playwright @playwright/test \
    @cyclonedx/cyclonedx-npm license-checker

RUN python3 -m venv /opt/pytools \
    && pip install --no-cache-dir \
      pytest coverage ruff mypy bandit detect-secrets pip-audit pip-licenses \
      cyclonedx-bom 'psycopg[binary]' pymysql

RUN mkdir -p /workspace /opt/arix \
    && chown -R node:node /workspace /opt/arix \
    && chmod 755 /opt/arix

COPY --chown=node:node execute.mjs /opt/arix/execute.mjs

ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
USER node
WORKDIR /workspace

CMD ["node", "/opt/arix/execute.mjs"]
