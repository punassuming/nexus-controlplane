/**
 * `npm run viewport`: the viewport in a terminal, for trying the link against a real Nexus before the web UI shows
 * it. Reads CONTROLPLANE_NEXUS (default `local`).
 *
 *   npm run viewport                 one picture, then exit
 *   npm run viewport -- --watch      redraw on every change (Ctrl+C to stop)
 *   npm run viewport -- --json       the snapshot as GET /api/viewport serves it
 */
import { parseTargets } from './nexusd/link.ts';
import { describeHost, Viewport, type Snapshot } from './viewport.ts';

const args = new Set(process.argv.slice(2));
let targets;
try {
  targets = parseTargets(process.env.CONTROLPLANE_NEXUS ?? 'local');
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const viewport = new Viewport(targets);
await viewport.start();

const print = (snap: Snapshot) => {
  if (args.has('--json')) console.log(JSON.stringify(snap, null, 2));
  else console.log(snap.hosts.map(describeHost).join('\n\n'));
};

if (args.has('--watch')) {
  let timer: NodeJS.Timeout | undefined;
  print(viewport.snapshot());
  viewport.on('change', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!args.has('--json')) console.clear();
      print(viewport.snapshot());
    }, 200);
  });
  process.on('SIGINT', () => {
    viewport.stop();
    process.exit(0);
  });
} else {
  // Read once, before stop(): closing the links marks every host offline.
  const snap = viewport.snapshot();
  print(snap);
  viewport.stop();
  process.exitCode = snap.hosts.every((h) => h.online) ? 0 : 1;
}
