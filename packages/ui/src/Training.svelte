<script lang="ts">
  // Overlay treningowy — docs/05-RENDER.md §8.
  //
  // Liczby idą z bufora contentu i z bufora stanu (przez model widoku), nigdy
  // z dokumentacji. „advantage" jest MIERZONA per tick (`FrameMeter`), a nie
  // przepisana z `onBlock` — kolumna `data` obok pokazuje wartość z contentu,
  // żeby rozjazd między danymi a symulacją był widoczny od razu.
  import type { UiState } from './types.ts';

  let { state }: { state: UiState } = $props();

  const meter = $derived(state.meter);
  const players = $derived(state.match?.players ?? []);

  function total(p: { startup: number; active: number; recovery: number }): number {
    return p.startup + p.active + p.recovery;
  }

  function sign(v: number): string {
    return v > 0 ? `+${v}` : `${v}`;
  }
</script>

{#if meter}
  <div class="training">
    {#each meter.players as mp (mp.index)}
      <div class="col" class:right={mp.index === 1}>
        <div class="row head">
          <span class="who">P{mp.index + 1}</span>
          <span class="move">{mp.move}</span>
          {#if mp.phase !== 'none'}
            <span class="frame">f {mp.frame} / {total(mp)}</span>
          {/if}
        </div>

        <div class="row phases">
          <span class="ph startup" class:on={mp.phase === 'startup'}>startup {mp.startup}</span>
          <span class="ph active" class:on={mp.phase === 'active'}>active {mp.active}</span>
          <span class="ph recovery" class:on={mp.phase === 'recovery'}>recovery {mp.recovery}</span>
        </div>

        <div class="row nums">
          <span
            >advantage
            <b class:plus={(mp.advantage ?? 0) > 0} class:minus={(mp.advantage ?? 0) < 0}>
              {mp.advantage === null ? '—' : sign(mp.advantage)}
            </b></span
          >
          <span class="data">data: onHit {sign(mp.onHit)} · onBlock {sign(mp.onBlock)}</span>
          {#if players[mp.index]}
            <span class="data">
              stun {players[mp.index].stun} · hitstop {players[mp.index].hitstop}
              {players[mp.index].airborne ? ' · air' : ''}
            </span>
          {/if}
        </div>

        <div class="row history">
          {#each mp.history as h (h.frame)}
            <span class="in"><b>{h.text}</b><i>{h.hold}</i></span>
          {/each}
        </div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .training {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
    padding: 8px 14px 18px;
    background: linear-gradient(180deg, rgba(6, 8, 12, 0), rgba(6, 8, 12, 0.88) 34%);
    font-size: 10px;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .col.right {
    text-align: right;
  }
  .row {
    display: flex;
    gap: 8px;
    align-items: baseline;
    flex-wrap: wrap;
  }
  .col.right .row {
    flex-direction: row-reverse;
  }
  .head .who {
    color: #6b7482;
    letter-spacing: 0.16em;
  }
  .head .move {
    color: #e6ecf5;
    font-size: 12px;
  }
  .head .frame {
    color: #8b96a4;
    font-variant-numeric: tabular-nums;
  }

  .ph {
    color: #4d5663;
    border-bottom: 1px solid transparent;
  }
  .ph.on.startup {
    color: #d8c46a;
    border-color: #d8c46a;
  }
  .ph.on.active {
    color: #ff5a5a;
    border-color: #ff5a5a;
  }
  .ph.on.recovery {
    color: #5f8fe0;
    border-color: #5f8fe0;
  }

  .nums {
    color: #8b96a4;
  }
  .nums b {
    font-variant-numeric: tabular-nums;
    color: #cfd8e4;
  }
  .nums b.plus {
    color: #4fd6e0;
  }
  .nums b.minus {
    color: #e05fd6;
  }
  .nums .data {
    color: #59626f;
  }

  .history {
    gap: 4px;
    margin-top: 2px;
  }
  .history .in {
    display: inline-flex;
    gap: 3px;
    align-items: baseline;
    padding: 1px 4px;
    background: #10141a;
    border: 1px solid #222932;
  }
  .history .in b {
    color: #cfd8e4;
  }
  .history .in i {
    color: #59626f;
    font-style: normal;
    font-size: 9px;
  }
</style>
