import { bech32 } from '@scure/base';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';

export function testInvoice(amount: number, preimage = new Uint8Array(32).fill(7), expiry = 3600) {
  const words = (n: number) => {
    const v: number[] = [];
    do {
      v.unshift(n % 32);
      n = Math.floor(n / 32);
    } while (n);
    return v;
  };
  const field = (tag: number, bytes: Uint8Array) => {
    const w = bech32.toWords(bytes);
    return [tag, Math.floor(w.length / 32), w.length % 32, ...w];
  };
  const stamp = words(Math.floor(Date.now() / 1000));
  while (stamp.length < 7) stamp.unshift(0);
  const x = words(expiry),
    prefix = `lnbc${amount * 10000}p`;
  const data = [
    ...stamp,
    ...field(1, sha256(preimage)),
    ...field(16, new Uint8Array(32).fill(9)),
    ...field(13, new TextEncoder().encode('Test mint only')),
    6,
    Math.floor(x.length / 32),
    x.length % 32,
    ...x,
  ];
  const padded = [...data];
  while (padded.length % 8) padded.push(0);
  const bytes = bech32.fromWords(padded).slice(0, Math.ceil((data.length * 5) / 8));
  const hash = sha256(new Uint8Array([...new TextEncoder().encode(prefix), ...bytes]));
  const sig = secp256k1.sign(hash, new Uint8Array(32).fill(1), {
    prehash: false,
    format: 'recovered',
  });
  return bech32.encode(
    prefix,
    [...data, ...bech32.toWords(new Uint8Array([...sig.slice(1), sig[0]]))],
    12000,
  );
}
