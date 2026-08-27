# Konfiguracja Credo dla apps/vault.
#
# Poluzowane świadomie, z uzasadnieniem — reszta zostaje na domyślnych progach:
#
# * `CyclomaticComplexity` (domyślnie 9) → 16. Dekoder ramek sieciowych i
#   walidator ładunku telemetrii są z natury tabelami decyzyjnymi: każda gałąź
#   to jedno pole protokołu. Rozbijanie ich na funkcje po dwie linie zaciemnia
#   kolejność pól, a kolejność pól jest tu kontraktem (docs/03-PROTOKOL.md §1).
# * `Nesting` (domyślnie 2) → 3. `Xenomachia.Match` ma `case` w `case` przy
#   obsłudze dołączenia gracza (weryfikacja tokenu × zajętość slotu); wypłaszczenie
#   tego przez `with` gubi rozróżnienie powodów odmowy, które trafiają do klienta.
# * `AliasUsage` wyłączone — pełne nazwy modułów w krótkich funkcjach kanału są
#   czytelniejsze niż nagłówek z ośmioma aliasami.
#
# Wszystko, co dotyczy poprawności (nieużywane zmienne, martwy kod, TODO
# w kodzie produkcyjnym, `String.to_atom/1`), zostaje włączone.
%{
  configs: [
    %{
      name: "default",
      files: %{
        included: ["lib/", "test/"],
        excluded: [~r"/_build/", ~r"/deps/", ~r"/node_modules/"]
      },
      strict: true,
      checks: %{
        extra: [
          {Credo.Check.Refactor.CyclomaticComplexity, [max_complexity: 16]},
          {Credo.Check.Refactor.Nesting, [max_nesting: 3]},
          {Credo.Check.Refactor.FunctionArity, [max_arity: 6]}
        ],
        disabled: [
          {Credo.Check.Design.AliasUsage, []}
        ]
      }
    }
  ]
}
