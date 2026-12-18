# syntax=docker/dockerfile:1
# SPDX-License-Identifier: GPL-3.0-or-later
ARG NODE_IMAGE=node:24.24.0-bookworm-slim
FROM ${NODE_IMAGE} AS base
WORKDIR /workspace

FROM base AS dependencies
RUN apt-get update \
  && apt-get install --yes --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS development
ENV NODE_ENV=development
COPY . .
CMD ["npm", "run", "dev"]

FROM dependencies AS build
COPY . .
RUN npm run build

FROM ${NODE_IMAGE} AS production
ENV NODE_ENV=production
WORKDIR /app
RUN groupadd --system app && useradd --system --gid app --home-dir /app app \
  && mkdir -p /data \
  && chown app:app /data
COPY package.json package-lock.json ./
COPY --from=dependencies --chown=app:app /workspace/node_modules ./node_modules
RUN npm prune --omit=dev && chown -R app:app /app
COPY --from=build --chown=app:app /workspace/dist ./dist
COPY --chown=app:app container-entrypoint.sh /usr/local/bin/container-entrypoint
RUN chmod 755 /usr/local/bin/container-entrypoint
USER app
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/container-entrypoint"]
CMD ["node", "dist/index.js"]
