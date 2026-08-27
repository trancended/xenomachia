# Serwer XENOMACHII (Elixir/Phoenix) — relay meczu, replaye, telemetria.
#
# Elixir 1.18 wystarcza (`mix.exs` wymaga `~> 1.17`); lokalnie projekt stoi na
# 1.19.3/OTP 28, ale nic w kodzie nie zależy od różnicy.
#
# Bez Ecto i bez Postgresa — stan meczu żyje w pamięci, replaye jako pliki
# (docs/00-PLAN.md §3). Dlatego obraz nie ma żadnej zależności zewnętrznej.

# --- etap 1: release ---------------------------------------------------------
FROM hexpm/elixir:1.18.4-erlang-27.3.4-alpine-3.21.3 AS build
RUN apk add --no-cache build-base git
WORKDIR /app

ENV MIX_ENV=prod
RUN mix local.hex --force && mix local.rebar --force

COPY mix.exs mix.lock ./
RUN mix deps.get --only prod && mix deps.compile

COPY config config
COPY lib lib
COPY priv priv
RUN mix compile && mix release

# --- etap 2: uruchomienie ----------------------------------------------------
FROM alpine:3.21
RUN apk add --no-cache libstdc++ ncurses-libs openssl curl

WORKDIR /app
COPY --from=build /app/_build/prod/rel/xenomachia ./

# Replaye są zapisywane na dysk. Jako wolumen w compose, żeby przeżywały
# przebudowę obrazu — inaczej każdy `docker compose build` kasuje dowody meczów.
RUN mkdir -p /app/priv/replays

ENV PHX_SERVER=true
ENV PORT=4003
EXPOSE 4003

# Zdrowie sprawdzamy endpointem REST, nie samym portem: otwarte gniazdo znaczy
# tylko, że BEAM wstał, a nie że aplikacja i drzewo nadzoru się podniosły.
#
# `/api/stats` zamiast dedykowanego `/api/health`, bo już istnieje i przechodzi
# przez `Xenomachia.Telemetry` — czyli przez proces z drzewa nadzoru. Drzewo
# nadzoru niewystartowane w `application.ex` było realnym defektem tego projektu
# (znalezionym dopiero, gdy `Match.create/1` zaczął padać), więc sprawdzenie
# dotykające go jest warte więcej niż `GET /`.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=6 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/stats" > /dev/null || exit 1

CMD ["bin/xenomachia", "start"]
