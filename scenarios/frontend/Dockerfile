# Playwright base image ships Chromium + system fonts. Version pinned to the
# same release the journey-tests repo uses.
FROM mcr.microsoft.com/playwright:v1.59.1-noble
ARG NODE_VERSION=24.22.1

# AWS CLI v2 — used by entrypoint.sh to publish results to S3 in CI mode.
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl unzip ca-certificates "nodejs=${NODE_VERSION}-1nodesource1" \
  && test "$(node --version)" = "v${NODE_VERSION}" \
  && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/awscliv2.zip \
  && unzip -q /tmp/awscliv2.zip -d /tmp \
  && /tmp/aws/install \
  && rm -rf /tmp/aws /tmp/awscliv2.zip /var/lib/apt/lists/*

# Build from the repository root so both images use the same scheduler.
WORKDIR /opt/perftest/scenarios/frontend
COPY scenarios/frontend/package*.json ./
RUN npm ci --omit=dev

COPY lib/ /opt/perftest/lib/
COPY scenarios/frontend/lib/ ./lib/
COPY scenarios/frontend/tests/ ./tests/
COPY scenarios/frontend/entrypoint.sh ./
RUN chmod +x ./entrypoint.sh && node --input-type=module -e "await import('./tests/csoc-load-test.js'); await import('./tests/prn-obligations-load-test.js')"

ENV S3_ENDPOINT=https://s3.eu-west-2.amazonaws.com
ENV ENVIRONMENT=perf-test
ENV CI=true

ENTRYPOINT ["./entrypoint.sh"]
