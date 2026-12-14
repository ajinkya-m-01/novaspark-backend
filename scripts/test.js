// Offline test run: no network, no live Supabase, no email. Live-only suites live in
// test/backend.test.js and run via `npm run test:live` (RUN_LIVE_TESTS=1).
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';

const files = readdirSync('test').filter((f) => f.endsWith('.test.js') && f !== 'backend.test.js').sort().map((f) => `test/${f}`);
const env = { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test' };
const child = spawn(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
child.once('exit', (code) => { process.exitCode = code ?? 1; });
