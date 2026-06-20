import { describe, it, expect } from "vitest";
import { crc32, sha1Hex, sha256Hex } from "@/lib/core/hashing";
import { correctOverdump, overdumpCandidates } from "./overdump";
import type {
  SystemHandler,
  VerificationDB,
  VerificationHashes,
} from "@/lib/types";

const KB = 1024;

/** Minimal handler: real content hashes, verify = No-Intro DB lookup. */
const handler: Pick<SystemHandler, "computeHashes" | "verify"> = {
  async computeHashes(data) {
    const [sha1, sha256] = await Promise.all([sha1Hex(data), sha256Hex(data)]);
    return { crc32: crc32(data), sha1, sha256, size: data.length };
  },
  verify(hashes, db) {
    if (!db) return { matched: false, confidence: "none" };
    const entry = db.lookup(hashes);
    return entry
      ? { matched: true, entry, confidence: "exact" }
      : { matched: false, confidence: "none" };
  },
};

/** A DB that matches exactly one known SHA-1. */
function dbMatching(sha1: string): VerificationDB {
  return {
    systemId: "test",
    source: "test",
    entryCount: 1,
    lookup(h: VerificationHashes) {
      return h.sha1 === sha1
        ? { name: "Real Game", status: "verified" as const }
        : null;
    },
  };
}

const data = (n: number, seed = 7): Uint8Array => {
  const a = new Uint8Array(n);
  for (let i = 0; i < n; i++) a[i] = (i ^ (i >>> 7) ^ (i >>> 13) ^ seed) & 0xff;
  return a;
};
function mirrorOverdump(real: Uint8Array, total: number): Uint8Array {
  const out = new Uint8Array(total);
  out.set(real, 0);
  const t = total - real.length;
  out.set(real.subarray(real.length - t, real.length), real.length);
  return out;
}
function fillOverdump(real: Uint8Array, total: number, v: number): Uint8Array {
  const out = new Uint8Array(total);
  out.set(real, 0);
  out.fill(v, real.length);
  return out;
}
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

describe("overdumpCandidates", () => {
  it("finds the 3-in-4 fractional mirror point", () => {
    const over = mirrorOverdump(data(192 * KB), 256 * KB);
    expect(overdumpCandidates(over)).toContain(192 * KB);
  });
  it("finds a full power-of-two mirror", () => {
    const over = mirrorOverdump(data(128 * KB), 256 * KB);
    expect(overdumpCandidates(over)).toContain(128 * KB);
  });
  it("finds a trailing-fill boundary", () => {
    const over = fillOverdump(data(192 * KB), 256 * KB, 0xff);
    expect(overdumpCandidates(over)).toContain(192 * KB);
  });
  it("returns nothing for non-over-dumped data", () => {
    expect(overdumpCandidates(data(256 * KB))).toEqual([]);
  });
});

describe("correctOverdump", () => {
  it("trims a mirror over-dump to the No-Intro-matched size", async () => {
    const real = data(192 * KB);
    const over = mirrorOverdump(real, 256 * KB);
    const r = await correctOverdump(over, handler, dbMatching(await sha1Hex(real)));
    expect(r.content.length).toBe(192 * KB);
    expect(bytesEqual(r.content, real)).toBe(true);
    expect(r.trimmedFrom).toBe(256 * KB);
    expect(r.verification.matched).toBe(true);
  });

  it("leaves a full-match dump untouched", async () => {
    const real = data(192 * KB);
    const r = await correctOverdump(real, handler, dbMatching(await sha1Hex(real)));
    expect(r.content.length).toBe(192 * KB);
    expect(r.trimmedFrom).toBeUndefined();
    expect(r.verification.matched).toBe(true);
  });

  it("does not trim when no DAT is loaded", async () => {
    const over = mirrorOverdump(data(192 * KB), 256 * KB);
    const r = await correctOverdump(over, handler, null);
    expect(r.content.length).toBe(256 * KB);
    expect(r.trimmedFrom).toBeUndefined();
  });

  it("does not trim when nothing matches the DAT", async () => {
    const over = mirrorOverdump(data(192 * KB), 256 * KB);
    const r = await correctOverdump(over, handler, dbMatching("0".repeat(40)));
    expect(r.content.length).toBe(256 * KB);
    expect(r.trimmedFrom).toBeUndefined();
  });

  it("adopts the handler's suggestTrim size when geometry misses it", async () => {
    // 160 KB real size: the 96 KB tail is not a 1−1/2ⁿ fraction, so the
    // geometric candidate walk can't reach it. Only suggestTrim knows the size.
    const real = data(160 * KB);
    const total = 256 * KB;
    const over = new Uint8Array(total);
    over.set(real, 0);
    for (let i = real.length; i < total; i++) over[i] = (i * 31) & 0xff; // non-mirror, non-fill
    expect(overdumpCandidates(over)).not.toContain(160 * KB); // geometry misses

    const withSuggest: Pick<
      SystemHandler,
      "computeHashes" | "verify" | "suggestTrim"
    > = {
      ...handler,
      suggestTrim: (content) =>
        content.length > 160 * KB
          ? { size: 160 * KB, note: "test ladder size" }
          : null,
    };
    const r = await correctOverdump(over, withSuggest, dbMatching(await sha1Hex(real)));
    expect(r.content.length).toBe(160 * KB);
    expect(r.trimmedFrom).toBe(total);
    expect(r.verification.matched).toBe(true);
  });

  it("does NOT adopt the suggestTrim size when the DAT doesn't confirm it", async () => {
    // suggestTrim proposes a size, but it must never bypass No-Intro: with a DB
    // that matches nothing, the full dump is kept (the heuristic stays opt-in).
    const real = data(160 * KB);
    const total = 256 * KB;
    const over = new Uint8Array(total);
    over.set(real, 0);
    for (let i = real.length; i < total; i++) over[i] = (i * 31) & 0xff;
    const withSuggest: Pick<
      SystemHandler,
      "computeHashes" | "verify" | "suggestTrim"
    > = { ...handler, suggestTrim: () => ({ size: 160 * KB, note: "t" }) };

    const r = await correctOverdump(over, withSuggest, dbMatching("0".repeat(40)));
    expect(r.content.length).toBe(total);
    expect(r.trimmedFrom).toBeUndefined();
  });
});
