# 组装包含 Chromium 和离线识别资源的网页服务容器。
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    INS_WEB_HOST=0.0.0.0 \
    INS_WEB_SECURE_COOKIE=1 \
    PORT=8080

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && node node_modules/playwright-core/cli.js install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node src ./src
COPY LICENSE NOTICE THIRD_PARTY_NOTICES ./

USER node
EXPOSE 8080
CMD ["node", "src/web/index.ts"]
