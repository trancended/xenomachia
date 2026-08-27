<script lang="ts">
  // Korzeń UI. Przełącza ekrany i trzyma jedyną subskrypcję store'a.
  //
  // `$state.raw` zamiast `$state`: model widoku podmieniamy w CAŁOŚCI 60 razy
  // na sekundę. Głęboki proxy Svelte opłaca się przy mutowaniu pól, a tu każda
  // ramka i tak przynosi nowy obiekt — proxy byłoby czystym kosztem.
  import Hud from './Hud.svelte';
  import Menu from './Menu.svelte';
  import Select from './Select.svelte';
  import Training from './Training.svelte';
  import type { Store } from './store.ts';
  import type { UiEvents, UiState } from './types.ts';

  let { store, events }: { store: Store<UiState>; events: UiEvents } = $props();

  let s = $state.raw(store.get());
  $effect(() => store.subscribe((v) => (s = v)));
</script>

<div class="root">
  {#if s.screen === 'menu'}
    <Menu state={s} {events} />
  {:else if s.screen === 'select'}
    <Select state={s} {events} />
  {:else}
    <Hud state={s} />
    {#if s.training}
      <Training state={s} />
    {/if}
  {/if}

  <div class="corner">
    <span class="layer">{s.layer}</span>
    <span>{s.fps.toFixed(0)} fps</span>
    {#if s.match}<span>f{s.match.frame}</span>{/if}
    {#if s.padCount > 0}<span>pady: {s.padCount}</span>{/if}
    {#if s.status}<span class="status">{s.status}</span>{/if}
  </div>
</div>

<style>
  .root {
    position: absolute;
    inset: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #cfd6e2;
    font-size: 12px;
    line-height: 1.4;
  }
  .corner {
    position: absolute;
    right: 8px;
    bottom: 6px;
    display: flex;
    gap: 10px;
    color: #59626f;
    font-size: 10px;
    letter-spacing: 0.08em;
  }
  .status {
    color: #c9a227;
  }
  /* Nazwa warstwy obrazu. Przygaszona — to etykieta diagnostyczna, nie HUD. */
  .layer {
    color: #46505d;
  }
</style>
