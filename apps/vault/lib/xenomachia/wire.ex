defmodule Xenomachia.Wire do
  @moduledoc """
  Kodowanie i dekodowanie ramek sieciowych z `docs/03-PROTOKOL.md` §3.

  ## Jedno źródło prawdy po tej stronie drutu

  Kolejność pól jest zadeklarowana **raz**, w `@fields`, a koder i dekoder są
  z niej wyprowadzone (`encode/2`, `decode/1` iterują po tej samej liście).
  Nie da się więc zmienić kolejności w koderze i zapomnieć o dekoderze — a to
  jest dokładnie ta klasa błędu, która nie daje błędu kompilacji, tylko ciche
  złe dane (`aa/docs/03-PROTOKOL-KLIENT-SERWER.md`).

  Rozjazdu z **drugą** stroną drutu pilnuje `test/xenomachia/wire_parity_test.exs`,
  który czyta `packages/proto/src/wire.ts` i porównuje `WIRE_FIELDS` z `fields/0`.

  ## Zasada dopisywania

  Nowe pola dopisujemy **wyłącznie na końcu** listy danej ramki i **zawsze
  w obu implementacjach naraz**. Zmiana kolejności istniejących pól wymaga bumpa
  `WIRE_VERSION` w `packages/proto/src/constants.ts`.

  ## Format

  Little-endian. Pierwszy bajt to typ ramki, dalej pola w zadeklarowanej
  kolejności. Typ `bytes` jest poprzedzony długością jako `u16`.
  """

  import Bitwise

  # --- KONTRAKT: kolejność pól. Odpowiednik WIRE_FIELDS z wire.ts. ----------
  # Lista (nie mapa!) — kolejność wpisów jest znacząca i musi przetrwać kompilację.
  @fields [
    hello: [
      {:wire_version, :u16},
      {:layout_version, :u16},
      {:sim_version, :u16},
      {:content_hash, :u32},
      {:room_code, :bytes}
    ],
    welcome: [
      {:player_index, :u8},
      {:seed, :u32},
      {:arena_id, :u16},
      {:char0, :u16},
      {:char1, :u16},
      {:input_delay, :u8}
    ],
    input: [
      {:start_frame, :u32},
      {:count, :u8}
      # po nagłówku: count × u16 — patrz @trailing
    ],
    checksum: [
      {:frame, :u32},
      {:fnv1a, :u32}
    ],
    desync: [
      {:frame, :u32},
      {:seed, :u32},
      {:inputs0, :bytes},
      {:inputs1, :bytes}
    ],
    match_end: [
      {:reason, :u8},
      {:wins0, :u8},
      {:wins1, :u8},
      {:frames, :u32}
    ],
    ping: [{:stamp, :u32}],
    pong: [{:stamp, :u32}],
    signal: [{:payload, :bytes}]
  ]

  # Ramki z ładunkiem o zmiennej długości doklejanym za nagłówkiem.
  # `{:u16_array, :count}` = tablica u16 o długości podanej w polu `count`.
  @trailing [input: {:u16_array, :count, :inputs}]

  # --- KONTRAKT: kody ramek. Odpowiednik MsgType z wire.ts. -----------------
  @msg_types [
    hello: 0x01,
    welcome: 0x02,
    input: 0x03,
    checksum: 0x04,
    desync: 0x05,
    match_end: 0x06,
    ping: 0x07,
    pong: 0x08,
    signal: 0x10
  ]

  # --- KONTRAKT: powody zakończenia meczu. Odpowiednik MatchEndReason. ------
  @match_end_reasons [
    normal: 0,
    disconnect: 1,
    desync: 2,
    forfeit: 3,
    version_mismatch: 4
  ]

  @type frame_type ::
          :hello
          | :welcome
          | :input
          | :checksum
          | :desync
          | :match_end
          | :ping
          | :pong
          | :signal

  @type field_kind :: :u8 | :u16 | :u32 | :i32 | :bytes
  @type decode_error ::
          :empty | :unknown_type | :malformed | :trailing_bytes | :payload_too_large

  # Sufit rozmiaru ramki przyjmowanej z sieci. Najgorętsza ramka (INPUT) ma
  # 22 bajty (1 typ + 4 start_frame + 1 count + 8×2 wejścia — bajt typu bywał
  # pomijany, patrz poprawka w docs/03-PROTOKOL.md §3);
  # DESYNC z pełnymi strumieniami wejść meczu to ~15 kB. 64 kB jest
  # z ogromnym zapasem, a jednocześnie zamyka drogę do zjedzenia pamięci węzła.
  @max_frame_bytes 64 * 1024

  @doc "Pełna deklaracja pól wszystkich ramek. Czytana przez test parytetu."
  @spec fields() :: keyword([{atom(), field_kind()}])
  def fields, do: @fields

  @doc "Pola jednej ramki, w kolejności bajtów."
  @spec fields(frame_type()) :: [{atom(), field_kind()}]
  def fields(type), do: Keyword.fetch!(@fields, type)

  @doc "Nazwy ramek w kolejności deklaracji."
  @spec frame_types() :: [frame_type()]
  def frame_types, do: Keyword.keys(@fields)

  @doc "Mapowanie nazwa ramki → bajt typu."
  @spec msg_types() :: keyword(non_neg_integer())
  def msg_types, do: @msg_types

  @doc "Bajt typu dla nazwy ramki."
  @spec msg_type(frame_type()) :: non_neg_integer()
  def msg_type(type), do: Keyword.fetch!(@msg_types, type)

  @doc "Mapowanie powód zakończenia meczu → kod."
  @spec match_end_reasons() :: keyword(non_neg_integer())
  def match_end_reasons, do: @match_end_reasons

  @doc "Kod powodu zakończenia meczu."
  @spec match_end_reason(atom()) :: non_neg_integer()
  def match_end_reason(reason), do: Keyword.fetch!(@match_end_reasons, reason)

  @doc "Maksymalny akceptowany rozmiar ramki z sieci, w bajtach."
  @spec max_frame_bytes() :: pos_integer()
  def max_frame_bytes, do: @max_frame_bytes

  @doc """
  Nazwa ramki dla bajtu typu. **Nie** używa `String.to_atom/1` ani
  `to_existing_atom` — atomy pochodzą wyłącznie z listy `@msg_types`
  zapisanej w kodzie, więc bajt z sieci nie może utworzyć nowego atomu.
  """
  @spec type_from_byte(non_neg_integer()) :: {:ok, frame_type()} | :error
  def type_from_byte(byte) when is_integer(byte) do
    case Enum.find(@msg_types, fn {_name, code} -> code == byte end) do
      {name, _code} -> {:ok, name}
      nil -> :error
    end
  end

  @doc """
  Podgląd typu ramki bez dekodowania ładunku — kanał używa tego w gorącej
  ścieżce, żeby rozpoznać `INPUT` bez płacenia za pełny parsing.
  """
  @spec peek_type(binary()) :: {:ok, frame_type()} | :error
  def peek_type(<<byte, _rest::binary>>), do: type_from_byte(byte)
  def peek_type(_), do: :error

  # -------------------------------------------------------------------------
  # Kodowanie
  # -------------------------------------------------------------------------

  @doc """
  Koduje ramkę. `values` to mapa z kluczami dokładnie takimi jak nazwy pól.

  Dla `:input` pole `:count` jest wyliczane z długości `:inputs` — nie da się
  wysłać nagłówka niezgodnego z ładunkiem.

  Podnosi wyjątek przy nieznanym typie albo braku pola: to są dane, które
  serwer generuje sam, więc błąd tutaj jest błędem programisty, nie sieci.
  """
  @spec encode(frame_type(), map()) :: binary()
  def encode(type, values) when is_atom(type) and is_map(values) do
    values = derive(type, values)

    body =
      Enum.map(fields(type), fn {name, kind} ->
        encode_field(kind, Map.fetch!(values, name), name)
      end)

    IO.iodata_to_binary([<<msg_type(type)>>, body, encode_trailing(type, values)])
  end

  defp derive(:input, values) do
    inputs = Map.fetch!(values, :inputs)
    Map.put(values, :count, length(inputs))
  end

  defp derive(_type, values), do: values

  defp encode_trailing(type, values) do
    case Keyword.fetch(@trailing, type) do
      {:ok, {:u16_array, _count_field, source}} ->
        for value <- Map.fetch!(values, source), do: <<value &&& 0xFFFF::unsigned-little-16>>

      :error ->
        []
    end
  end

  defp encode_field(:u8, value, name) when is_integer(value) do
    guard_range(value, 0xFF, name)
    <<value::unsigned-little-8>>
  end

  defp encode_field(:u16, value, name) when is_integer(value) do
    guard_range(value, 0xFFFF, name)
    <<value::unsigned-little-16>>
  end

  defp encode_field(:u32, value, name) when is_integer(value) do
    guard_range(value, 0xFFFFFFFF, name)
    <<value::unsigned-little-32>>
  end

  defp encode_field(:i32, value, name) when is_integer(value) do
    if value < -2_147_483_648 or value > 2_147_483_647 do
      raise ArgumentError, "pole #{name} poza zakresem i32: #{value}"
    end

    <<value::signed-little-32>>
  end

  defp encode_field(:bytes, value, name) when is_binary(value) do
    if byte_size(value) > 0xFFFF do
      raise ArgumentError, "pole #{name} przekracza 65535 bajtów"
    end

    <<byte_size(value)::unsigned-little-16, value::binary>>
  end

  defp guard_range(value, max, name) do
    if value < 0 or value > max do
      raise ArgumentError, "pole #{name} poza zakresem: #{value}"
    end
  end

  # -------------------------------------------------------------------------
  # Dekodowanie
  # -------------------------------------------------------------------------

  @doc """
  Dekoduje ramkę z sieci. Zwraca `{:ok, typ, mapa_pól}` albo `{:error, powód}`.

  Nie ufa niczemu: nieznany bajt typu, obcięty ładunek, nadmiarowe bajty na
  końcu i ramka ponad `max_frame_bytes/0` to `{:error, _}`, nie wyjątek.
  """
  @spec decode(binary()) :: {:ok, frame_type(), map()} | {:error, decode_error()}
  def decode(frame) when is_binary(frame) and byte_size(frame) > @max_frame_bytes do
    {:error, :payload_too_large}
  end

  def decode(<<>>), do: {:error, :empty}

  def decode(<<byte, rest::binary>>) do
    case type_from_byte(byte) do
      {:ok, type} -> decode_body(type, rest)
      :error -> {:error, :unknown_type}
    end
  end

  def decode(_), do: {:error, :malformed}

  defp decode_body(type, body) do
    case decode_fields(fields(type), body, %{}) do
      {:ok, values, rest} -> decode_trailing(type, values, rest)
      :error -> {:error, :malformed}
    end
  end

  defp decode_fields([], rest, acc), do: {:ok, acc, rest}

  defp decode_fields([{name, kind} | tail], bin, acc) do
    case decode_field(kind, bin) do
      {:ok, value, rest} -> decode_fields(tail, rest, Map.put(acc, name, value))
      :error -> :error
    end
  end

  defp decode_field(:u8, <<v::unsigned-little-8, rest::binary>>), do: {:ok, v, rest}
  defp decode_field(:u16, <<v::unsigned-little-16, rest::binary>>), do: {:ok, v, rest}
  defp decode_field(:u32, <<v::unsigned-little-32, rest::binary>>), do: {:ok, v, rest}
  defp decode_field(:i32, <<v::signed-little-32, rest::binary>>), do: {:ok, v, rest}

  defp decode_field(:bytes, <<len::unsigned-little-16, rest::binary>>)
       when byte_size(rest) >= len do
    <<value::binary-size(len), tail::binary>> = rest
    {:ok, value, tail}
  end

  defp decode_field(_kind, _bin), do: :error

  defp decode_trailing(type, values, rest) do
    case Keyword.fetch(@trailing, type) do
      {:ok, {:u16_array, count_field, target}} ->
        decode_u16_array(type, values, rest, Map.fetch!(values, count_field), target)

      :error ->
        if rest == <<>>, do: {:ok, type, values}, else: {:error, :trailing_bytes}
    end
  end

  defp decode_u16_array(type, values, bin, count, target) when byte_size(bin) == count * 2 do
    inputs = for <<v::unsigned-little-16 <- bin>>, do: v
    {:ok, type, Map.put(values, target, inputs)}
  end

  defp decode_u16_array(_type, _values, bin, count, _target) when byte_size(bin) < count * 2 do
    {:error, :malformed}
  end

  defp decode_u16_array(_type, _values, _bin, _count, _target), do: {:error, :trailing_bytes}
end
