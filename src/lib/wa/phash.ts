import phash from "sharp-phash";

/**
 * Perceptual hash (pHash, 64 bits) stored as 16 lowercase hex chars —
 * the same representation wa_register_movement compares with bit_count()
 * in SQL, so app-side and DB-side Hamming distances agree.
 */
export async function computePhash(image: Buffer): Promise<string> {
  const bits = await phash(image); // 64-char "0"/"1" string
  return binaryToHex(bits);
}

export function binaryToHex(bits: string): string {
  if (!/^[01]{64}$/.test(bits)) {
    throw new Error(`[wa] Unexpected phash format: ${bits.slice(0, 8)}…`);
  }
  let hex = "";
  for (let i = 0; i < 64; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

/** Hamming distance between two 16-char hex pHashes. */
export function hammingDistance(a: string, b: string): number {
  if (a.length !== 16 || b.length !== 16) {
    throw new Error("[wa] pHash must be 16 hex chars");
  }
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let xor = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (xor > 0) {
      distance += xor & 1;
      xor >>= 1;
    }
  }
  return distance;
}
