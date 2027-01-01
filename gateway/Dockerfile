FROM node:26-slim
WORKDIR /app
# git fetches the runbook repository that the policy file can name.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
# Playwright is used only as a CDP client here; no browser is installed in the image.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY scripts ./scripts
# The audit log lives on a volume; the volume takes this ownership when it is first created.
RUN mkdir -p /data /config && chown node:node /data
USER node
EXPOSE 8787 8788
CMD ["node", "src/main.ts"]
