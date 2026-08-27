defmodule Xenomachia.MatchRelay do
  @moduledoc """
  Przekazywanie ramek między dwoma graczami meczu. **Na surowych bajtach.**

  ## Granica

  Ten moduł nie dekoduje ładunku i nie ma prawa go dekodować. Bierze binarkę,
  która przyszła z gniazda, i oddaje **dokładnie tę samą binarkę** drugiej
  stronie. Nie ma tu ani jednej linii, która wiedziałaby, co znaczy bit wejścia
  — bo `docs/01-ARCHITEKTURA.md` §7 mówi, że serwer nie zna zasad gry, a każde
  przekodowanie po drodze jest okazją do rozjazdu z klientem.

  Konsekwencja praktyczna: ramka `INPUT` nie jest tu nigdy składana od nowa.
  Gdyby serwer ją przepisywał, musiałby mieć własny koder w gorącej ścieżce —
  i pierwszy błąd w tym koderze objawiłby się jako desync, czyli w miejscu
  najdroższym do zdiagnozowania.

  ## Dlaczego zwykły termin, a nie `Endpoint.broadcast/3`

  Rozgłaszamy `Phoenix.PubSub.broadcast_from/4` ze **zwykłą krotką**
  `{:relay, index, bajty}`, którą kanał odbiera w `handle_info/2`.

  `Endpoint.broadcast/3` opakowałby to w `%Phoenix.Socket.Broadcast{}`, a wtedy
  `Phoenix.Channel.Server.handle_info/2` woła `handle_out/3` **bezwarunkowo,
  niezależnie od `intercept`** — i proces kanału pada na nieistniejącej funkcji.
  To razem z prefiksem `sim:` (patrz `Xenomachia.Topics`) są dwa niezależne
  zamki na tę samą pułapkę; objawia się ona timeoutem u klienta, więc warto
  mieć oba.
  """

  alias Phoenix.PubSub
  alias Xenomachia.Topics

  @pubsub Xenomachia.PubSub

  @typedoc "Indeks gracza w meczu: 0 albo 1."
  @type player_index :: 0 | 1

  @doc """
  Zapisuje proces wołający na temat domeny meczu.

  Wołane z `join/3` kanału. Temat ma prefiks `sim:` i **nie jest** równy nazwie
  kanału — to jest warunek konieczny, nie kosmetyka.
  """
  @spec subscribe(String.t()) :: :ok | {:error, term()}
  def subscribe(code) when is_binary(code) do
    PubSub.subscribe(@pubsub, Topics.match(code))
  end

  @doc "Wypisuje proces wołający z tematu domeny meczu."
  @spec unsubscribe(String.t()) :: :ok
  def unsubscribe(code) when is_binary(code) do
    PubSub.unsubscribe(@pubsub, Topics.match(code))
  end

  @doc """
  Przekazuje surową ramkę od gracza `from` do **pozostałych** subskrybentów.

  `broadcast_from/4` pomija proces wołający, więc nadawca nie dostaje echa
  własnej ramki — w bijatyce z rollbackiem echo własnego wejścia byłoby
  co najmniej marnowanym pasmem, a w najgorszym razie podwójnym wpisem
  w buforze predykcji.
  """
  @spec relay(String.t(), player_index(), binary()) :: :ok | {:error, term()}
  def relay(code, from, frame) when is_binary(code) and is_binary(frame) do
    PubSub.broadcast_from(@pubsub, self(), Topics.match(code), {:relay, from, frame})
  end

  @doc """
  Rozgłasza ramkę do **wszystkich** kanałów meczu, łącznie z procesem wołającym.

  Używane przez `Xenomachia.Match` dla ramek generowanych przez serwer
  (`MATCH_END`), gdzie nie ma „nadawcy" do pominięcia. `from` = `:server`.
  """
  @spec broadcast(String.t(), binary()) :: :ok | {:error, term()}
  def broadcast(code, frame) when is_binary(code) and is_binary(frame) do
    PubSub.broadcast(@pubsub, Topics.match(code), {:relay, :server, frame})
  end
end
