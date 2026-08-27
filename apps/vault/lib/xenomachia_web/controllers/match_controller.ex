defmodule XenomachiaWeb.MatchController do
  @moduledoc """
  Tworzenie meczu i dołączanie do niego.

  `POST /api/match` bez `code` **tworzy** mecz, z `code` **dołącza** do istniejącego.
  Jedno wejście na obie operacje, bo z punktu widzenia klienta to jest ta sama
  rzecz: „daj mi token na slot". Odpowiedź zawiera token, którym kanał
  `match:<kod>` potwierdza prawo do slotu.

  Token wychodzi **wyłącznie tutaj** i **wyłącznie raz**. `GET /api/match/:code`
  go nie zwraca — inaczej znajomość kodu pokoju (6 znaków dyktowanych przez
  telefon) wystarczyłaby, żeby przejąć cudzy slot.
  """

  use XenomachiaWeb, :controller

  alias Xenomachia.Match

  # Parametry konfiguracji meczu z sieci, każdy z sufitem zakresu. Sufity nie są
  # kosmetyką: te liczby trafiają wprost do ramki `WELCOME`, a `Xenomachia.Wire`
  # podnosi wyjątek przy polu poza zakresem — czyli bez tej kontroli klient
  # wywracałby proces kanału jednym `arena_id: 70000`.
  @int_params [
    seed: 0xFFFFFFFF,
    content_hash: 0xFFFFFFFF,
    layout_version: 0xFFFF,
    sim_version: 0xFFFF,
    wire_version: 0xFFFF,
    arena_id: 0xFFFF,
    char0: 0xFFFF,
    char1: 0xFFFF,
    input_delay: 0xFF
  ]

  @spec create(Plug.Conn.t(), map()) :: Plug.Conn.t()
  def create(conn, params) do
    case Map.get(params, "code") do
      nil -> create_match(conn, params)
      code -> join_match(conn, code)
    end
  end

  defp create_match(conn, params) do
    case build_opts(params) do
      {:ok, opts} -> reply_slot(conn, Match.create(opts), :created)
      {:error, field} -> error(conn, :bad_request, "bad_param: #{field}")
    end
  end

  defp join_match(conn, code) do
    if Match.valid_code?(code) do
      reply_slot(conn, Match.claim_slot(code), :ok)
    else
      error(conn, :bad_request, "bad_code")
    end
  end

  defp reply_slot(conn, {:ok, slot}, status) do
    conn
    |> put_status(status)
    |> json(%{
      code: slot.code,
      token: slot.token,
      player_index: slot.player_index,
      socket: "/socket",
      topic: "match:" <> slot.code
    })
  end

  defp reply_slot(conn, {:error, :not_found}, _status), do: error(conn, :not_found, "not_found")
  defp reply_slot(conn, {:error, :full}, _status), do: error(conn, :conflict, "full")
  defp reply_slot(conn, {:error, :ended}, _status), do: error(conn, :conflict, "ended")

  defp reply_slot(conn, {:error, reason}, _status) do
    error(conn, :internal_server_error, inspect(reason))
  end

  @spec show(Plug.Conn.t(), map()) :: Plug.Conn.t()
  def show(conn, %{"code" => code}) do
    with true <- Match.valid_code?(code),
         {:ok, info} <- Match.info(code) do
      json(conn, info)
    else
      false -> error(conn, :bad_request, "bad_code")
      {:error, :not_found} -> error(conn, :not_found, "not_found")
    end
  end

  # Przepisujemy wyłącznie znane klucze na znane atomy — lista `@int_params` jest
  # w kodzie, więc żaden klucz z sieci nie tworzy atomu.
  defp build_opts(params) do
    Enum.reduce_while(@int_params, {:ok, []}, fn {key, max}, {:ok, acc} ->
      case fetch_int(params, Atom.to_string(key), max) do
        :missing -> {:cont, {:ok, acc}}
        {:ok, value} -> {:cont, {:ok, [{key, value} | acc]}}
        :error -> {:halt, {:error, key}}
      end
    end)
  end

  defp fetch_int(params, key, max) do
    case Map.get(params, key) do
      nil -> :missing
      value when is_integer(value) and value >= 0 and value <= max -> {:ok, value}
      _other -> :error
    end
  end

  defp error(conn, status, reason) do
    conn
    |> put_status(status)
    |> json(%{error: reason})
  end
end
