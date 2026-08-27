defmodule XenomachiaWeb.ChannelCase do
  @moduledoc """
  Baza dla testów kanału `match:<kod>`.

  ## Czego ten przypadek testowy NIE sprawdza

  `Phoenix.ChannelTest` **omija transport**: buduje gniazdo wprost z modułu
  `UserSocket`, bez uścisku dłoni HTTP, bez serializatora i bez deklaracji
  `socket "/socket", ...` w `Endpoint`cie. Kanał nieosiągalny z sieci przechodzi
  tu na zielono — dokładnie ten błąd był w tym projekcie zastany.

  Dlatego równolegle stoi `test/xenomachia_web/e2e_socket_test.exs`, który idzie
  prawdziwym WebSocketem po prawdziwym porcie. Te dwa zestawy testują dwie różne
  rzeczy i żaden nie zastępuje drugiego.
  """

  use ExUnit.CaseTemplate

  using do
    quote do
      @endpoint XenomachiaWeb.Endpoint

      import Phoenix.ChannelTest
      import XenomachiaWeb.ChannelCase
    end
  end

  @doc """
  Świeży mecz + zajęty slot 0. Zwraca kod, token i parametry `phx_join`
  zgodne z wersjami serwera.
  """
  @spec new_match(keyword()) :: %{code: String.t(), token: String.t(), params: map()}
  def new_match(opts \\ []) do
    opts = Keyword.merge([seed: 42, arena_id: 3, char0: 1, char1: 2], opts)
    {:ok, %{code: code, token: token}} = Xenomachia.Match.create(opts)

    %{code: code, token: token, params: join_params(token)}
  end

  @doc "Parametry `phx_join` z wersjami zgodnymi z domyślnymi serwera."
  @spec join_params(String.t()) :: map()
  def join_params(token) do
    %{
      "token" => token,
      "wire_version" => 1,
      "layout_version" => 1,
      "sim_version" => 1,
      "content_hash" => 0
    }
  end

  @doc """
  Zatrzymuje mecz po teście. Mecz jest `restart: :temporary` pod
  `DynamicSupervisor`em, więc zatrzymanie go nie budzi nadzorcy.
  """
  @spec stop_match(String.t()) :: :ok
  def stop_match(code) do
    case Xenomachia.Match.whereis(code) do
      nil -> :ok
      pid -> if Process.alive?(pid), do: GenServer.stop(pid, :normal), else: :ok
    end
  catch
    :exit, _ -> :ok
  end

  @doc """
  Zrywa połączenie tak, jak zrobiłby to klient, któremu padła sieć.

  `Phoenix.ChannelTest.close/1` **zabija proces testu**, bo kanał jest z nim
  zlinkowany, a zamknięcie idzie z powodem `{:shutdown, :closed}` (udokumentowane
  w `Phoenix.ChannelTest`, sekcja „Leave and close"). Rozlinkowanie przed
  zamknięciem jest tu jedyną poprawną kolejnością — bez niego test rozłączenia
  wywala się zamiast sprawdzać zegar 30 s.
  """
  @spec client_disconnect(Phoenix.Socket.t()) :: :ok
  def client_disconnect(socket) do
    Process.unlink(socket.channel_pid)
    Phoenix.ChannelTest.close(socket)
  end

  @doc """
  Bariera synchronizacyjna dla procesu kanału.

  `Phoenix.ChannelTest.push/3` jest asynchroniczne — bez tego asercja o liczbie
  przekazanych ramek czytałaby stan w połowie serii. `:sys.get_state/1` jest
  zwykłym `call`em, więc wraca dopiero, gdy kanał przerobił całą skrzynkę przed nim.
  """
  @spec sync(pid()) :: :ok
  def sync(channel_pid) do
    _state = :sys.get_state(channel_pid)
    :ok
  end
end
