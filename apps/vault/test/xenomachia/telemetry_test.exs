defmodule Xenomachia.TelemetryTest do
  @moduledoc """
  Ingest i agregacja telemetrii balansu (`docs/03-PROTOKOL.md` §6).

  Osobny nacisk na granicę zaufania: ładunek przychodzi z sieci jako JSON ze
  stringowymi kluczami i **nie ma prawa** utworzyć ani jednego nowego atomu.
  """

  use ExUnit.Case, async: false

  alias Xenomachia.Telemetry

  setup do
    :ok = Telemetry.reset()
    on_exit(fn -> Telemetry.reset() end)
    :ok
  end

  # Ładunek dokładnie w kształcie z §6, ze stringowymi kluczami — tak, jak
  # przychodzi z `POST /api/telemetry`.
  defp payload(overrides \\ %{}) do
    Map.merge(
      %{
        "match_id" => "ABC234-1700000000",
        "char" => 2,
        "opponent" => 4,
        "arena" => 6,
        "adapt_A" => 3,
        "hits" => 120,
        "whiffs" => 40,
        "blocks" => 33,
        "brace_success" => 7,
        "throws" => 5,
        "fractures_caused" => 2,
        "fractures_taken" => 1,
        "excisions" => 1,
        "surge_spent" => 250,
        "rounds_won" => 2,
        "round_lengths" => [1200, 1500]
      },
      overrides
    )
  end

  describe "normalizacja ładunku z sieci" do
    test "przepisuje stringowe klucze na atomy z białej listy" do
      assert {:ok, record} = Telemetry.normalize(payload())

      assert record.match_id == "ABC234-1700000000"
      assert record.char == 2
      assert record.opponent == 4
      assert record.arena == 6
      assert record.hits == 120
      assert record.round_lengths == [1200, 1500]
    end

    test "adapt_A z kontraktu staje się :adapt_a" do
      # Kontrakt ma `adapt_A` (camelowe A), a atom w Elixirze nazywa się
      # `:adapt_a`. Gdyby sprowadzanie do małych liter wypadło, pole cicho
      # znikałoby z agregatu — bez żadnego błędu.
      assert {:ok, record} = Telemetry.normalize(payload())
      assert record.adapt_a == 3

      assert {:ok, lower} = Telemetry.normalize(payload(%{"adapt_A" => nil, "adapt_a" => 9}))
      assert lower.adapt_a == 9
    end

    test "wygrana wynika z ROUNDS_TO_WIN, nie z pola od klienta" do
      assert {:ok, %{won: true}} = Telemetry.normalize(payload(%{"rounds_won" => 2}))
      assert {:ok, %{won: false}} = Telemetry.normalize(payload(%{"rounds_won" => 1}))
      assert {:ok, %{won: false}} = Telemetry.normalize(payload(%{"rounds_won" => 0}))
    end

    test "brakujące round_lengths to pusta lista, nie błąd" do
      assert {:ok, %{round_lengths: []}} =
               Telemetry.normalize(Map.delete(payload(), "round_lengths"))
    end
  end

  describe "odrzucanie złego wejścia" do
    test "brak albo zły match_id" do
      assert {:error, :bad_match_id} = Telemetry.normalize(Map.delete(payload(), "match_id"))
      assert {:error, :bad_match_id} = Telemetry.normalize(payload(%{"match_id" => ""}))
      assert {:error, :bad_match_id} = Telemetry.normalize(payload(%{"match_id" => 123}))

      long = String.duplicate("x", 65)
      assert {:error, :bad_match_id} = Telemetry.normalize(payload(%{"match_id" => long}))
    end

    test "identyfikatory poza zakresem" do
      for field <- ["char", "opponent", "arena"] do
        assert {:error, {:bad_field, _}} = Telemetry.normalize(payload(%{field => -1}))
        assert {:error, {:bad_field, _}} = Telemetry.normalize(payload(%{field => 0x10000}))
        assert {:error, {:bad_field, _}} = Telemetry.normalize(payload(%{field => "dwa"}))
        assert {:error, {:bad_field, _}} = Telemetry.normalize(payload(%{field => nil}))
      end
    end

    test "rounds_won poza zakresem" do
      assert {:error, :bad_rounds_won} = Telemetry.normalize(payload(%{"rounds_won" => 6}))
      assert {:error, :bad_rounds_won} = Telemetry.normalize(payload(%{"rounds_won" => -1}))
      assert {:error, :bad_rounds_won} = Telemetry.normalize(payload(%{"rounds_won" => 1.5}))
    end

    test "round_lengths: zła długość i złe elementy" do
      assert {:error, :bad_round_lengths} =
               Telemetry.normalize(payload(%{"round_lengths" => List.duplicate(1, 10)}))

      assert {:error, :bad_round_lengths} =
               Telemetry.normalize(payload(%{"round_lengths" => [1, "dwa"]}))

      assert {:error, :bad_round_lengths} =
               Telemetry.normalize(payload(%{"round_lengths" => [-5]}))

      assert {:error, :bad_round_lengths} =
               Telemetry.normalize(payload(%{"round_lengths" => "1200"}))
    end

    test "licznik poza sufitem sanity ląduje na 0, nie przesuwa średnich" do
      # Klient, który przyśle `hits: 10_000_000`, nie ma prawa zepsuć balansu.
      assert {:ok, %{hits: 0}} = Telemetry.normalize(payload(%{"hits" => 10_000_000}))
      assert {:ok, %{hits: 0}} = Telemetry.normalize(payload(%{"hits" => -3}))
      assert {:ok, %{hits: 0}} = Telemetry.normalize(payload(%{"hits" => "dużo"}))
      assert {:ok, %{hits: 100_000}} = Telemetry.normalize(payload(%{"hits" => 100_000}))
    end

    test "nie-mapa odpada" do
      assert {:error, :not_a_map} = Telemetry.ingest("nie mapa")
      assert {:error, :not_a_map} = Telemetry.ingest([1, 2, 3])
    end
  end

  describe "bezpieczeństwo tablicy atomów" do
    test "klucz spoza białej listy nie tworzy atomu" do
      # Sprawdzamy przez `assert_raise`, a NIE przez licznik `:atom_count`:
      # licznik jest globalny dla węzła i migocze przy testach równoległych
      # (aa/docs/02-ELIXIR-SERWER.md §4), więc taki test byłby migotliwy.
      exotic = "pole_ktorego_nikt_nigdy_nie_zadeklarowal_w_zadnym_module"

      assert_raise ArgumentError, fn -> String.to_existing_atom(exotic) end

      assert {:ok, record} = Telemetry.normalize(payload(%{exotic => 1}))
      refute Map.has_key?(record, :hits) and record.hits == 1

      # Po przejściu przez normalizację atom NADAL nie może istnieć.
      assert_raise ArgumentError, fn -> String.to_existing_atom(exotic) end
    end

    test "klucz, który jest istniejącym atomem, ale spoza listy, też odpada" do
      # `:erlang` na pewno istnieje jako atom — `to_existing_atom` go przepuści.
      # Odrzucić go musi dopiero biała lista, i to jest drugi zamek na tę pułapkę.
      assert String.to_existing_atom("erlang") == :erlang
      assert :error = Telemetry.field_atom("erlang")

      assert {:ok, record} = Telemetry.normalize(payload(%{"erlang" => 1}))
      refute Map.has_key?(record, :erlang)
    end

    test "bardzo długi klucz odpada przed dotknięciem tablicy atomów" do
      # Sufit 32 B jest przed `to_existing_atom`, więc zalew długimi kluczami
      # nawet nie dochodzi do sprawdzenia.
      assert :error = Telemetry.field_atom(String.duplicate("a", 33))
      assert :error = Telemetry.field_atom(String.duplicate("a", 5000))
    end

    test "field_atom przepuszcza wyłącznie białą listę" do
      for field <- Telemetry.allowed_fields() do
        assert {:ok, ^field} = Telemetry.field_atom(Atom.to_string(field))
        assert {:ok, ^field} = Telemetry.field_atom(field)
      end

      for bad <- [:erlang, :os, :file, 123, nil, %{}, ["hits"]] do
        assert :error = Telemetry.field_atom(bad), "przeszło: #{inspect(bad)}"
      end
    end
  end

  describe "agregacja" do
    test "pusty stan nie wywala się na dzieleniu przez zero" do
      stats = Telemetry.stats()

      assert stats.matches == 0
      assert stats.by_char_arena == []
      assert stats.by_char == []
    end

    test "win-rate liczy się per postać per arena" do
      # Postać 2 na arenie 6: 3 mecze, 2 wygrane.
      assert {:ok, _} = Telemetry.ingest(payload(%{"match_id" => "M1", "rounds_won" => 2}))
      assert {:ok, _} = Telemetry.ingest(payload(%{"match_id" => "M2", "rounds_won" => 2}))
      assert {:ok, _} = Telemetry.ingest(payload(%{"match_id" => "M3", "rounds_won" => 0}))

      stats = Telemetry.stats()
      assert stats.matches == 3

      assert [bucket] = stats.by_char_arena
      assert bucket.char == 2
      assert bucket.arena == 6
      assert bucket.matches == 3
      assert bucket.wins == 2
      assert bucket.win_rate == 0.6667
      assert bucket.hits == 360
    end

    test "by_char zwija areny" do
      assert {:ok, _} = Telemetry.ingest(payload(%{"match_id" => "M1", "arena" => 1}))
      assert {:ok, _} = Telemetry.ingest(payload(%{"match_id" => "M2", "arena" => 2}))

      stats = Telemetry.stats()
      assert length(stats.by_char_arena) == 2
      assert [%{char: 2, matches: 2, wins: 2, win_rate: 1.0}] = stats.by_char
    end

    test "dwa zgłoszenia z jednego meczu (po jednym na gracza) to dwa rekordy" do
      assert {:ok, _} = Telemetry.ingest(payload(%{"char" => 2, "opponent" => 4}))
      assert {:ok, _} = Telemetry.ingest(payload(%{"char" => 4, "opponent" => 2}))

      stats = Telemetry.stats()

      # Dwa REKORDY, ale JEDEN mecz — oba zgłoszenia mają ten sam `match_id`.
      # To jest dokładnie ta różnica, którą top-level `matches` wcześniej mylił:
      # 30 rozegranych meczów raportowało się jako `matches: 60`.
      assert stats.records == 2
      assert stats.matches == 1
      assert length(stats.by_char) == 2
    end

    test "records to zgłoszenia, matches to mecze — na obsadzie z contentu" do
      # VOR'KAL = 0, TZAR-EKH = 2 (packages/render/src/rig-profiles.ts), 3 areny.
      # Każdy mecz wchodzi dwoma zgłoszeniami, po jednym na gracza.
      for arena <- 0..2, i <- 1..5 do
        id = "A#{arena}-#{i}"
        tzar_wins? = arena == 2

        assert {:ok, _} =
                 Telemetry.ingest(
                   payload(%{
                     "match_id" => id,
                     "char" => 2,
                     "opponent" => 0,
                     "arena" => arena,
                     "rounds_won" => if(tzar_wins?, do: 2, else: 0)
                   })
                 )

        assert {:ok, _} =
                 Telemetry.ingest(
                   payload(%{
                     "match_id" => id,
                     "char" => 0,
                     "opponent" => 2,
                     "arena" => arena,
                     "rounds_won" => if(tzar_wins?, do: 0, else: 2)
                   })
                 )
      end

      stats = Telemetry.stats()

      assert stats.records == 30, "15 meczów × 2 perspektywy"
      assert stats.matches == 15, "różnych match_id jest 15, nie 30"

      # Agregacja per arena musi rozróżniać areny — inaczej cały endpoint jest
      # bezużyteczny do balansu, bo to jest jedyne pytanie, które mu zadajemy.
      by = Map.new(stats.by_char_arena, &{{&1.char, &1.arena}, &1})

      assert by[{2, 2}].win_rate == 1.0
      assert by[{0, 2}].win_rate == 0.0
      assert by[{2, 0}].win_rate == 0.0
      assert by[{0, 0}].win_rate == 1.0

      # Kubełkowe `matches` liczy mecze danej postaci — tam rekord = mecz.
      assert by[{2, 1}].matches == 5
    end

    test "powtórka tej samej pary {match_id, char} jest ignorowana z sukcesem" do
      # Klient, który ponowił wysyłkę, nie ma podwoić swoich statystyk.
      assert {:ok, _} = Telemetry.ingest(payload())
      assert {:ok, _} = Telemetry.ingest(payload())
      assert {:ok, _} = Telemetry.ingest(payload())

      stats = Telemetry.stats()
      assert stats.matches == 1
      assert [%{matches: 1, hits: 120}] = stats.by_char_arena
    end

    test "recent/1 oddaje najnowsze najpierw" do
      for i <- 1..5 do
        assert {:ok, _} = Telemetry.ingest(payload(%{"match_id" => "M#{i}", "hits" => i}))
      end

      assert [%{hits: 5}, %{hits: 4} | _] = Telemetry.recent(3)
      assert length(Telemetry.recent(3)) == 3
    end

    test "reset czyści wszystko" do
      assert {:ok, _} = Telemetry.ingest(payload())
      assert :ok = Telemetry.reset()

      assert Telemetry.stats().matches == 0
      assert Telemetry.recent() == []

      # Po resecie ten sam match_id wchodzi ponownie — deduplikacja też jest cięta.
      assert {:ok, _} = Telemetry.ingest(payload())
      assert Telemetry.stats().matches == 1
    end
  end
end
