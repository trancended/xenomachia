defmodule Xenomachia.Topics do
  @moduledoc """
  Nazwy tematów PubSub domeny. Jedno miejsce, w którym powstają — żeby nie dało
  się przypadkiem rozgłosić na temacie równym nazwie kanału.

  ## Dlaczego to jest osobny moduł

  Kanał Phoenixa jest **już** zapisany na temat równy własnej nazwie (`match:<kod>`).
  Jeśli domena rozgłosi na ten sam temat, rozgłoszenie trafia do skrzynki procesu
  kanału jako `%Phoenix.Socket.Broadcast{}`, a `Phoenix.Channel.Server.handle_info/2`
  woła wtedy `handle_out/3` — **bezwarunkowo, niezależnie od `intercept`**. Nikt tej
  funkcji nie definiuje, więc proces kanału pada, a u klienta objawia się to
  timeoutem pierwszego `push`. Kosztowało dzień w HUNTRIX
  (`aa/docs/12-PHOENIX-KANALY-I-CZAS.md` §1) i powtórzyło się w HOMELAND
  i EVOLUTIONS.

  Stąd prefiks `sim:`: temat domeny **nigdy** nie jest równy nazwie kanału.
  Kanałowy `match:<kod>` zostaje wyłącznie dla Phoenixa.
  """

  @doc """
  Temat domeny dla meczu. Zawsze z prefiksem `sim:`.

      iex> Xenomachia.Topics.match("ABC123")
      "sim:match:ABC123"
  """
  @spec match(String.t()) :: String.t()
  def match(code) when is_binary(code), do: "sim:match:" <> code

  @doc """
  Nazwa kanału Phoenixa dla meczu. Podana tu wyłącznie po to, żeby test mógł
  sprawdzić, że różni się od `match/1`.

      iex> Xenomachia.Topics.channel("ABC123")
      "match:ABC123"
  """
  @spec channel(String.t()) :: String.t()
  def channel(code) when is_binary(code), do: "match:" <> code
end
