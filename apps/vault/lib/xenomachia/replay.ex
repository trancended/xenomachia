defmodule Xenomachia.Replay do
  @moduledoc """
  Zapis i odczyt replayów. Format z `docs/03-PROTOKOL.md` §5:

      nagłówek:  magic "XNMR" | replay_version:u16 | layout_version:u16
                 | sim_version:u16 | content_hash:u32 | seed:u32 | arena_id:u16
                 | char0:u16 | char1:u16 | frames:u32
      ciało:     frames × (input0:u16, input1:u16)

  Little-endian, nagłówek ma równo #{4 + 2 + 2 + 2 + 4 + 4 + 2 + 2 + 2 + 4} bajtów.

  Replay jest **narzędziem debugowania desyncu**, nie tylko funkcją dla graczy —
  dlatego serwer zapisuje go dla każdego meczu online, nawet jeśli nikt go nie
  obejrzy. Wystarczy do tego ziarno i strumień wejść: symulacja jest
  deterministyczna, więc reszta się odtwarza.

  ## Dwa pliki na replay

  `<id>.xnmr` to czysta binarka wyżej — bez atomów, bez termów Erlanga, czytelna
  także dla klienta w TS. Obok leży `<id>.meta` z metryczką (powód zakończenia,
  wynik, znaczniki czasu) zapisaną przez `:erlang.term_to_binary/1`.

  ## Pułapka `binary_to_term(:safe)`

  `:erlang.binary_to_term(bin, [:safe])` **nie tworzy nowych atomów**, a Mix
  ładuje moduły leniwie. Poprawnie zapisany plik potrafi więc po restarcie
  wyglądać na uszkodzony (`ArgumentError`, „invalid or unsafe external
  representation of a term"), bo atomu `:disconnect` nikt jeszcze w tym węźle
  nie utworzył — `Xenomachia.Wire` nie był dotknięty.

  Poległy na tym trzy projekty w tym katalogu (`aa/docs/02-ELIXIR-SERWER.md` §1).
  Dlatego `prime_atoms/0` jest wołane **przed każdym** odczytem, a `rescue` łapie
  i `ArgumentError`, i `KeyError` — obcięty plik ma zwrócić `{:error, _}`,
  a nie wywalić proces.
  """

  require Logger

  alias Xenomachia.Wire

  @magic "XNMR"
  @header_bytes 28
  @replay_version 1

  # Sufit odczytu: 3-rundowy mecz to ~3600 klatek (14.4 kB). 4 MB to ~1 mln klatek,
  # czyli 4.6 h gry — z zapasem, a jednocześnie zamyka drogę do zjedzenia pamięci
  # przez plik podrzucony do katalogu.
  @max_replay_bytes 4 * 1024 * 1024

  @id_pattern ~r/\A[A-Z0-9]{6}-\d{10,}\z/

  @type header :: %{
          replay_version: non_neg_integer(),
          layout_version: non_neg_integer(),
          sim_version: non_neg_integer(),
          content_hash: non_neg_integer(),
          seed: non_neg_integer(),
          arena_id: non_neg_integer(),
          char0: non_neg_integer(),
          char1: non_neg_integer(),
          frames: non_neg_integer()
        }

  @type load_error ::
          :not_found | :bad_id | :bad_magic | :truncated | :too_large | :length_mismatch

  @doc "Rozmiar nagłówka w bajtach."
  @spec header_bytes() :: pos_integer()
  def header_bytes, do: @header_bytes

  @doc "Wersja formatu pliku replaya."
  @spec replay_version() :: pos_integer()
  def replay_version, do: @replay_version

  @doc "Katalog, w którym leżą replaye. Nadpisywalny przez `config :xenomachia, :replay_dir`."
  @spec dir() :: String.t()
  def dir do
    Application.get_env(:xenomachia, :replay_dir) ||
      Application.app_dir(:xenomachia, "priv/replays")
  end

  @doc """
  Czy tekst jest poprawnym identyfikatorem replaya.

  Wołane **zanim** identyfikator z sieci dotknie ścieżki pliku. Bez tego
  `GET /api/replay/../../../etc/passwd` byłby odczytem dowolnego pliku.
  """
  @spec valid_id?(term()) :: boolean()
  def valid_id?(id) when is_binary(id), do: Regex.match?(@id_pattern, id)
  def valid_id?(_id), do: false

  @doc "Ścieżka pliku replaya. Zwraca `:error` dla identyfikatora spoza wzorca."
  @spec path(String.t()) :: {:ok, String.t()} | :error
  def path(id) do
    if valid_id?(id), do: {:ok, Path.join(dir(), id <> ".xnmr")}, else: :error
  end

  @doc "Ścieżka metryczki replaya."
  @spec meta_path(String.t()) :: {:ok, String.t()} | :error
  def meta_path(id) do
    if valid_id?(id), do: {:ok, Path.join(dir(), id <> ".meta")}, else: :error
  end

  @doc """
  Liczba klatek zapisanych w stanie meczu. Zero, jeśli nie doszła ani jedna
  ramka `INPUT` — mecz przerwany w lobby nie ma czego odtwarzać.
  """
  @spec frame_count(map()) :: non_neg_integer()
  def frame_count(%{inputs: inputs}) do
    inputs
    |> Map.values()
    |> Enum.flat_map(&Map.keys/1)
    |> case do
      [] -> 0
      frames -> Enum.max(frames) + 1
    end
  end

  # ---------------------------------------------------------------------------
  # Zapis
  # ---------------------------------------------------------------------------

  @doc """
  Zapisuje replay meczu. Zwraca identyfikator, po którym da się go odczytać.

  Brakujące klatki (gracz przestał nadawać przed końcem) zapisujemy jako `0`,
  czyli „nic nie wciśnięte" — to jest ta sama wartość, którą symulacja przyjmuje
  przy zgubionej ramce, więc odtworzenie da ten sam wynik co mecz na żywo.
  """
  @spec save(map()) :: {:ok, String.t()} | {:error, term()}
  def save(state) do
    frames = frame_count(state)
    id = "#{state.code}-#{System.system_time(:second)}"

    with :ok <- File.mkdir_p(dir()),
         {:ok, file} <- path(id) |> unwrap(),
         :ok <- File.write(file, [encode_header(state, frames), encode_body(state, frames)]),
         :ok <- write_meta(id, state, frames) do
      {:ok, id}
    else
      :error -> {:error, :bad_id}
      {:error, reason} -> {:error, reason}
    end
  end

  defp unwrap({:ok, value}), do: {:ok, value}
  defp unwrap(:error), do: :error

  @doc "Buduje nagłówek pliku. Wystawione osobno, żeby test mógł je sprawdzić bajt po bajcie."
  @spec encode_header(map(), non_neg_integer()) :: binary()
  def encode_header(state, frames) do
    <<@magic::binary, @replay_version::unsigned-little-16,
      state.layout_version::unsigned-little-16, state.sim_version::unsigned-little-16,
      state.content_hash::unsigned-little-32, state.seed::unsigned-little-32,
      state.arena_id::unsigned-little-16, state.char0::unsigned-little-16,
      state.char1::unsigned-little-16, frames::unsigned-little-32>>
  end

  defp encode_body(state, frames) do
    stream0 = state.inputs[0] || %{}
    stream1 = state.inputs[1] || %{}

    for frame <- 0..(frames - 1)//1 do
      <<Map.get(stream0, frame, 0)::unsigned-little-16,
        Map.get(stream1, frame, 0)::unsigned-little-16>>
    end
  end

  defp write_meta(id, state, frames) do
    {wins0, wins1} = state.wins

    meta = %{
      id: id,
      code: state.code,
      reason: state.end_reason || :normal,
      wins: [wins0, wins1],
      frames: frames,
      arena_id: state.arena_id,
      char0: state.char0,
      char1: state.char1,
      created_at: state.created_at,
      ended_at: System.system_time(:second)
    }

    case meta_path(id) do
      {:ok, file} -> File.write(file, :erlang.term_to_binary(meta))
      :error -> {:error, :bad_id}
    end
  end

  # ---------------------------------------------------------------------------
  # Odczyt
  # ---------------------------------------------------------------------------

  @doc """
  Wczytuje replay. Zwraca nagłówek i dwa strumienie wejść jako listy `u16`.

  Nie ufa plikowi: zły magic, obcięty nagłówek, ciało niezgodne z `frames`
  i plik ponad limit to `{:error, _}`.
  """
  @spec load(String.t()) ::
          {:ok, header(), [non_neg_integer()], [non_neg_integer()]} | {:error, load_error()}
  def load(id) do
    with {:ok, file} <- unwrap(path(id)),
         {:ok, bin} <- read_limited(file) do
      decode(bin)
    else
      :error -> {:error, :bad_id}
      {:error, :enoent} -> {:error, :not_found}
      {:error, reason} -> {:error, reason}
    end
  end

  defp read_limited(file) do
    case File.stat(file) do
      {:ok, %{size: size}} when size > @max_replay_bytes -> {:error, :too_large}
      {:ok, _stat} -> File.read(file)
      {:error, reason} -> {:error, reason}
    end
  end

  @doc "Dekoduje replay z binarki. Wystawione, żeby dało się to testować bez dysku."
  @spec decode(binary()) ::
          {:ok, header(), [non_neg_integer()], [non_neg_integer()]} | {:error, load_error()}
  def decode(<<@magic, rest::binary>>) when byte_size(rest) >= @header_bytes - 4 do
    <<replay_version::unsigned-little-16, layout_version::unsigned-little-16,
      sim_version::unsigned-little-16, content_hash::unsigned-little-32, seed::unsigned-little-32,
      arena_id::unsigned-little-16, char0::unsigned-little-16, char1::unsigned-little-16,
      frames::unsigned-little-32, body::binary>> = rest

    header = %{
      replay_version: replay_version,
      layout_version: layout_version,
      sim_version: sim_version,
      content_hash: content_hash,
      seed: seed,
      arena_id: arena_id,
      char0: char0,
      char1: char1,
      frames: frames
    }

    split_body(header, body, frames)
  end

  def decode(<<@magic, _rest::binary>>), do: {:error, :truncated}
  def decode(bin) when is_binary(bin) and byte_size(bin) >= 4, do: {:error, :bad_magic}
  def decode(_bin), do: {:error, :truncated}

  defp split_body(header, body, frames) when byte_size(body) == frames * 4 do
    {inputs0, inputs1} =
      for <<i0::unsigned-little-16, i1::unsigned-little-16 <- body>>, reduce: {[], []} do
        {acc0, acc1} -> {[i0 | acc0], [i1 | acc1]}
      end

    {:ok, header, Enum.reverse(inputs0), Enum.reverse(inputs1)}
  end

  defp split_body(_header, body, frames) when byte_size(body) < frames * 4 do
    {:error, :truncated}
  end

  defp split_body(_header, _body, _frames), do: {:error, :length_mismatch}

  @doc """
  Wczytuje metryczkę replaya.

  **Woła `prime_atoms/0` przed `binary_to_term(:safe)`.** Bez tego poprawny plik
  wygląda na uszkodzony po restarcie węzła — patrz `@moduledoc`.
  """
  @spec load_meta(String.t()) :: {:ok, map()} | {:error, term()}
  def load_meta(id) do
    with {:ok, file} <- unwrap(meta_path(id)),
         {:ok, bin} <- File.read(file) do
      decode_meta(bin)
    else
      :error -> {:error, :bad_id}
      {:error, :enoent} -> {:error, :not_found}
      {:error, reason} -> {:error, reason}
    end
  end

  defp decode_meta(bin) do
    :ok = prime_atoms()
    {:ok, :erlang.binary_to_term(bin, [:safe])}
  rescue
    error in [ArgumentError, KeyError] ->
      Logger.warning("uszkodzona metryczka replaya: #{inspect(error)}")
      {:error, :corrupt}
  end

  @doc """
  Wymusza istnienie atomów, które mogą wystąpić w metryczce replaya.

  `binary_to_term(:safe)` **nie tworzy** nowych atomów, a Mix ładuje moduły
  leniwie — więc atom, który powstał w innym module przy zapisie, może nie
  istnieć w węźle przy odczycie. Ta lista jest nudna i **musi być pielęgnowana**:
  każdy nowy powód zakończenia meczu albo nowy klucz metryczki trzeba tu dopisać.

  Odwołanie do `Xenomachia.Wire.match_end_reasons/0` nie jest ozdobnikiem —
  wymusza załadowanie modułu, w którym te atomy są literałami.
  """
  @spec prime_atoms() :: :ok
  def prime_atoms do
    _ = Wire.match_end_reasons()
    _ = Wire.frame_types()

    _ = [
      :id,
      :code,
      :reason,
      :wins,
      :frames,
      :arena_id,
      :char0,
      :char1,
      :created_at,
      :ended_at,
      :normal,
      :disconnect,
      :desync,
      :forfeit,
      :version_mismatch,
      :waiting,
      :running,
      :ended
    ]

    :ok
  end

  @doc """
  Weryfikuje replay na dysku: czy się dekoduje i czy nagłówek jest spójny
  z ciałem. Zwraca podsumowanie albo powód odrzucenia.
  """
  @spec verify(String.t()) :: {:ok, map()} | {:error, load_error()}
  def verify(id) do
    case load(id) do
      {:ok, header, inputs0, inputs1} ->
        {:ok,
         Map.merge(header, %{
           id: id,
           frames_read: length(inputs0),
           streams_equal_length: length(inputs0) == length(inputs1),
           ok: length(inputs0) == header.frames and length(inputs1) == header.frames
         })}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc "Identyfikatory replayów leżących na dysku, od najnowszego."
  @spec list() :: [String.t()]
  def list do
    case File.ls(dir()) do
      {:ok, files} ->
        files
        |> Enum.filter(&String.ends_with?(&1, ".xnmr"))
        |> Enum.map(&String.replace_suffix(&1, ".xnmr", ""))
        |> Enum.filter(&valid_id?/1)
        |> Enum.sort(:desc)

      {:error, _reason} ->
        []
    end
  end
end
