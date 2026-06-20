import type { SystemId } from "@/lib/types";

/**
 * Maps the file extensions the Retrode 2 writes to nabu systemIds. The actual
 * extension is configurable per-system in RETRODE.CFG (`*RomExt`), but these
 * are the defaults plus common aliases.
 */
export const ROM_EXTENSIONS: Record<string, SystemId> = {
  sfc: "snes",
  smc: "snes",
  bin: "genesis",
  gen: "genesis",
  md: "genesis",
  smd: "genesis",
  z64: "n64",
  n64: "n64",
  v64: "n64",
  gb: "gb",
  gbc: "gbc",
  gba: "gba",
  sms: "sms",
  gg: "gg",
  a26: "atari2600",
  vb: "vboy",
  pce: "tg16",
  huc: "tg16",
  // N64 Controller Pak ("Mempak") — a standalone 32 KB memory accessory the
  // Retrode dumps as its own file (not a cartridge ROM, not a cart save).
  mpk: "n64_controller_pak",
};

/**
 * systemIds the Retrode 2 driver can fully process today (i.e. nabu has a
 * SystemHandler for them). Extended as handlers for SNES/Genesis/N64/SMS land.
 */
export const SUPPORTED_SYSTEMS = new Set<SystemId>([
  "gb",
  "gbc",
  "gba",
  "snes",
  "genesis",
  "n64",
  "sms",
  "gg",
  "n64_controller_pak",
  "vboy",
  "atari2600",
]);

// TODO(voltage-hint): the Retrode 2 has a MANUAL cartridge-voltage switch
// (defaults to 5V; must be flipped to 3.3V for GBA & N64 — the adapters are
// passive, and the wrong voltage risks cart damage). The firmware does NOT
// expose the switch position (no RETRODE.CFG key, no status file, no sense
// line), so we can't show the CURRENT setting — but we could surface per-system
// GUIDANCE: a SYSTEM_VOLTAGE map (systemId → "3.3V" | "5V") rendered as a
// caution line on the GBA/N64 result cards ("needs 3.3V — set the switch").
// Deferred 2026-06-18.

export interface RomFile {
  name: string;
  systemId: SystemId;
}

/** Lowercase extension of a filename, without the dot. */
export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

/** Filename without its final extension. */
export function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? name : name.slice(0, i);
}

/**
 * All cartridge ROM files among directory entries (excludes the save). The
 * Retrode 2 has two live slots (SNES + Genesis) plus adapters, so the volume
 * can carry more than one ROM at once — return every candidate and let the
 * caller pick, rather than silently grabbing whichever the FS enumerates first.
 */
export function findRomFiles(names: string[], sramExt = "srm"): RomFile[] {
  const save = sramExt.toLowerCase();
  return names
    .filter((n) => {
      const e = extOf(n);
      return e in ROM_EXTENSIONS && e !== save;
    })
    .map((n) => ({ name: n, systemId: ROM_EXTENSIONS[extOf(n)] }));
}

/** The first cartridge ROM file, or null. Convenience over {@link findRomFiles}. */
export function findRomFile(names: string[], sramExt = "srm"): RomFile | null {
  return findRomFiles(names, sramExt)[0] ?? null;
}

/**
 * The save file belonging to a specific ROM, by exact base-name match.
 *
 * The lone-file fallback (accept "the only save on the volume" when the base
 * doesn't match) fires ONLY when the volume is unambiguous — exactly one ROM
 * and exactly one save. With two carts inserted there are multiple ROMs/saves,
 * and guessing could attach the wrong game's save; on the write path that would
 * flash the wrong bytes back to a cartridge. When in doubt, return null.
 */
export function findSaveFile(
  names: string[],
  romName: string,
  sramExt = "srm",
): string | null {
  const ext = sramExt.toLowerCase();
  const base = stripExt(romName);
  const exact = names.find((n) => extOf(n) === ext && stripExt(n) === base);
  if (exact) return exact;
  const roms = findRomFiles(names, ext);
  const saves = names.filter((n) => extOf(n) === ext);
  return roms.length === 1 && saves.length === 1 ? saves[0] : null;
}

/** Derive a display title from a Retrode filename `<title>.<CHK>.<ext>`. */
export function deriveTitle(name: string): string {
  let base = stripExt(name); // drop .ext
  const i = base.lastIndexOf(".");
  if (i >= 0 && /^[0-9A-Fa-f]{4}$/.test(base.slice(i + 1))) {
    base = base.slice(0, i); // drop the .CHK checksum segment
  }
  return base;
}
