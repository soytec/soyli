import { expect, test } from 'bun:test';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceGit } from '#src/services/grasp.ts';

test('background Git reads leave the index untouched and required write locks still apply', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'napplet-git-read-'));
  try {
    await sourceGit(directory, ['init', '--initial-branch=main']);
    const source = join(directory, 'index.html');
    await Bun.write(source, '<p>Unchanged content</p>');
    await sourceGit(directory, ['add', 'index.html']);
    await sourceGit(directory, ['commit', '-m', 'Initial']);
    const index = join(directory, '.git/index');
    const before = await Bun.file(index).bytes();
    // Changed stat data ordinarily makes status/diff refresh and lock the index.
    await utimes(source, new Date(0), new Date(0));
    expect(await sourceGit(directory, ['status', '--porcelain'])).toBe('');
    expect(await Bun.file(index).bytes()).toEqual(before);
    await Bun.write(join(directory, '.git/index.lock'), 'another writer');
    expect(await sourceGit(directory, ['status', '--porcelain'])).toBe('');
    await expect(sourceGit(directory, ['add', '--all'])).rejects.toThrow('Git command failed');
    expect(await Bun.file(join(directory, '.git/index.lock')).text()).toBe('another writer');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
