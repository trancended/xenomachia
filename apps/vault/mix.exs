defmodule Xenomachia.MixProject do
  use Mix.Project

  def project do
    [
      app: :xenomachia,
      version: "0.1.0",
      elixir: "~> 1.17",
      elixirc_paths: elixirc_paths(Mix.env()),
      start_permanent: Mix.env() == :prod,
      aliases: aliases(),
      deps: deps(),
      listeners: [Phoenix.CodeReloader]
    ]
  end

  # Konfiguracja aplikacji OTP.
  def application do
    [
      mod: {Xenomachia.Application, []},
      extra_applications: [:logger, :runtime_tools]
    ]
  end

  # Bez tego `mix precommit` odpalałby testy w środowisku :dev — a wtedy próbują
  # zająć port produkcyjny i przerywają pracę (lekcja z ELIKSIRA/HUNTRIX).
  def cli do
    [
      preferred_envs: [precommit: :test]
    ]
  end

  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(_), do: ["lib"]

  defp deps do
    [
      {:phoenix, "~> 1.8.9"},
      {:telemetry_metrics, "~> 1.0"},
      {:telemetry_poller, "~> 1.0"},
      {:jason, "~> 1.2"},
      {:dns_cluster, "~> 0.2.0"},
      {:bandit, "~> 1.5"},
      {:credo, "~> 1.7", only: [:dev, :test], runtime: false}
    ]
  end

  defp aliases do
    [
      setup: ["deps.get"],
      precommit: [
        "compile --warnings-as-errors",
        "format --check-formatted",
        "credo --strict",
        "test"
      ]
    ]
  end
end
