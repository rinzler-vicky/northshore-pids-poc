# syntax=docker/dockerfile:1

# The Node.js base image is pinned here, the one place a container version lives.
# Package versions are pinned in package.json / package-lock.json.
ARG NODE_IMAGE=node:24.22.0-alpine

# Build stage: installs everything, type-checks and bundles. Needs the network.
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsdown.config.ts ./
COPY src ./src
COPY tools ./tools
RUN npm run build

# Runtime stage: production dependencies and the bundle only. Makes no network calls except
# to SANDBOX_URL and INCIDENT_SINK_URL, so it runs on an isolated network.
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY data/rules.json data/site-rules.json ./data/
USER node
# Documentation only: the service listens on whatever PORT is set to.
EXPOSE 8080
CMD ["node", "dist/main.mjs"]
