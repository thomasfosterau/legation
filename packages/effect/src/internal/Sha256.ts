/**
 * SHA-256 (FIPS 180-4), synchronous. Row versions are computed inside pure functions, where Web
 * Crypto's asynchronous digest cannot be awaited, and this package imports no runtime's own.
 */

// Block words and working variables in typed arrays, not an Effect collection: this runs over every
// row a pull evaluates.
const keys = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (word: number, by: number): number => (word >>> by) | (word << (32 - by));

/** `message` with its padding: a 1 bit, zeros, and its length in bits, to a multiple of 64 bytes. */
const padded = (message: Uint8Array): DataView => {
  const bytes = new Uint8Array(((message.length + 8) >>> 6) * 64 + 64);
  bytes.set(message);
  bytes[message.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(bytes.length - 8, Math.floor(message.length / 0x20000000));
  view.setUint32(bytes.length - 4, message.length << 3);
  return view;
};

/** The 32-byte SHA-256 digest of `message`. */
export const digest = (message: Uint8Array): Uint8Array => {
  const input = padded(message);
  const weights = new Uint32Array(64);
  const at = (index: number): number => weights[index] ?? 0;
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  for (let block = 0; block < input.byteLength; block += 64) {
    for (let index = 0; index < 16; index++) weights[index] = input.getUint32(block + index * 4);
    for (let index = 16; index < 64; index++) {
      const xValue = at(index - 15);
      const yValue = at(index - 2);
      const s0 = rotr(xValue, 7) ^ rotr(xValue, 18) ^ (xValue >>> 3);
      const s1 = rotr(yValue, 17) ^ rotr(yValue, 19) ^ (yValue >>> 10);
      weights[index] = at(index - 16) + s0 + at(index - 7) + s1;
    }
    let currentH0 = h0;
    let currentH1 = h1;
    let currentH2 = h2;
    let currentH3 = h3;
    let currentH4 = h4;
    let currentH5 = h5;
    let currentH6 = h6;
    let currentH7 = h7;
    for (let index = 0; index < 64; index++) {
      const s1 = rotr(currentH4, 6) ^ rotr(currentH4, 11) ^ rotr(currentH4, 25);
      const t1 =
        (currentH7 +
          s1 +
          ((currentH4 & currentH5) ^ (~currentH4 & currentH6)) +
          (keys[index] ?? 0) +
          at(index)) |
        0;
      const s0 = rotr(currentH0, 2) ^ rotr(currentH0, 13) ^ rotr(currentH0, 22);
      const t2 =
        (s0 + ((currentH0 & currentH1) ^ (currentH0 & currentH2) ^ (currentH1 & currentH2))) | 0;
      currentH7 = currentH6;
      currentH6 = currentH5;
      currentH5 = currentH4;
      currentH4 = (currentH3 + t1) | 0;
      currentH3 = currentH2;
      currentH2 = currentH1;
      currentH1 = currentH0;
      currentH0 = (t1 + t2) | 0;
    }
    h0 = (h0 + currentH0) | 0;
    h1 = (h1 + currentH1) | 0;
    h2 = (h2 + currentH2) | 0;
    h3 = (h3 + currentH3) | 0;
    h4 = (h4 + currentH4) | 0;
    h5 = (h5 + currentH5) | 0;
    h6 = (h6 + currentH6) | 0;
    h7 = (h7 + currentH7) | 0;
  }
  const out = new DataView(new ArrayBuffer(32));
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((word, index) => out.setInt32(index * 4, word));
  return new Uint8Array(out.buffer);
};
