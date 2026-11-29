import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { standaloneProject } from '../standalone-project.ts';

test('standalone HTML projects skip toolchain install while dependency-bearing projects do not', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'soyli-standalone-project-'));
  try {
    await Bun.write(join(directory, 'index.html'), '<!doctype html><p>hi</p>');
    await Bun.write(
      join(directory, 'napplet.json'),
      JSON.stringify({ name: 'Demo', entry: 'index.html' }),
    );
    await Bun.write(
      join(directory, 'package.json'),
      JSON.stringify({
        name: 'demo',
        private: true,
        scripts: { dev: 'soyli dev', check: 'soyli check', publish: 'soyli publish' },
      }),
    );
    expect(await standaloneProject(directory)).toBe(true);
    await Bun.write(
      join(directory, 'package.json'),
      JSON.stringify({
        name: 'demo',
        private: true,
        dependencies: { zod: '4.0.0' },
        scripts: { dev: 'soyli dev', check: 'soyli check', publish: 'soyli publish' },
      }),
    );
    expect(await standaloneProject(directory)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
