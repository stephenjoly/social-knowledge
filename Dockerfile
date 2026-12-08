FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json tsconfig.web.json vite.config.ts ./
COPY src ./src
COPY web ./web
COPY scripts/copy-roadmap.mjs ./scripts/copy-roadmap.mjs
COPY scripts/package-landing.mjs ./scripts/package-landing.mjs
COPY scripts/build-docs.mjs ./scripts/build-docs.mjs
COPY docs-site ./docs-site
COPY docs/guide ./docs/guide
COPY docs/readme ./docs/readme
COPY docs/screenshots ./docs/screenshots
COPY site ./site
COPY docs/roadmap/2026-09-24 ./docs/roadmap/2026-09-24
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
ARG YTDLP_VERSION=2026.08.19
ENV NODE_ENV=production \
    HOME=/tmp
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates iproute2 wireguard-tools util-linux \
    && pip3 install --no-cache-dir --break-system-packages "yt-dlp[default,curl-cffi]==${YTDLP_VERSION}" \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-ui ./dist-ui
COPY package.json ./
COPY deploy/vpn/supervisor.py /opt/social-knowledge/vpn-supervisor.py
RUN mkdir -p /data /vault /media && chown -R node:node /data /vault /media
USER node
EXPOSE 8787
CMD ["node", "dist/index.js"]

# Disposable Dokploy acceptance resource only; the ordinary image omits this CLI.
FROM runtime AS vpn-proof
ARG VCS_REF
LABEL org.opencontainers.image.revision=$VCS_REF
COPY scripts/vpn-dokploy-proof.mjs /opt/social-knowledge/vpn-proof.mjs

FROM runtime AS production
