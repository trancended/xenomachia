defmodule XenomachiaWeb.RestTest do
  @moduledoc """
  Trasy REST: wydanie tokenu, metryczka meczu, replay, telemetria, statystyki.

  REST robi tu wyłącznie to, czego kanał zrobić nie może — reszta gry idzie
  kanałem binarnym.
  """

  use XenomachiaWeb.ConnCase, async: false

  alias Xenomachia.Match
  alias Xenomachia.Replay
  alias Xenomachia.Telemetry

  setup do
    File.mkdir_p!(Replay.dir())

    on_exit(fn ->
      for code <- Match.list_codes() do
        case Match.whereis(code) do
          nil -> :ok
          pid -> if Process.alive?(pid), do: GenServer.stop(pid, :normal)
        end
      end

      File.rm_rf!(Replay.dir())
      Telemetry.reset()
    end)

    :ok
  end

  describe "POST /api/match — tworzenie" do
    test "bez kodu tworzy mecz i wydaje token na slot 0", %{conn: conn} do
      conn = post(conn, "/api/match", %{})

      assert %{
               "code" => code,
               "token" => token,
               "player_index" => 0,
               "socket" => "/socket",
               "topic" => topic
             } = json_response(conn, 201)

      assert Match.valid_code?(code)
      assert byte_size(token) > 20

      # Klient dostaje komplet potrzebny do `phx_join` — ścieżkę gniazda i temat.
      assert topic == "match:" <> code
      assert Match.exists?(code)
    end

    test "przekazuje konfigurację meczu", %{conn: conn} do
      conn = post(conn, "/api/match", %{"seed" => 12_345, "arena_id" => 5, "char0" => 3})
      assert %{"code" => code} = json_response(conn, 201)

      assert {:ok, info} = Match.info(code)
      assert info.seed == 12_345
      assert info.arena_id == 5
      assert info.char0 == 3
    end

    test "parametr poza zakresem to 400, a nie wywrócony kanał później", %{conn: _conn} do
      # Te liczby trafiają wprost do ramki WELCOME, a `Wire.encode/2` podnosi
      # wyjątek przy polu poza zakresem. Bez tej kontroli klient wywracałby
      # proces kanału jednym `arena_id: 70000`.
      for {key, value} <- [
            {"arena_id", 70_000},
            {"seed", 0x1_0000_0000},
            {"input_delay", 256},
            {"char0", -1},
            {"sim_version", "jeden"}
          ] do
        conn = post(build_conn(), "/api/match", %{key => value})
        assert %{"error" => error} = json_response(conn, 400)
        assert error =~ "bad_param"
      end
    end
  end

  describe "POST /api/match — dołączanie" do
    test "z kodem wydaje token na slot 1", %{conn: conn} do
      %{"code" => code, "token" => token0} = json_response(post(conn, "/api/match", %{}), 201)

      conn = post(build_conn(), "/api/match", %{"code" => code})

      assert %{"player_index" => 1, "token" => token1, "code" => ^code} =
               json_response(conn, 200)

      assert token1 != token0
    end

    test "trzeci gracz dostaje 409 full", %{conn: conn} do
      %{"code" => code} = json_response(post(conn, "/api/match", %{}), 201)

      assert %{"player_index" => 1} =
               json_response(post(build_conn(), "/api/match", %{"code" => code}), 200)

      conn = post(build_conn(), "/api/match", %{"code" => code})
      assert %{"error" => "full"} = json_response(conn, 409)
    end

    test "nieistniejący mecz to 404", %{conn: conn} do
      conn = post(conn, "/api/match", %{"code" => "ZZZZZZ"})
      assert %{"error" => "not_found"} = json_response(conn, 404)
    end

    test "kod spoza alfabetu to 400, bez dotykania Registry", %{conn: _conn} do
      for bad <- ["abc", "ABC12O", "../../etc", "", "ABCDEFG"] do
        conn = post(build_conn(), "/api/match", %{"code" => bad})
        assert %{"error" => "bad_code"} = json_response(conn, 400)
      end
    end

    test "zakończony mecz to 409 ended", %{conn: conn} do
      %{"code" => code} = json_response(post(conn, "/api/match", %{}), 201)
      Match.finish(code, :normal, 2, 0)
      assert {:ok, %{status: :ended}} = Match.info(code)

      conn = post(build_conn(), "/api/match", %{"code" => code})
      assert %{"error" => "ended"} = json_response(conn, 409)
    end
  end

  describe "GET /api/match/:code" do
    test "oddaje metryczkę i NIE oddaje tokenu", %{conn: conn} do
      %{"code" => code, "token" => token} = json_response(post(conn, "/api/match", %{}), 201)

      conn = get(build_conn(), "/api/match/#{code}")
      body = json_response(conn, 200)

      assert body["code"] == code
      assert body["status"] == "waiting"
      assert body["players"] == 0
      assert body["slots_claimed"] == 1

      # Znajomość 6-znakowego kodu nie może wystarczyć do przejęcia slotu.
      refute Map.has_key?(body, "token")
      refute body |> Jason.encode!() |> String.contains?(token)
    end

    test "nieistniejący kod to 404", %{conn: conn} do
      assert %{"error" => "not_found"} = json_response(get(conn, "/api/match/ZZZZZZ"), 404)
    end

    test "zły kod to 400", %{conn: conn} do
      assert %{"error" => "bad_code"} = json_response(get(conn, "/api/match/abc"), 400)
    end
  end

  describe "GET /api/replay/:id" do
    setup do
      {:ok, id} = Replay.save(replay_state())
      %{id: id}
    end

    test "oddaje surową binarkę XNMR, nie JSON-a", %{conn: conn, id: id} do
      conn = get(conn, "/api/replay/#{id}")

      assert conn.status == 200
      body = response(conn, 200)

      # Ten sam plik czyta klient w TS i narzędzie headless — żadnego
      # przepakowania po drodze (docs/03-PROTOKOL.md §5).
      assert <<"XNMR", _rest::binary>> = body
      assert byte_size(body) == Replay.header_bytes() + 4 * 4

      assert ["application/octet-stream"] = get_resp_header(conn, "content-type")
      assert [disposition] = get_resp_header(conn, "content-disposition")
      assert disposition =~ "#{id}.xnmr"

      # Bajty z HTTP muszą się zgadzać z tym, co czyta dekoder.
      assert {:ok, header, [1, 2, 3, 4], [5, 6, 7, 8]} = Replay.decode(body)
      assert header.frames == 4
    end

    test "wędrówka po katalogach to 400, nie odczyt cudzego pliku", %{conn: _conn} do
      for bad <- ["..%2f..%2fetc%2fpasswd", "..", "ABC234", "ABC234-123", "x"] do
        conn = get(build_conn(), "/api/replay/#{bad}")
        assert %{"error" => "bad_id"} = json_response(conn, 400)
      end
    end

    test "nieistniejący, ale poprawny identyfikator to 404", %{conn: conn} do
      conn = get(conn, "/api/replay/ZZZZZZ-1700000000")
      assert %{"error" => "not_found"} = json_response(conn, 404)
    end
  end

  describe "GET /api/replay/:id/meta" do
    test "oddaje wynik weryfikacji i metryczkę", %{conn: conn} do
      {:ok, id} = Replay.save(replay_state())

      body = json_response(get(conn, "/api/replay/#{id}/meta"), 200)

      assert body["ok"] == true
      assert body["frames"] == 4
      assert body["frames_read"] == 4
      assert body["streams_equal_length"] == true

      assert body["meta"]["code"] == "ABC234"
      assert body["meta"]["reason"] == "normal"
      assert body["meta"]["wins"] == [2, 1]
    end

    test "brak metryczki nie unieważnia replaya", %{conn: conn} do
      {:ok, id} = Replay.save(replay_state())
      {:ok, meta_file} = Replay.meta_path(id)
      File.rm!(meta_file)

      body = json_response(get(conn, "/api/replay/#{id}/meta"), 200)

      # Sam `.xnmr` wystarcza do odtworzenia; `.meta` jest wygodą.
      assert body["ok"] == true
      assert body["meta"] == nil
    end

    test "zły identyfikator to 400, nieistniejący to 404", %{conn: conn} do
      assert %{"error" => "bad_id"} = json_response(get(conn, "/api/replay/zle/meta"), 400)

      assert %{"error" => "not_found"} =
               json_response(get(build_conn(), "/api/replay/ZZZZZZ-1700000000/meta"), 404)
    end
  end

  describe "POST /api/telemetry" do
    test "przyjmuje ładunek w kształcie z §6", %{conn: conn} do
      conn = post(conn, "/api/telemetry", telemetry_payload())

      assert %{"ok" => true, "match_id" => "ABC234-1700000000", "char" => 2} =
               json_response(conn, 202)

      assert Telemetry.stats().matches == 1
    end

    test "zły ładunek to 422 z powodem", %{conn: conn} do
      conn = post(conn, "/api/telemetry", Map.delete(telemetry_payload(), "match_id"))
      assert %{"error" => "bad_match_id"} = json_response(conn, 422)

      conn = post(build_conn(), "/api/telemetry", Map.put(telemetry_payload(), "char", 999_999))
      assert %{"error" => "bad_field: char"} = json_response(conn, 422)
    end

    test "nieznane pola są porzucane, żądanie przechodzi", %{conn: conn} do
      payload = Map.put(telemetry_payload(), "pole_spoza_kontraktu_xyz", 1)

      conn = post(conn, "/api/telemetry", payload)
      assert %{"ok" => true} = json_response(conn, 202)

      # Klucz z sieci nie ma prawa utworzyć atomu.
      assert_raise ArgumentError, fn ->
        String.to_existing_atom("pole_spoza_kontraktu_xyz")
      end
    end

    test "ponowiona wysyłka nie podwaja statystyk", %{conn: conn} do
      assert %{"ok" => true} =
               json_response(post(conn, "/api/telemetry", telemetry_payload()), 202)

      assert %{"ok" => true} =
               json_response(post(build_conn(), "/api/telemetry", telemetry_payload()), 202)

      assert Telemetry.stats().matches == 1
    end
  end

  describe "GET /api/stats" do
    test "pusty stan to poprawny JSON, nie błąd", %{conn: conn} do
      body = json_response(get(conn, "/api/stats"), 200)

      assert body["matches"] == 0
      assert body["by_char_arena"] == []
      assert body["by_char"] == []
    end

    test "pokazuje win-rate po ingeście", %{conn: conn} do
      post(build_conn(), "/api/telemetry", telemetry_payload())

      post(
        build_conn(),
        "/api/telemetry",
        telemetry_payload(%{"match_id" => "M2", "rounds_won" => 0})
      )

      body = json_response(get(conn, "/api/stats"), 200)

      assert body["matches"] == 2
      assert [bucket] = body["by_char_arena"]
      assert bucket["char"] == 2
      assert bucket["arena"] == 6
      assert bucket["matches"] == 2
      assert bucket["wins"] == 1
      assert bucket["win_rate"] == 0.5
    end
  end

  defp replay_state do
    %{
      code: "ABC234",
      seed: 0xDEADBEEF,
      content_hash: 0x12345678,
      layout_version: 1,
      sim_version: 1,
      arena_id: 6,
      char0: 2,
      char1: 4,
      inputs: %{
        0 => %{0 => 1, 1 => 2, 2 => 3, 3 => 4},
        1 => %{0 => 5, 1 => 6, 2 => 7, 3 => 8}
      },
      wins: {2, 1},
      end_reason: :normal,
      created_at: 1_700_000_000
    }
  end

  defp telemetry_payload(overrides \\ %{}) do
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
end
