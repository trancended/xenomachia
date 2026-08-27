defmodule Xenomachia.WireNodeParityTest do
  @moduledoc """
  Parytet **bajtowy** z prawdziwym koderem z `packages/proto/src/wire.ts`,
  uruchamianym w Node.

  `wire_parity_test.exs` porównuje **deklaracje** — czyta `WIRE_FIELDS` jako tekst.
  Ten test porównuje **bajty**: te same wartości koduje Elixir i TS, a wynik musi
  być identyczny co do bajtu. Jedno bez drugiego nie wystarcza — deklaracja może
  się zgadzać, a koder i tak układać bajty inaczej.

  `aa/docs/12-PHOENIX-KANALY-I-CZAS.md` §3: „testy jednostkowe po obu stronach
  osobno nigdy tego nie złapią — muszą się spotkać na jednym ciągu liczb".

  Wymaga `node` w PATH (Node v25+ wykonuje `.ts` bez build-stepu). Node jest
  twardą zależnością tego monorepo (`npm workspaces`), więc brak node'a to błąd
  środowiska, a nie powód do cichego pominięcia testu. Gdyby trzeba było odpalić
  testy bez toolchainu klienta: `mix test --exclude node`.
  """

  use ExUnit.Case, async: true

  @moduletag :node

  alias Xenomachia.Hash
  alias Xenomachia.Wire

  @bridge Path.expand("../support/proto_bridge.mjs", __DIR__)

  setup_all do
    unless System.find_executable("node") do
      flunk("brak `node` w PATH — patrz @moduledoc")
    end

    :ok
  end

  describe "koder generyczny (encodeMessage)" do
    test "Elixir i TS produkują identyczne bajty dla każdej ramki poza INPUT" do
      frames = Enum.reject(sample_frames(), fn {type, _values} -> type == :input end)

      jobs =
        Enum.map(frames, fn {type, values} ->
          %{op: "encode", type: Wire.msg_type(type), fields: to_json_fields(type, values)}
        end)

      for {%{"hex" => ts_hex}, {type, values}} <- Enum.zip(bridge(jobs), frames) do
        ex_hex = type |> Wire.encode(values) |> Base.encode16(case: :lower)

        assert ex_hex == ts_hex,
               """
               Rozjazd bajtów ramki #{type}.
               Elixir: #{ex_hex}
               TS:     #{ts_hex}
               """
      end
    end
  end

  describe "ramka INPUT (ręczny koder encodeInputFrame)" do
    test "Elixir i TS produkują identyczne bajty" do
      cases = [
        {0, [0]},
        {1, [0b0000_0001, 0b0000_0010]},
        {0x01020304, [1, 2, 4, 8, 16, 32, 64, 0xFFFF]},
        {4_294_967_295, [0x07FF]}
      ]

      jobs =
        Enum.map(cases, fn {start, inputs} ->
          %{op: "encodeInput", startFrame: start, inputs: inputs}
        end)

      for {%{"hex" => ts_hex}, {start, inputs}} <- Enum.zip(bridge(jobs), cases) do
        ex_hex =
          :input
          |> Wire.encode(%{start_frame: start, inputs: inputs})
          |> Base.encode16(case: :lower)

        assert ex_hex == ts_hex, "start=#{start} inputs=#{inspect(inputs)}"
      end
    end

    # ZMIERZONE, NIE PRZEPISANE Z DOKUMENTU.
    #
    # `docs/03-PROTOKOL.md` §3 pisze „4 + 1 + 16 = 21 bajtów", ale ta suma pomija
    # bajt typu ramki. Prawdziwy koder TS (`encodeInputFrame`) alokuje
    # `1 + 4 + 1 + 2·count`, czyli 22 B przy count=8 — sprawdzone uruchomieniem,
    # nie odczytem. Elixir daje te same 22 B, więc PARYTET JEST ZACHOWANY,
    # a rozjazd dotyczy wyłącznie arytmetyki w dokumencie.
    #
    # Ten test celowo pilnuje liczby zmierzonej: gdyby ktoś „poprawił" koder do
    # 21 bajtów pod dokument, złamałby zgodność z klientem.
    # Szacunek pasma z §3 zostaje w mocy: 22 B × 60/s ≈ 1.3 kB/s na gracza.
    test "ramka 8 klatek ma 22 bajty po obu stronach (nie 21 jak w §3 — patrz komentarz)" do
      inputs = [1, 2, 3, 4, 5, 6, 7, 8]
      frame = Wire.encode(:input, %{start_frame: 100, inputs: inputs})

      assert byte_size(frame) == 1 + 4 + 1 + 2 * length(inputs)
      assert byte_size(frame) == 22

      [%{"hex" => ts_hex}] = bridge([%{op: "encodeInput", startFrame: 100, inputs: inputs}])

      assert byte_size(ts_hex) == 44
      assert Base.encode16(frame, case: :lower) == ts_hex
    end
  end

  describe "dekoder TS czyta to, co zakodował Elixir" do
    test "wartości wracają bez zmiany przez granicę runtime'ów" do
      frames = Enum.reject(sample_frames(), fn {type, _} -> type == :input end)

      jobs =
        Enum.map(frames, fn {type, values} ->
          %{op: "decode", b64: type |> Wire.encode(values) |> Base.encode64()}
        end)

      for {%{"decoded" => decoded}, {type, values}} <- Enum.zip(bridge(jobs), frames) do
        assert decoded["name"] == Atom.to_string(type)

        for {key, expected} <- values do
          got = decoded["fields"][Atom.to_string(key)]

          actual =
            case got do
              %{"b64" => b64} -> Base.decode64!(b64)
              other -> other
            end

          assert actual == expected, "ramka #{type}, pole #{key}"
        end
      end
    end

    test "INPUT zakodowany w Elixirze dekoduje się w TS z tym samym ogonem" do
      inputs = [9, 8, 7, 0xFFFF]
      b64 = :input |> Wire.encode(%{start_frame: 77, inputs: inputs}) |> Base.encode64()

      [%{"decoded" => decoded}] = bridge([%{op: "decodeInput", b64: b64}])

      assert decoded["startFrame"] == 77
      assert decoded["inputs"] == inputs
    end
  end

  describe "dekoder Elixira czyta to, co zakodował TS" do
    test "roundtrip w drugą stronę" do
      frames = Enum.reject(sample_frames(), fn {type, _} -> type == :input end)

      jobs =
        Enum.map(frames, fn {type, values} ->
          %{op: "encode", type: Wire.msg_type(type), fields: to_json_fields(type, values)}
        end)

      for {%{"hex" => ts_hex}, {type, values}} <- Enum.zip(bridge(jobs), frames) do
        bytes = Base.decode16!(ts_hex, case: :lower)
        assert {:ok, ^type, decoded} = Wire.decode(bytes)

        for {key, expected} <- values, do: assert(Map.fetch!(decoded, key) == expected)
      end
    end
  end

  describe "FNV-1a" do
    test "ta sama wartość dla wektorów kontrolnych i losowych bajtów" do
      samples =
        ["", "a", "foobar", "xenomachia", :binary.copy(<<0xFF>>, 33)] ++
          for(_ <- 1..16, do: :crypto.strong_rand_bytes(:rand.uniform(64)))

      jobs = Enum.map(samples, &%{op: "fnv1a", b64: Base.encode64(&1)})

      for {%{"value" => ts_value}, data} <- Enum.zip(bridge(jobs), samples) do
        assert Hash.fnv1a(data) == ts_value, "fnv1a rozjazd dla #{inspect(data, limit: 8)}"
      end
    end
  end

  describe "tabela kontraktu odczytana przez moduł vs przez regexp" do
    test "WIRE_FIELDS z modułu TS zgadza się z Xenomachia.Wire.fields/0" do
      [%{"wireFields" => wire_fields}] = bridge([%{op: "contract"}])

      for {name, fields} <- wire_fields do
        ex =
          Wire.frame_types()
          |> Enum.find(&(Atom.to_string(&1) == name))
          |> Wire.fields()
          |> Enum.map(fn {f, t} -> [Atom.to_string(f), Atom.to_string(t)] end)

        assert fields == ex, "ramka #{name}"
      end

      assert map_size(wire_fields) == length(Wire.frame_types())
    end

    test "MatchEndReason z modułu TS zgadza się z Wire.match_end_reasons/0" do
      [%{"matchEndReason" => reasons}] = bridge([%{op: "contract"}])

      ts = Map.new(reasons, fn {name, code} -> {Macro.underscore(name), code} end)
      ex = Map.new(Wire.match_end_reasons(), fn {n, c} -> {Atom.to_string(n), c} end)

      assert ts == ex
    end
  end

  # ---------------------------------------------------------------------------

  defp bridge(jobs) do
    {out, 0} = System.cmd("node", [@bridge, Jason.encode!(jobs)], stderr_to_stdout: true)
    Jason.decode!(out)
  end

  # Pola `bytes` idą przez JSON jako {b64: ...}; reszta to zwykłe liczby.
  defp to_json_fields(type, values) do
    kinds = Map.new(Wire.fields(type))

    Map.new(values, fn {key, value} ->
      case Map.fetch!(kinds, key) do
        :bytes -> {key, %{b64: Base.encode64(value)}}
        _other -> {key, value}
      end
    end)
  end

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
