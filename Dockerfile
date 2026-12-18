# syntax=docker/dockerfile:1

ARG NODE_VERSION=26

# --- build: compile TypeScript, then drop dev dependencies ---------------------
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# --- runtime: production dependencies and compiled code only ---------------------
FROM node:${NODE_VERSION}-alpine AS runtime

ARG VERSION=dev
LABEL org.opencontainers.image.title="ddns-manager" \
      org.opencontainers.image.description="Self-hosted DynDNS manager with dual-stack support" \
      org.opencontainers.image.source="https://github.com/Andre0711er/ddns-manager" \
      org.opencontainers.image.licenses="GPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}"

ENV NODE_ENV=production \
    DDNS_PORT=8080

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# Application files stay owned by root; the app runs unprivileged and only writes to /data.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.DDNS_PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "--enable-source-maps", "dist/main.js"]
