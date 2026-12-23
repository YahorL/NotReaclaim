// Run by the Dockerfile inside the finished server image: fails the image build if something the
// container needs at run time was left out. A deploy has no health gate, so a failure here (the old
// containers keep running) is far better than one at container start. Needs no database or network.
import { spawnSync } from 'node:child_process';

// Nothing listens there: an engine that runs gets as far as P1001, "can't reach database server".
process.env.DATABASE_URL = 'postgresql://x:x@127.0.0.1:1/x';
delete process.env.JWT_SECRET;

function expectOutput(expected, cmd, ...args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (!out.includes(expected)) {
    throw new Error(`image check: "${cmd} ${args.join(' ')}" did not print "${expected}": ${r.error ?? out}`);
  }
}

// Without secrets the server stops at its config check, which it reaches only once every import resolved.
expectOutput('JWT_SECRET is not set', 'node', 'packages/server/dist/server.js');
expectOutput('create-user', 'node', 'packages/server/scripts/admin.mjs', '--help');
// The CLI the entrypoint runs, with its schema engine.
expectOutput('P1001', 'node_modules/.bin/prisma', 'migrate', 'deploy', '--schema', 'packages/db/prisma/schema.prisma');

// argon2's native module.
const { hashPassword, verifyPassword } = await import('./packages/server/dist/auth/password.js');
if (!(await verifyPassword(await hashPassword('image-check'), 'image-check'))) {
  throw new Error('image check: argon2 cannot verify its own hash');
}

// The generated client, with its query engine.
const { prisma } = await import('@notreclaim/db');
const code = await prisma.$connect().then(() => 'connected', (e) => e.errorCode ?? String(e));
if (code !== 'P1001') throw new Error(`image check: the Prisma query engine did not run: ${code}`);

console.log('image check: ok');
