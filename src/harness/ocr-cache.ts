import type { OcrReading } from "@lloyal-labs/rig";

/** One observation's OCR work, started when the detail frame arrives and awaited only if a turn needs it. */
export interface OcrCacheEntry {
  readonly promise: Promise<OcrReading | null>;
  readonly startedAt: number;
  settledAt?: number;
  reading?: OcrReading | null;
  error?: string;
}

/** OCR work by detail digest; a reused detail reads the same settled entry. */
export type OcrCache = Map<string, OcrCacheEntry>;

export function reserveOcr(cache: OcrCache, digest: string): {
  entry: OcrCacheEntry;
  resolve: (reading: OcrReading | null) => void;
} {
  let resolve!: (reading: OcrReading | null) => void;
  const promise = new Promise<OcrReading | null>((done) => { resolve = done; });
  const entry: OcrCacheEntry = { promise, startedAt: Date.now() };
  cache.set(digest, entry);
  return { entry, resolve };
}
