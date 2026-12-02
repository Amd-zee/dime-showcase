FROM node:24.22.3-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.production.json ./
COPY src ./src
RUN npx tsc -p tsconfig.production.json

FROM node:24.22.3-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3400
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build --chown=node:node /app/dist/src ./dist/src
# API-first rollout: the website is deliberately absent from this image.
USER node
EXPOSE 3400
CMD ["node", "dist/src/server.js"]
