import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the CLI's bound listener and process exit on an actual initialization error.
test('a failed daemon startup closes its webhook listener and exits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'revuto-start-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const cfg = JSON.parse(await readFile(new URL('../revuto.config.example.json', import.meta.url), 'utf8'));
  const runs = join(root, '.workspaces', '.review-runs');
  await mkdir(runs, { recursive: true });
  await writeFile(join(runs, 'broken.owner.json'), '{');
  cfg.vaultPath = root;
  cfg.github.app = { appId: 1, privateKeyPath: join(root, 'unused'), host: '127.0.0.1', port: address.port, webhookSecretEnv: 'TEST_WEBHOOK_SECRET' };
  const file = join(root, 'revuto.config.json');
  await writeFile(file, JSON.stringify(cfg));
  const child = spawn(process.execPath, ['--import', 'tsx', 'daemon/src/cli.ts', 'daemon'], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), REVUTO_CONFIG: file, TEST_WEBHOOK_SECRET: 'fixture' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
  t.after(() => { clearTimeout(deadline); if (child.exitCode === null) child.kill('SIGKILL'); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.match(output, /webhook listening/);
  assert.match(output, /JSON/);
  assert.equal(code, 1, output);
});
