// Słowa REZERWY bloku gracza zajęte przez symulację.
//
// `proto/layout.ts` deklaruje `PLAYER_SIZE = 80` z komentarzem „74..79 rezerwa".
// Symulacja potrzebuje czterech z nich na akumulatory ułamkowe zasobów, których
// kontrakt nie przewidział: ADAPT i SURGE są w kontrakcie liczbami całkowitymi
// (0..100 i 0..300), a przyrastają o wartości ułamkowe. Bez akumulatora trzeba
// by albo zaokrąglać co klatkę (zasób nigdy nie rośnie przy małym przyroście),
// albo trzymać zasób w Q16.16 (i skłamać renderowi o jednostce).
//
// To NIE jest zmiana kontraktu — układ i rozmiar bufora są bez zmian, słowa
// rezerwy były zerami. Zgłoszone w raporcie wątku jako prośba o nazwanie tych
// pól w `layout.ts` przy najbliższym bumpie LAYOUT_VERSION.

/** Ułamkowa część ADAPT (Q16.16). */
export const P_ADAPT_FRAC = 74;

/** Klatki pozostałej Acclimation (GDD §4.5: 8 s z A = 1.0). */
export const P_ACCLIM_TIMER = 75;

/** Ułamkowa część SURGE (Q16.16). */
export const P_SURGE_FRAC = 76;

/** Klatki pozostałego installa (Apex Predator — GDD §8.2). */
export const P_INSTALL_TIMER = 77;

/** Ile klatek trwa jeszcze niemożność podwójnego tapnięcia (dash buffer). */
export const P_TAP_TIMER = 78;

/** Kierunek ostatniego tapnięcia: 6 = przód, 4 = tył, 0 = brak. */
export const P_TAP_DIR = 79;
