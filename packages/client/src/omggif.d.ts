declare module "omggif" {
  export class GifReader {
    constructor(buf: Uint8Array);
    numFrames(): number;
    frameInfo(i: number): { x: number; y: number; width: number; height: number; delay: number; disposal: number };
    decodeAndBlitFrameRGBA(i: number, pixels: Uint8Array): void;
  }
  export class GifWriter {
    constructor(buf: Uint8Array | number[], width: number, height: number, opts?: { loop?: number; palette?: number[] });
    addFrame(x: number, y: number, w: number, h: number, indexed: ArrayLike<number>, opts?: { delay?: number; disposal?: number; transparent?: number; palette?: number[] }): number;
    end(): number;
  }
  const _default: { GifReader: typeof GifReader; GifWriter: typeof GifWriter };
  export default _default;
}
