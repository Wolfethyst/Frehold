# Build: bundle the identity service to a single CJS file (boots clean,
# verified locally), then ship a slim runtime with only the external deps.
FROM node:24.24.0-slim AS build
WORKDIR /app
COPY services/identity/package.json services/identity/package-lock.json ./
RUN npm ci
COPY services/identity/src ./src
COPY services/identity/public ./public
RUN npx esbuild src/server.ts --bundle --platform=node --format=cjs \
    --target=node24 --outfile=dist/server.cjs \
    --external:@ardrive/turbo-sdk --external:viem \
    --external:@walletconnect/sign-client --external:@walletconnect/modal \
    --external:@hono/node-server --external:@ar.io/sdk --external:@solana/kit --external:hono \
    --define:import.meta.url=__filename_shim \
    --banner:js="var __filename_shim = 'file://' + __filename;"

FROM node:24.24.0-slim
WORKDIR /app
COPY services/identity/package.json services/identity/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
# Schema bootstrap: a virgin volume needs the DDL; store.ts reads ../db/schema.sql
# relative to dist/ (verified in the image-geometry rehearsal). Populated volumes
# come from the migrator and are never re-initialized.
COPY services/identity/db/schema.sql ./db/schema.sql
# Seed allowlist: copied to the volume on first boot if missing (operator-maintained)
COPY services/identity/data/creators.json ./seed/creators.json
ENV FREHOLD_DATA_DIR=/data NODE_ENV=production
EXPOSE 8787
CMD ["node", "dist/server.cjs"]
