import { chmod, cp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { compileCli } from './cli-compile.ts';
import { previewAssets } from '../src/preview/assets.ts';
import { playwrightDirectory } from '#src/distribution/environment.ts';
import rootPackage from '../package.json';
import boilerplate from '../vendor/boilerplate.json';
import skills from '../vendor/skills.json';
import toolchain from '../vendor/toolchain.json';
import version from '../distribution/version.json';

const platform = `${process.platform}-${process.arch}`;
const target: Bun.Build.CompileTarget | undefined =
  platform === 'linux-x64' ? 'bun-linux-x64-baseline' : undefined;

const output = resolve(import.meta.dir, '../dist');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await compileCli(resolve(output, 'soyli'), version.version, {
  target,
  previewAssets: await previewAssets(),
});
await chmod(resolve(output, 'soyli'), 0o755);
// Older generated projects can keep using their original command.
await symlink('soyli', join(output, 'napplet-space'));
// These libraries use runtime resolution and must travel beside the executable.
await cp(playwrightDirectory('current'), join(output, 'lib', 'playwright-core'), {
  recursive: true,
  dereference: true,
});
if (process.platform === 'darwin') {
  await cp(playwrightDirectory('mac-compat'), join(output, 'lib', 'playwright-core-mac-compat'), {
    recursive: true,
    dereference: true,
  });
}
await cp(dirname(Bun.resolveSync('ws/package.json', import.meta.dir)), join(output, 'lib/ws'), {
  recursive: true,
  dereference: true,
});
await cp(resolve(import.meta.dir, '../distribution/NOTICE.txt'), join(output, 'NOTICE.txt'));
await cp(resolve(import.meta.dir, '../LICENSE'), join(output, 'LICENSE'));
const licenses = join(output, 'licenses');
await mkdir(licenses, { recursive: true });
await writeFile(join(licenses, 'napplet-boilerplate-MIT.txt'), boilerplate.files.LICENSE);
await writeFile(join(licenses, 'napplet-skills-MIT.txt'), skills.files.LICENSE);
await cp(
  resolve(import.meta.dir, '../distribution/BUN-LICENSE.txt'),
  join(licenses, 'BUN-LICENSE.txt'),
);
// Include dependency notices, including transitive dependencies bundled by Bun.
const store = resolve(import.meta.dir, '../node_modules');
for await (const relative of new Bun.Glob(
  '**/{LICENSE*,LICENCE*,license*,NOTICE*,ThirdPartyNotices*}',
).scan({ cwd: store, onlyFiles: true })) {
  await cp(join(store, relative), join(licenses, relative.replaceAll('/', '__')));
}
const macCompatVersion = rootPackage.dependencies['playwright-core-mac-compat'].replace(
  /^npm:playwright-core@/,
  '',
);
await writeFile(
  join(output, 'release.json'),
  JSON.stringify(
    {
      version: version.version,
      platform,
      bun: Bun.version,
      playwright: rootPackage.dependencies['playwright-core'],
      ...(process.platform === 'darwin' ? { playwrightMacCompatibility: macCompatVersion } : {}),
      upstream: { boilerplate: boilerplate.revision, skills: skills.revision },
      toolchain: { node: toolchain.node.version, pnpm: toolchain.pnpm.version },
    },
    null,
    2,
  ) + '\n',
);
console.log(`Built ${output}/soyli`);
