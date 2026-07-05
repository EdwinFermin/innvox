declare module "sharp-phash" {
  /** Returns a 64-character binary string ("0"/"1") perceptual hash. */
  function phash(image: Buffer): Promise<string>;
  export default phash;
}

declare module "sharp-phash/distance" {
  /** Hamming distance between two equal-length binary strings. */
  function distance(a: string, b: string): number;
  export default distance;
}
