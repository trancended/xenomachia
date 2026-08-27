defmodule Xenomachia.ReplayTest do
  @moduledoc """
  Format `XNMR` z `docs/03-PROTOKOL.md` §5 — zapis, odczyt, weryfikacja,
  odporność na uszkodzony plik i pułapka `binary_to_term(:safe)`.
  """

  use ExUnit.Case, async: false

  alias Xenomachia.Replay

  setup do
    File.mkdir_p!(Replay.dir())
    on_exit(fn -> File.rm_rf!(Replay.dir()) end)
    :ok
  end

  defp state(overrides \\ %{}) do
    Map.merge(
      %{
        code: "ABC234",
        seed: 0xDEADBEEF,
        content_hash: 0x12345678,
        layout_version: 2,
        sim_version: 3,
        arena_id: 7,
        char0: 1,
        char1: 5,
        inputs: %{0 => %{}, 1 => %{}},
        wins: {2, 1},
        end_reason: :normal,
        created_at: 1_700_000_000
      },
      overrides
    )
  end

  defp with_inputs(stream0, stream1) do
    state(%{inputs: %{0 => Map.new(stream0), 1 => Map.new(stream1)}})
  end

  describe "nagłówek" do
    test "ma 28 bajtów i zaczyna się od magicu XNMR" do
      header = Replay.encode_header(state(), 0)

      assert byte_size(header) == 28
      assert Replay.header_bytes() == 28
      assert <<"XNMR", _rest::binary>> = header
    end

    test "pola idą w kolejności ze specyfikacji, little-endian" do
      header = Replay.encode_header(state(), 3600)

      assert <<"XNMR", replay_v::little-16, layout_v::little-16, sim_v::little-16,
               content_hash::little-32, seed::little-32, arena::little-16, char0::little-16,
               char1::little-16, frames::little-32>> = header

      assert replay_v == Replay.replay_version()
      assert layout_v == 2
      assert sim_v == 3
      assert content_hash == 0x12345678
      assert seed == 0xDEADBEEF
      assert arena == 7
      assert char0 == 1
      assert char1 == 5
      assert frames == 3600
    end
  end

  describe "zapis i odczyt" do
    test "roundtrip zwraca dokładnie te same strumienie" do
      stream0 = for f <- 0..9, into: %{}, do: {f, f * 3}
      stream1 = for f <- 0..9, into: %{}, do: {f, 0xFFFF - f}

      assert {:ok, id} = Replay.save(with_inputs(stream0, stream1))
      assert {:ok, header, inputs0, inputs1} = Replay.load(id)

      assert header.frames == 10
      assert header.seed == 0xDEADBEEF
      assert inputs0 == Enum.map(0..9, &(&1 * 3))
      assert inputs1 == Enum.map(0..9, &(0xFFFF - &1))
    end

    test "brakujące klatki zapisują się jako 0" do
      # Gracz 1 przestał nadawać po klatce 2 — reszta ma być „nic nie wciśnięte",
      # bo to ta sama wartość, którą symulacja przyjmuje przy zgubionej ramce.
      assert {:ok, id} = Replay.save(with_inputs(%{0 => 1, 1 => 2, 2 => 3, 3 => 4}, %{0 => 9}))
      assert {:ok, header, inputs0, inputs1} = Replay.load(id)

      assert header.frames == 4
      assert inputs0 == [1, 2, 3, 4]
      assert inputs1 == [9, 0, 0, 0]
    end

    test "mecz bez ani jednej ramki INPUT zapisuje się jako 0 klatek" do
      assert {:ok, id} = Replay.save(state())
      assert {:ok, %{frames: 0}, [], []} = Replay.load(id)
    end

    test "verify potwierdza spójność nagłówka z ciałem" do
      {:ok, id} = Replay.save(with_inputs(%{0 => 1, 1 => 2}, %{0 => 3, 1 => 4}))

      assert {:ok, summary} = Replay.verify(id)
      assert summary.ok
      assert summary.frames == 2
      assert summary.frames_read == 2
      assert summary.streams_equal_length
    end

    test "list/0 widzi zapisany replay" do
      {:ok, id} = Replay.save(state())
      assert id in Replay.list()
    end

    test "rozmiar zgadza się z szacunkiem z §5 (~14.4 kB na 3600 klatek)" do
      stream = for f <- 0..3599, into: %{}, do: {f, rem(f, 2048)}
      {:ok, id} = Replay.save(with_inputs(stream, stream))
      {:ok, path} = Replay.path(id)

      size = File.stat!(path).size
      # 28 B nagłówka + 3600 × 4 B = 14 428 B
      assert size == 28 + 3600 * 4

      # §5 podaje „14.4 kB" w kB dziesiętnych (SI, ÷1000), nie w KiB (÷1024):
      # 14 428 B = 14.428 kB. Wcześniej stało tu `size / 1024` (= 14.09) i test
      # padał, choć zarówno kod, jak i dokument były poprawne — mylona jednostka
      # była w teście. Asercją wiążącą jest ta bajtowa wyżej; ta jest tylko
      # sprawdzeniem, że szacunek pasma z dokumentu nadal się trzyma.
      assert_in_delta size / 1000, 14.4, 0.1
    end
  end

  describe "odporność na uszkodzony plik" do
    test "zły magic" do
      assert {:error, :bad_magic} = Replay.decode(<<"NOPE", 0::224>>)
    end

    test "obcięty nagłówek" do
      assert {:error, :truncated} = Replay.decode(<<"XNMR", 1, 2, 3>>)
      assert {:error, :truncated} = Replay.decode(<<"XN">>)
    end

    test "ciało krótsze niż zapowiada nagłówek" do
      header = Replay.encode_header(state(), 100)
      assert {:error, :truncated} = Replay.decode(header <> <<1, 0, 2, 0>>)
    end

    test "ciało dłuższe niż zapowiada nagłówek" do
      header = Replay.encode_header(state(), 1)
      assert {:error, :length_mismatch} = Replay.decode(header <> :binary.copy(<<0>>, 40))
    end

    test "nieistniejący identyfikator" do
      assert {:error, :not_found} = Replay.load("ZZZZZZ-1700000000")
    end
  end

  describe "identyfikator nie może dotknąć ścieżki pliku" do
    test "wędrówka po katalogach jest odrzucona" do
      for bad <- [
            "../../../etc/passwd",
            "../secret",
            "ABC234-1700000000/../../x",
            "/etc/passwd",
            "ABC234",
            "",
            "ABC234-123"
          ] do
        refute Replay.valid_id?(bad), "przeszło: #{inspect(bad)}"
        assert :error = Replay.path(bad)
        assert {:error, :bad_id} = Replay.load(bad)
      end
    end

    test "poprawny identyfikator przechodzi" do
      assert Replay.valid_id?("ABC234-1700000000")
      assert {:ok, path} = Replay.path("ABC234-1700000000")
      assert String.ends_with?(path, "ABC234-1700000000.xnmr")
    end
  end

  describe "metryczka i pułapka binary_to_term(:safe)" do
    test "roundtrip metryczki" do
      {:ok, id} = Replay.save(state(%{end_reason: :disconnect}))

      assert {:ok, meta} = Replay.load_meta(id)
      assert meta.id == id
      assert meta.code == "ABC234"
      assert meta.reason == :disconnect
      assert meta.wins == [2, 1]
    end

    test "prime_atoms/0 tworzy atomy, których wymaga metryczka" do
      # Sedno pułapki z aa/docs/02-ELIXIR-SERWER.md §1: `binary_to_term(:safe)`
      # NIE tworzy atomów, a Mix ładuje moduły leniwie. Po `prime_atoms/0`
      # wszystkie te atomy muszą już istnieć w węźle.
      assert :ok = Replay.prime_atoms()

      for name <- ~w(normal disconnect desync forfeit version_mismatch
                     id code reason wins frames arena_id char0 char1 created_at ended_at) do
        assert is_atom(String.to_existing_atom(name))
      end
    end

    test "metryczka z każdym powodem zakończenia daje się odczytać" do
      for reason <- [:normal, :disconnect, :desync, :forfeit, :version_mismatch] do
        {:ok, id} = Replay.save(state(%{end_reason: reason}))
        assert {:ok, %{reason: ^reason}} = Replay.load_meta(id)
      end
    end

    test "uszkodzona metryczka zwraca {:error, :corrupt}, nie wywala procesu" do
      {:ok, id} = Replay.save(state())
      {:ok, meta_file} = Replay.meta_path(id)
      File.write!(meta_file, <<131, 100, 0, 255, "obciete">>)

      # `capture_log/1` nie jest tu kosmetyką. Bez niego KAŻDY przebieg testów
      # wypluwa „uszkodzona metryczka replaya" na stderr i wygląda jak realna
      # awaria serwera — a to jest celowo podrzucony plik. Przy okazji
      # asercja na treści dowodzi, że ostrzeżenie faktycznie leci: gdyby
      # `Replay.decode_meta/1` przestało logować, samo wyciszenie by tego
      # nie zauważyło.
      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert {:error, :corrupt} = Replay.load_meta(id)
        end)

      assert log =~ "uszkodzona metryczka replaya"
    end
  end

  describe "bezpieczeństwo wejścia" do
    test "atom spoza białej listy nie istnieje (assert_raise, nie licznik atomów)" do
      # `:atom_count` jest globalny dla węzła i migocze przy testach równoległych
      # (aa/docs/02-ELIXIR-SERWER.md §4) — dlatego sprawdzamy przez assert_raise.
      assert_raise ArgumentError, fn ->
        String.to_existing_atom("powod_ktory_nie_istnieje_w_zadnym_module")
      end
    end
  end
end
