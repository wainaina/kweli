# Kweli: one image for the website (KWELI_ROLE=web), the background jobs (KWELI_ROLE=worker), or both in one
# process (KWELI_ROLE=all, the default, for a single box). See deploy/README.md and deploy/docker-compose.yml.
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4300 \
    KWELI_ROLE=all

WORKDIR /app
# Dependencies first, so code changes don't reinstall them. Kweli's dependencies are plain JavaScript
# (no native builds), so the slim image is enough.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Code stays owned by root: the app user can read it, not change it.
COPY . .
# Media (logos, photos, uploads) and the embedded database, if one is used, live in /app/data: mount a volume.
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

USER node
EXPOSE 4300
# /health is "the process is up"; /ready (database and schema) is for whatever sends traffic.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4300)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.js"]
