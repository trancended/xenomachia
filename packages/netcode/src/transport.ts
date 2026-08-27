// Transport — najwęższa możliwa powierzchnia między netcode'em a drutem.
//
// docs/00-PLAN.md §1: interfejs istnieje od pierwszego dnia, implementacje
// wchodzą w kolejności loopback → relay → WebRTC. Rollback nie ma prawa wiedzieć,
// którym transportem jedzie; zamiana to jedna linijka w bootstrapie.
//
// Świadomie NIE MA tu: potwierdzeń, retransmisji, kolejkowania, gwarancji
// kolejności. Ramka INPUT jest jedyną ramką w gorącej ścieżce i broni się
// redundancją (INPUT_REDUNDANCY), nie retransmisją — docs/03-PROTOKOL.md §3.
// Transport, który „dla bezpieczeństwa" kolejkuje zgubioną ramkę, zamienia
// utratę pakietu w zacięcie obrazu. Ma gubić.

export type TransportStats = {
  /** Ramki oddane do wysłania. */
  sent: number;
  /** Ramki doręczone tej stronie. */
  received: number;
  /** Ramki porzucone (symulowana utrata, przepełnienie, zamknięty kanał). */
  dropped: number;
  bytesSent: number;
  bytesReceived: number;
};

export type MessageHandler = (data: Uint8Array) => void;

export type Transport = {
  /**
   * Wysyła ramkę. Bez gwarancji doręczenia i bez gwarancji kolejności.
   * `data` może zostać przejęte przez transport — nadawca nie ma prawa go
   * później modyfikować (bufory nadawcze są jednorazowe).
   */
  send(data: Uint8Array): void;

  /** Ustawia odbiorcę ramek. Ostatni zarejestrowany wygrywa. */
  onMessage(handler: MessageHandler): void;

  close(): void;

  stats(): TransportStats;
};

export function emptyTransportStats(): TransportStats {
  return { sent: 0, received: 0, dropped: 0, bytesSent: 0, bytesReceived: 0 };
}
