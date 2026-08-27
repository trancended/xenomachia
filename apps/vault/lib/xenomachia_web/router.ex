defmodule XenomachiaWeb.Router do
  @moduledoc """
  Trasy REST. Cała gra idzie kanałem binarnym — REST robi wyłącznie to, czego
  kanał zrobić nie może: **wydaje token, którym potem dołącza się do kanału**
  (`aa/docs/02-ELIXIR-SERWER.md` §4: „rola z tokenu, nie z parametrów tematu"),
  oraz oddaje rzeczy, które przeżywają mecz — replay i statystyki.
  """

  use XenomachiaWeb, :router

  pipeline :api do
    plug :accepts, ["json"]
  end

  # Replay wychodzi jako surowa binarka `.xnmr` (`docs/03-PROTOKOL.md` §5), więc
  # nie przechodzi przez `accepts ["json"]` — klient, który uczciwie deklaruje
  # `Accept: application/octet-stream`, dostałby 406 za powiedzenie prawdy.
  pipeline :binary do
  end

  scope "/api", XenomachiaWeb do
    pipe_through :api

    post "/match", MatchController, :create
    get "/match/:code", MatchController, :show
    get "/replay/:id/meta", ReplayController, :meta
    post "/telemetry", TelemetryController, :create
    get "/stats", StatsController, :index
  end

  scope "/api", XenomachiaWeb do
    pipe_through :binary

    get "/replay/:id", ReplayController, :show
  end
end
