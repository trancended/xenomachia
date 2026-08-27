defmodule XenomachiaWeb.ReplayController do
  @moduledoc """
  Wydawanie replayów.

  `GET /api/replay/:id` oddaje **surową binarkę** `.xnmr` z `docs/03-PROTOKOL.md` §5,
  a nie JSON-a z tablicą liczb. Powód: ten sam plik czyta klient w TS i narzędzie
  headless, a każde przepakowanie po drodze to okazja do rozjazdu formatu —
  dokładnie tego, przed czym ostrzega §1 protokołu.

  `GET /api/replay/:id/meta` oddaje metryczkę jako JSON (powód zakończenia, wynik,
  wynik weryfikacji nagłówka).

  Identyfikator z sieci **nie dotyka ścieżki pliku** przed przejściem przez
  `Xenomachia.Replay.valid_id?/1`. Bez tego `GET /api/replay/..%2f..%2fetc%2fpasswd`
  byłby odczytem dowolnego pliku.
  """

  use XenomachiaWeb, :controller

  alias Xenomachia.Replay

  @spec show(Plug.Conn.t(), map()) :: Plug.Conn.t()
  def show(conn, %{"id" => id}) do
    with {:ok, path} <- path_for(id),
         {:ok, bin} <- File.read(path) do
      conn
      |> put_resp_content_type("application/octet-stream", nil)
      |> put_resp_header("content-disposition", ~s(attachment; filename="#{id}.xnmr"))
      |> send_resp(200, bin)
    else
      :error -> error(conn, :bad_request, "bad_id")
      {:error, :enoent} -> error(conn, :not_found, "not_found")
      {:error, reason} -> error(conn, :internal_server_error, inspect(reason))
    end
  end

  @spec meta(Plug.Conn.t(), map()) :: Plug.Conn.t()
  def meta(conn, %{"id" => id}) do
    case Replay.verify(id) do
      {:ok, summary} -> json(conn, Map.put(summary, :meta, meta_or_nil(id)))
      {:error, :bad_id} -> error(conn, :bad_request, "bad_id")
      {:error, :not_found} -> error(conn, :not_found, "not_found")
      {:error, reason} -> error(conn, :unprocessable_entity, Atom.to_string(reason))
    end
  end

  # Brak metryczki nie unieważnia replaya: sam `.xnmr` wystarcza do odtworzenia,
  # `.meta` jest wygodą. Dlatego `nil`, a nie błąd całego żądania.
  defp meta_or_nil(id) do
    case Replay.load_meta(id) do
      {:ok, meta} -> meta
      {:error, _reason} -> nil
    end
  end

  defp path_for(id) do
    case Replay.path(id) do
      {:ok, path} -> {:ok, path}
      :error -> :error
    end
  end

  defp error(conn, status, reason) do
    conn
    |> put_status(status)
    |> json(%{error: reason})
  end
end
