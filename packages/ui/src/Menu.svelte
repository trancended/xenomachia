<script lang="ts">
  // Menu główne + przypisania klawiszy.
  //
  // Menu NIE trzyma stanu: wszystko, co widać, przychodzi w `UiState`, a każde
  // kliknięcie idzie do `events`. Powód jest ten sam co przy HUD-zie —
  // przypisania klawiszy żyją w `apps/client/src/input.ts` (razem z edge
  // bufferem), a UI, które trzymałoby swoją kopię, prędzej czy później
  // pokazałoby inny klawisz, niż naprawdę działa.
  import type { UiEvents, UiState } from './types.ts';

  let { state, events }: { state: UiState; events: UiEvents } = $props();

  const awaiting = $derived(state.awaitingBind);

  function isAwaiting(player: number, action: string): boolean {
    return awaiting !== null && awaiting.player === player && awaiting.action === action;
  }
</script>

<div class="menu">
  <header>
    <h1>XENOMACHIA</h1>
    <p class="sub">grey-box · dwóch graczy na jednej klawiaturze</p>
  </header>

  <div class="actions">
    <button class="primary" onclick={() => events.onScreen('select')}>WYBÓR POSTACI</button>
    <button onclick={() => events.onStart()}>SZYBKI MECZ</button>
    <button class:on={state.training} onclick={() => events.onToggleTraining()}>
      TRENING: {state.training ? 'WŁ' : 'WYŁ'}
    </button>
  </div>

  <section class="keys">
    <div class="khead">
      <span>AKCJA</span><span>GRACZ 1</span><span>GRACZ 2</span>
    </div>
    {#each state.keymap as row (row.action)}
      <div class="krow">
        <span class="label">{row.label}</span>
        <button
          class="bind"
          class:awaiting={isAwaiting(0, row.action)}
          onclick={() => events.onBind(0, row.action)}
        >
          {isAwaiting(0, row.action) ? 'wciśnij…' : row.p0}
        </button>
        <button
          class="bind"
          class:awaiting={isAwaiting(1, row.action)}
          onclick={() => events.onBind(1, row.action)}
        >
          {isAwaiting(1, row.action) ? 'wciśnij…' : row.p1}
        </button>
      </div>
    {/each}
    <div class="krow foot">
      <span class="label"></span>
      <button class="bind reset" onclick={() => events.onResetBindings()}>przywróć domyślne</button>
      <span></span>
    </div>
  </section>

  <footer>
    <span>ESC — powrót do menu w trakcie meczu</span>
    <span>F1 — overlay treningowy (pudełka Z SYMULACJI)</span>
    <span>F2 — restart meczu</span>
  </footer>
</div>

<style>
  .menu {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-rows: auto auto 1fr auto;
    gap: 14px;
    padding: 26px 32px;
    background: rgba(6, 7, 10, 0.86);
    overflow: auto;
  }
  h1 {
    margin: 0;
    font-size: 30px;
    letter-spacing: 0.34em;
    color: #e6ecf5;
    font-weight: 500;
  }
  .sub {
    margin: 4px 0 0;
    color: #59626f;
    font-size: 11px;
    letter-spacing: 0.14em;
  }
  .actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  button {
    font: inherit;
    font-size: 11px;
    letter-spacing: 0.14em;
    padding: 7px 14px;
    color: #cfd6e2;
    background: #12161c;
    border: 1px solid #2b323d;
    cursor: pointer;
  }
  button:hover {
    border-color: #4b5666;
    color: #e6ecf5;
  }
  button.primary {
    border-color: #4fd6e0;
    color: #4fd6e0;
  }
  button.on {
    border-color: #4fd6e0;
    color: #4fd6e0;
  }

  .keys {
    align-self: start;
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-width: 460px;
  }
  .khead,
  .krow {
    display: grid;
    grid-template-columns: 120px 1fr 1fr;
    gap: 6px;
    align-items: center;
  }
  .khead {
    font-size: 9px;
    letter-spacing: 0.2em;
    color: #4d5663;
    padding-bottom: 4px;
  }
  .label {
    font-size: 11px;
    color: #8b96a4;
  }
  .bind {
    padding: 3px 8px;
    font-size: 10px;
    letter-spacing: 0.06em;
    text-align: left;
  }
  .bind.awaiting {
    border-color: #d8c46a;
    color: #d8c46a;
  }
  .bind.reset {
    color: #6b7482;
  }
  .krow.foot {
    margin-top: 8px;
  }

  footer {
    display: flex;
    gap: 18px;
    flex-wrap: wrap;
    font-size: 10px;
    color: #4d5663;
    letter-spacing: 0.08em;
  }
</style>
