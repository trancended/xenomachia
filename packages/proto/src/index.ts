// packages/proto — KONTRAKTY między wątkami. Zero logiki gry, zero zależności.
//
// Nikt nie edytuje tego pakietu samodzielnie. Potrzebna zmiana kontraktu =
// zgłoszenie do wątku nadrzędnego. Rozjazd kontraktu nie daje błędu kompilacji;
// daje ciche złe dane.

export * from './constants.ts';
export * from './layout.ts';
export * from './input.ts';
export * from './wire.ts';
export * from './content-schema.ts';
export * from './sim-api.ts';
export * from './content-buffer.ts';
