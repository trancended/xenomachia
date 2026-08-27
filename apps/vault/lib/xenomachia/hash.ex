defmodule Xenomachia.Hash do
  @moduledoc """
  FNV-1a 32-bit — parytet bit-w-bit z `fnv1a` z `packages/proto/src/wire.ts`.

  Ta sama funkcja liczy checksum stanu symulacji i hash contentu po obu stronach
  drutu. Rozjazd oznaczałby, że serwer odrzuca poprawnego klienta (albo, gorzej,
  przepuszcza niepoprawnego). Parytetu pilnuje `test/xenomachia/wire_parity_test.exs`.

  Uwaga na arytmetykę: TS liczy `Math.imul(h, 0x01000193)`, czyli mnożenie
  32-bitowe ze znakiem, a potem `>>> 0`. Młodsze 32 bity są identyczne jak przy
  mnożeniu bez znaku z maską — dlatego `&&& 0xFFFFFFFF` wystarczy.
  """

  import Bitwise

  @offset_basis 0x811C9DC5
  @prime 0x01000193
  @mask 0xFFFFFFFF

  @doc """
  Liczy FNV-1a 32-bit z binarki. Zwraca liczbę bez znaku w zakresie 0..0xFFFFFFFF.

      iex> Xenomachia.Hash.fnv1a("")
      0x811C9DC5

      iex> Xenomachia.Hash.fnv1a("foobar")
      0xBF9CF968
  """
  @spec fnv1a(binary()) :: non_neg_integer()
  def fnv1a(data) when is_binary(data), do: fnv1a(data, @offset_basis)

  @doc """
  Wariant z zadanym stanem początkowym — pozwala liczyć hash strumieniowo,
  bez sklejania całego bufora w pamięci (przydaje się przy replayach).
  """
  @spec fnv1a(binary(), non_neg_integer()) :: non_neg_integer()
  def fnv1a(<<>>, acc), do: acc &&& @mask

  def fnv1a(<<byte, rest::binary>>, acc) do
    fnv1a(rest, bxor(acc, byte) * @prime &&& @mask)
  end

  @doc "Stan początkowy FNV-1a — eksponowany, żeby test parytetu mógł go porównać z TS."
  @spec offset_basis() :: non_neg_integer()
  def offset_basis, do: @offset_basis

  @doc "Mnożnik FNV-1a."
  @spec prime() :: non_neg_integer()
  def prime, do: @prime
end
