defmodule XenomachiaWeb.StatsController do
  @moduledoc """
  `GET /api/stats` — win-rate per postać per arena, plus zwinięcie po arenach.

  Czyta ETS bez pośrednictwa `GenServer`a (`Xenomachia.Telemetry.stats/0`), więc
  dashboard odpytujący to co sekundę nie wchodzi w drogę ingestowi.
  """

  use XenomachiaWeb, :controller

  alias Xenomachia.Telemetry

  @spec index(Plug.Conn.t(), map()) :: Plug.Conn.t()
  def index(conn, _params), do: json(conn, Telemetry.stats())
end
