# Klient XENOMACHII — build Vite, serwowany przez nginx.
#
# Kontekstem budowania jest KATALOG GŁÓWNY repo, nie ten katalog: klient jest
# częścią workspace'u npm i importuje `@xeno/*` po aliasach z `vite.config.ts`.
# Kopiowanie samego `apps/client` dałoby build bez symulacji, contentu i renderu.
#
#   docker compose build client      (z katalogu głównego)

# --- etap 1: build -----------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /repo

# Najpierw manifesty — warstwa z `npm ci` unieważnia się dopiero przy zmianie
# zależności, a nie przy każdej zmianie kodu.
COPY package.json package-lock.json* ./
COPY packages/proto/package.json      packages/proto/
COPY packages/sim/package.json        packages/sim/
COPY packages/render/package.json     packages/render/
COPY packages/netcode/package.json    packages/netcode/
COPY packages/content/package.json    packages/content/
COPY packages/ui/package.json         packages/ui/
COPY apps/client/package.json         apps/client/
COPY tools/headless/package.json      tools/headless/
RUN npm install --no-audit --no-fund

COPY tsconfig.json ./
COPY packages ./packages
COPY apps/client ./apps/client

# `base: './'` w configu → ścieżki względne, więc nginx może serwować to
# z dowolnego prefiksu.
RUN npx vite build --config apps/client/vite.config.ts

# --- etap 2: serwowanie ------------------------------------------------------
FROM nginx:alpine
COPY --from=build /repo/apps/client/dist /usr/share/nginx/html
COPY apps/client/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
