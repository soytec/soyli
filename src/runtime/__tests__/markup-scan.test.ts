import { expect, test } from 'bun:test';
import {
  assertNappletHasNoFrame,
  assertNappletHasNoResourceHint,
  nappletMarkupHasFrame,
  nappletMarkupHasResourceHint,
} from '../markup-scan.ts';
import { PLAYER_CSP, verifiedDocument } from '../artifact.ts';
import { sha256 } from '#src/protocol/artifact.ts';

test('static markup scanner flags every nested browsing context element and ignores script strings', () => {
  for (const tag of ['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe']) {
    expect(nappletMarkupHasFrame(`<!doctype html><${tag}></${tag}>`)).toBe(true);
    expect(nappletMarkupHasFrame(`<!doctype html><${tag.toUpperCase()} src="about:blank">`)).toBe(
      true,
    );
    expect(() => assertNappletHasNoFrame(`<template><${tag}></${tag}></template>`)).toThrow(
      /nested browsing context/,
    );
  }
  expect(
    nappletMarkupHasFrame(
      '<!doctype html><script>const probe = "<iframe srcdoc=x></iframe>";</script><p>Safe</p>',
    ),
  ).toBe(false);
  expect(nappletMarkupHasFrame('<!doctype html><!-- <iframe></iframe> --><main>Hi</main>')).toBe(
    false,
  );
  expect(nappletMarkupHasFrame('<!doctype html><textarea><iframe/></textarea>')).toBe(false);
});

test('static markup scanner flags dns-prefetch, preconnect, and prerender hints while allowing safe links', () => {
  for (const rel of ['dns-prefetch', 'preconnect', 'prerender', 'PRECONNECT', 'icon dns-prefetch']) {
    expect(
      nappletMarkupHasResourceHint(`<!doctype html><link rel="${rel}" href="https://a.example">`),
    ).toBe(true);
    expect(() =>
      assertNappletHasNoResourceHint(`<head><link href="https://a.example" rel="${rel}"></head>`),
    ).toThrow(/resource-hint/);
  }
  expect(
    nappletMarkupHasResourceHint(
      '<!doctype html><link rel="icon" href="data:,"><link rel="stylesheet" href="data:,"><script>const x = "<link rel=dns-prefetch>";</script>',
    ),
  ).toBe(false);
});

test('verifiedDocument enforces hardened PLAYER_CSP and refuses static frame or hint markup', async () => {
  expect(PLAYER_CSP).toContain("media-src 'none'");
  expect(PLAYER_CSP).toContain("child-src 'none'");
  expect(PLAYER_CSP).toContain("manifest-src 'none'");
  expect(PLAYER_CSP).toContain("font-src data: blob:");
  expect(PLAYER_CSP).toContain("require-trusted-types-for 'script'; trusted-types default");

  const safeBytes = new TextEncoder().encode('<!doctype html><p>ok</p>');
  const doc = await verifiedDocument(safeBytes, await sha256(safeBytes));
  expect(doc).toContain(`content="${PLAYER_CSP}"`);

  const badFrame = new TextEncoder().encode('<!doctype html><iframe srcdoc="x"></iframe>');
  await expect(verifiedDocument(badFrame, await sha256(badFrame))).rejects.toThrow(
    /nested browsing context/,
  );

  const badHint = new TextEncoder().encode(
    '<!doctype html><link rel="preconnect" href="https://evil.example">',
  );
  await expect(verifiedDocument(badHint, await sha256(badHint))).rejects.toThrow(/resource-hint/);
});
