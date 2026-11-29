import { expect, test } from 'bun:test';
import { verifyPackages } from '../../scripts/verify-packages.ts';

test(
  'packed @soytec/{protocol,runtime,creator} packages preserve pure-ESM, browser-safety, Bun 1.3.8, and zero-#src boundaries',
  async () => {
    await expect(verifyPackages()).resolves.toBeUndefined();
  },
  60000,
);
