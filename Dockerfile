# Runs the plugins that are installed from GitHub (nothing else uses it)
FROM denoland/deno:bin-2.9.9 AS deno

############################################
# BUILD (TypeScript → dist), TEST, PACK the client
############################################
FROM node:22 AS build
WORKDIR /app

# 1. Install dependencies (all workspace manifests, so the lockfile matches)
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/server/package.json packages/server/
COPY packages/client/package.json packages/client/
COPY packages/web/package.json packages/web/
RUN npm ci

# 2. Build, test, and pack the client served at /install/devx.tgz
COPY packages packages
COPY CHANGELOG.md BOTS.md PLUGINS.md CONNECTORS.md ./
COPY scripts scripts
# Deno, so that the tests of the plugin runner's isolation run too
COPY --from=deno /deno /usr/local/bin/deno
RUN npm run build && npm test && npm run pack:client


############################################
# PRODUCTION DEPENDENCIES (no dev tools)
############################################
FROM node:22 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/server/package.json packages/server/
COPY packages/client/package.json packages/client/
COPY packages/web/package.json packages/web/
RUN npm ci --omit=dev


############################################
# SERVER RUNTIME
############################################
FROM node:22-slim AS server
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=80 \
    SSH_PORT=1122 \
    DATA_DIR=/app/data \
    CLIENT_TARBALL=/app/install/devx.tgz

# Manifests + production node_modules (wherever npm placed them), then the compiled code.
# The server runs the client's UI for SSH sessions, so both are here.
COPY --from=deps /app ./
COPY --from=build /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /app/packages/client/dist ./packages/client/dist
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/web/dist ./packages/web/dist
COPY --from=build /app/dist-pack/devx.tgz ./install/devx.tgz
COPY CHANGELOG.md BOTS.md PLUGINS.md CONNECTORS.md ./

# `docker exec -it devx_server devx-admin recover mary`
RUN printf '#!/bin/sh\nexec node /app/packages/server/dist/cli.js "$@"\n' > /usr/local/bin/devx-admin \
 && chmod +x /usr/local/bin/devx-admin \
 && mkdir -p /app/data && chown node:node /app/data \
 && install -d -o root -g node -m 770 /run/devx-runner && install -d -o node -g node -m 700 /run/devx-gateway

# SQLite database, uploaded files and the SSH host key live in /app/data: mount a volume there
VOLUME /app/data
USER node
EXPOSE 80 1122

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||80)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "packages/server/dist/index.js"]


############################################
# PLUGINS FROM GITHUB: their runner, and the gateway to the web addresses that an admin approved
############################################
# Only these few files, no packages: what isn't here can't be used by a plugin that breaks out.
FROM node:22-slim AS plugins
WORKDIR /app
COPY --from=deno /deno /usr/local/bin/deno
COPY --from=build /app/packages/server/dist/sandbox ./
RUN echo '{"type":"module"}' > package.json && rm -f *.test.js \
 && install -d -o root -g node -m 770 /run/devx-runner \
 && install -d -o node -g root -m 770 /run/devx-out \
 && install -d -o node -g node -m 700 /run/devx-gateway \
 && install -d -o root -g root -m 755 /plugins
ENTRYPOINT ["node", "main.js"]
