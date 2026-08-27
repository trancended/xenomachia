defmodule Xenomachia.Telemetry do
  @moduledoc """
  Ingest i agregacja telemetrii balansu. Kształt ładunku z `docs/03-PROTOKOL.md` §6:

      { match_id, char, opponent, arena, adapt_A,
        hits, whiffs, blocks, brace_success, throws,
        fractures_caused, fractures_taken, excisions,
        surge_spent, rounds_won, round_lengths }

  Zdarzenia przychodzą **po meczu**, nie w trakcie — w trakcie liczy się wyłącznie
  latencja walki. Jeden mecz daje dwa zgłoszenia, po jednym z perspektywy każdego
  gracza, więc `char` to zawsze postać nadawcy, a `opponent` przeciwnika.

  Po co: balans 6 postaci × 8 aren to 48 kontekstów i 21 par matchupów.
  Bez agregacji robi się to na przeczucie (GDD §11.4).

  ## Bezpieczeństwo wejścia

  Ładunek przychodzi z sieci jako JSON ze **stringowymi** kluczami. Zamiana na
  atomy idzie wyłącznie przez `String.to_existing_atom/1` **plus** sprawdzenie
  obecności w białej liście `allowed_fields/0`. Nigdzie nie ma `String.to_atom/1`
  — tablica atomów jest globalna dla węzła i nie ma odzysku pamięci, więc klient
  mógłby ją zapchać (`aa/docs/02-ELIXIR-SERWER.md` §4).

  Wartości liczbowe są sprawdzane co do typu i zakresu. Klient, który przyśle
  `hits: 10_000_000`, nie ma prawa przesunąć średnich.

  ## Agregacja

  ETS, dwie tabele: surowe rekordy (ostatnie `#{2000}`) i kubełki
  `{char, arena}`. Zapisy idą przez `GenServer` (raz na mecz, więc szeregowanie
  nic nie kosztuje), odczyty prosto z ETS, równolegle.
  """

  use GenServer

  require Logger

  @records :xenomachia_telemetry_records
  @buckets :xenomachia_telemetry_buckets
  @seen :xenomachia_telemetry_seen

  # Ile rundy trzeba wygrać, żeby wygrać mecz. Odpowiednik ROUNDS_TO_WIN
  # z packages/proto/src/constants.ts — stała wspólna dla obu stron
  # (`aa/docs/03-PROTOKOL-KLIENT-SERWER.md` §4).
  @rounds_to_win 2

  @max_records 2_000

  # Sufity sanity — powyżej nich ładunek jest odrzucany w całości, nie obcinany.
  # Mecz 3-rundowy to ~3600 klatek; 5000 trafień znaczyłoby więcej niż jedno na klatkę.
  @max_counter 100_000
  @max_id 0xFFFF
  @max_rounds 5
  @max_round_lengths 9
  @max_match_id_bytes 64

  @counter_fields [
    :hits,
    :whiffs,
    :blocks,
    :brace_success,
    :throws,
    :fractures_caused,
    :fractures_taken,
    :excisions,
    :surge_spent,
    :adapt_a
  ]

  @id_fields [:char, :opponent, :arena]

  @allowed_fields [:match_id, :round_lengths, :rounds_won] ++ @id_fields ++ @counter_fields

  @type record :: %{atom() => term()}

  # ---------------------------------------------------------------------------
  # API
  # ---------------------------------------------------------------------------

  @doc false
  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Nazwy pól, które wolno przyjąć z sieci."
  @spec allowed_fields() :: [atom()]
  def allowed_fields, do: @allowed_fields

  @doc "Pola licznikowe (sumowane w kubełkach)."
  @spec counter_fields() :: [atom()]
  def counter_fields, do: @counter_fields

  @doc """
  Przyjmuje zgłoszenie telemetrii. `payload` to mapa ze stringowymi kluczami
  (prosto z JSON-a) albo z atomami (z testów).

  Zwraca `{:ok, rekord}` albo `{:error, powód}`. Powtórka dla tej samej pary
  `{match_id, char}` jest **ignorowana z sukcesem** — klient, który ponowił
  wysyłkę, nie ma podwoić swoich statystyk.
  """
  @spec ingest(map()) :: {:ok, record()} | {:error, term()}
  def ingest(payload) when is_map(payload) do
    case normalize(payload) do
      {:ok, record} -> GenServer.call(__MODULE__, {:ingest, record})
      {:error, reason} -> {:error, reason}
    end
  end

  def ingest(_payload), do: {:error, :not_a_map}

  @doc """
  Statystyki win-rate per postać per arena, plus sumy liczników.

  `by_char_arena` to lista kubełków, `by_char` to zwinięcie po arenach.

  ## `records` a `matches` — to NIE jest to samo

  Jeden mecz daje **dwa** zgłoszenia, po jednym z perspektywy każdego gracza
  (patrz `@moduledoc`). Dlatego:

    * `records` — liczba zgłoszeń. Dla 30 rozegranych meczów wynosi 60.
    * `matches` — liczba **różnych** `match_id`, czyli tyle, ile faktycznie
      rozegrano meczów.

  Do zamiany doszło po pomiarze na żywym serwerze: 30 meczów raportowało się
  jako `matches: 60`, bo pole liczyło rekordy. Kubełkowe `matches`
  w `by_char_arena` było i zostaje poprawne — tam jeden mecz daje danej postaci
  dokładnie jeden rekord, więc rekord = mecz.

  Uwaga: `matches` liczy po rekordach **zachowanych** w tabeli, a te są
  przycinane do `#{2_000}` najnowszych. Po przekroczeniu tego progu jest to
  liczba meczów w oknie, nie od początku świata.
  """
  @spec stats() :: map()
  def stats do
    records = safe_tab2list(@records)

    buckets =
      @buckets
      |> safe_tab2list()
      |> Enum.map(fn {{char, arena}, agg} -> bucket_view(char, arena, agg) end)
      |> Enum.sort_by(&{&1.char, &1.arena})

    %{
      records: length(records),
      matches: count_distinct_matches(records),
      by_char_arena: buckets,
      by_char: fold_by_char(buckets)
    }
  end

  defp count_distinct_matches(records) do
    records
    |> MapSet.new(fn {{match_id, _char}, _seq, _record} -> match_id end)
    |> MapSet.size()
  end

  @doc "Ostatnie surowe rekordy, od najnowszego. Do wglądu przy diagnozie balansu."
  @spec recent(pos_integer()) :: [record()]
  def recent(limit \\ 50) do
    @records
    |> safe_tab2list()
    |> Enum.map(fn {_key, seq, record} -> {seq, record} end)
    |> Enum.sort_by(&elem(&1, 0), :desc)
    |> Enum.take(limit)
    |> Enum.map(&elem(&1, 1))
  end

  @doc "Czyści agregaty. Wyłącznie do testów i do cięcia po patchu."
  @spec reset() :: :ok
  def reset, do: GenServer.call(__MODULE__, :reset)

  # ---------------------------------------------------------------------------
  # Normalizacja i walidacja
  # ---------------------------------------------------------------------------

  @doc """
  Sprawdza i przepisuje ładunek z sieci na rekord z atomowymi kluczami.

  Wystawione publicznie, bo to jest granica zaufania — testy wchodzą tu wprost.
  """
  @spec normalize(map()) :: {:ok, record()} | {:error, term()}
  def normalize(payload) when is_map(payload) do
    with {:ok, fields} <- atomize(payload),
         {:ok, match_id} <- fetch_match_id(fields),
         {:ok, ids} <- fetch_ids(fields),
         {:ok, rounds_won} <- fetch_rounds_won(fields),
         {:ok, lengths} <- fetch_round_lengths(fields) do
      counters =
        Map.new(@counter_fields, fn field ->
          {field, clamp_counter(Map.get(fields, field))}
        end)

      record =
        counters
        |> Map.merge(ids)
        |> Map.merge(%{
          match_id: match_id,
          rounds_won: rounds_won,
          round_lengths: lengths,
          won: rounds_won >= @rounds_to_win,
          at: System.system_time(:second)
        })

      {:ok, record}
    end
  end

  # Jedyne miejsce, w którym string z sieci staje się atomem. `to_existing_atom`
  # + biała lista: klucz spoza listy jest po cichu porzucany, a nie tworzy atomu.
  defp atomize(payload) do
    Enum.reduce_while(payload, {:ok, %{}}, fn {key, value}, {:ok, acc} ->
      case field_atom(key) do
        {:ok, field} -> {:cont, {:ok, Map.put(acc, field, value)}}
        :error -> {:cont, {:ok, acc}}
      end
    end)
  end

  @doc """
  Zamienia nazwę pola z sieci na atom z białej listy. `:error` dla wszystkiego
  spoza listy — **nigdy** nie tworzy nowego atomu.

  Klucze są sprowadzane do małych liter, bo kontrakt ma `adapt_A`, a atom
  w Elixirze nazywa się `:adapt_a`.
  """
  @spec field_atom(term()) :: {:ok, atom()} | :error
  def field_atom(key) when is_atom(key) do
    if key in @allowed_fields, do: {:ok, key}, else: :error
  end

  def field_atom(key) when is_binary(key) and byte_size(key) <= 32 do
    atom = key |> String.downcase() |> String.to_existing_atom()
    if atom in @allowed_fields, do: {:ok, atom}, else: :error
  rescue
    ArgumentError -> :error
  end

  def field_atom(_key), do: :error

  defp fetch_match_id(fields) do
    case Map.get(fields, :match_id) do
      id when is_binary(id) and byte_size(id) > 0 and byte_size(id) <= @max_match_id_bytes ->
        {:ok, id}

      _other ->
        {:error, :bad_match_id}
    end
  end

  defp fetch_ids(fields) do
    Enum.reduce_while(@id_fields, {:ok, %{}}, fn field, {:ok, acc} ->
      case Map.get(fields, field) do
        value when is_integer(value) and value >= 0 and value <= @max_id ->
          {:cont, {:ok, Map.put(acc, field, value)}}

        _other ->
          {:halt, {:error, {:bad_field, field}}}
      end
    end)
  end

  defp fetch_rounds_won(fields) do
    case Map.get(fields, :rounds_won) do
      value when is_integer(value) and value >= 0 and value <= @max_rounds -> {:ok, value}
      _other -> {:error, :bad_rounds_won}
    end
  end

  defp fetch_round_lengths(fields) do
    case Map.get(fields, :round_lengths) do
      nil ->
        {:ok, []}

      list when is_list(list) and length(list) <= @max_round_lengths ->
        if Enum.all?(list, &(is_integer(&1) and &1 >= 0 and &1 <= @max_counter)),
          do: {:ok, list},
          else: {:error, :bad_round_lengths}

      _other ->
        {:error, :bad_round_lengths}
    end
  end

  defp clamp_counter(value) when is_integer(value) and value >= 0 and value <= @max_counter do
    value
  end

  defp clamp_counter(_value), do: 0

  # ---------------------------------------------------------------------------
  # GenServer
  # ---------------------------------------------------------------------------

  @impl true
  def init(_opts) do
    create_tables()
    {:ok, %{seq: 0}}
  end

  defp create_tables do
    opts = [:named_table, :public, :set, read_concurrency: true]

    for table <- [@records, @buckets, @seen], :ets.info(table) == :undefined do
      :ets.new(table, opts)
    end

    :ok
  end

  @impl true
  def handle_call({:ingest, record}, _from, state) do
    key = {record.match_id, record.char}

    if :ets.insert_new(@seen, {key, true}) do
      state = %{state | seq: state.seq + 1}
      :ets.insert(@records, {key, state.seq, record})
      trim_records()
      update_bucket(record)
      {:reply, {:ok, record}, state}
    else
      {:reply, {:ok, record}, state}
    end
  end

  def handle_call(:reset, _from, state) do
    for table <- [@records, @buckets, @seen], do: :ets.delete_all_objects(table)
    {:reply, :ok, %{state | seq: 0}}
  end

  defp trim_records do
    if :ets.info(@records, :size) > @max_records do
      @records
      |> :ets.tab2list()
      |> Enum.sort_by(fn {_key, seq, _record} -> seq end)
      |> Enum.take(:ets.info(@records, :size) - @max_records)
      |> Enum.each(fn {key, _seq, _record} -> :ets.delete(@records, key) end)
    end

    :ok
  end

  defp update_bucket(record) do
    key = {record.char, record.arena}
    current = bucket(key)

    counters =
      Map.new(@counter_fields, fn field ->
        {field, Map.fetch!(current, field) + Map.fetch!(record, field)}
      end)

    updated =
      Map.merge(current, counters)

    updated =
      Map.merge(updated, %{
        matches: current.matches + 1,
        wins: current.wins + if(record.won, do: 1, else: 0),
        rounds_won: current.rounds_won + record.rounds_won
      })

    :ets.insert(@buckets, {key, updated})
  end

  defp bucket(key) do
    case :ets.lookup(@buckets, key) do
      [{^key, agg}] -> agg
      [] -> empty_bucket()
    end
  end

  defp empty_bucket do
    @counter_fields
    |> Map.new(&{&1, 0})
    |> Map.merge(%{matches: 0, wins: 0, rounds_won: 0})
  end

  # ---------------------------------------------------------------------------
  # Widoki
  # ---------------------------------------------------------------------------

  defp safe_tab2list(table) do
    if :ets.info(table) == :undefined, do: [], else: :ets.tab2list(table)
  end

  defp bucket_view(char, arena, agg) do
    agg
    |> Map.put(:char, char)
    |> Map.put(:arena, arena)
    |> Map.put(:win_rate, ratio(agg.wins, agg.matches))
  end

  defp fold_by_char(buckets) do
    buckets
    |> Enum.group_by(& &1.char)
    |> Enum.map(fn {char, list} ->
      matches = Enum.sum_by(list, & &1.matches)
      wins = Enum.sum_by(list, & &1.wins)
      %{char: char, matches: matches, wins: wins, win_rate: ratio(wins, matches)}
    end)
    |> Enum.sort_by(& &1.char)
  end

  defp ratio(_wins, 0), do: nil
  defp ratio(wins, matches), do: Float.round(wins / matches, 4)
end
