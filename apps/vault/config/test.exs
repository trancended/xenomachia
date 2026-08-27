import Config

# We don't run a server during test. If one is required,
# you can enable the server option below.
config :xenomachia, XenomachiaWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  secret_key_base: "prJ3r4yP1DIe6qohDOYIFKpPBalLmDMuYFu4GXdP8WUyfdCqQvJs6FGzGmbkwpZw",
  server: false

# Replaye testowe idą do katalogu tymczasowego, nie do `priv/replays` — inaczej
# każde uruchomienie testów zostawiałoby śmieci w drzewie aplikacji, a `list/0`
# w teście widziałby pliki z poprzednich przebiegów.
config :xenomachia, :replay_dir, Path.expand("../tmp/test_replays", __DIR__)

# Print only warnings and errors during test
config :logger, level: :warning

# Initialize plugs at runtime for faster test compilation
config :phoenix, :plug_init_mode, :runtime

# Sort query params output of verified routes for robust url comparisons
config :phoenix,
  sort_verified_routes_query_params: true
