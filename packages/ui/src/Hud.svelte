<script lang="ts">
  // HUD meczu. Rysuje WYŁĄCZNIE to, co przyszło w modelu widoku.
  //
  // docs/05-RENDER.md §2 punkt [8]: HUD jest osobną warstwą DOM nad canvasem
  // i nigdy nie przechodzi przez post-processing — pasek VIT przepuszczony
  // przez bloom przestaje być informacją, a zaczyna być dekoracją.
  //
  // Kolor niosący znaczenie (cyjan = mechanika korzystna, magenta = fraktura
  // i kara) nie pojawia się nigdzie jako ozdoba (§1 tego samego dokumentu).
  import { ROUNDS_TO_WIN } from '@xeno/proto';
  import AdaptMeter from './AdaptMeter.svelte';
  import type { UiState } from './types.ts';

  let { state }: { state: UiState } = $props();

  const match = $derived(state.match);
  const p0 = $derived(match?.players[0] ?? null);
  const p1 = $derived(match?.players[1] ?? null);

  // ROUNDS_TO_WIN idzie z kontraktu, nie ze stałej w komponencie: FT2 vs FT3
  // to jest zmiana zasad meczu, a HUD, który liczy pipsy po swojemu, pokazałby
  // po takiej zmianie inną liczbę rund niż ta, którą naprawdę rozgrywa symulacja.
  function pips(wins: number): boolean[] {
    return Array.from({ length: ROUNDS_TO_WIN }, (_, i) => i < wins);
  }

  /** Ostatnia runda meczu z punktu widzenia gracza — „jeszcze jedna i koniec". */
  const matchPoint = $derived(
    match !== null && (match.wins[0] === ROUNDS_TO_WIN - 1 || match.wins[1] === ROUNDS_TO_WIN - 1),
  );
</script>

{#if match && p0 && p1}
  <div class="hud">
    <!-- lewy gracz -->
    <div class="side left">
      <div class="name">
        <b>{p0.name}</b><span class="planet">{p0.planet}</span>
      </div>
      <div class="vit">
        <div class="fill" style="width: {(p0.vitPct * 100).toFixed(2)}%"></div>
        <span class="num">{p0.vit}</span>
      </div>
      <div class="surge">
        {#each p0.surgeBars as bar, i (i)}
          <div class="bar" class:full={bar >= 1}>
            <div class="fill" style="width: {(bar * 100).toFixed(1)}%"></div>
          </div>
        {/each}
      </div>
      <div class="segments">
        {#each p0.segments as seg (seg.id)}
          <div class="seg" class:fractured={seg.fractured} class:severed={seg.severed}>
            <div class="fill" style="width: {(seg.pct * 100).toFixed(1)}%"></div>
            <span>{seg.id}{seg.fractured ? ' ✕' : ''}</span>
          </div>
        {/each}
      </div>
      <AdaptMeter adapt={p0.adapt} />
      <div class="flags">
        <span class="state">{p0.stateName} {p0.stateFrame}</span>
        {#if p0.armor > 0}<span class="cy">ARMOR {p0.armor}</span>{/if}
        {#if p0.invulnKinds.length > 0}<span class="cy">INV {p0.invulnKinds.join('+')}</span>{/if}
        {#if p0.cornered}<span class="mg">CORNER</span>{/if}
        {#if p0.fractures > 0}<span class="mg">FRAKTURY {p0.fractures}</span>{/if}
      </div>
      {#if p0.combo.hits > 1}
        <div class="combo">{p0.combo.hits} HITS · {p0.combo.damage}</div>
      {/if}
    </div>

    <!-- środek -->
    <div class="center">
      <div class="timer">{match.roundTimerSeconds}</div>
      <div class="rounds">
        <div class="pips">
          {#each pips(match.wins[0]) as on, i (i)}<i class:on></i>{/each}
        </div>
        <span class="round">
          RUNDA {match.roundIndex + 1} · {match.wins[0]}–{match.wins[1]}
        </span>
        <div class="pips right">
          {#each pips(match.wins[1]) as on, i (i)}<i class:on></i>{/each}
        </div>
      </div>
      {#if match.arena}
        <div class="arena">{match.arena.name} · {match.arena.planet}</div>
      {/if}
      {#if matchPoint && match.phaseName === 'FIGHT'}
        <div class="matchpoint">MATCH POINT</div>
      {/if}
    </div>

    <!-- prawy gracz (lustrzanie) -->
    <div class="side right">
      <div class="name">
        <b>{p1.name}</b><span class="planet">{p1.planet}</span>
      </div>
      <div class="vit">
        <div class="fill" style="width: {(p1.vitPct * 100).toFixed(2)}%"></div>
        <span class="num">{p1.vit}</span>
      </div>
      <div class="surge">
        {#each p1.surgeBars as bar, i (i)}
          <div class="bar" class:full={bar >= 1}>
            <div class="fill" style="width: {(bar * 100).toFixed(1)}%"></div>
          </div>
        {/each}
      </div>
      <div class="segments">
        {#each p1.segments as seg (seg.id)}
          <div class="seg" class:fractured={seg.fractured} class:severed={seg.severed}>
            <div class="fill" style="width: {(seg.pct * 100).toFixed(1)}%"></div>
            <span>{seg.id}{seg.fractured ? ' ✕' : ''}</span>
          </div>
        {/each}
      </div>
      <AdaptMeter adapt={p1.adapt} />
      <div class="flags">
        <span class="state">{p1.stateName} {p1.stateFrame}</span>
        {#if p1.armor > 0}<span class="cy">ARMOR {p1.armor}</span>{/if}
        {#if p1.invulnKinds.length > 0}<span class="cy">INV {p1.invulnKinds.join('+')}</span>{/if}
        {#if p1.cornered}<span class="mg">CORNER</span>{/if}
        {#if p1.fractures > 0}<span class="mg">FRAKTURY {p1.fractures}</span>{/if}
      </div>
      {#if p1.combo.hits > 1}
        <div class="combo">{p1.combo.hits} HITS · {p1.combo.damage}</div>
      {/if}
    </div>
  </div>

  <!--
    Komunikat fazy. Osobna warstwa na środku EKRANU, nie tekst w kolumnie HUD-u:
    ROUND / KO / TIME / MATCH to jedyne momenty, w których gra przejmuje uwagę
    gracza, a komunikat wielkości etykiety areny po prostu ginie. `{#key}`
    odpala animację od nowa przy KAŻDEJ zmianie treści — bez tego „ROUND 2"
    po „ROUND 1" pojawiłoby się bez żadnego sygnału, że coś się zmieniło.
  -->
  {#if match.message}
    {#key match.message}
      <div class="callout" class:excision={match.phaseName === 'EXCISION'} class:ko={match.phaseName === 'KO'}>
        {match.message}
      </div>
    {/key}
  {/if}
{/if}

<style>
  .hud {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-content: start;
    gap: 12px;
    padding: 10px 14px;
  }
  .side {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 420px;
  }
  .side.right {
    justify-self: end;
    align-items: stretch;
    text-align: right;
  }
  .name {
    display: flex;
    gap: 8px;
    align-items: baseline;
    letter-spacing: 0.1em;
  }
  .side.right .name {
    flex-direction: row-reverse;
  }
  .name b {
    font-size: 14px;
    color: #e6ecf5;
  }
  .planet {
    color: #6b7482;
    font-size: 10px;
  }

  .vit {
    position: relative;
    height: 14px;
    background: #171b22;
    border: 1px solid #2b323d;
  }
  .vit .fill {
    height: 100%;
    background: linear-gradient(90deg, #7f8c9c, #cfd8e4);
    transition: width 90ms linear;
  }
  .side.right .vit .fill {
    margin-left: auto;
    background: linear-gradient(270deg, #7f8c9c, #cfd8e4);
  }
  .vit .num {
    position: absolute;
    top: 0;
    right: 4px;
    font-size: 10px;
    color: #0b0e13;
    mix-blend-mode: difference;
  }

  .surge {
    display: flex;
    gap: 3px;
  }
  .side.right .surge {
    flex-direction: row-reverse;
  }
  .surge .bar {
    flex: 1;
    height: 6px;
    background: #12161c;
    border: 1px solid #262d38;
  }
  .surge .bar .fill {
    height: 100%;
    background: #3f7f8c;
  }
  .surge .bar.full .fill {
    background: #4fd6e0;
  }

  .segments {
    display: flex;
    flex-wrap: wrap;
    gap: 3px;
  }
  .side.right .segments {
    justify-content: flex-end;
  }
  .seg {
    position: relative;
    min-width: 74px;
    height: 12px;
    background: #12161c;
    border: 1px solid #262d38;
    overflow: hidden;
  }
  .seg .fill {
    height: 100%;
    background: #3c4653;
  }
  .seg span {
    position: absolute;
    inset: 0;
    padding: 0 3px;
    font-size: 9px;
    letter-spacing: 0.04em;
    color: #9aa4b2;
    white-space: nowrap;
  }
  /* Fraktura jest informacją mechaniczną (GDD §4.2) — stąd magenta. */
  .seg.fractured {
    border-color: #e05fd6;
  }
  .seg.fractured span {
    color: #e05fd6;
  }
  .seg.severed .fill {
    background: repeating-linear-gradient(45deg, #2a2030, #2a2030 3px, #14101a 3px, #14101a 6px);
  }

  .flags {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 10px;
    color: #6b7482;
  }
  .side.right .flags {
    justify-content: flex-end;
  }
  .flags .cy {
    color: #4fd6e0;
  }
  .flags .mg {
    color: #e05fd6;
  }
  .combo {
    font-size: 12px;
    color: #d8c46a;
    letter-spacing: 0.08em;
  }

  .center {
    text-align: center;
    min-width: 190px;
  }
  .timer {
    font-size: 34px;
    line-height: 1;
    color: #e6ecf5;
    font-variant-numeric: tabular-nums;
  }
  .rounds {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    margin-top: 4px;
  }
  .pips {
    display: flex;
    gap: 3px;
  }
  .pips i {
    width: 9px;
    height: 9px;
    border: 1px solid #39424f;
    display: block;
  }
  .pips i.on {
    background: #cfd8e4;
  }
  .round {
    font-size: 10px;
    letter-spacing: 0.16em;
    color: #6b7482;
  }
  .arena {
    margin-top: 2px;
    font-size: 10px;
    color: #4d5663;
    letter-spacing: 0.1em;
  }
  .matchpoint {
    margin-top: 6px;
    font-size: 10px;
    letter-spacing: 0.22em;
    color: #d8c46a;
  }

  /* Wysokość 21%: nad głowami postaci (te sięgają ~30% kadru przy zoomie 1.25),
     a poniżej pasków VIT. Komunikat położony na sylwetkach zasłaniałby dokładnie
     ten moment, dla którego się go pokazuje. */
  .callout {
    position: absolute;
    left: 0;
    right: 0;
    top: 21%;
    padding: 10px 0;
    text-align: center;
    font-size: 46px;
    letter-spacing: 0.26em;
    /* Wcięcie kompensuje literspacing po ostatnim znaku — inaczej napis
       jest optycznie przesunięty w lewo o pół odstępu. */
    text-indent: 0.26em;
    color: #e6ecf5;
    /* Przyciemnienie tylko pod napisem, wygaszane na bokach: HUD nie ma prawa
       zakryć sceny, ale biały tekst na jasnym gruncie też się nie czyta. */
    background: radial-gradient(60% 140% at 50% 50%, rgba(6, 8, 12, 0.72), rgba(6, 8, 12, 0));
    text-shadow: 0 2px 22px rgba(0, 0, 0, 0.9);
    animation: callout 220ms cubic-bezier(0.2, 0.9, 0.2, 1);
  }
  .callout.ko {
    color: #ff5a5a;
  }
  .callout.excision {
    color: #e05fd6;
  }
  @keyframes callout {
    from {
      opacity: 0;
      letter-spacing: 0.6em;
    }
    to {
      opacity: 1;
      letter-spacing: 0.26em;
    }
  }
  /* Tryb czytelności (05-RENDER §9): komunikat pojawia się bez ruchu. */
  @media (prefers-reduced-motion: reduce) {
    .callout {
      animation: none;
    }
  }
</style>
