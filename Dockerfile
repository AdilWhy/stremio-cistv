# syntax=docker/dockerfile:1

FROM node:20-alpine

ENV NODE_ENV=production \
    PORT=7000

WORKDIR /app

# Install production deps first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# App source.
COPY server.js ./
COPY src ./src

# Run as the unprivileged user that ships with the node image.
USER node

EXPOSE 7000

# Liveness: the manifest must be servable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/manifest.json" || exit 1

CMD ["node", "server.js"]
