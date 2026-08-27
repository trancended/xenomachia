defmodule Xenomachia.Match do
  @moduledoc """
  Jeden mecz = jeden `GenServer`, pod `DynamicSupervisor`, adresowany kodem pokoju
  przez `Registry`. Granica odpowiedzialności z `docs/01-ARCHITEKTURA.md` §7:

  > `apps/vault` widzi mecz jako **strumień bajtów wejść i ziarno**.
  > Nie zna pojęcia „hitbox".

  ## Co ten proces trzyma

  Kod pokoju, dwa sloty graczy (token + pid kanału), ziarno, `content_hash`,
  wersje protokołu/układu/symulacji, obsadę (arena, postacie) i stan
  (`:waiting | :running | :ended`). Nic z tego nie jest regułą gry — to jest
  metryczka meczu, którą klient dostaje w ramce `WELCOME` i po której da się
  odtworzyć replay.

  ## Czego ten proces NIE robi

  Nie liczy klatek, nie rozstrzyga SOCD, nie wie, co znaczy bit 4 wejścia.
  Przekazywanie ramek robi `Xenomachia.MatchRelay` **na surowych bajtach**.

  Jedyne miejsce, w którym serwer w ogóle zagląda do ładunku `INPUT`, to
  `record_input/3` — i zagląda wyłącznie do **koperty transportowej**
  (`start_frame`, `count`, tablica `u16`), żeby złożyć strumień do replaya.
  Nie interpretuje ani jednego bitu wejścia. Replay jest narzędziem debugowania
  desyncu (`docs/03-PROTOKOL.md` §5), więc serwer musi go mieć dla każdego meczu.

  ## Rozłączenie

  Slot zwolniony przez wyjście albo padnięcie kanału uruchamia zegar
  `#{30} s`; powrót tego samego tokenu przed jego upływem odwiesza mecz.
  Po upływie mecz kończy się `MATCH_END` z powodem `disconnect`
  (`docs/03-PROTOKOL.md` §4).
  """

  use GenServer, restart: :temporary

  require Logger

  alias Xenomachia.MatchRelay
  alias Xenomachia.Replay
  alias Xenomachia.Wire

  # Kod pokoju bez znaków, które gracz pomyli przy dyktowaniu przez telefon:
  # bez 0/O, 1/I/L. Zostaje 31 znaków, 6 pozycji = ~9·10^8 kombinacji.
  @alphabet ~c"ABCDEFGHJKMNPQRSTUVWXYZ23456789"
  @code_length 6
  @token_bytes 24

  @disconnect_grace_ms 30_000
  # Po zakończeniu mecz zostaje w pamięci jeszcze chwilę, żeby `GET /api/match/:kod`
  # miał co odpowiedzieć klientowi, który dopiero zauważył koniec.
  @linger_after_end_ms 300_000

  @max_players 2

  defmodule Slot do
    @moduledoc "Jeden slot gracza w meczu: token, podłączony kanał, zegar rozłączenia."

    @type t :: %__MODULE__{
            token: binary(),
            pid: pid() | nil,
            monitor: reference() | nil,
            timer: reference() | nil,
            claimed?: boolean()
          }

    defstruct token: nil, pid: nil, monitor: nil, timer: nil, claimed?: false
  end

  @type status :: :waiting | :running | :ended

  @type t :: %__MODULE__{
          code: String.t(),
          seed: non_neg_integer(),
          content_hash: non_neg_integer(),
          layout_version: non_neg_integer(),
          sim_version: non_neg_integer(),
          wire_version: non_neg_integer(),
          arena_id: non_neg_integer(),
          char0: non_neg_integer(),
          char1: non_neg_integer(),
          input_delay: non_neg_integer(),
          status: status(),
          slots: %{non_neg_integer() => Slot.t()},
          inputs: %{non_neg_integer() => %{non_neg_integer() => non_neg_integer()}},
          max_frame: non_neg_integer(),
          wins: {non_neg_integer(), non_neg_integer()},
          end_reason: atom() | nil,
          replay_id: String.t() | nil,
          created_at: integer()
        }

  defstruct code: nil,
            seed: 0,
            content_hash: 0,
            layout_version: 0,
            sim_version: 0,
            wire_version: 0,
            arena_id: 0,
            char0: 0,
            char1: 0,
            input_delay: 2,
            status: :waiting,
            slots: %{},
            inputs: %{0 => %{}, 1 => %{}},
            max_frame: 0,
            wins: {0, 0},
            end_reason: nil,
            replay_id: nil,
            created_at: 0

  # ---------------------------------------------------------------------------
  # API
  # ---------------------------------------------------------------------------

  @doc """
  Tworzy mecz i zwraca kod pokoju wraz z tokenem gracza 0.

  Opcje: `:seed`, `:content_hash`, `:layout_version`, `:sim_version`,
  `:wire_version`, `:arena_id`, `:char0`, `:char1`, `:input_delay`.
  Brakujące dostają wartości domyślne; ziarno losowe, jeśli nie podano.
  """
  @spec create(keyword()) :: {:ok, map()} | {:error, term()}
  def create(opts \\ []) do
    code = opts[:code] || fresh_code()

    spec = {__MODULE__, Keyword.put(opts, :code, code)}

    case DynamicSupervisor.start_child(Xenomachia.MatchSupervisor, spec) do
      {:ok, _pid} -> claim_slot(code)
      {:error, {:already_started, _pid}} -> {:error, :code_taken}
      {:error, reason} -> {:error, reason}
    end
  end

  @doc """
  Wydaje token na wolny slot istniejącego meczu (czyli: „dołączam do pokoju").
  Token jest jednorazowym prawem do slotu — kanał go potem okazuje w `phx_join`.
  """
  @spec claim_slot(String.t()) :: {:ok, map()} | {:error, :not_found | :full | :ended}
  def claim_slot(code) when is_binary(code), do: call(code, :claim_slot)

  @doc "Metryczka meczu dla REST-a. Nie zawiera tokenów."
  @spec info(String.t()) :: {:ok, map()} | {:error, :not_found}
  def info(code) when is_binary(code), do: call(code, :info)

  @doc """
  Podpina proces kanału do slotu na podstawie tokenu. Zwraca indeks gracza
  i dane do ramki `WELCOME`.

  Weryfikuje wersje klienta — rozjazd to `{:error, {:version_mismatch, ...}}`,
  czyli odmowa połączenia. To jest funkcja, nie awaria (`docs/03-PROTOKOL.md` §1).
  """
  @spec attach(String.t(), binary(), keyword()) ::
          {:ok, non_neg_integer(), map()} | {:error, term()}
  def attach(code, token, client \\ []) when is_binary(code) and is_binary(token) do
    call(code, {:attach, token, self(), client})
  end

  @doc "Odpina kanał od slotu (czyste wyjście). Uruchamia zegar 30 s."
  @spec detach(String.t(), non_neg_integer()) :: :ok
  def detach(code, index) when is_binary(code) do
    cast(code, {:detach, index})
  end

  @doc """
  Zapisuje kopertę ramki `INPUT` do strumienia replaya. Wołane **obok** ścieżki
  przekazywania, nie w niej — relay nie czeka na ten zapis.
  """
  @spec record_input(String.t(), non_neg_integer(), binary()) :: :ok
  def record_input(code, index, frame) when is_binary(code) and is_binary(frame) do
    cast(code, {:record_input, index, frame})
  end

  @doc "Kończy mecz, zapisuje replay i rozgłasza `MATCH_END`."
  @spec finish(String.t(), atom(), non_neg_integer(), non_neg_integer()) :: :ok
  def finish(code, reason, wins0 \\ 0, wins1 \\ 0) when is_binary(code) and is_atom(reason) do
    cast(code, {:finish, reason, wins0, wins1})
  end

  @doc "Czy mecz o tym kodzie istnieje."
  @spec exists?(String.t()) :: boolean()
  def exists?(code) when is_binary(code), do: whereis(code) != nil

  @doc "Pid procesu meczu albo `nil`."
  @spec whereis(String.t()) :: pid() | nil
  def whereis(code) when is_binary(code) do
    case Registry.lookup(Xenomachia.MatchRegistry, code) do
      [{pid, _}] -> pid
      [] -> nil
    end
  end

  @doc "Kody wszystkich żyjących meczów."
  @spec list_codes() :: [String.t()]
  def list_codes do
    Registry.select(Xenomachia.MatchRegistry, [{{:"$1", :_, :_}, [], [:"$1"]}])
  end

  @doc "Okres łaski na powrót rozłączonego gracza, w milisekundach."
  @spec disconnect_grace_ms() :: pos_integer()
  def disconnect_grace_ms, do: @disconnect_grace_ms

  @doc false
  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts) do
    code = Keyword.fetch!(opts, :code)
    GenServer.start_link(__MODULE__, opts, name: via(code))
  end

  defp via(code), do: {:via, Registry, {Xenomachia.MatchRegistry, code}}

  defp call(code, message) do
    GenServer.call(via(code), message)
  catch
    :exit, {:noproc, _} -> {:error, :not_found}
    :exit, {:normal, _} -> {:error, :not_found}
  end

  defp cast(code, message) do
    GenServer.cast(via(code), message)
  catch
    :exit, _ -> :ok
  end

  # ---------------------------------------------------------------------------
  # Kod pokoju i token
  # ---------------------------------------------------------------------------

  @doc "Losowy kod pokoju, który nie jest w tej chwili zajęty."
  @spec fresh_code() :: String.t()
  def fresh_code do
    code = random_code()
    if exists?(code), do: fresh_code(), else: code
  end

  defp random_code do
    for _ <- 1..@code_length, into: "", do: <<Enum.random(@alphabet)>>
  end

  defp fresh_token, do: Base.url_encode64(:crypto.strong_rand_bytes(@token_bytes), padding: false)

  @doc """
  Czy tekst wygląda jak kod pokoju. Używane przez REST, żeby nie wpuścić do
  `Registry` dowolnego napisu z sieci.
  """
  @spec valid_code?(term()) :: boolean()
  def valid_code?(code) when is_binary(code) do
    byte_size(code) == @code_length and
      code |> String.to_charlist() |> Enum.all?(&(&1 in @alphabet))
  end

  def valid_code?(_), do: false

  # ---------------------------------------------------------------------------
  # GenServer
  # ---------------------------------------------------------------------------

  @impl true
  def init(opts) do
    state = %__MODULE__{
      code: Keyword.fetch!(opts, :code),
      seed: Keyword.get_lazy(opts, :seed, fn -> :rand.uniform(0xFFFFFFFF) end),
      content_hash: Keyword.get(opts, :content_hash, 0),
      layout_version: Keyword.get(opts, :layout_version, 1),
      sim_version: Keyword.get(opts, :sim_version, 1),
      wire_version: Keyword.get(opts, :wire_version, 1),
      arena_id: Keyword.get(opts, :arena_id, 0),
      char0: Keyword.get(opts, :char0, 0),
      char1: Keyword.get(opts, :char1, 0),
      input_delay: Keyword.get(opts, :input_delay, 2),
      slots: %{},
      created_at: System.system_time(:second)
    }

    {:ok, state}
  end

  # Status sprawdzamy PRZED szukaniem wolnego slotu. Odwrotna kolejność (stan
  # zastany) wydawała token na zakończonym meczu, o ile tylko został w nim wolny
  # slot — `:ended` wracało wyłącznie przy komplecie graczy. Klient dostawał wtedy
  # poprawnie wyglądający token, którego `attach/3` i tak odrzucał; błąd objawiał
  # się dopiero na kanale, czyli dwa kroki od przyczyny.
  @impl true
  def handle_call(:claim_slot, _from, state) do
    with :ok <- check_status(state),
         index when is_integer(index) <- free_slot(state) do
      slot = %Slot{token: fresh_token(), claimed?: true}
      state = put_in(state.slots[index], slot)

      {:reply, {:ok, %{code: state.code, token: slot.token, player_index: index}}, state}
    else
      {:error, reason} -> {:reply, {:error, reason}, state}
      nil -> {:reply, {:error, :full}, state}
    end
  end

  def handle_call(:info, _from, state), do: {:reply, {:ok, public_info(state)}, state}

  def handle_call({:attach, token, pid, client}, _from, state) do
    with :ok <- check_status(state),
         :ok <- check_versions(state, client),
         {:ok, index} <- find_slot_by_token(state, token) do
      {:reply, {:ok, index, welcome(state, index)}, do_attach(state, index, pid)}
    else
      {:error, reason} -> {:reply, {:error, reason}, state}
    end
  end

  @impl true
  def handle_cast({:detach, index}, state), do: {:noreply, do_detach(state, index)}

  def handle_cast({:record_input, index, frame}, state) do
    {:noreply, do_record_input(state, index, frame)}
  end

  def handle_cast({:finish, reason, wins0, wins1}, state) do
    {:noreply, do_finish(state, reason, {wins0, wins1})}
  end

  @impl true
  def handle_info({:DOWN, ref, :process, _pid, _reason}, state) do
    case Enum.find(state.slots, fn {_i, slot} -> slot.monitor == ref end) do
      {index, _slot} -> {:noreply, do_detach(state, index)}
      nil -> {:noreply, state}
    end
  end

  def handle_info({:disconnect_timeout, index}, state) do
    slot = state.slots[index]

    if slot && slot.pid == nil do
      Logger.info("mecz #{state.code}: gracz #{index} nie wrócił w #{@disconnect_grace_ms} ms")
      {:noreply, do_finish(state, :disconnect, state.wins)}
    else
      {:noreply, state}
    end
  end

  def handle_info(:linger_expired, state), do: {:stop, :normal, state}

  def handle_info(_message, state), do: {:noreply, state}

  # ---------------------------------------------------------------------------
  # Sloty
  # ---------------------------------------------------------------------------

  defp free_slot(state) do
    Enum.find(0..(@max_players - 1), fn index ->
      case state.slots[index] do
        nil -> true
        %Slot{claimed?: false} -> true
        _ -> false
      end
    end)
  end

  defp check_status(%{status: :ended}), do: {:error, :ended}
  defp check_status(_state), do: :ok

  # Rozjazd wersji to odmowa połączenia — funkcja, nie awaria
  # (`docs/03-PROTOKOL.md` §1 pkt 3). Klient dostaje powód, żeby móc powiedzieć
  # graczowi „zaktualizuj grę", a nie „coś poszło nie tak".
  defp check_versions(state, client) do
    mismatches =
      for key <- [:wire_version, :layout_version, :sim_version, :content_hash],
          value = client[key],
          value != nil,
          value != Map.fetch!(state, key),
          do: {key, Map.fetch!(state, key), value}

    case mismatches do
      [] -> :ok
      list -> {:error, {:version_mismatch, list}}
    end
  end

  defp find_slot_by_token(state, token) do
    match =
      Enum.find(state.slots, fn {_index, slot} ->
        slot.claimed? and is_binary(slot.token) and
          Plug.Crypto.secure_compare(slot.token, token)
      end)

    case match do
      {index, slot} -> if slot.pid, do: {:error, :slot_busy}, else: {:ok, index}
      nil -> {:error, :bad_token}
    end
  end

  defp do_attach(state, index, pid) do
    slot = state.slots[index]
    if slot.timer, do: Process.cancel_timer(slot.timer)

    slot = %{slot | pid: pid, monitor: Process.monitor(pid), timer: nil}
    state = put_in(state.slots[index], slot)

    maybe_start(state)
  end

  defp maybe_start(%{status: :waiting} = state) do
    if connected_count(state) == @max_players do
      Logger.info("mecz #{state.code}: obaj gracze na miejscu, start")
      %{state | status: :running}
    else
      state
    end
  end

  defp maybe_start(state), do: state

  defp connected_count(state) do
    Enum.count(state.slots, fn {_index, slot} -> slot.pid != nil end)
  end

  # Odpięcie musi być idempotentne, bo dochodzi **dwiema** drogami naraz:
  # `terminate/2` kanału woła `detach/2`, a monitor kanału daje `:DOWN`. Bez tego
  # warunku drugie wejście nadpisywałoby referencję zegara, pierwszy zegar
  # zostawałby bez właściciela i mecz dostawałby dwa `{:disconnect_timeout, i}`.
  # Pilnuje tego `test/xenomachia/match_test.exs` („podwójne odpięcie…").
  #
  # Slot zajęty tokenem, ale nigdy niepodłączony (pid == nil), też tu wpada
  # i to jest poprawne: gracz, który wziął token i nie dołączył, nie ma prawa
  # uruchomić zegara kończącego mecz.
  defp do_detach(state, index) do
    case state.slots[index] do
      nil ->
        state

      %Slot{pid: nil} ->
        state

      slot ->
        if slot.monitor, do: Process.demonitor(slot.monitor, [:flush])
        detach_slot(state, index, slot)
    end
  end

  defp detach_slot(%{status: :ended} = state, index, slot) do
    put_in(state.slots[index], %{slot | pid: nil, monitor: nil})
  end

  defp detach_slot(state, index, slot) do
    timer = Process.send_after(self(), {:disconnect_timeout, index}, @disconnect_grace_ms)

    Logger.info(
      "mecz #{state.code}: gracz #{index} rozłączony, czekam #{@disconnect_grace_ms} ms"
    )

    put_in(state.slots[index], %{slot | pid: nil, monitor: nil, timer: timer})
  end

  # ---------------------------------------------------------------------------
  # Strumień wejść dla replaya
  # ---------------------------------------------------------------------------

  # Zaglądamy wyłącznie do koperty transportowej. `inputs` to lista `u16`, którą
  # zapisujemy bez interpretacji — dokładnie te same bity wrócą przy odtwarzaniu.
  # Redundancja (te same klatki w kolejnych ramkach) wchodzi do mapy idempotentnie.
  defp do_record_input(%{status: :ended} = state, _index, _frame), do: state

  defp do_record_input(state, index, frame)
       when is_integer(index) and index >= 0 and index < @max_players do
    case Wire.decode(frame) do
      {:ok, :input, %{start_frame: start, inputs: inputs}} ->
        merge_inputs(state, index, start, inputs)

      _other ->
        state
    end
  end

  defp do_record_input(state, _index, _frame), do: state

  defp merge_inputs(state, index, start, inputs) do
    {stream, last} =
      inputs
      |> Enum.with_index()
      |> Enum.reduce({state.inputs[index], state.max_frame}, fn {value, offset}, {acc, max} ->
        frame_no = start + offset
        {Map.put(acc, frame_no, value), max(max, frame_no)}
      end)

    state
    |> put_in([Access.key!(:inputs), index], stream)
    |> Map.put(:max_frame, last)
  end

  # ---------------------------------------------------------------------------
  # Koniec meczu
  # ---------------------------------------------------------------------------

  defp do_finish(%{status: :ended} = state, _reason, _wins), do: state

  defp do_finish(state, reason, wins) do
    {wins0, wins1} = wins
    state = %{state | end_reason: reason, wins: wins}
    frames = Replay.frame_count(state)

    replay_id =
      case Replay.save(state) do
        {:ok, id} ->
          id

        {:error, why} ->
          Logger.error("mecz #{state.code}: nie udało się zapisać replaya: #{inspect(why)}")
          nil
      end

    payload = %{
      reason: Wire.match_end_reason(reason),
      wins0: wins0,
      wins1: wins1,
      frames: frames
    }

    MatchRelay.broadcast(state.code, Wire.encode(:match_end, payload))

    Process.send_after(self(), :linger_expired, @linger_after_end_ms)

    Logger.info("mecz #{state.code}: koniec (#{reason}), #{frames} klatek, replay #{replay_id}")

    %{state | status: :ended, replay_id: replay_id}
  end

  # ---------------------------------------------------------------------------
  # Widoki stanu
  # ---------------------------------------------------------------------------

  defp welcome(state, index) do
    %{
      player_index: index,
      seed: state.seed,
      arena_id: state.arena_id,
      char0: state.char0,
      char1: state.char1,
      input_delay: state.input_delay
    }
  end

  defp public_info(state) do
    {wins0, wins1} = state.wins

    %{
      code: state.code,
      status: state.status,
      seed: state.seed,
      content_hash: state.content_hash,
      layout_version: state.layout_version,
      sim_version: state.sim_version,
      wire_version: state.wire_version,
      arena_id: state.arena_id,
      char0: state.char0,
      char1: state.char1,
      input_delay: state.input_delay,
      players: connected_count(state),
      slots_claimed: Enum.count(state.slots, fn {_i, s} -> s.claimed? end),
      frames: state.max_frame,
      wins: [wins0, wins1],
      end_reason: state.end_reason,
      replay_id: state.replay_id,
      created_at: state.created_at
    }
  end
end
