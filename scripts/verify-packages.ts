import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { buildPackages } from './build-packages.ts';

const root = resolve(import.meta.dir, '..');

const NODE_ONLY_MODULES = new Set([
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'repl',
  'sqlite',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
  'ws',
  'playwright',
  'playwright-core',
  '@playwright/test',
  'quickjs-emscripten',
  '@jitl/quickjs-singlefile-cjs-release-sync',
]);

// Bun 1.4+ APIs that must not appear in @soytec/creator (which runs on Bun 1.3.8 legacy-x64).
const BUN_14_ONLY_APIS = [
  /\bBun\.Archive\b/,
  /\bBun\.JSON5\b/,
  /\bBun\.JSONL\b/,
  /\bBun\.Markdown\b/,
  /\bBun\.Cron\b/,
  /\bBun\.Terminal\b/,
  /\bBun\.S3Client\b/,
  /\bBun\.RedisClient\b/,
  /\bBun\.s3\b/,
  /\bBun\.redis\b/,
  /\bBun\.sql\b/,
  /\bnode:sqlite\b/,
];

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

async function run(cmd: string[], cwd: string) {
  const child = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${cmd.join(' ')}\n${stdout}\n${stderr}`.trim());
  }
  return stdout.trim();
}

function assertBrowserSafe(pkgName: string, relFile: string, text: string) {
  const transpiler = new Bun.Transpiler({ loader: relFile.endsWith('.d.ts') ? 'ts' : 'js' });
  for (const entry of transpiler.scanImports(text)) {
    const spec = entry.path;
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    const rootPkg = bare.startsWith('@') ? bare.split('/').slice(0, 2).join('/') : bare.split('/')[0];
    if (spec.startsWith('node:') || spec.startsWith('bun:') || NODE_ONLY_MODULES.has(rootPkg)) {
      throw new Error(
        `Browser-safety violation in ${pkgName}/${relFile}: forbidden import "${spec}"`,
      );
    }
  }
  if (relFile.endsWith('.js')) {
    const forbidden = [
      /\bBun\.[A-Za-z_]/,
      /\bprocess\.(?:env|cwd|argv|exit|versions|platform|arch|execPath|stdout|stderr|stdin)\b/,
      /\b(?:node|bun):(?:fs|path|os|child_process|sqlite|crypto|net|tls|dns|http|https)\b/,
    ];
    for (const pattern of forbidden) {
      const match = pattern.exec(text);
      if (match) {
        throw new Error(
          `Browser-safety violation in ${pkgName}/${relFile}: forbidden runtime reference "${match[0]}"`,
        );
      }
    }
  }
}

function assertCreatorSafe(relFile: string, text: string) {
  const transpiler = new Bun.Transpiler({ loader: relFile.endsWith('.d.ts') ? 'ts' : 'js' });
  for (const entry of transpiler.scanImports(text)) {
    if (
      entry.path === 'playwright' ||
      entry.path === 'playwright-core' ||
      entry.path === '@playwright/test'
    ) {
      throw new Error(`@soytec/creator boundary violation in ${relFile}: imports "${entry.path}"`);
    }
  }
  for (const pattern of BUN_14_ONLY_APIS) {
    const match = pattern.exec(text);
    if (match) {
      throw new Error(
        `@soytec/creator Bun 1.3.8 compatibility violation in ${relFile}: uses "${match[0]}"`,
      );
    }
  }
}

export async function verifyPackages(options: { skipBuild?: boolean } = {}) {
  if (!options.skipBuild) await buildPackages();

  const work = await mkdtemp(join(tmpdir(), 'soyli-packages-verify-'));
  try {
    const packedDir = join(work, 'tarballs');
    const extractedDir = join(work, 'extracted');
    await mkdir(packedDir, { recursive: true });
    await mkdir(extractedDir, { recursive: true });

    const packages = ['protocol', 'runtime', 'creator'] as const;
    for (const pkg of packages) {
      const pkgDir = join(root, 'packages', pkg);
      const manifest = await Bun.file(join(pkgDir, 'package.json')).json();
      if (manifest.type !== 'module') throw new Error(`${manifest.name} must set "type": "module"`);
      if (manifest.license !== 'MIT') throw new Error(`${manifest.name} must set MIT license`);

      // Pack with `bun pm pack` into an isolated destination directory.
      await run([process.execPath, 'pm', 'pack', '--destination', packedDir, '--quiet'], pkgDir);
      const tgzName = `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`;
      const tgzPath = join(packedDir, tgzName);
      if (!(await Bun.file(tgzPath).exists())) {
        throw new Error(`Expected packed tarball ${tgzPath}`);
      }

      const unpack = join(extractedDir, pkg);
      await mkdir(unpack, { recursive: true });
      await run(['tar', '-xzf', tgzPath, '-C', unpack], work);
      const pkgRoot = join(unpack, 'package');

      // Verify required package metadata files are packed.
      for (const required of ['package.json', 'LICENSE', 'README.md']) {
        if (!(await Bun.file(join(pkgRoot, required)).exists())) {
          throw new Error(`${manifest.name} tarball is missing ${required}`);
        }
      }

      // Verify every declared export exists inside the packed tarball.
      for (const [subpath, target] of Object.entries(manifest.exports as Record<string, unknown>)) {
        const targets =
          typeof target === 'string'
            ? [target]
            : Object.values(target as Record<string, string>);
        for (const rel of targets) {
          if (!(await Bun.file(join(pkgRoot, rel)).exists())) {
            throw new Error(
              `${manifest.name} export "${subpath}" points to missing packed file "${rel}"`,
            );
          }
        }
      }

      // Scan every file in the packed tarball for #src/* leaks, raw loaders, and boundary rules.
      const declaredDeps = new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.optionalDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]);
      const files = await listFiles(pkgRoot);
      for (const file of files) {
        const rel = relative(pkgRoot, file);
        const text = await readFile(file, 'utf8');
        if (rel.startsWith('dist/') && text.includes('#src/')) {
          throw new Error(`Internal alias leak (#src/) in ${manifest.name}/${rel}`);
        }
        if ((rel.endsWith('.js') || rel.endsWith('.d.ts')) && /\?raw['"]/.test(text)) {
          throw new Error(`Unresolved ?raw specifier in ${manifest.name}/${rel}`);
        }
        if (
          (rel.endsWith('.js') || rel.endsWith('.d.ts')) &&
          /with\s*\{\s*type:\s*['"]text['"]\s*\}/.test(text)
        ) {
          throw new Error(`Non-standard text import attribute in ${manifest.name}/${rel}`);
        }
        if (rel.endsWith('.js')) {
          const transpiler = new Bun.Transpiler({ loader: 'js' });
          for (const entry of transpiler.scanImports(text)) {
            const spec = entry.path;
            if (spec.startsWith('.') || spec.startsWith('node:') || spec.startsWith('bun:')) continue;
            const depName = spec.startsWith('@')
              ? spec.split('/').slice(0, 2).join('/')
              : spec.split('/')[0];
            if (!declaredDeps.has(depName)) {
              throw new Error(
                `Undeclared external dependency "${depName}" imported by ${manifest.name}/${rel} ("${spec}")`,
              );
            }
          }
        }
        if ((rel.endsWith('.js') || rel.endsWith('.d.ts')) && (pkg === 'protocol' || pkg === 'runtime')) {
          assertBrowserSafe(manifest.name, rel, text);
        }
        if ((rel.endsWith('.js') || rel.endsWith('.d.ts')) && pkg === 'creator') {
          assertCreatorSafe(rel, text);
        }
      }
    }

    // Create an isolated external consumer directory linking external node_modules + packed @soytec/*.
    const consumer = join(work, 'consumer');
    const consumerModules = join(consumer, 'node_modules');
    await mkdir(join(consumerModules, '@soytec'), { recursive: true });
    for (const entry of await readdir(join(root, 'node_modules'))) {
      if (entry === '@soytec' || entry === '.bin') continue;
      await symlink(join(root, 'node_modules', entry), join(consumerModules, entry));
    }
    for (const pkg of packages) {
      await cp(join(extractedDir, pkg, 'package'), join(consumerModules, '@soytec', pkg), {
        recursive: true,
      });
    }

    await writeFile(
      join(consumer, 'package.json'),
      JSON.stringify({ name: 'soyli-package-consumer', private: true, type: 'module' }, null, 2),
    );

    // 1. Browser bundle test for @soytec/protocol + @soytec/runtime.
    const browserEntry = join(consumer, 'browser-check.ts');
    await writeFile(
      browserEntry,
      [
        "import { sha256, NAPPLET_KIND, gallerySearchSchema } from '@soytec/protocol';",
        "import { manifestArchetypes } from '@soytec/protocol/manifest';",
        "import { verifyIconBytes, iconDimensions } from '@soytec/protocol/icon';",
        "import { inspectInvoice } from '@soytec/protocol/invoice';",
        "import { isGame } from '@soytec/protocol/topics';",
        "import { DiagnosticError, redactDiagnostic } from '@soytec/protocol/diagnostics';",
        "import { PLAYER_ALLOW, PLAYER_CSP, PLAYER_SANDBOX, attachNappletHost, assertNappletHasNoFrame, assertNappletHasNoResourceHint, nappletPrelude, renderNappletRealmLock, NAPPLET_SHIM_PRELUDE, RUNTIME_DOMAINS, DOMAIN_METADATA, describeDomain } from '@soytec/runtime';",
        "import { NappletGamepad } from '@soytec/runtime/gamepad-session';",
        "import { LlmSession } from '@soytec/runtime/llm-contract';",
        "import { NappletTools } from '@soytec/runtime/webmcp/session';",
        "import { SettingsControl } from '@soytec/runtime/components/settings-panel';",
        "import { directoryPage } from '@soytec/runtime/multiplayer/directory';",
        "import { createGamepadInput } from '@soytec/runtime/input/gamepad';",
        "import { readRelayUrl } from '@soytec/runtime/nostr/relay-policy';",
        'export const checks = {',
        '  sha256, NAPPLET_KIND, gallerySearchSchema, manifestArchetypes, verifyIconBytes, iconDimensions,',
        '  inspectInvoice, isGame, DiagnosticError, redactDiagnostic, PLAYER_ALLOW, PLAYER_CSP, PLAYER_SANDBOX,',
        '  attachNappletHost, assertNappletHasNoFrame, assertNappletHasNoResourceHint, nappletPrelude,',
        '  renderNappletRealmLock, NAPPLET_SHIM_PRELUDE, RUNTIME_DOMAINS, DOMAIN_METADATA, describeDomain, NappletGamepad,',
        '  LlmSession, NappletTools, SettingsControl, directoryPage,',
        '  createGamepadInput, readRelayUrl,',
        '};',
        '',
      ].join('\n'),
    );
    const browserBuild = await Bun.build({
      entrypoints: [browserEntry],
      target: 'browser',
      format: 'esm',
    });
    if (!browserBuild.success) {
      throw new Error(`Browser bundle check failed:\n${browserBuild.logs.join('\n')}`);
    }

    // 2. Consumer runtime smoke script (exercises protocol, runtime, and creator).
    const smokeScript = join(consumer, 'smoke.ts');
    await writeFile(
      smokeScript,
      [
        "import { sha256, encodeAddress, decodeAddress } from '@soytec/protocol';",
        "import { manifestArchetypes } from '@soytec/protocol/manifest';",
        "import { isGame } from '@soytec/protocol/topics';",
        "import { DiagnosticError, redactDiagnostic } from '@soytec/protocol/diagnostics';",
        "import { PLAYER_ALLOW, PLAYER_CSP, PLAYER_SANDBOX, nappletPrelude, NAPPLET_SHIM_PRELUDE, RUNTIME_DOMAINS, describeDomain } from '@soytec/runtime';",
        "import { entryRef } from '@soytec/runtime/multiplayer/directory';",
        "import { creatorSkills, boilerplateFiles, standaloneProject, sourceUrls, projectSchema } from '@soytec/creator';",
        '',
        "const digest = await sha256('hello');",
        "if (digest.length !== 64) throw new Error('Invalid sha256 digest');",
        "const addr = encodeAddress({ kind: 35129, pubkey: 'a'.repeat(64), identifier: 'demo' });",
        "if (decodeAddress(addr).identifier !== 'demo') throw new Error('Address roundtrip failed');",
        "if (!manifestArchetypes({ tags: [['z', 'game']] }).includes('game')) throw new Error('Archetype parse failed');",
        "if (!isGame({ archetypes: ['game'], topics: [] })) throw new Error('isGame failed');",
        "if (!redactDiagnostic('nsec1' + 'a'.repeat(58)).includes('[private key redacted]')) throw new Error('Redaction failed');",
        "if (new DiagnosticError('TEST', 'msg').code !== 'TEST') throw new Error('DiagnosticError failed');",
        "if (!PLAYER_ALLOW.includes(\"gamepad 'none'\")) throw new Error('PLAYER_ALLOW missing gamepad denial');",
        "if (!PLAYER_CSP.includes(\"media-src 'none'\") || !PLAYER_CSP.includes(\"require-trusted-types-for 'script'\")) throw new Error('PLAYER_CSP missing NIP-5D hardening');",
        "if (PLAYER_SANDBOX !== 'allow-scripts') throw new Error('PLAYER_SANDBOX mismatch');",
        "if (!RUNTIME_DOMAINS.includes('gamepad') || !RUNTIME_DOMAINS.includes('llm') || !RUNTIME_DOMAINS.includes('count')) throw new Error('RUNTIME_DOMAINS incomplete');",
        "if (!describeDomain('count').supported || describeDomain('inc').supported || describeDomain('custom-x').label !== 'custom-x') throw new Error('describeDomain failed');",
        "const prelude = nappletPrelude(NAPPLET_SHIM_PRELUDE, undefined, 4);",
        "if (!prelude.includes('postPortMessage') || !prelude.includes('installNappletRealmLock') || !prelude.includes('webmcp')) throw new Error('Patched shim missing hardened runtime prelude');",
        "if (prelude.includes('soyFips') || prelude.includes('soyMouse')) throw new Error('Retired FIPS/mouse extensions still present in prelude');",
        "if (typeof entryRef.parse !== 'function') throw new Error('directory entryRef invalid');",
        'const skills = creatorSkills();',
        "if (skills['docs/napplet-fips.md'] || !skills['docs/napplet-webmcp.md'] || !skills['docs/napplet-controllers.md']) throw new Error('Creator skills mismatch');",
        "const files = boilerplateFiles('demo');",
        "if (!files['package.json']) throw new Error('Boilerplate files missing package.json');",
        "if (typeof standaloneProject !== 'function') throw new Error('standaloneProject missing');",
        "const urls = sourceUrls('https://grasp.example', 'a'.repeat(64), 'demo');",
        "if (!urls.clone.endsWith('/demo.git')) throw new Error('sourceUrls failed');",
        "if (!projectSchema.safeParse({ schema: 'space-local-project/v1', name: 'Demo', entry: 'index.html', previewId: crypto.randomUUID(), license: 'MIT' }).success) throw new Error('projectSchema failed');",
        "console.log('Consumer smoke OK on Bun ' + Bun.version);",
        '',
      ].join('\n'),
    );
    await run([process.execPath, smokeScript], consumer);

    // 3. TypeScript declaration check from the external consumer perspective (no root tsconfig!).
    const consumerTsconfig = join(consumer, 'tsconfig.json');
    await writeFile(
      consumerTsconfig,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: ['bun'],
          },
          include: ['browser-check.ts', 'smoke.ts'],
        },
        null,
        2,
      ),
    );
    const tsc = resolve(root, 'node_modules/.bin/tsc');
    await run([process.execPath, '--bun', tsc, '-p', consumerTsconfig], consumer);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await verifyPackages();
  console.log('Verified packed @soytec/protocol, @soytec/runtime, and @soytec/creator.');
}
