import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');

test(
  'packed @soytec/{protocol,runtime,creator} packages preserve pure-ESM, browser-safety, Bun 1.3.8, and zero-#src boundaries',
  async () => {
    // Match source/packaged builds: run Bun.build({ target: 'browser' }) in a fresh process.
    // Bun's in-process resolver cache can retain the server pino entry after earlier tests import it.
    const child = Bun.spawn([process.execPath, resolve(root, 'scripts/verify-packages.ts')], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, `${stdout}\n${stderr}`.trim()).toBe(0);
    expect(stdout).toContain('Verified packed @soytec/protocol, @soytec/runtime, and @soytec/creator.');
  },
  60000,
);
