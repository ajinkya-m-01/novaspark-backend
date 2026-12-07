// LIVE tests: start the API in-process and run test/backend.test.js against it and the REAL
// Supabase project configured in .env. Creates users/rows. Use a throwaway project only.
import { spawn } from 'node:child_process';
import app from '../src/app.js';

if (process.env.RUN_LIVE_TESTS !== '1') {
  console.error('Refusing to run: set RUN_LIVE_TESTS=1 (this talks to the live Supabase project in .env).');
  process.exit(1);
}
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const child = spawn(process.execPath, ['--test', 'test/backend.test.js'], {
  stdio: 'inherit',
  env: { ...process.env, TEST_BASE_URL: `http://127.0.0.1:${server.address().port}` },
});
const code = await new Promise((resolve) => child.once('exit', resolve));
server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
process.exitCode = code ?? 1;
