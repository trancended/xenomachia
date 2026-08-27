// Harness antydesyncowy. docs/02-DETERMINIZM.md §5.
//
// Dla każdego meczu uruchamia symulację w DWÓCH OSOBNYCH PROCESACH Node
// i porównuje strumienie checksumów. Pierwszy rozjazd zapisuje do
// tools/headless/failures/ razem z ziarnem i parametrami — żeby dało się go
// odtworzyć jednym poleceniem, a nie „u mnie działa".
//
// Tryb --rollback włącza dodatkowo losowe cofanie w jednym z procesów.
// Wynik MUSI być identyczny z przebiegiem bez cofania: to jest test, który
// realnie broni netcode'u, a sam fuzz go nie zastąpi.
//
// Użycie:
//   npm run fuzz -- --matches 1000 --frames 3600
//   npm run fuzz -- --matches 200 --rollback

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = join(HERE, 'worker.ts');
const FAILURES = join(HERE, '..', 'failures');

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || i + 1 >= process.argv.length) return def;
  return Number(process.argv[i + 1]);
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

type Run = { code: number; stdout: string; stderr: string };

function runWorker(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', WORKER, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Zwraca numer pierwszej rozjeżdżającej się próbki albo null. */
function firstDivergence(a: string, b: string): { line: number; a: string; b: string } | null {
  const la = a.trim().split('\n');
  const lb = b.trim().split('\n');
  const n = Math.max(la.length, lb.length);
  for (let i = 0; i < n; i++) {
    if (la[i] !== lb[i]) return { line: i, a: la[i] ?? '<brak>', b: lb[i] ?? '<brak>' };
  }
  return null;
}

async function main(): Promise<void> {
  const matches = arg('matches', 100);
  const frames = arg('frames', 3600);
  const seedBase = arg('seed-base', 1);
  const withRollback = flag('rollback');
  const concurrency = arg('jobs', 4);

  console.log(
    `fuzz: ${matches} meczów × ${frames} klatek, ziarno od ${seedBase}` +
      (withRollback ? ', z losowym rollbackiem' : ''),
  );

  let failed = 0;
  let done = 0;
  const t0 = Date.now();

  const runOne = async (seed: number): Promise<void> => {
    const base = ['--seed', String(seed), '--frames', String(frames)];
    const extra = withRollback ? ['--rollback-every', String(17 + (seed % 40))] : [];

    const [a, b] = await Promise.all([runWorker(base), runWorker([...base, ...extra])]);

    if (a.code !== 0 || b.code !== 0) {
      console.error(`\nmecz ${seed}: proces zakończył się błędem\n${a.stderr || b.stderr}`);
      process.exit(2);
    }

    const div = firstDivergence(a.stdout, b.stdout);
    if (div) {
      failed++;
      mkdirSync(FAILURES, { recursive: true });
      const report =
        `# rozjazd symulacji\n` +
        `seed=${seed} frames=${frames} rollback=${withRollback}\n` +
        `pierwsza rozbieżna próbka (wiersz ${div.line}):\n` +
        `  A: ${div.a}\n  B: ${div.b}\n\n` +
        `odtworzenie:\n` +
        `  node --experimental-strip-types tools/headless/src/worker.ts ${base.join(' ')}\n` +
        `  node --experimental-strip-types tools/headless/src/worker.ts ${[...base, ...extra].join(' ')}\n`;
      writeFileSync(join(FAILURES, `desync-${seed}.txt`), report);
      console.error(`\n✗ mecz ${seed}: ROZJAZD w próbce ${div.line} (${div.a} vs ${div.b})`);
    }

    done++;
    if (done % 25 === 0) process.stdout.write(`  ${done}/${matches}\r`);
  };

  const queue: number[] = [];
  for (let i = 0; i < matches; i++) queue.push(seedBase + i);

  const workers = Array.from({ length: Math.min(concurrency, matches) }, async () => {
    for (;;) {
      const seed = queue.shift();
      if (seed === undefined) return;
      await runOne(seed);
    }
  });
  await Promise.all(workers);

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nfuzz: ${matches - failed}/${matches} zgodnych, ${failed} rozjazdów, ${secs} s`);
  if (failed > 0) {
    console.log(`szczegóły: ${FAILURES}`);
    process.exit(1);
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(2);
});
