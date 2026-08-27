defmodule XenomachiaWeb.MatchChannelTest do
  @moduledoc """
  Kanał `match:<kod>`: dołączenie, ramki binarne, limit tempa, rozłączenie.

  **Uwaga o zasięgu**: `Phoenix.ChannelTest` omija transport. Że kanał jest
  w ogóle osiągalny z sieci, sprawdza `test/xenomachia_web/e2e_socket_test.exs`.
  """

  use XenomachiaWeb.ChannelCase, async: false

  alias Xenomachia.Match
  alias Xenomachia.MatchRelay
  alias Xenomachia.Wire

  setup do
    %{code: code, token: token, params: params} = new_match()

    # Zapisujemy się na temat domeny, żeby widzieć, co kanał faktycznie przekazał.
    # To jest jedyny sposób policzenia ramek przyjętych vs odrzuconych bez
    # zaglądania do stanu kanału.
    :ok = MatchRelay.subscribe(code)

    on_exit(fn ->
      MatchRelay.unsubscribe(code)
      stop_match(code)
    end)

    %{code: code, token: token, params: params}
  end

  defp join_channel(code, params) do
    XenomachiaWeb.UserSocket
    |> socket(nil, %{})
    |> subscribe_and_join(XenomachiaWeb.MatchChannel, "match:" <> code, params)
  end

  defp input_frame(start_frame) do
    Wire.encode(:input, %{start_frame: start_frame, inputs: [1, 2, 3, 4, 5, 6, 7, 8]})
  end

  # Zlicza ramki, które kanał przekazał na temat domeny. Pętla z `receive`
  # zamiast `assert_receive`, bo interesuje nas liczba, nie konkretna ramka.
  defp drain_relayed(acc \\ 0) do
    receive do
      {:relay, _from, _frame} -> drain_relayed(acc + 1)
    after
      50 -> acc
    end
  end

  describe "dołączenie" do
    test "poprawny token wpuszcza i zwraca indeks gracza", %{code: code, params: params} do
      assert {:ok, %{player_index: 0}, _socket} = join_channel(code, params)
    end

    test "po dołączeniu przychodzi binarne WELCOME", %{code: code, params: params} do
      {:ok, _reply, _socket} = join_channel(code, params)

      assert_push "f", {:binary, frame}, 1_000
      assert {:ok, :welcome, welcome} = Wire.decode(frame)

      # WELCOME, a nie odpowiedź na `phx_join`, jest nośnikiem kontraktu meczu.
      assert welcome.player_index == 0
      assert welcome.seed == 42
      assert welcome.arena_id == 3
      assert welcome.char0 == 1
      assert welcome.char1 == 2
    end

    test "bez tokenu — odmowa", %{code: code} do
      assert {:error, %{reason: "missing_token"}} = join_channel(code, %{})
      assert {:error, %{reason: "missing_token"}} = join_channel(code, %{"token" => 123})
    end

    test "zmyślony token — odmowa", %{code: code} do
      assert {:error, %{reason: "bad_token"}} = join_channel(code, join_params("nie-ten"))
    end

    test "token dłuższy niż 128 B nie dochodzi nawet do porównania", %{code: code} do
      long = String.duplicate("A", 200)
      assert {:error, %{reason: "missing_token"}} = join_channel(code, join_params(long))
    end

    test "kod spoza alfabetu — odmowa, bez dotykania Registry", %{token: token} do
      assert {:error, %{reason: "bad_code"}} = join_channel("../etc", join_params(token))
      assert {:error, %{reason: "bad_code"}} = join_channel("abc", join_params(token))
    end

    test "nieznany temat — odmowa" do
      assert {:error, %{reason: "unknown_topic"}} =
               XenomachiaWeb.UserSocket
               |> socket(nil, %{})
               |> subscribe_and_join(XenomachiaWeb.MatchChannel, "cokolwiek:1", %{})
    end

    test "rozjazd wersji to odmowa z powodem, nie awaria", %{code: code, params: params} do
      params = Map.put(params, "sim_version", 99)

      assert {:error, %{reason: reason}} = join_channel(code, params)
      assert reason =~ "version_mismatch"
      assert reason =~ "sim_version: serwer 1, klient 99"

      # Odmowa nie zabija meczu — poprawny klient wciąż wejdzie.
      assert Match.exists?(code)
    end
  end

  describe "ramki od klienta" do
    setup %{code: code, params: params} do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000
      %{socket: socket}
    end

    test "INPUT idzie do przeciwnika bajt w bajt", %{socket: socket} do
      frame = input_frame(100)
      push(socket, "f", {:binary, frame})

      assert_receive {:relay, 0, ^frame}, 1_000
    end

    test "INPUT wchodzi do strumienia replaya", %{socket: socket, code: code} do
      push(socket, "f", {:binary, input_frame(0)})
      sync(socket.channel_pid)

      assert {:ok, %{frames: 7}} = Match.info(code)
    end

    test "PING wraca jako PONG z niezmienionym znacznikiem", %{socket: socket} do
      # Znacznik jest zegarem KLIENTA. Serwer nie ma prawa go podmienić —
      # zegar serwera nie wchodzi do symulacji (docs/03-PROTOKOL.md §3).
      stamp = 0x0BADF00D
      push(socket, "f", {:binary, Wire.encode(:ping, %{stamp: stamp})})

      assert_push "f", {:binary, frame}, 1_000
      assert {:ok, :pong, %{stamp: ^stamp}} = Wire.decode(frame)
    end

    test "PING nie idzie do przeciwnika", %{socket: socket} do
      push(socket, "f", {:binary, Wire.encode(:ping, %{stamp: 1})})
      sync(socket.channel_pid)

      # RTT mierzymy do serwera, nie przez przeciwnika.
      assert drain_relayed() == 0
    end

    test "WELCOME od klienta jest porzucone", %{socket: socket} do
      # Przyjęcie go pozwoliłoby podszyć się pod konfigurację meczu.
      forged =
        Wire.encode(:welcome, %{
          player_index: 1,
          seed: 999,
          arena_id: 7,
          char0: 5,
          char1: 5,
          input_delay: 0
        })

      push(socket, "f", {:binary, forged})
      sync(socket.channel_pid)

      assert drain_relayed() == 0
      assert Process.alive?(socket.channel_pid)
    end

    test "ramka nie-binarna nie wywala kanału", %{socket: socket} do
      push(socket, "f", %{"nie" => "binarka"})
      push(socket, "f", "tekst")
      sync(socket.channel_pid)

      assert Process.alive?(socket.channel_pid)
      assert drain_relayed() == 0
    end

    test "pusta ramka i ramka ponad sufitem są porzucone", %{socket: socket} do
      push(socket, "f", {:binary, <<>>})
      push(socket, "f", {:binary, :binary.copy(<<0x03>>, Wire.max_frame_bytes() + 1)})
      sync(socket.channel_pid)

      assert Process.alive?(socket.channel_pid)
      assert drain_relayed() == 0
    end

    test "nieznany typ ramki jest porzucony, kanał żyje", %{socket: socket} do
      push(socket, "f", {:binary, <<0xEE, 1, 2, 3>>})
      sync(socket.channel_pid)

      assert Process.alive?(socket.channel_pid)
      assert drain_relayed() == 0
    end

    test "CHECKSUM i SIGNAL są przekazywane bez interpretacji", %{socket: socket} do
      checksum = Wire.encode(:checksum, %{frame: 42, fnv1a: 0xBF9CF968})
      signal = Wire.encode(:signal, %{payload: "opaque-sdp"})

      push(socket, "f", {:binary, checksum})
      push(socket, "f", {:binary, signal})

      assert_receive {:relay, 0, ^checksum}, 1_000
      assert_receive {:relay, 0, ^signal}, 1_000
    end

    test "nieznane zdarzenie nie wywala kanału", %{socket: socket} do
      push(socket, "cokolwiek", %{})
      sync(socket.channel_pid)

      assert Process.alive?(socket.channel_pid)
    end
  end

  describe "limit 90 ramek/s/gracz" do
    setup %{code: code, params: params} do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000
      %{socket: socket}
    end

    test "nadmiar jest ODRZUCANY z licznikiem, kanał NIE jest rozłączany", %{socket: socket} do
      burst = 250

      for f <- 1..burst, do: push(socket, "f", {:binary, input_frame(f)})
      sync(socket.channel_pid)

      relayed = drain_relayed()

      # Pełny kubełek (90) wchodzi w całości, więc jitter nie kosztuje ani jednej
      # ramki. Do tego to, co dopłynęło z uzupełniania w czasie serii.
      assert relayed >= 90, "kubełek nie wchłonął pełnej sekundy ruchu: #{relayed}"
      assert relayed < burst, "limit w ogóle nie zadziałał: przeszły wszystkie #{burst}"

      # To jest sedno: przekroczenie limitu to odrzucenie ramki, NIE rozłączenie.
      # Jitter potrafi zlepić kilka ramek w jedną porcję i rozłączanie za to
      # karałoby gracza za sieć, a nie za nadużycie (docs/03-PROTOKOL.md §4).
      assert Process.alive?(socket.channel_pid)

      assert_push "throttled", %{dropped: dropped, limit: 90}, 1_000
      assert dropped > 0
      assert relayed + dropped <= burst
    end

    test "powiadomienie o dławieniu nie częściej niż raz na sekundę", %{socket: socket} do
      for f <- 1..400, do: push(socket, "f", {:binary, input_frame(f)})
      sync(socket.channel_pid)

      assert_push "throttled", %{}, 1_000

      # Odpowiedź na zalew ramek sama nie może być zalewem.
      refute_push "throttled", %{}, 200
    end

    test "kubełek uzupełnia się w czasie", %{socket: socket} do
      # Opróżniamy kubełek.
      for f <- 1..200, do: push(socket, "f", {:binary, input_frame(f)})
      sync(socket.channel_pid)
      _drained = drain_relayed()

      # 200 ms × 90/s ≈ 18 żetonów.
      Process.sleep(200)

      for f <- 300..309, do: push(socket, "f", {:binary, input_frame(f)})
      sync(socket.channel_pid)

      assert drain_relayed() == 10
    end
  end

  describe "rozłączenie gracza" do
    test "wyjście uzbraja zegar 30 s, mecz żyje dalej", %{code: code, params: params} do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000

      :ok = client_disconnect(socket)
      # `detach/2` jest castem — synchronizujemy się callem do procesu meczu.
      assert {:ok, %{players: 0}} = Match.info(code)

      pid = Match.whereis(code)
      assert Process.alive?(pid), "mecz nie ma prawa zginąć razem z kanałem"

      # Zegar jest uzbrojony na pełne 30 s (docs/03-PROTOKOL.md §4). Czytamy go
      # zamiast czekać — test, który śpi 30 s, nikt nie uruchomi drugi raz.
      state = :sys.get_state(pid)
      timer = state.slots[0].timer
      assert is_reference(timer)

      remaining = Process.read_timer(timer)
      assert is_integer(remaining)
      assert remaining > 29_000, "zegar krótszy niż 30 s: #{remaining} ms"
      assert remaining <= 30_000
      assert Match.disconnect_grace_ms() == 30_000
    end

    test "powrót przed upływem 30 s odwiesza mecz i kasuje zegar", %{
      code: code,
      token: token,
      params: params
    } do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000
      :ok = client_disconnect(socket)
      assert {:ok, %{players: 0}} = Match.info(code)

      # Ten sam token wraca — to jest cały sens okresu łaski.
      assert {:ok, _reply, _socket} = join_channel(code, join_params(token))
      assert {:ok, %{players: 1, status: :waiting}} = Match.info(code)

      state = :sys.get_state(Match.whereis(code))
      assert state.slots[0].timer == nil
      assert state.slots[0].pid != nil
    end

    test "po upływie zegara leci MATCH_END z powodem disconnect", %{code: code, params: params} do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000
      :ok = client_disconnect(socket)
      assert {:ok, %{players: 0}} = Match.info(code)

      pid = Match.whereis(code)

      # Wysyłamy dokładnie tę wiadomość, którą po 30 s dostarczyłby
      # `Process.send_after/3` — sprawdzamy obsługę, nie zegar Erlanga.
      send(pid, {:disconnect_timeout, 0})

      assert_receive {:relay, :server, frame}, 2_000
      assert {:ok, :match_end, payload} = Wire.decode(frame)
      assert payload.reason == Wire.match_end_reason(:disconnect)
      assert payload.reason == 1

      assert {:ok, info} = Match.info(code)
      assert info.status == :ended
      assert info.end_reason == :disconnect
      assert is_binary(info.replay_id), "replay musi powstać także przy rozłączeniu"
    end

    test "zegar, który wystrzelił po powrocie gracza, nic nie psuje", %{
      code: code,
      token: token,
      params: params
    } do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000
      :ok = client_disconnect(socket)
      assert {:ok, %{players: 0}} = Match.info(code)

      {:ok, _reply, _socket} = join_channel(code, join_params(token))
      assert {:ok, %{players: 1}} = Match.info(code)

      # Spóźniona wiadomość od zegara sprzed powrotu.
      send(Match.whereis(code), {:disconnect_timeout, 0})

      assert {:ok, %{status: :waiting}} = Match.info(code)
      refute_receive {:relay, :server, _frame}, 300
    end
  end

  describe "koniec meczu z inicjatywy klienta" do
    test "MATCH_END od klienta kończy mecz i zapisuje replay", %{code: code, params: params} do
      {:ok, _reply, socket} = join_channel(code, params)
      assert_push "f", {:binary, _welcome}, 1_000

      push(socket, "f", {:binary, input_frame(0)})

      push(
        socket,
        "f",
        {:binary, Wire.encode(:match_end, %{reason: 0, wins0: 2, wins1: 1, frames: 8})}
      )

      sync(socket.channel_pid)

      assert {:ok, info} = Match.info(code)
      assert info.status == :ended
      assert info.end_reason == :normal
      assert info.wins == [2, 1]
      assert is_binary(info.replay_id)
    end
  end
end
