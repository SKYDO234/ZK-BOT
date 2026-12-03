# ZK BOT CLOUD — panel container image
# The panel needs the Docker CLI and access to a Docker daemon to host bots.
# Mount /var/run/docker.sock (see docker-compose.yml) or point DOCKER_HOST at
# a remote engine. Do not expose the socket to bot containers.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git tar unzip tini docker.io \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data/bots \
    DATABASE_PATH=/data/zkbot.db \
    LOG_LEVEL=info

WORKDIR /app

# Install dependencies first for layer caching.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY . .

RUN mkdir -p /data/bots /data/logs /data/backups /data/uploads /data/snapshots /data/cache \
 && chown -R node:node /data /app

USER node
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=20s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+ (process.env.PORT||3000) +'/api/health').then(r=>r.json()).then(h=>process.exit(h.status==='ok'?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]
