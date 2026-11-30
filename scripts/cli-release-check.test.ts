import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePackageManifests, validateReleaseVersion } from './cli-release-check.ts';
import { verifyArchiveEntries, verifyReleaseArtifacts } from './cli-github-release.ts';

async function createTarball(
  stageDir: string,
  archivePath: string,
  entries: string[],
  options: { stripMacMetadata?: boolean } = {},
) {
  const stripMacMetadata = options.stripMacMetadata ?? true;
  const args = [
    'tar',
    ...(process.platform === 'darwin' && stripMacMetadata
      ? ['--no-xattrs', '--no-mac-metadata']
      : []),
    '-czf',
    archivePath,
    '-C',
    stageDir,
    ...entries,
  ];
  const child = Bun.spawn(args, {
    env: { ...process.env, ...(stripMacMetadata ? { COPYFILE_DISABLE: '1' } : {}) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`tar failed (${code}): ${stderr}`);
}

test('CI refuses mismatched versions, tags, and package manifests before building or publishing', () => {
  expect(validateReleaseVersion('0.36.0', 'version=0.36.0\n', 'refs/tags/soyli-v0.36.0')).toBe(
    '0.36.0',
  );
  expect(() => validateReleaseVersion('0.36.0', 'version=0.35.0\n')).toThrow('must match');
  expect(() =>
    validateReleaseVersion('0.36.0', 'version=0.36.0\n', 'refs/tags/soyli-v0.37.0'),
  ).toThrow('tag must');
  expect(() => validateReleaseVersion('0.36.0-beta', 'version=0.36.0-beta\n')).toThrow();

  expect(() =>
    validatePackageManifests('0.36.0', {
      protocol: { version: '0.36.0' },
      runtime: { version: '0.36.0', dependencies: { '@soytec/protocol': '0.36.0' } },
      creator: {
        version: '0.36.0',
        dependencies: { '@soytec/protocol': '0.36.0', '@soytec/runtime': '0.36.0' },
      },
    }),
  ).not.toThrow();

  expect(() =>
    validatePackageManifests('0.36.0', {
      protocol: { version: '0.35.0' },
      runtime: { version: '0.36.0', dependencies: { '@soytec/protocol': '0.36.0' } },
      creator: {
        version: '0.36.0',
        dependencies: { '@soytec/protocol': '0.36.0', '@soytec/runtime': '0.36.0' },
      },
    }),
  ).toThrow('packages/protocol/package.json version');

  expect(() =>
    validatePackageManifests('0.36.0', {
      protocol: { version: '0.36.0' },
      runtime: { version: '0.36.0', dependencies: { '@soytec/protocol': '0.35.0' } },
      creator: {
        version: '0.36.0',
        dependencies: { '@soytec/protocol': '0.36.0', '@soytec/runtime': '0.36.0' },
      },
    }),
  ).toThrow('dependency @soytec/protocol');
});

test('publication requires all four valid archives, clean tar paths, and exact checksums', async () => {
  const root = await mkdtemp(join(tmpdir(), 'soyli-ci-artifacts-'));
  const stage = join(root, 'stage');
  try {
    await mkdir(stage, { recursive: true });
    for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
      const dirName = `soyli-${platform}`;
      await mkdir(join(stage, dirName), { recursive: true });
      await writeFile(join(stage, dirName, 'soyli'), `#!/bin/sh\necho soyli 0.36.0\n`);
      const name = `${dirName}.tar.gz`;
      const archivePath = join(root, name);
      await createTarball(stage, archivePath, [dirName]);
      const digest = new Bun.CryptoHasher('sha256')
        .update(await Bun.file(archivePath).bytes())
        .digest('hex');
      await Bun.write(join(root, `${name}.sha256`), `${digest}  ${name}\n`);
    }
    expect(await verifyReleaseArtifacts(root)).toHaveLength(8);

    // Reject archives containing stray entries outside the target prefix.
    await writeFile(join(stage, 'stray.txt'), 'unexpected');
    const badArchive = join(root, 'bad-stray.tar.gz');
    await createTarball(stage, badArchive, ['stray.txt', 'soyli-darwin-arm64']);
    await expect(verifyArchiveEntries(badArchive, 'darwin-arm64')).rejects.toThrow(
      'Unexpected archive path',
    );

    // Reject archives with leading ./ segments (unsafe for install.sh).
    const dotArchive = join(root, 'bad-dot.tar.gz');
    await createTarball(stage, dotArchive, ['./soyli-darwin-arm64']);
    await expect(verifyArchiveEntries(dotArchive, 'darwin-arm64')).rejects.toThrow(
      /Unexpected archive path|Unsafe archive path/,
    );

    // Reject archives missing the soyli executable.
    await mkdir(join(stage, 'soyli-linux-x64-empty'), { recursive: true });
    const missingBinDir = join(root, 'missing-bin-stage');
    await mkdir(join(missingBinDir, 'soyli-linux-x64'), { recursive: true });
    await writeFile(join(missingBinDir, 'soyli-linux-x64', 'README'), 'no bin');
    const missingBinArchive = join(root, 'missing-bin.tar.gz');
    await createTarball(missingBinDir, missingBinArchive, ['soyli-linux-x64']);
    await expect(verifyArchiveEntries(missingBinArchive, 'linux-x64')).rejects.toThrow(
      'missing soyli-linux-x64/soyli',
    );

    await Bun.write(join(root, 'soyli-linux-arm64.tar.gz'), 'corrupted');
    await expect(verifyReleaseArtifacts(root)).rejects.toThrow('checksum mismatch');
    await rm(join(root, 'soyli-darwin-x64.tar.gz.sha256'));
    await expect(verifyReleaseArtifacts(root)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
