import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerExchange } from '../src/backend/dynamic/worker-process.ts';
import version from '../distribution/version.json';

const root = await mkdtemp(join(tmpdir(), 'soyli-standalone-'));
let server: ReturnType<typeof Bun.spawn> | undefined;
try {
  await cp(new URL('../dist', import.meta.url).pathname, join(root, 'distribution'), {
    recursive: true,
  });
  const exe = join(root, 'distribution/soyli');
  const legacyExe = join(root, 'distribution/napplet-space');
  const expectedVersion = `soyli ${version.version}`;
  for (const bin of [exe, legacyExe]) {
    const check = Bun.spawn([bin, '--version'], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    const [code, out, err] = await Promise.all([
      check.exited,
      new Response(check.stdout).text(),
      new Response(check.stderr).text(),
    ]);
    if (code !== 0 || out.trim() !== expectedVersion) {
      throw new Error(
        `Unexpected --version output from ${bin} (exit ${code}): expected "${expectedVersion}", got "${out.trim()}"\n${err}`,
      );
    }
  }
  console.log(`Relocated distribution: version verified (${expectedVersion}).`);
  const worker = [exe, '--internal-backend-worker'];
  const compiled = await workerExchange(
    worker,
    {
      type: 'compile',
      source:
        'export function handle(_context: unknown, input: { value: number }) { return { value: input.value }; }',
    },
    { maximum: 65536, timeoutMs: 10000 },
  );
  const result = await workerExchange(
    worker,
    { type: 'run', code: compiled.code, context: {}, input: { value: 7 } },
    { maximum: 65536, timeoutMs: 10000 },
  );
  if (result.value !== 7) throw new Error('Relocated backend worker returned an invalid result');
  console.log('Relocated distribution: backend compilation and sandbox worker passed.');
  const created = Bun.spawn(
    [exe, 'new', 'demo', '--template', 'soft-orbit', '--identity', 'later', '--no-install'],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' },
  );
  const [code, out, err] = await Promise.all([
    created.exited,
    new Response(created.stdout).text(),
    new Response(created.stderr).text(),
  ]);
  if (code) throw new Error(`${out}\n${err}`);
  const preview = Bun.spawn(
    [exe, 'dev', '--project', join(root, 'demo'), '--port', '0', '--no-open'],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' },
  );
  server = preview;
  const reader = preview.stdout.getReader();
  let text = '';
  let url: string | undefined;
  const timer = setTimeout(() => server?.kill(), 20000);
  try {
    while (!url) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Preview exited before listening: ' + text);
      text += new TextDecoder().decode(chunk.value);
      url = text.match(/http:\/\/(?:localhost|127\.0\.0\.1):\d+/)?.[0];
    }
    const response = await fetch(url);
    if (!response.ok || !(await response.text()).includes('<html'))
      throw new Error('Invalid preview response');
    console.log('Relocated distribution: scaffold and embedded browser preview passed.');
  } finally {
    clearTimeout(timer);
  }
} finally {
  server?.kill();
  if (server) await server.exited;
  await rm(root, { recursive: true, force: true });
}
