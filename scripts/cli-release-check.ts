import { appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import release from '../distribution/version.json';

export const releasePackages = ['protocol', 'runtime', 'creator'] as const;

export interface PackageManifestLike {
  version?: unknown;
  dependencies?: Record<string, string>;
}

export function validateReleaseVersion(version: string, installer: string, ref?: string) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
    throw new Error('Invalid stable CLI version.');
  if (!installer.split('\n').includes(`version=${version}`))
    throw new Error('Installer and CLI versions must match.');
  if (ref?.startsWith('refs/tags/') && ref !== `refs/tags/soyli-v${version}`)
    throw new Error(`Release tag must be soyli-v${version}, matching distribution/version.json.`);
  return version;
}

export function validatePackageManifests(
  version: string,
  manifests: Record<(typeof releasePackages)[number], PackageManifestLike>,
) {
  for (const pkg of releasePackages) {
    const manifest = manifests[pkg];
    if (manifest?.version !== version) {
      throw new Error(
        `packages/${pkg}/package.json version (${String(manifest?.version)}) must match distribution/version.json (${version}).`,
      );
    }
    for (const dep of ['@soytec/protocol', '@soytec/runtime']) {
      if (manifest.dependencies?.[dep] && manifest.dependencies[dep] !== version) {
        throw new Error(
          `packages/${pkg}/package.json dependency ${dep} (${manifest.dependencies[dep]}) must match distribution/version.json (${version}).`,
        );
      }
    }
  }
}

export async function readPackageManifests(root: string) {
  const entries = await Promise.all(
    releasePackages.map(async (pkg) => {
      const manifest = (await Bun.file(
        join(root, 'packages', pkg, 'package.json'),
      ).json()) as PackageManifestLike;
      return [pkg, manifest] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<(typeof releasePackages)[number], PackageManifestLike>;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const version = validateReleaseVersion(
    release.version,
    await Bun.file(join(root, 'support/install.sh')).text(),
    process.env.GITHUB_REF,
  );
  validatePackageManifests(version, await readPackageManifests(root));
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `version=${version}\n`);
  console.log(`Validated soyLI ${version}`);
}
