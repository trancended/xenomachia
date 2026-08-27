defmodule XenomachiaWeb.UserSocket do
  @moduledoc """
  Gniazdo transportowe. Uwierzytelnienie **nie** dzieje się tutaj — dzieje się
  na kanale, tokenem wydanym przez `POST /api/match`
  (`aa/docs/02-ELIXIR-SERWER.md` §4: „rola z tokenu, nie z parametrów tematu").

  Gniazdo bez tokenu jest bezużyteczne: jedyny kanał, jaki da się z niego
  zająć, wymaga tokenu na konkretny slot konkretnego meczu.
  """

  use Phoenix.Socket

  channel "match:*", XenomachiaWeb.MatchChannel

  @impl true
  def connect(_params, socket, _connect_info), do: {:ok, socket}

  # Gniazdo nie ma tożsamości — nie ma kont użytkowników, a token jest
  # jednorazowym prawem do slotu. `nil` znaczy „nie da się rozłączyć zbiorczo",
  # co jest tu poprawne.
  @impl true
  def id(_socket), do: nil
end
