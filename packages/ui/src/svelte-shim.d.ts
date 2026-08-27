// Granica typów: `tsc` nie kompiluje `.svelte`, więc import komponentu wymaga
// deklaracji ambientowej. Kompiluje je plugin Svelte w Vite.

declare module '*.svelte' {
  import type { Component } from 'svelte';

  const component: Component<Record<string, unknown>>;
  export default component;
}
