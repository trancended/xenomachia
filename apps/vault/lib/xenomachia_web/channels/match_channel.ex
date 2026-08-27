defmodule XenomachiaWeb.MatchChannel do
  @moduledoc """
  Kanał meczu: `match:<kod>`. Ramki binarne, jedno zdarzenie `"f"`.

  ## Dołączenie

  Wymaga tokenu z `POST /api/match`. Parametry `phx_join`:

      %{"token" => "...", "wire_version" => 1, "layout_version" => 1,
        "sim_version" => 1, "content_hash" => 0}

  Wersje są sprawdzane przy dołączeniu i rozjazd jest **odmową połączenia**,
  nie awarią (`docs/03-PROTOKOL.md` §1 pkt 3). Klient dostaje powód, żeby mógł
  powiedzieć graczowi „zaktualizuj grę".

  Po udanym dołączeniu kanał wypycha binarną ramkę `WELCOME` — to ona, a nie
  odpowiedź na `phx_join`, jest nośnikiem kontraktu. Odpowiedź na `phx_join`
  jest zwykłym potwierdzeniem, żeby nie mieć dwóch źródeł prawdy o tych samych
  danych.

  ## Temat PubSub

  Kanał subskrybuje `sim:match:<kod>` (`Xenomachia.Topics.match/1`), **nigdy**
  `match:<kod>`. Temat równy nazwie kanału wywala proces na nieistniejącym
  `handle_out/3` i objawia się timeoutem u klienta — patrz `Xenomachia.Topics`.

  ## Limit tempa

  90 ramek/s/gracz, kubełek żetonów. Przekroczenie to **odrzucenie ramki
  z licznikiem, nie rozłączenie** — jitter potrafi zlepić kilka ramek w jedną
  porcję i rozłączanie za to karałoby gracza za sieć, a nie za nadużycie
  (`docs/03-PROTOKOL.md` §4).
  """

  use Phoenix.Channel

  require Logger

  alias Xenomachia.Match
  alias Xenomachia.MatchRelay
  alias Xenomachia.Wire

  @event "f"

  # Kubełek żetonów: pojemność = sekunda ruchu przy nominalnym tempie, uzupełnianie
  # 90/s. Pełny kubełek pochłania zlepek do 90 ramek naraz, więc jitter nie kosztuje
  # ani jednej odrzuconej ramki, a stały nadmiar i tak zbija się do 90/s.
  @rate_per_second 90
  @bucket_capacity 90

  # Klient ma prawo przysłać tylko te typy. `WELCOME` generuje wyłącznie serwer;
  # przyjęcie go od klienta pozwoliłoby podszyć się pod konfigurację meczu.
  @client_frame_types [:hello, :input, :checksum, :desync, :match_end, :ping, :pong, :signal]

  # Nie częściej niż raz na sekundę informujemy klienta, że go dławimy —
  # inaczej odpowiedź na zalew ramek sama byłaby zalewem.
  @throttle_notice_ms 1_000

  @impl true
  def join("match:" <> code, params, socket) do
    with :ok <- check_code(code),
         {:ok, token} <- fetch_token(params),
         {:ok, index, welcome} <- Match.attach(code, token, client_versions(params)) do
      socket =
        socket
        |> assign(:code, code)
        |> assign(:index, index)
        |> assign(:welcome, welcome)
        |> assign(:bucket, fresh_bucket())
        |> assign(:dropped, 0)
        # `nil`, a NIE `0`. `System.monotonic_time/1` nie startuje od zera —
        # BEAM celowo ustawia go na dużą liczbę **ujemną** (tu ok. -5,8·10^11 ms),
        # żeby wyłapać kod zakładający dodatnią oś czasu. Przy `0` warunek
        # `now - last >= 1_000` był trwale fałszywy i klient nigdy nie dostawał
        # zdarzenia `throttled` — dławienie działało, ale po cichu.
        |> assign(:last_notice_ms, nil)

      :ok = MatchRelay.subscribe(code)
      send(self(), :after_join)

      {:ok, %{player_index: index}, socket}
    else
      {:error, reason} -> {:error, %{reason: describe(reason)}}
    end
  end

  def join(_topic, _params, _socket), do: {:error, %{reason: "unknown_topic"}}

  defp check_code(code) do
    if Match.valid_code?(code), do: :ok, else: {:error, :bad_code}
  end

  defp fetch_token(%{"token" => token}) when is_binary(token) and byte_size(token) <= 128 do
    {:ok, token}
  end

  defp fetch_token(_params), do: {:error, :missing_token}

  # Wyciągamy wyłącznie liczby całkowite pod znanymi kluczami — nic z tego nie
  # trafia do atomów ani do nazw plików.
  defp client_versions(params) when is_map(params) do
    for key <- [:wire_version, :layout_version, :sim_version, :content_hash],
        value = params[Atom.to_string(key)],
        is_integer(value),
        do: {key, value}
  end

  defp client_versions(_params), do: []

  defp describe({:version_mismatch, list}) do
    detail =
      Enum.map_join(list, ", ", fn {field, server, client} ->
        "#{field}: serwer #{server}, klient #{client}"
      end)

    "version_mismatch (#{detail})"
  end

  defp describe(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp describe(reason), do: inspect(reason)

  # ---------------------------------------------------------------------------
  # Wejście z sieci
  # ---------------------------------------------------------------------------

  @impl true
  def handle_in(@event, {:binary, frame}, socket) do
    case take_token(socket) do
      {:ok, socket} -> route(frame, socket)
      {:throttled, socket} -> {:noreply, notice(socket)}
    end
  end

  def handle_in(@event, _payload, socket) do
    # Ramka tekstowa na kanale binarnym to błąd klienta, nie atak — logujemy raz
    # i idziemy dalej.
    Logger.debug("mecz #{socket.assigns.code}: ramka nie-binarna, porzucona")
    {:noreply, socket}
  end

  def handle_in(_event, _payload, socket), do: {:noreply, socket}

  defp route(frame, socket) when byte_size(frame) > 0 do
    if byte_size(frame) > Wire.max_frame_bytes() do
      {:noreply, socket}
    else
      dispatch(Wire.peek_type(frame), frame, socket)
    end
  end

  defp route(_frame, socket), do: {:noreply, socket}

  defp dispatch({:ok, type}, frame, socket) when type in @client_frame_types do
    handle_frame(type, frame, socket)
  end

  defp dispatch(_other, _frame, socket), do: {:noreply, socket}

  # INPUT — gorąca ścieżka. Najpierw przekazanie (bajt w bajt, bez przekodowania),
  # potem zapis do replaya, który jest `cast`-em i nikogo nie blokuje.
  defp handle_frame(:input, frame, socket) do
    %{code: code, index: index} = socket.assigns
    MatchRelay.relay(code, index, frame)
    Match.record_input(code, index, frame)
    {:noreply, socket}
  end

  # PING nie idzie do przeciwnika — RTT mierzymy do serwera. Odsyłamy PONG
  # z **niezmienionym** znacznikiem nadawcy; zegar serwera nie ma tu nic do rzeczy
  # i nie wolno mu wejść do symulacji (`docs/03-PROTOKOL.md` §3).
  defp handle_frame(:ping, frame, socket) do
    case Wire.decode(frame) do
      {:ok, :ping, %{stamp: stamp}} ->
        push(socket, @event, {:binary, Wire.encode(:pong, %{stamp: stamp})})
        {:noreply, socket}

      _other ->
        {:noreply, socket}
    end
  end

  defp handle_frame(:pong, _frame, socket), do: {:noreply, socket}

  # MATCH_END od klienta zamyka mecz po stronie serwera: zapisuje replay
  # i rozgłasza ramkę końcową obu stronom.
  defp handle_frame(:match_end, frame, socket) do
    case Wire.decode(frame) do
      {:ok, :match_end, %{wins0: wins0, wins1: wins1}} ->
        Match.finish(socket.assigns.code, :normal, wins0, wins1)
        {:noreply, socket}

      _other ->
        {:noreply, socket}
    end
  end

  # DESYNC to zrzut diagnostyczny. Przekazujemy przeciwnikowi i zostawiamy ślad
  # w logu — to jest dokładnie ta klasa błędu, której nie da się odtworzyć później.
  defp handle_frame(:desync, frame, socket) do
    %{code: code, index: index} = socket.assigns

    case Wire.decode(frame) do
      {:ok, :desync, %{frame: at_frame, seed: seed}} ->
        Logger.warning(
          "mecz #{code}: DESYNC od gracza #{index}, klatka #{at_frame}, ziarno #{seed}"
        )

      _other ->
        Logger.warning("mecz #{code}: DESYNC od gracza #{index}, ładunek nieczytelny")
    end

    MatchRelay.relay(code, index, frame)
    {:noreply, socket}
  end

  # HELLO jest obsłużone przy dołączeniu (wersje w parametrach `phx_join`).
  # Tu byłby duplikatem, więc go pochłaniamy.
  defp handle_frame(:hello, _frame, socket), do: {:noreply, socket}

  # CHECKSUM i SIGNAL — czyste przekazanie. Serwer nie porównuje sum kontrolnych:
  # to robią klienci między sobą, bo to oni mają stan symulacji.
  defp handle_frame(_type, frame, socket) do
    MatchRelay.relay(socket.assigns.code, socket.assigns.index, frame)
    {:noreply, socket}
  end

  # ---------------------------------------------------------------------------
  # Wyjście do sieci
  # ---------------------------------------------------------------------------

  @impl true
  def handle_info(:after_join, socket) do
    push(socket, @event, {:binary, Wire.encode(:welcome, socket.assigns.welcome)})
    {:noreply, socket}
  end

  # Zwykła krotka z `Phoenix.PubSub.broadcast/3`, nie `%Phoenix.Socket.Broadcast{}`.
  # Dzięki temu nie ma tu w ogóle ścieżki `handle_out/3` — patrz `Xenomachia.MatchRelay`.
  def handle_info({:relay, from, frame}, socket) when is_binary(frame) do
    if from == socket.assigns.index do
      {:noreply, socket}
    else
      push(socket, @event, {:binary, frame})
      {:noreply, socket}
    end
  end

  def handle_info(_message, socket), do: {:noreply, socket}

  @impl true
  def terminate(_reason, socket) do
    case socket.assigns do
      %{code: code, index: index, dropped: dropped} ->
        if dropped > 0 do
          Logger.info("mecz #{code}: gracz #{index} odłączony, odrzucono #{dropped} ramek")
        end

        Match.detach(code, index)

      _other ->
        :ok
    end
  end

  # ---------------------------------------------------------------------------
  # Kubełek żetonów
  # ---------------------------------------------------------------------------

  defp fresh_bucket, do: %{tokens: @bucket_capacity * 1.0, at: now_ms()}

  defp now_ms, do: System.monotonic_time(:millisecond)

  defp take_token(socket) do
    bucket = refill(socket.assigns.bucket)

    if bucket.tokens >= 1.0 do
      {:ok, assign(socket, :bucket, %{bucket | tokens: bucket.tokens - 1.0})}
    else
      socket =
        socket
        |> assign(:bucket, bucket)
        |> assign(:dropped, socket.assigns.dropped + 1)

      {:throttled, socket}
    end
  end

  defp refill(bucket) do
    now = now_ms()
    elapsed = max(now - bucket.at, 0)
    gained = elapsed * @rate_per_second / 1000
    %{tokens: min(bucket.tokens + gained, @bucket_capacity * 1.0), at: now}
  end

  defp notice(socket) do
    now = now_ms()

    if notice_due?(socket.assigns.last_notice_ms, now) do
      push(socket, "throttled", %{dropped: socket.assigns.dropped, limit: @rate_per_second})
      assign(socket, :last_notice_ms, now)
    else
      socket
    end
  end

  # Pierwsze dławienie zgłaszamy zawsze — stąd osobna klauzula na `nil` zamiast
  # arytmetyki na wartowniku. Wartownik liczbowy musiałby znać znak zegara
  # monotonicznego, a to jest dokładnie to założenie, które tu było błędne.
  defp notice_due?(nil, _now), do: true
  defp notice_due?(last, now), do: now - last >= @throttle_notice_ms
end
