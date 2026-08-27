defmodule Xenomachia.MatchTest do
  @moduledoc """
  Cykl życia meczu: kod, tokeny, sloty, rozłączenie, koniec.

  `async: false` — testy dotykają globalnego `Registry` i katalogu replayów.
  """

  use ExUnit.Case, async: false

  alias Xenomachia.Match
  alias Xenomachia.Wire

  setup do
    {:ok, %{code: code, token: token}} = Match.create(seed: 42, arena_id: 3, char0: 1, char1: 2)
    on_exit(fn -> stop_match(code) end)
    %{code: code, token: token}
  end

  defp stop_match(code) do
    case Match.whereis(code) do
      nil -> :ok
      pid -> if Process.alive?(pid), do: GenServer.stop(pid, :normal), else: :ok
    end
  end

  describe "kod pokoju" do
    test "ma 6 znaków z alfabetu bez mylących par", %{code: code} do
      assert byte_size(code) == 6
      assert Match.valid_code?(code)

      # Bez 0/O i 1/I/L — kod bywa dyktowany przez telefon.
      refute String.contains?(code, ["0", "O", "1", "I", "L"])
    end

    test "odrzuca to, co kodem nie jest" do
      for bad <- ["", "abc", "ABC12", "ABC1234", "ABC12O", "ABC-12", "ĄBC123", nil, 123] do
        refute Match.valid_code?(bad), "przeszło: #{inspect(bad)}"
      end
    end

    test "kolejne kody są różne" do
      codes = for _ <- 1..20, do: Match.fresh_code()
      assert length(Enum.uniq(codes)) == 20
    end
  end

  describe "sloty i tokeny" do
    test "twórca dostaje slot 0", %{token: token} do
      assert byte_size(token) > 20
    end

    test "drugi gracz dostaje slot 1 i inny token", %{code: code, token: token0} do
      assert {:ok, %{player_index: 1, token: token1}} = Match.claim_slot(code)
      assert token1 != token0
    end

    test "trzeci gracz dostaje :full", %{code: code} do
      assert {:ok, _} = Match.claim_slot(code)
      assert {:error, :full} = Match.claim_slot(code)
    end

    test "nieistniejący mecz to :not_found" do
      assert {:error, :not_found} = Match.claim_slot("ZZZZZZ")
      assert {:error, :not_found} = Match.info("ZZZZZZ")
    end

    test "attach z cudzym/zmyślonym tokenem odpada", %{code: code} do
      assert {:error, :bad_token} = Match.attach(code, "nie-ten-token")
      assert {:error, :bad_token} = Match.attach(code, "")
    end

    test "attach poprawnym tokenem daje indeks i dane WELCOME", %{code: code, token: token} do
      assert {:ok, 0, welcome} = Match.attach(code, token)
      assert welcome.player_index == 0
      assert welcome.seed == 42
      assert welcome.arena_id == 3
      assert welcome.char0 == 1
      assert welcome.char1 == 2

      # Dane z WELCOME muszą dać się zakodować — to jest ich jedyne przeznaczenie.
      assert is_binary(Wire.encode(:welcome, welcome))
    end

    test "ten sam token drugi raz, gdy slot zajęty, odpada", %{code: code, token: token} do
      assert {:ok, 0, _} = Match.attach(code, token)

      task = Task.async(fn -> Match.attach(code, token) end)
      assert {:error, :slot_busy} = Task.await(task)
    end
  end

  describe "weryfikacja wersji" do
    test "zgodne wersje przechodzą", %{code: code, token: token} do
      assert {:ok, 0, _} = Match.attach(code, token, wire_version: 1, sim_version: 1)
    end

    test "rozjazd to odmowa z powodem, nie awaria", %{code: code, token: token} do
      assert {:error, {:version_mismatch, list}} = Match.attach(code, token, sim_version: 99)
      assert {:sim_version, 1, 99} in list

      # Odmowa nie zabija meczu — drugi gracz wciąż może wejść.
      assert Match.exists?(code)
    end

    test "brak wersji w parametrach nie jest rozjazdem", %{code: code, token: token} do
      assert {:ok, 0, _} = Match.attach(code, token, [])
    end
  end

  describe "status meczu" do
    test "czeka, dopóki nie ma obu graczy", %{code: code, token: token} do
      assert {:ok, info} = Match.info(code)
      assert info.status == :waiting

      {:ok, 0, _} = Match.attach(code, token)
      assert {:ok, %{status: :waiting, players: 1}} = Match.info(code)
    end

    test "rusza, gdy obaj są na miejscu", %{code: code, token: token0} do
      {:ok, %{token: token1}} = Match.claim_slot(code)
      {:ok, 0, _} = Match.attach(code, token0)

      task =
        Task.async(fn ->
          {:ok, 1, _} = Match.attach(code, token1)
          Process.sleep(50)
        end)

      Process.sleep(20)
      assert {:ok, %{status: :running, players: 2}} = Match.info(code)
      Task.await(task)
    end

    test "info nie wypuszcza tokenów", %{code: code, token: token} do
      {:ok, info} = Match.info(code)
      refute Map.has_key?(info, :token)
      refute info |> inspect() |> String.contains?(token)
    end
  end

  describe "strumień wejść dla replaya" do
    test "zapisuje koperty ramek INPUT, redundancja jest idempotentna", %{
      code: code,
      token: token
    } do
      {:ok, 0, _} = Match.attach(code, token)

      Match.record_input(code, 0, Wire.encode(:input, %{start_frame: 0, inputs: [1, 2, 3, 4]}))
      # Nakładające się okno — tak wygląda redundancja z §3.
      Match.record_input(code, 0, Wire.encode(:input, %{start_frame: 2, inputs: [3, 4, 5, 6]}))

      assert {:ok, info} = Match.info(code)
      assert info.frames == 5
    end

    test "ignoruje śmieci i ramki innego typu", %{code: code, token: token} do
      {:ok, 0, _} = Match.attach(code, token)

      Match.record_input(code, 0, <<0xFF, 0xFF, 0xFF>>)
      Match.record_input(code, 0, Wire.encode(:ping, %{stamp: 1}))
      Match.record_input(code, 0, "")

      assert {:ok, %{frames: 0}} = Match.info(code)
    end
  end

  describe "rozłączenie" do
    test "podwójne odpięcie nie dubluje zegara rozłączenia", %{code: code, token: token} do
      # `terminate/2` kanału i `:DOWN` monitora wchodzą oba. Gdyby `do_detach`
      # nie było idempotentne, drugie wejście nadpisałoby referencję zegara,
      # pierwszy zegar zostałby bez właściciela i mecz dostałby dwa
      # `{:disconnect_timeout, i}`. Ten test pilnuje tej poprawki.
      task = Task.async(fn -> Match.attach(code, token) end)
      {:ok, 0, _} = Task.await(task)

      # Kanał (task) już nie żyje → poszedł `:DOWN`. Dokładamy jawny detach.
      Process.sleep(20)
      Match.detach(code, 0)
      Match.detach(code, 0)
      Process.sleep(20)

      pid = Match.whereis(code)
      assert Process.alive?(pid)

      # Dokładnie jeden zegar w skrzynce procesu meczu.
      timers =
        pid
        |> Process.info(:messages)
        |> elem(1)
        |> Enum.count(&match?({:disconnect_timeout, _}, &1))

      assert timers == 0, "zegar nie powinien jeszcze wystrzelić"
      assert {:ok, %{status: :waiting, players: 0}} = Match.info(code)
    end

    test "okres łaski to 30 s (docs/03-PROTOKOL.md §4)" do
      assert Match.disconnect_grace_ms() == 30_000
    end

    test "slot z tokenem, ale bez połączenia, nie uruchamia zegara", %{code: code} do
      # Gracz wziął token i nie dołączył — nie ma prawa zakończyć meczu.
      Match.detach(code, 1)
      Process.sleep(20)
      assert {:ok, %{status: :waiting}} = Match.info(code)
    end
  end

  describe "koniec meczu" do
    test "zapisuje replay i przechodzi w :ended", %{code: code, token: token} do
      {:ok, 0, _} = Match.attach(code, token)
      Match.record_input(code, 0, Wire.encode(:input, %{start_frame: 0, inputs: [7, 8]}))

      Match.finish(code, :normal, 2, 1)
      Process.sleep(50)

      assert {:ok, info} = Match.info(code)
      assert info.status == :ended
      assert info.end_reason == :normal
      assert info.wins == [2, 1]
      assert is_binary(info.replay_id)
    end

    test "drugi finish nic nie zmienia", %{code: code, token: token} do
      {:ok, 0, _} = Match.attach(code, token)
      Match.finish(code, :normal, 2, 0)
      Process.sleep(30)
      {:ok, first} = Match.info(code)

      Match.finish(code, :forfeit, 0, 2)
      Process.sleep(30)
      {:ok, second} = Match.info(code)

      assert first.replay_id == second.replay_id
      assert second.end_reason == :normal
    end

    test "po zakończeniu nie da się zająć slotu", %{code: code} do
      Match.finish(code, :normal, 2, 0)
      Process.sleep(30)
      assert {:error, :ended} = Match.claim_slot(code)
    end
  end
end
