defmodule Xenomachia.WireParityTest do
  @moduledoc """
  Parytet kontraktu z `packages/proto/src/wire.ts`.

  **To jest najważniejszy test w tej aplikacji.** Rozjazd kolejności pól nie daje
  błędu kompilacji po żadnej stronie drutu — kompiluje się poprawnie i daje ciche
  złe dane (`docs/03-PROTOKOL.md` §1, `aa/docs/03-PROTOKOL-KLIENT-SERWER.md`).
  Jedyne, co go łapie, to test, który **czyta plik TS** i porównuje go z tym,
  co ma u siebie Elixir.

  Test czyta plik jako tekst i parsuje `WIRE_FIELDS` regexpami. Świadomie **nie**
  uruchamia tu Node'a: parytet deklaracji ma być sprawdzalny również tam, gdzie
  nie ma toolchainu klienta. Bajtowy cross-check z prawdziwym koderem TS jest
  osobno, w `wire_node_parity_test.exs`.

  Wszystko porównujemy **na stringach**, nie na atomach. Gdyby TS dopisał pole,
  którego Elixir nie zna, `String.to_existing_atom/1` wysypałby się wyjątkiem
  zamiast pokazać czytelną różnicę dwóch list.
  """

  use ExUnit.Case, async: true

  alias Xenomachia.Hash
  alias Xenomachia.Wire

  @contract_path Path.expand("../../../../packages/proto/src/wire.ts", __DIR__)
  @external_resource @contract_path

  # Nagłówek ramki w WIRE_FIELDS: `hello: [` na początku linii. Wpisy pól zaczynają
  # się od `[`, więc nie wpadają w tę klasę znaków.
  @frame_head ~r/^[ \t]*([a-z_][a-z0-9_]*)\s*:\s*\[/m
  @field_entry ~r/\[\s*'([a-z0-9_]+)'\s*,\s*'([a-z0-9]+)'\s*\]/
  @msg_name_entry ~r/\[MsgType\.(\w+)\]\s*:\s*'([a-z0-9_]+)'/
  @const_entry ~r/^\s*(\w+)\s*:\s*(0x[0-9a-fA-F]+|\d+)\s*,/m

  # Ile ramek ma być w kontrakcie. Ta liczba istnieje po to, żeby zepsuty parser
  # nie przeszedł testu na pustej liście — „porównałem zero pól i zgadza się"
  # jest gorsze niż brak testu.
  @expected_frame_count 9

  describe "plik kontraktu" do
    test "istnieje pod ścieżką, której pilnuje ten test" do
      assert File.exists?(@contract_path),
             """
             Nie znaleziono kontraktu: #{@contract_path}
             Ten test jest bezwartościowy, jeśli czyta nieistniejący plik — dlatego
             brak pliku to błąd, a nie pominięcie testu.
             """
    end

    test "parser wyciąga z niego sensowną strukturę, a nie pustkę" do
      frames = ts_wire_fields()

      assert length(frames) == @expected_frame_count,
             "parser znalazł #{length(frames)} ramek zamiast #{@expected_frame_count} — " <>
               "sprawdź, czy format WIRE_FIELDS w wire.ts się nie zmienił"

      for {name, fields} <- frames do
        assert fields != [], "ramka #{name} sparsowała się bez ani jednego pola"
      end
    end
  end

  describe "WIRE_FIELDS ↔ Xenomachia.Wire.fields/0" do
    test "ten sam zbiór ramek" do
      ts = frame_names(ts_wire_fields())
      ex = Enum.map(Wire.frame_types(), &Atom.to_string/1)

      assert MapSet.new(ts) == MapSet.new(ex),
             """
             Rozjazd zbioru ramek.
             tylko w wire.ts:   #{inspect(ts -- ex)}
             tylko w Wire.ex:   #{inspect(ex -- ts)}
             """
    end

    test "ta sama kolejność i te same typy pól w każdej ramce" do
      for {name, ts_fields} <- ts_wire_fields() do
        ex_fields = elixir_fields(name)

        assert ts_fields == ex_fields,
               """
               Rozjazd pól ramki #{name}.
               wire.ts:  #{inspect(ts_fields)}
               Wire.ex:  #{inspect(ex_fields)}

               Kolejność JEST kontraktem. Nowe pola dopisujemy wyłącznie na końcu,
               w obu implementacjach naraz (docs/03-PROTOKOL.md §1).
               """
      end
    end

    test "kolejność deklaracji ramek też się zgadza" do
      # Nie jest częścią formatu bajtowego, ale rozjazd kolejności deklaracji jest
      # sygnałem, że ktoś dopisał ramkę w środku jednej listy, a na końcu drugiej.
      assert frame_names(ts_wire_fields()) == Enum.map(Wire.frame_types(), &Atom.to_string/1)
    end
  end

  describe "MsgType ↔ Xenomachia.Wire.msg_types/0" do
    test "ten sam bajt typu dla tej samej ramki" do
      assert ts_msg_types() == elixir_msg_types()
    end

    test "MSG_NAME pokrywa dokładnie ramki z WIRE_FIELDS" do
      named = @msg_name_entry |> Regex.scan(source()) |> Enum.map(fn [_, _ts, name] -> name end)

      assert MapSet.new(named) == MapSet.new(frame_names(ts_wire_fields()))
    end
  end

  describe "MatchEndReason ↔ Xenomachia.Wire.match_end_reasons/0" do
    test "te same powody i te same kody" do
      ts =
        "MatchEndReason"
        |> block()
        |> parse_consts()
        |> Map.new(fn {name, value} -> {Macro.underscore(name), value} end)

      ex = Map.new(Wire.match_end_reasons(), fn {name, code} -> {Atom.to_string(name), code} end)

      assert ts == ex
    end
  end

  describe "FNV-1a" do
    test "wektory kontrolne z zadania" do
      assert Hash.fnv1a("") == 0x811C9DC5
      assert Hash.fnv1a("a") == 0xE40C292C
      assert Hash.fnv1a("foobar") == 0xBF9CF968
    end

    test "stałe zgadzają się z literałami w wire.ts" do
      assert source() =~ "let h = 0x811c9dc5"
      assert source() =~ "Math.imul(h, 0x01000193)"
      assert Hash.offset_basis() == 0x811C9DC5
      assert Hash.prime() == 0x01000193
    end

    test "wynik zawsze mieści się w 32 bitach bez znaku" do
      # `Math.imul` w TS mnoży ze znakiem, a `>>> 0` sprowadza do bez znaku.
      # Elixir mnoży bez znaku z maską — te dwie drogi muszą dawać ten sam zakres.
      for bytes <- [<<0>>, <<255>>, :binary.copy(<<0xFF>>, 64), "xenomachia"] do
        h = Hash.fnv1a(bytes)
        assert is_integer(h) and h >= 0 and h <= 0xFFFFFFFF
      end
    end
  end

  describe "roundtrip kodera" do
    test "każda ramka koduje się i dekoduje do tych samych wartości" do
      for {type, values} <- sample_frames() do
        encoded = Wire.encode(type, values)
        assert {:ok, ^type, decoded} = Wire.decode(encoded)

        for {key, value} <- values do
          assert Map.fetch!(decoded, key) == value,
                 "ramka #{type}, pole #{key}: #{inspect(Map.get(decoded, key))} ≠ #{inspect(value)}"
        end
      end
    end
  end

  # ---------------------------------------------------------------------------
  # Parsowanie wire.ts
  # ---------------------------------------------------------------------------

  defp source, do: File.read!(@contract_path)

  # Ciało `export const <nazwa> ... = { ... }` aż do klamry w pierwszej kolumnie.
  defp block(name) do
    case Regex.run(~r/export const #{name}[^=]*=\s*\{(.*?)\n\}/s, source()) do
      [_, body] -> body
      nil -> flunk("nie znalazłem bloku #{name} w #{@contract_path}")
    end
  end

  # Komentarze wylatują przed parsowaniem — w WIRE_FIELDS siedzi komentarz opisujący
  # ogon ramki INPUT i nie jest polem.
  defp strip_comments(text), do: String.replace(text, ~r{^[ \t]*//.*$}m, "")

  defp ts_wire_fields do
    parts =
      "WIRE_FIELDS"
      |> block()
      |> strip_comments()
      |> then(&Regex.split(@frame_head, &1, include_captures: true))
      |> Enum.drop(1)

    assert rem(length(parts), 2) == 0, "parser rozjechał się na strukturze WIRE_FIELDS"

    parts
    |> Enum.chunk_every(2)
    |> Enum.map(fn [head, body] ->
      [_, name] = Regex.run(@frame_head, head)
      fields = Enum.map(Regex.scan(@field_entry, body), fn [_, f, t] -> {f, t} end)
      {name, fields}
    end)
  end

  defp frame_names(frames), do: Enum.map(frames, fn {name, _fields} -> name end)

  defp elixir_fields(name) do
    Wire.frame_types()
    |> Enum.find(&(Atom.to_string(&1) == name))
    |> Wire.fields()
    |> Enum.map(fn {field, kind} -> {Atom.to_string(field), Atom.to_string(kind)} end)
  end

  defp parse_consts(body) do
    @const_entry
    |> Regex.scan(body)
    |> Enum.map(fn [_, name, value] -> {name, parse_int(value)} end)
  end

  defp parse_int("0x" <> hex), do: String.to_integer(hex, 16)
  defp parse_int(decimal), do: String.to_integer(decimal)

  # MsgType daje PascalCase → bajt, MSG_NAME daje PascalCase → nazwa ramki.
  # Złożenie tych dwóch to nazwa ramki → bajt, czyli dokładnie `Wire.msg_types/0`.
  defp ts_msg_types do
    by_pascal = Map.new(parse_consts(block("MsgType")))

    @msg_name_entry
    |> Regex.scan(source())
    |> Map.new(fn [_, pascal, name] -> {name, Map.fetch!(by_pascal, pascal)} end)
  end

  defp elixir_msg_types do
    Map.new(Wire.msg_types(), fn {name, code} -> {Atom.to_string(name), code} end)
  end

  # Wartości dobrane tak, żeby złapać zamianę pól o tym samym typie: każde pole
  # ma inną wartość, a wartości wielobajtowe nie są palindromami bajtowymi.
  defp sample_frames do
    [
      {:hello,
       %{
         wire_version: 1,
         layout_version: 2,
         sim_version: 3,
         content_hash: 0xDEADBEEF,
         room_code: "ABC234"
       }},
      {:welcome,
       %{player_index: 1, seed: 0x12345678, arena_id: 7, char0: 3, char1: 5, input_delay: 2}},
      {:input, %{start_frame: 0x01020304, inputs: [1, 2, 4, 8, 16, 32, 64, 0xFFFF]}},
      {:checksum, %{frame: 0x0A0B0C0D, fnv1a: 0xBF9CF968}},
      {:desync,
       %{frame: 1234, seed: 0x11223344, inputs0: <<1, 0, 2, 0>>, inputs1: <<3, 0, 4, 0>>}},
      {:match_end, %{reason: 1, wins0: 2, wins1: 1, frames: 3600}},
      {:ping, %{stamp: 0x7FFFFFFF}},
      {:pong, %{stamp: 0x00C0FFEE}},
      {:signal, %{payload: "opaque-sdp"}}
    ]
  end
end
