defmodule XenomachiaWeb.TelemetryController do
  @moduledoc """
  `POST /api/telemetry` — ingest zdarzeń balansowych po meczu
  (`docs/03-PROTOKOL.md` §6).

  REST-em, nie kanałem, i to jest celowe: ładunek leci **po** meczu, więc nie ma
  powodu, żeby dzielił ścieżkę z ramkami wrażliwymi na latencję. Klient, który
  zdążył się już rozłączyć z kanałem, i tak ma gdzie to wysłać.

  Walidacja i biała lista pól są w `Xenomachia.Telemetry.normalize/1` — tutaj
  jest wyłącznie tłumaczenie powodu odrzucenia na kod HTTP.
  """

  use XenomachiaWeb, :controller

  alias Xenomachia.Telemetry

  @spec create(Plug.Conn.t(), map()) :: Plug.Conn.t()
  def create(conn, params) do
    case Telemetry.ingest(payload(params)) do
      {:ok, record} ->
        conn
        |> put_status(:accepted)
        |> json(%{ok: true, match_id: record.match_id, char: record.char})

      {:error, reason} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: describe(reason)})
    end
  end

  # Phoenix wkłada do `params` klucze trasy; ładunek telemetrii ma własne klucze,
  # a `_json` pojawia się, gdy klient przyśle tablicę zamiast obiektu.
  defp payload(%{"_json" => value}) when is_map(value), do: value
  defp payload(params), do: Map.drop(params, ["_json"])

  defp describe({:bad_field, field}), do: "bad_field: #{field}"
  defp describe(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp describe(reason), do: inspect(reason)
end
