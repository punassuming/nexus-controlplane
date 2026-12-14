// Stands in for `ssh <host> nexus bridge` in tests: what `nexus bridge` does on the far end. It says hello with the
// admin token itself, drops that answer, then copies bytes both ways, so the client's own hello carries no token.
// Its arguments (the host and command) are written to FAKE_SSH_ARGS for the test to check.
import { writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';

if (process.env.FAKE_SSH_ARGS) writeFileSync(process.env.FAKE_SSH_ARGS, JSON.stringify(process.argv.slice(2)));
if (process.env.FAKE_SSH_FAIL) {
  process.stderr.write('Host key verification failed.\n');
  process.exit(255);
}
const socket = createConnection(process.env.FAKE_NEXUS_SOCKET);
const body = Buffer.from(JSON.stringify({ t: 'req', id: 1, method: 'hello', params: { client: 'nexus-bridge', version: 1, token: process.env.FAKE_NEXUS_TOKEN } }));
const frame = Buffer.alloc(5 + body.length);
frame.writeUInt32BE(1 + body.length, 0);
frame.writeUInt8(0, 4);
body.copy(frame, 5);
socket.write(frame);
let pending = Buffer.alloc(0);
const first = (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  if (pending.length < 4) return;
  const length = pending.readUInt32BE(0);
  if (pending.length < 4 + length) return;
  socket.off('data', first);
  const rest = pending.subarray(4 + length);
  if (rest.length) process.stdout.write(rest);
  socket.pipe(process.stdout);
  process.stdin.pipe(socket);
};
socket.on('data', first);
socket.on('close', () => process.exit(0));
process.stdin.on('end', () => socket.end());
