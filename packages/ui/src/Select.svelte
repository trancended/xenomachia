<script lang="ts">
  // Ekran wyboru postaci i areny.
  //
  // Pokazuje PRZEWIDYWANE A (`predictAdapt`) dla każdej pary postać+arena.
  // Przewidywanie jest liczone we floatach i wyłącznie do pokazania — w meczu
  // HUD czyta A z bufora (`P_ADAPT_A`), bo autorytatywna jest symulacja.
  // GDD §13 ryzyko 5: gracz ma widzieć, że wybór areny to wybór kary.
  import type { UiEvents, UiState } from './types.ts';
  import { predictAdapt, type ArenaInfo, type CharacterInfo } from './view-model.ts';

  let { state, events }: { state: UiState; events: UiEvents } = $props();

  const arena = $derived(state.arenas.find((a) => a.id === state.selection.arenaId) ?? null);

  function charOf(slot: number): CharacterInfo | null {
    return state.characters.find((c) => c.id === state.selection.chars[slot === 0 ? 0 : 1]) ?? null;
  }

  function pick(slot: number, id: number): void {
    const chars: [number, number] = [state.selection.chars[0], state.selection.chars[1]];
    chars[slot === 0 ? 0 : 1] = id;
    events.onSelection({ chars, arenaId: state.selection.arenaId });
  }

  function pickArena(a: ArenaInfo): void {
    events.onSelection({ chars: state.selection.chars, arenaId: a.id });
  }

  function aOf(c: CharacterInfo | null): string {
    if (c === null) return '—';
    return predictAdapt(c, arena).a.toFixed(2);
  }

  const SYMBOL: Record<string, string> = { G: 'G', rho: 'ρ', lambda: 'Λ', T: 'T' };
</script>

<div class="select">
  <header>
    <button class="back" onclick={() => events.onScreen('menu')}>← MENU</button>
    <h2>WYBÓR</h2>
  </header>

  <div class="slots">
    {#each [0, 1] as slot (slot)}
      <div class="slot">
        <div class="who">GRACZ {slot + 1}</div>
        <div class="list">
          {#each state.characters as c (c.id)}
            <button
              class="card"
              class:on={state.selection.chars[slot === 0 ? 0 : 1] === c.id}
              onclick={() => pick(slot, c.id)}
            >
              <b>{c.name}</b>
              <span class="planet">{c.planet}</span>
              <span class="a">A {predictAdapt(c, arena).a.toFixed(2)}</span>
            </button>
          {/each}
        </div>
        {#if charOf(slot)}
          {@const c = charOf(slot)}
          {#if c}
            <div class="axes">
              {#each predictAdapt(c, arena).axes as ax (ax.axis)}
                <div class="axis" class:hot={ax.z >= 1}>
                  <span class="sym">{SYMBOL[ax.axis] ?? ax.axis}</span>
                  <span>dom {ax.native.toFixed(2)} ±{ax.tolerance.toFixed(2)}</span>
                  <span>arena {ax.env.toFixed(2)}</span>
                  <span class="z">{ax.z.toFixed(1)}σ</span>
                </div>
              {/each}
            </div>
            <div class="segs">{c.segments.join(' · ')}</div>
          {/if}
        {/if}
      </div>
    {/each}
  </div>

  <div class="arenas">
    <div class="who">ARENA</div>
    <div class="list row">
      {#each state.arenas as a (a.id)}
        <button class="card" class:on={a.id === state.selection.arenaId} onclick={() => pickArena(a)}>
          <b>{a.name}</b>
          <span class="planet">{a.planet}</span>
          {#if a.forceAdaptOne}<span class="null">A = 1.00</span>{/if}
        </button>
      {/each}
    </div>
  </div>

  <div class="go">
    <button class="primary" onclick={() => events.onStart()}>WALKA</button>
    <span class="hint">
      A na tej arenie: P1 {aOf(charOf(0))} · P2 {aOf(charOf(1))}
    </span>
  </div>
</div>

<style>
  .select {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-rows: auto 1fr auto auto;
    gap: 12px;
    padding: 20px 28px;
    background: rgba(6, 7, 10, 0.9);
    overflow: auto;
  }
  header {
    display: flex;
    gap: 14px;
    align-items: baseline;
  }
  h2 {
    margin: 0;
    font-size: 16px;
    letter-spacing: 0.3em;
    color: #e6ecf5;
    font-weight: 500;
  }
  button {
    font: inherit;
    font-size: 11px;
    color: #cfd6e2;
    background: #12161c;
    border: 1px solid #2b323d;
    cursor: pointer;
    padding: 6px 12px;
    letter-spacing: 0.12em;
  }
  button:hover {
    border-color: #4b5666;
  }
  .back {
    font-size: 10px;
    padding: 3px 9px;
  }

  .slots {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 22px;
    align-content: start;
  }
  .who {
    font-size: 9px;
    letter-spacing: 0.24em;
    color: #4d5663;
    margin-bottom: 5px;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .list.row {
    flex-direction: row;
    flex-wrap: wrap;
  }
  .card {
    display: flex;
    gap: 10px;
    align-items: baseline;
    text-align: left;
  }
  .card b {
    font-size: 13px;
    letter-spacing: 0.1em;
    color: #e6ecf5;
  }
  .card .planet {
    color: #6b7482;
    font-size: 10px;
  }
  .card .a {
    margin-left: auto;
    color: #8b96a4;
    font-variant-numeric: tabular-nums;
  }
  .card .null {
    color: #4fd6e0;
    font-size: 10px;
  }
  .card.on {
    border-color: #4fd6e0;
  }

  .axes {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .axis {
    display: grid;
    grid-template-columns: 16px 1fr 1fr 42px;
    gap: 6px;
    font-size: 9px;
    color: #7a8492;
  }
  .axis.hot {
    color: #e05fd6;
  }
  .axis .sym {
    color: #9aa4b2;
  }
  .axis .z {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .segs {
    margin-top: 6px;
    font-size: 9px;
    color: #4d5663;
    letter-spacing: 0.06em;
  }

  .go {
    display: flex;
    gap: 14px;
    align-items: center;
  }
  .primary {
    border-color: #4fd6e0;
    color: #4fd6e0;
    padding: 8px 22px;
  }
  .hint {
    font-size: 10px;
    color: #6b7482;
    letter-spacing: 0.1em;
  }
</style>
