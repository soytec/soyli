import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const cacheRoot = join(root, '.cache/package-build');

function posix(path: string) {
  return path.replaceAll('\\', '/');
}

function relativeImport(fromFile: string, toFile: string) {
  const rel = posix(relative(dirname(fromFile), toFile));
  return rel.startsWith('.') ? rel : `./${rel}`;
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
}

function rewriteSpecifiers(
  source: string,
  rewrite: (specifier: string, fullMatch: string) => string,
) {
  let out = source.replace(
    /((?:from|import)\s+)(['"])([^'"]+)\2(\s+with\s*\{[^}]*\})?/g,
    (full, prefix: string, quote: string, spec: string, assertion: string | undefined) => {
      const next = rewrite(spec, full);
      if (next === spec) return full;
      // Embedded assets become pure TS modules; drop Bun `with { type: 'text' }` attributes.
      const keepAssertion = assertion && !next.includes('/_assets/') && !next.startsWith('./_assets/') ? assertion : '';
      return `${prefix}${quote}${next}${quote}${keepAssertion}`;
    },
  );
  out = out.replace(
    /(import\(\s*)(['"])([^'"]+)\2(\s*\))/g,
    (full, prefix: string, quote: string, spec: string, suffix: string) => {
      const next = rewrite(spec, full);
      return next === spec ? full : `${prefix}${quote}${next}${quote}${suffix}`;
    },
  );
  return out;
}

async function runTsc(tsconfigPath: string, label: string) {
  const tsc = resolve(root, 'node_modules/.bin/tsc');
  const child = Bun.spawn([process.execPath, '--bun', tsc, '-p', tsconfigPath], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`TypeScript emit failed for ${label}:\n${stdout}\n${stderr}`.trim());
  }
}

async function syncVersions() {
  const version = (await Bun.file(join(root, 'distribution/version.json')).json()).version as string;
  for (const name of ['protocol', 'runtime', 'creator']) {
    const manifestPath = join(root, 'packages', name, 'package.json');
    const manifest = await Bun.file(manifestPath).json();
    let changed = false;
    if (manifest.version !== version) {
      manifest.version = version;
      changed = true;
    }
    for (const dep of ['@soytec/protocol', '@soytec/runtime']) {
      if (manifest.dependencies?.[dep] && manifest.dependencies[dep] !== version) {
        manifest.dependencies[dep] = version;
        changed = true;
      }
    }
    if (changed) await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
}

async function buildProtocol() {
  const stage = join(cacheRoot, 'protocol');
  const stageSrc = join(stage, 'src');
  const dist = join(root, 'packages/protocol/dist');
  await rm(stage, { recursive: true, force: true });
  await rm(dist, { recursive: true, force: true });
  await mkdir(stageSrc, { recursive: true });
  try {
    const protocolFiles = (await listFiles(join(root, 'src/protocol'))).filter(
      (p) => p.endsWith('.ts') && !p.includes('/__tests__/') && !p.endsWith('.test.ts'),
    );
    for (const file of protocolFiles) {
      const rel = relative(join(root, 'src/protocol'), file);
      const dest = join(stageSrc, rel);
      await mkdir(dirname(dest), { recursive: true });
      await cp(file, dest);
    }
    await cp(join(root, 'src/diagnostics.ts'), join(stageSrc, 'diagnostics.ts'));
    await writeFile(join(stageSrc, 'index.ts'), "export * from './events.ts';\n");
    const tsconfig = {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        rootDir: './src',
        outDir: relative(stage, dist),
        types: [],
      },
      include: ['src/**/*.ts'],
    };
    const tsconfigPath = join(stage, 'tsconfig.json');
    await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');
    await runTsc(tsconfigPath, '@soytec/protocol');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function buildRuntime() {
  const stage = join(cacheRoot, 'runtime');
  const stageSrc = join(stage, 'src');
  const dist = join(root, 'packages/runtime/dist');
  await rm(stage, { recursive: true, force: true });
  await rm(dist, { recursive: true, force: true });
  await mkdir(stageSrc, { recursive: true });
  try {
    // Map every source file that belongs inside @soytec/runtime to its staged path.
    const runtimeMap = new Map<string, string>();
    const addFile = (srcRel: string, stageRel: string) => {
      runtimeMap.set(posix(srcRel), posix(stageRel));
    };

    for (const file of await listFiles(join(root, 'src/runtime'))) {
      const rel = posix(relative(join(root, 'src/runtime'), file));
      if (
        !rel.endsWith('.ts') &&
        !rel.endsWith('.tsx')
      )
        continue;
      if (
        rel.includes('__tests__/') ||
        rel.includes('test-support/') ||
        rel.endsWith('.test.ts') ||
        rel === 'host-test-support.ts'
      )
        continue;
      addFile(`runtime/${rel}`, rel);
    }
    for (const name of ['bytes.ts', 'resource-limits.ts', 'resource-mime.ts']) {
      addFile(`helpers/${name}`, name);
    }
    addFile('creator/helpers/app-data-contract.ts', 'app-data-contract.ts');
    addFile('creator/helpers/app-data.ts', 'app-data.ts');
    addFile('creator/helpers/gamepad.ts', 'input/gamepad.ts');
    addFile('creator/helpers/fips-resource-client.ts', 'fips-client.ts');
    for (const name of [
      'nostr.ts',
      'outbox-routing.ts',
      'outbox-store.ts',
      'playback.ts',
      'publication-copies.ts',
      'relay-policy.ts',
      'relay-pool.ts',
    ]) {
      addFile(`services/nostr/${name}`, `nostr/${name}`);
    }
    for (const name of ['client.ts', 'contracts.ts', 'directory.ts', 'score-data.ts']) {
      addFile(`backend/multiplayer/${name}`, `multiplayer/${name}`);
    }
    addFile('backend/dynamic/contracts.ts', 'dynamic/contracts.ts');

    // Generate pure-TS asset for discovery-relays.json (avoids JSON import attributes in pure ESM).
    const discoveryRelays = await Bun.file(join(root, 'src/services/nostr/discovery-relays.json')).json();
    await mkdir(join(stageSrc, 'nostr'), { recursive: true });
    await writeFile(
      join(stageSrc, 'nostr/_discovery-relays.ts'),
      `const discoveryRelays: string[] = ${JSON.stringify(discoveryRelays, null, 2)};\nexport default discoveryRelays;\n`,
    );

    // Export the exact patched @napplet/shim prelude string so consumers do not duplicate patches.
    const shimPath = Bun.resolveSync('@napplet/shim/prelude.global', root);
    const shimText = await readFile(shimPath, 'utf8');
    await writeFile(
      join(stageSrc, 'shim.ts'),
      `/** Patched @napplet/shim prelude bundle matching this @soytec/runtime release. */\nexport const NAPPLET_SHIM_PRELUDE: string = ${JSON.stringify(shimText)};\nexport default NAPPLET_SHIM_PRELUDE;\n`,
    );

    for (const [srcRel, stageRel] of runtimeMap) {
      const original = await readFile(join(root, 'src', srcRel), 'utf8');
      const rewritten = rewriteSpecifiers(original, (spec) => {
        if (spec === './discovery-relays.json' && srcRel === 'services/nostr/publication-copies.ts') {
          return './_discovery-relays.ts';
        }
        if (spec.startsWith('#src/')) {
          const target = spec.slice('#src/'.length);
          if (target === 'protocol/events.ts') return '@soytec/protocol';
          if (target === 'diagnostics.ts') return '@soytec/protocol/diagnostics';
          if (target.startsWith('protocol/')) {
            return `@soytec/protocol/${target.slice('protocol/'.length).replace(/\.ts$/, '')}`;
          }
          const mapped = runtimeMap.get(target);
          if (!mapped) {
            throw new Error(`@soytec/runtime boundary violation: ${srcRel} imports unallowed #src/${target}`);
          }
          return relativeImport(stageRel, mapped);
        }
        return spec;
      });
      const dest = join(stageSrc, stageRel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, rewritten);
    }

    await writeFile(
      join(stageSrc, 'index.ts'),
      [
        "export * from './artifact.ts';",
        "export * from './capabilities.ts';",
        "export * from './host.ts';",
        "export * from './playback.ts';",
        "export * from './prelude.ts';",
        "export { NAPPLET_SHIM_PRELUDE } from './shim.ts';",
        '',
      ].join('\n'),
    );

    const protocolDist = posix(relative(stage, join(root, 'packages/protocol/dist')));
    const tsconfig = {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        jsx: 'react-jsx',
        strict: true,
        skipLibCheck: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        rootDir: './src',
        outDir: relative(stage, dist),
        types: [],
        paths: {
          '@soytec/protocol': [`./${protocolDist}/index.d.ts`],
          '@soytec/protocol/*': [`./${protocolDist}/*.d.ts`],
        },
      },
      include: ['src/**/*.ts', 'src/**/*.tsx'],
    };
    const tsconfigPath = join(stage, 'tsconfig.json');
    await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');
    await runTsc(tsconfigPath, '@soytec/runtime');

    // Copy browser CSS and JSON data assets directly to dist.
    await cp(join(root, 'src/runtime/components/appearance.css'), join(dist, 'appearance.css'));
    await cp(join(root, 'src/runtime/components/action-effects.css'), join(dist, 'action-effects.css'));
    await cp(
      join(root, 'src/services/nostr/discovery-relays.json'),
      join(dist, 'nostr/discovery-relays.json'),
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function buildCreator() {
  const stage = join(cacheRoot, 'creator');
  const stageSrc = join(stage, 'src');
  const dist = join(root, 'packages/creator/dist');
  await rm(stage, { recursive: true, force: true });
  await rm(dist, { recursive: true, force: true });
  await mkdir(stageSrc, { recursive: true });

  // Runtime modules exported by @soytec/runtime (for rewriting #src/* -> @soytec/runtime/*).
  const runtimeExportMap: Record<string, string> = {
    'helpers/bytes.ts': '@soytec/runtime/bytes',
    'helpers/resource-limits.ts': '@soytec/runtime/resource-limits',
    'helpers/resource-mime.ts': '@soytec/runtime/resource-mime',
    'creator/helpers/app-data-contract.ts': '@soytec/runtime/app-data-contract',
    'creator/helpers/app-data.ts': '@soytec/runtime/app-data',
    'creator/helpers/gamepad.ts': '@soytec/runtime/input/gamepad',
    'creator/helpers/fips-resource-client.ts': '@soytec/runtime/fips-client',
    'services/nostr/nostr.ts': '@soytec/runtime/nostr',
    'services/nostr/outbox-routing.ts': '@soytec/runtime/nostr/outbox-routing',
    'services/nostr/outbox-store.ts': '@soytec/runtime/nostr/outbox-store',
    'services/nostr/playback.ts': '@soytec/runtime/nostr/playback',
    'services/nostr/publication-copies.ts': '@soytec/runtime/nostr/publication-copies',
    'services/nostr/relay-policy.ts': '@soytec/runtime/nostr/relay-policy',
    'services/nostr/relay-pool.ts': '@soytec/runtime/nostr/relay-pool',
    'backend/multiplayer/client.ts': '@soytec/runtime/multiplayer/client',
    'backend/multiplayer/contracts.ts': '@soytec/runtime/multiplayer/contracts',
    'backend/multiplayer/directory.ts': '@soytec/runtime/multiplayer/directory',
    'backend/multiplayer/score-data.ts': '@soytec/runtime/multiplayer/score-data',
    'backend/dynamic/contracts.ts': '@soytec/runtime/dynamic/contracts',
  };

  try {
    const creatorFiles = new Map<string, string>(); // repo-relative path -> stageSrc-relative path
    const addRepoFile = (repoRel: string, stageRel: string) => {
      creatorFiles.set(posix(repoRel), posix(stageRel));
    };

    for (const name of ['kit.ts', 'manifest.ts', 'scaffold.ts', 'tooling.ts', 'visuals.ts', 'gamepad.ts']) {
      addRepoFile(`src/creator/${name}`, `creator/${name}`);
    }
    addRepoFile('examples/artifact.ts', 'examples/artifact.ts');
    addRepoFile('src/toolchain/prerequisites.ts', 'toolchain/prerequisites.ts');
    addRepoFile('src/toolchain/standalone-project.ts', 'toolchain/standalone-project.ts');

    const serviceGlobs = [
      'src/services/assets',
      'src/services/blossom',
      'src/services/collaboration',
      'src/services/identity',
      'src/services/publish',
      'src/services/remix',
    ];
    for (const dir of serviceGlobs) {
      for (const file of await listFiles(join(root, dir))) {
        const repoRel = posix(relative(root, file));
        if (!repoRel.endsWith('.ts') || repoRel.includes('/__tests__/') || repoRel.endsWith('.test.ts'))
          continue;
        addRepoFile(repoRel, repoRel.slice('src/'.length));
      }
    }
    for (const name of [
      'grasp.ts',
      'lifecycle.ts',
      'lifecycle-transport.ts',
      'migration.ts',
      'project-manager.ts',
      'workshop-git.ts',
    ]) {
      addRepoFile(`src/services/${name}`, `services/${name}`);
    }

    for (const name of [
      'blossom.ts',
      'preview-relay.ts',
      'preview-videos.ts',
      'public-http-node.ts',
      'public-node-worker.ts',
      'relay-tunnel.ts',
    ]) {
      addRepoFile(`src/backend/${name}`, `backend/${name}`);
    }
    for (const name of ['boards.ts', 'local-relay.ts', 'matchmaking.ts', 'rooms.ts', 'server.ts', 'service.ts']) {
      addRepoFile(`src/backend/multiplayer/${name}`, `backend/multiplayer/${name}`);
    }
    for (const file of await listFiles(join(root, 'src/backend/dynamic'))) {
      const repoRel = posix(relative(root, file));
      if (!repoRel.endsWith('.ts') || repoRel.endsWith('.test.ts')) continue;
      if (repoRel === 'src/backend/dynamic/contracts.ts') continue;
      addRepoFile(repoRel, repoRel.slice('src/'.length));
    }

    // Track generated asset modules so identical assets are emitted once.
    const emittedAssets = new Map<string, string>(); // key -> stageSrc-relative path
    let assetIndex = 0;
    const ensureAssetModule = async (diskPath: string, mode: 'text' | 'json') => {
      const key = `${mode}:${diskPath}`;
      const existing = emittedAssets.get(key);
      if (existing) return existing;
      const slug = basename(diskPath, extname(diskPath)).replace(/[^a-zA-Z0-9_-]/g, '_');
      const stageRel = `_assets/${++assetIndex}-${slug}.ts`;
      const dest = join(stageSrc, stageRel);
      await mkdir(dirname(dest), { recursive: true });
      if (mode === 'json') {
        const data = JSON.parse(await readFile(diskPath, 'utf8'));
        await writeFile(dest, `const data = ${JSON.stringify(data)};\nexport default data;\n`);
      } else {
        const text = await readFile(diskPath, 'utf8');
        await writeFile(dest, `const text: string = ${JSON.stringify(text)};\nexport default text;\n`);
      }
      emittedAssets.set(key, stageRel);
      return stageRel;
    };

    await mkdir(join(stageSrc, '_assets'), { recursive: true });
    await writeFile(
      join(stageSrc, '_assets/host-environment.ts'),
      'export const hostEnvironment = () => ({ ...process.env });\n',
    );

    for (const [repoRel, stageRel] of creatorFiles) {
      const absSource = join(root, repoRel);
      let content = await readFile(absSource, 'utf8');
      if (repoRel === 'src/backend/dynamic/runtime.ts') {
        content = content.replace("'./worker.ts'", "'./worker.js'");
      }

      // First collect all static text/raw/json asset imports asynchronously.
      const assetRewrites = new Map<string, string>();
      const importRegex = /(?:from|import)\s+(['"])([^'"]+)\1(\s+with\s*\{[^}]*\})?/g;
      for (const match of content.matchAll(importRegex)) {
        const spec = match[2];
        const assertion = match[3] ?? '';
        const isRaw = spec.endsWith('?raw');
        const isText = isRaw || assertion.includes("type: 'text'") || assertion.includes('type: "text"');
        const cleanSpec = isRaw ? spec.slice(0, -4) : spec;
        const isJson = !isText && cleanSpec.endsWith('.json');
        if (!isText && !isJson) continue;
        const resolved = cleanSpec.startsWith('#src/')
          ? join(root, 'src', cleanSpec.slice('#src/'.length))
          : resolve(dirname(absSource), cleanSpec);
        const assetStageRel = await ensureAssetModule(resolved, isJson ? 'json' : 'text');
        assetRewrites.set(spec, relativeImport(stageRel, assetStageRel));
      }

      const rewritten = rewriteSpecifiers(content, (spec) => {
        const assetTarget = assetRewrites.get(spec);
        if (assetTarget) return assetTarget;

        if (spec.startsWith('#src/')) {
          const target = spec.slice('#src/'.length);
          if (target === 'protocol/events.ts') return '@soytec/protocol';
          if (target === 'diagnostics.ts') return '@soytec/protocol/diagnostics';
          if (target.startsWith('protocol/')) {
            return `@soytec/protocol/${target.slice('protocol/'.length).replace(/\.ts$/, '')}`;
          }
          if (target.startsWith('runtime/')) {
            const sub = target.slice('runtime/'.length).replace(/\.(ts|tsx)$/, '');
            return `@soytec/runtime/${sub}`;
          }
          if (target === 'distribution/environment.ts' && repoRel === 'src/toolchain/prerequisites.ts') {
            return relativeImport(stageRel, '_assets/host-environment.ts');
          }
          if (runtimeExportMap[target]) return runtimeExportMap[target];
          const local = creatorFiles.get(`src/${target}`);
          if (local) return relativeImport(stageRel, local);
          throw new Error(`@soytec/creator unmapped #src import in ${repoRel}: ${spec}`);
        }

        if (spec.startsWith('.')) {
          const resolvedRel = posix(relative(root, resolve(dirname(absSource), spec)));
          if (resolvedRel.startsWith('src/')) {
            const target = resolvedRel.slice('src/'.length);
            if (target === 'distribution/environment.ts' && repoRel === 'src/toolchain/prerequisites.ts') {
            return relativeImport(stageRel, '_assets/host-environment.ts');
          }
          if (runtimeExportMap[target]) return runtimeExportMap[target];
          }
          const local = creatorFiles.get(resolvedRel);
          if (local) return relativeImport(stageRel, local);
        }

        return spec;
      });

      const dest = join(stageSrc, stageRel);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, rewritten);
    }

    await mkdir(join(stageSrc, 'backend/dynamic'), { recursive: true });
    await writeFile(
      join(stageSrc, 'backend/dynamic/contracts.ts'),
      "export * from '@soytec/runtime/dynamic/contracts';\n",
    );
    await mkdir(join(stageSrc, 'backend/multiplayer'), { recursive: true });
    await writeFile(
      join(stageSrc, 'backend/multiplayer/score-data.ts'),
      "export * from '@soytec/runtime/multiplayer/score-data';\n",
    );

    await writeFile(
      join(stageSrc, 'index.ts'),
      [
        "export { boilerplateFiles, creatorSkills, installCreatorSkills, upstream } from './creator/kit.ts';",
        "export { initializeGit, scaffold, ScaffoldInputError } from './creator/scaffold.ts';",
        "export { standaloneProject } from './toolchain/standalone-project.ts';",
        "export { publishProject, publicationStatus, PublishError, type PublishOptions } from './services/publish/publish.ts';",
        "export { checkSource, inspectProject, MAX_SOURCE_BYTES, regularFile, type PublishPlan } from './services/publish/project.ts';",
        "export { defaultTargets, projectIdentity, projectPublishingDefaults, projectSchema, recordingSchema, type Recording, type Targets } from './services/publish/config.ts';",
        "export { effectiveProject, readBinding, writeBinding } from './services/publish/binding.ts';",
        "export { builtConfiguration, builtRequirements, executableBytes } from './services/publish/artifact.ts';",
        "export { checkReportSchema } from './services/publish/check-report.ts';",
        "export { checkpoint, committedSource, inspectHistory } from './services/publish/git-source.ts';",
        "export { ASSET_LOCK, assetBytes, assetMime, importAsset, MAX_ASSET_BYTES, readAssets, saveAssets, validateAssets, type ManagedAsset } from './services/assets/assets.ts';",
        "export { relatedAssetHtml } from './services/assets/related.ts';",
        "export { graspOrigin, sourceGit, sourceUrls } from './services/grasp.ts';",
        "export { collaborationContext, propose, proposalAction, pushSource } from './services/collaboration/service.ts';",
        "export { createRemix, loadRemix, remixBytes } from './services/remix/remix.ts';",
        "export { AccountError, checkPubkey, defaultSignerRelays, type CreatorSigner, type Network } from './services/identity/signer.ts';",
        "export { studioSigningKinds, studioTemplate, verifyStudioSignature } from './services/identity/studio-channel.ts';",
        "export { workingDiff, workingTree } from './services/workshop-git.ts';",
        "export { backendIdentity, startBackend } from './backend/multiplayer/service.ts';",
        '',
      ].join('\n'),
    );

    const protocolDist = posix(relative(stage, join(root, 'packages/protocol/dist')));
    const runtimeDist = posix(relative(stage, join(root, 'packages/runtime/dist')));
    const tsconfig = {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        rootDir: './src',
        outDir: relative(stage, dist),
        types: ['bun'],
        paths: {
          '@soytec/protocol': [`./${protocolDist}/index.d.ts`],
          '@soytec/protocol/*': [`./${protocolDist}/*.d.ts`],
          '@soytec/runtime': [`./${runtimeDist}/index.d.ts`],
          '@soytec/runtime/nostr': [`./${runtimeDist}/nostr/nostr.d.ts`],
          '@soytec/runtime/*': [`./${runtimeDist}/*.d.ts`],
        },
      },
      include: ['src/**/*.ts'],
    };
    const tsconfigPath = join(stage, 'tsconfig.json');
    await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');
    await runTsc(tsconfigPath, '@soytec/creator');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function buildPackages() {
  await syncVersions();
  await buildProtocol();
  await buildRuntime();
  await buildCreator();
  await rm(cacheRoot, { recursive: true, force: true });
}

if (import.meta.main) {
  await buildPackages();
  console.log('Built @soytec/protocol, @soytec/runtime, and @soytec/creator.');
}
