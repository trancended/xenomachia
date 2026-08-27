defmodule Xenomachia.Application do
  @moduledoc """
  Drzewo nadzoru. Kolejność dzieci jest znacząca.

  `MatchRegistry` i `MatchSupervisor` muszą stać **przed** `Endpoint`em: kanał
  meczu woła `Xenomachia.Match.attach/3` już w `join/3`, więc gdyby gniazdo
  przyjmowało połączenia wcześniej niż rejestr, pierwszy gracz po starcie
  dostałby `:not_found` na poprawny token.

  `Xenomachia.Telemetry` zakłada tabele ETS w `init/1`, a `GET /api/stats`
  czyta je bez pośrednictwa procesu — też musi być gotowe przed `Endpoint`em.

  Cała ta trójka jest `:one_for_one` obok siebie, a nie pod wspólnym nadzorcą:
  padnięcie agregatora telemetrii nie ma prawa zabić trwających meczów, i odwrotnie.
  """

  use Application

  @impl true
  def start(_type, _args) do
    children = [
      XenomachiaWeb.Telemetry,
      {DNSCluster, query: Application.get_env(:xenomachia, :dns_cluster_query) || :ignore},
      {Phoenix.PubSub, name: Xenomachia.PubSub},
      # Rejestr meczów: klucz to kod pokoju, wartość to pid GenServera meczu.
      # `:unique` — dwa mecze o tym samym kodzie to błąd, nie sytuacja do obsłużenia.
      {Registry, keys: :unique, name: Xenomachia.MatchRegistry},
      # Mecze startują dynamicznie (`POST /api/match`) i giną po zakończeniu,
      # dlatego `restart: :temporary` w samym `Xenomachia.Match`: wskrzeszony mecz
      # miałby pusty stan i puste sloty, czyli byłby gorszy od nieistniejącego.
      {DynamicSupervisor, strategy: :one_for_one, name: Xenomachia.MatchSupervisor},
      Xenomachia.Telemetry,
      XenomachiaWeb.Endpoint
    ]

    opts = [strategy: :one_for_one, name: Xenomachia.Supervisor]
    Supervisor.start_link(children, opts)
  end

  @impl true
  def config_change(changed, _new, removed) do
    XenomachiaWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
