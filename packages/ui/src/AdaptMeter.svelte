<script lang="ts">
  // Wskaźnik A z rozbiciem na osie — GDD §13, ryzyko 5.
  //
  // „Gracz musi rozumieć, dlaczego jest słabszy". Sama liczba 0.87 tego nie
  // mówi; mówi to wiersz „G 2.1σ poza tolerancją, 68% kary". Dlatego rozbicie
  // per oś jest częścią HUD-u, a nie ciekawostką z trybu treningowego.
  import type { AdaptView } from './view-model.ts';

  let { adapt }: { adapt: AdaptView } = $props();

  const SYMBOL: Record<string, string> = { G: 'G', rho: 'ρ', lambda: 'Λ', T: 'T' };

  /** A < 1 to kara, A > 1 to premia. Neutralne 1.00 nie dostaje koloru. */
  const tone = $derived(adapt.a < 0.995 ? 'penalty' : adapt.a > 1.005 ? 'bonus' : 'flat');
</script>

<div class="adapt">
  <div class="head">
    <span class="tag">A</span>
    <span class="value {tone}">{adapt.a.toFixed(2)}</span>
    {#if adapt.forced}
      <span class="forced">NULL · A = 1.00 z definicji</span>
    {:else}
      <span class="delta">Δ {adapt.delta.toFixed(2)}</span>
    {/if}
  </div>

  <div class="charge" title="ADAPT: ładuje się tylko na wrogim środowisku">
    <div class="fill" style="width: {(adapt.chargePct * 100).toFixed(1)}%"></div>
    <span>ADAPT {adapt.charge}{adapt.acclimated ? ' · AKLIMATYZACJA' : ''}</span>
  </div>

  {#if !adapt.forced}
    <div class="axes">
      {#each adapt.axes as ax (ax.axis)}
        <div class="axis" class:hot={ax.z >= 1}>
          <span class="sym">{SYMBOL[ax.axis] ?? ax.axis}</span>
          <span class="z">{ax.z.toFixed(1)}σ</span>
          <div class="share">
            <div class="fill" style="width: {(ax.share * 100).toFixed(1)}%"></div>
          </div>
          <span class="only">{ax.aIfOnly.toFixed(2)}</span>
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .adapt {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-top: 2px;
  }
  .head {
    display: flex;
    gap: 8px;
    align-items: baseline;
    font-size: 11px;
  }
  :global(.side.right) .head {
    flex-direction: row-reverse;
  }
  .tag {
    color: #6b7482;
    letter-spacing: 0.2em;
  }
  .value {
    font-size: 15px;
    font-variant-numeric: tabular-nums;
  }
  .value.flat {
    color: #cfd8e4;
  }
  .value.penalty {
    color: #e05fd6;
  }
  .value.bonus {
    color: #4fd6e0;
  }
  .delta,
  .forced {
    color: #6b7482;
    font-size: 10px;
  }

  .charge {
    position: relative;
    height: 10px;
    background: #12161c;
    border: 1px solid #262d38;
  }
  .charge .fill {
    height: 100%;
    background: #2f5f66;
  }
  .charge span {
    position: absolute;
    inset: 0;
    padding: 0 3px;
    font-size: 8px;
    letter-spacing: 0.1em;
    color: #8b96a4;
    white-space: nowrap;
  }

  .axes {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .axis {
    display: grid;
    grid-template-columns: 14px 34px 1fr 32px;
    gap: 5px;
    align-items: center;
    font-size: 9px;
    color: #7a8492;
  }
  :global(.side.right) .axis {
    direction: rtl;
  }
  .axis.hot {
    color: #e05fd6;
  }
  .axis .sym {
    color: #9aa4b2;
  }
  .axis .share {
    height: 4px;
    background: #12161c;
  }
  .axis .share .fill {
    height: 100%;
    background: currentColor;
    opacity: 0.75;
  }
  .axis .only {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
</style>
