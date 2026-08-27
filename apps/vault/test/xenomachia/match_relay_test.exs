defmodule Xenomachia.MatchRelayTest do
  @moduledoc """
  Przekazywanie ramek na surowych bajtach i prefiks tematu PubSub.

  Dwie rzeczy są tu pilnowane, bo obie objawiają się u klienta tak samo
  (timeout) i obie kosztowały dzień w poprzednich projektach:

  1. temat domeny **nigdy** nie jest równy nazwie kanału (`sim:` z przodu),
  2. rozgłoszenie idzie **zwykłą krotką**, nie `%Phoenix.Socket.Broadcast{}`.
  """

  use ExUnit.Case, async: false

  alias Xenomachia.MatchRelay
  alias Xenomachia.Topics
  alias Xenomachia.Wire

  @code "ABC234"

  setup do
    :ok = MatchRelay.subscribe(@code)
    on_exit(fn -> MatchRelay.unsubscribe(@code) end)
    :ok
  end

  describe "temat PubSub" do
    test "ma prefiks sim: i różni się od nazwy kanału" do
      assert Topics.match(@code) == "sim:match:" <> @code
      assert Topics.channel(@code) == "match:" <> @code

      # To jest cała pointa `Xenomachia.Topics`. Gdyby te dwa napisy były równe,
      # rozgłoszenie trafiałoby do kanału jako %Phoenix.Socket.Broadcast{},
      # a `Phoenix.Channel.Server` wołałby wtedy `handle_out/3` — bezwarunkowo,
      # niezależnie od `intercept`. Nikt jej nie definiuje, więc kanał by padł.
      refute Topics.match(@code) == Topics.channel(@code)
    end

    test "subskrypcja dotyczy tematu z prefiksem, nie nazwy kanału" do
      # Rozgłoszenie na „gołym" temacie kanału nie ma prawa do nas dotrzeć —
      # dowód, że `subscribe/1` nie zapisało nas pod nazwą kanału.
      Phoenix.PubSub.broadcast(Xenomachia.PubSub, Topics.channel(@code), {:relay, 0, <<1>>})
      refute_receive {:relay, _, _}, 100

      MatchRelay.broadcast(@code, <<2>>)
      assert_receive {:relay, :server, <<2>>}, 500
    end
  end

  describe "relay/3 — bajt w bajt" do
    test "ramka dociera niezmieniona" do
      frame = Wire.encode(:input, %{start_frame: 100, inputs: [1, 2, 3, 4, 5, 6, 7, 8]})

      # Nadawcą musi być inny proces niż test, bo `broadcast_from/4` pomija
      # nadawcę — tu chodzi o to, żeby ramka do nas doszła.
      spawn_relay(fn -> MatchRelay.relay(@code, 0, frame) end)

      assert_receive {:relay, 0, received}, 500
      assert received == frame
      assert byte_size(received) == 22
    end

    test "przekazuje binarkę, której serwer nie umie zdekodować" do
      # Granica z `docs/01-ARCHITEKTURA.md` §7: relay nie dekoduje ładunku.
      # Śmieci muszą przejść w całości — inaczej serwer byłby cichym filtrem
      # i pierwsza nowa ramka w protokole ginęłaby bez śladu.
      garbage = <<0x03, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, "cokolwiek">>
      assert {:error, _} = Wire.decode(garbage)

      spawn_relay(fn -> MatchRelay.relay(@code, 1, garbage) end)
      assert_receive {:relay, 1, ^garbage}, 500
    end

    test "nadawca nie dostaje echa własnej ramki" do
      frame = Wire.encode(:checksum, %{frame: 7, fnv1a: 0xDEADBEEF})

      # Tym razem nadajemy z procesu testu, który jest zapisany na temat.
      MatchRelay.relay(@code, 0, frame)

      refute_receive {:relay, 0, ^frame}, 200
    end
  end

  describe "broadcast/2 — ramki serwera" do
    test "trafia też do procesu wołającego" do
      # `MATCH_END` nie ma „nadawcy do pominięcia": obie strony mają go dostać,
      # łącznie z tą, której kanał go wywołał.
      frame = Wire.encode(:match_end, %{reason: 1, wins0: 2, wins1: 1, frames: 3600})

      MatchRelay.broadcast(@code, frame)

      assert_receive {:relay, :server, ^frame}, 500
      assert {:ok, :match_end, %{reason: 1, frames: 3600}} = Wire.decode(frame)
    end
  end

  describe "kształt wiadomości" do
    test "to zwykła krotka, nie %Phoenix.Socket.Broadcast{}" do
      MatchRelay.broadcast(@code, <<9>>)

      assert_receive message, 500
      assert is_tuple(message)
      assert tuple_size(message) == 3
      assert elem(message, 0) == :relay
      refute match?(%Phoenix.Socket.Broadcast{}, message)
    end
  end

  describe "izolacja meczów" do
    test "ramka jednego meczu nie wycieka do drugiego" do
      other = "ZZZ999"
      spawn_relay(fn -> MatchRelay.relay(other, 0, <<0x04, 1, 2, 3, 4, 5, 6, 7, 8>>) end)

      refute_receive {:relay, _, _}, 200
    end
  end

  # Nadaje z osobnego procesu i czeka, aż ten skończy — inaczej test mógłby
  # sprawdzać skrzynkę, zanim rozgłoszenie w ogóle poszło.
  defp spawn_relay(fun) do
    task = Task.async(fun)
    Task.await(task, 1_000)
  end
end
