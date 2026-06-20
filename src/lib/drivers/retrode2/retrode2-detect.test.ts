import { describe, it, expect } from "vitest";
import {
  ROM_EXTENSIONS,
  deriveTitle,
  extOf,
  findRomFile,
  findRomFiles,
  findSaveFile,
  stripExt,
} from "./retrode2-detect";

describe("extOf", () => {
  it("returns the lowercase extension without the dot", () => {
    expect(extOf("GAME.SFC")).toBe("sfc");
    expect(extOf("game.bin")).toBe("bin");
  });

  it("uses only the final extension when several dots are present", () => {
    expect(extOf("GAME.ABCD.sfc")).toBe("sfc");
  });

  it("returns empty string when there is no extension", () => {
    expect(extOf("README")).toBe("");
  });
});

describe("stripExt", () => {
  it("drops only the final extension", () => {
    expect(stripExt("GAME.SFC")).toBe("GAME");
    expect(stripExt("GAME.ABCD.sfc")).toBe("GAME.ABCD");
  });

  it("returns the name unchanged when there is no extension", () => {
    expect(stripExt("README")).toBe("README");
  });
});

describe("findRomFiles", () => {
  it("returns [] when there are no ROM files", () => {
    expect(findRomFiles([])).toEqual([]);
    expect(findRomFiles(["RETRODE.CFG", "GAME.SRM", "notes.txt"])).toEqual([]);
  });

  it("returns one entry for a single ROM with the right systemId", () => {
    expect(findRomFiles(["GAME.sfc"])).toEqual([
      { name: "GAME.sfc", systemId: "snes" },
    ]);
  });

  it("returns ALL entries when multiple ROM-extension files are present", () => {
    // A .sfc (snes) + a .bin (genesis) => two RomFile entries.
    const roms = findRomFiles(["SNESGAME.sfc", "MDGAME.bin"]);
    expect(roms).toEqual([
      { name: "SNESGAME.sfc", systemId: "snes" },
      { name: "MDGAME.bin", systemId: "genesis" },
    ]);
  });

  it("excludes the file whose extension equals sramExt", () => {
    // Without overriding sramExt, .srm is the default save extension and is
    // not a ROM_EXTENSIONS key, so it's filtered as a non-ROM anyway. The
    // load-bearing case is when the save extension collides with a ROM ext.
    const roms = findRomFiles(["GAME.bin", "GAME.smc"], "smc");
    expect(roms).toEqual([{ name: "GAME.bin", systemId: "genesis" }]);
  });

  it("maps extensions to systemIds via ROM_EXTENSIONS", () => {
    // Spot-check a representative entry from each system family.
    const samples: Array<[string, string]> = [
      ["a.sfc", "snes"],
      ["a.smc", "snes"],
      ["a.bin", "genesis"],
      ["a.gen", "genesis"],
      ["a.md", "genesis"],
      ["a.smd", "genesis"],
      ["a.z64", "n64"],
      ["a.n64", "n64"],
      ["a.v64", "n64"],
      ["a.gb", "gb"],
      ["a.gbc", "gbc"],
      ["a.gba", "gba"],
      ["a.sms", "sms"],
      ["a.gg", "gg"],
      ["a.a26", "atari2600"],
      ["a.vb", "vboy"],
      ["a.pce", "tg16"],
      ["a.huc", "tg16"],
    ];
    for (const [name, systemId] of samples) {
      const roms = findRomFiles([name]);
      expect(roms).toEqual([{ name, systemId }]);
      // …and the mapping comes straight from the exported table.
      expect(ROM_EXTENSIONS[extOf(name)]).toBe(systemId);
    }
  });

  it("does NOT recognize .nes — the Retrode 2 never dumped NES carts", () => {
    // NES was a removed firmware prototype; the device can't produce a .nes,
    // so a .nes on the volume is some other folder's file, not a cartridge.
    expect(findRomFiles(["Homebrew.nes"])).toEqual([]);
    expect(ROM_EXTENSIONS.nes).toBeUndefined();
  });

  it("is case-insensitive on the extension", () => {
    // FILE0001.SFC must still classify as snes despite the upper-case ext.
    expect(findRomFiles(["FILE0001.SFC"])).toEqual([
      { name: "FILE0001.SFC", systemId: "snes" },
    ]);
    // Upper-case save extension is still excluded by the lowercased compare.
    expect(findRomFiles(["GAME.BIN", "GAME.SMC"], "SMC")).toEqual([
      { name: "GAME.BIN", systemId: "genesis" },
    ]);
  });
});

describe("findRomFile", () => {
  it("returns the first match", () => {
    expect(findRomFile(["FIRST.sfc", "SECOND.bin"])).toEqual({
      name: "FIRST.sfc",
      systemId: "snes",
    });
  });

  it("returns null when there is no ROM file", () => {
    expect(findRomFile(["GAME.srm", "RETRODE.CFG"])).toBeNull();
  });
});

describe("findSaveFile", () => {
  it("matches the save by exact base name", () => {
    const names = ["GAME.ABCD.sfc", "GAME.ABCD.srm"];
    expect(findSaveFile(names, "GAME.ABCD.sfc")).toBe("GAME.ABCD.srm");
  });

  it("prefers the exact base over any other save on the volume", () => {
    // Two saves present; only the base-matching one may be returned.
    const names = ["GAME.ABCD.sfc", "OTHER.srm", "GAME.ABCD.srm"];
    expect(findSaveFile(names, "GAME.ABCD.sfc")).toBe("GAME.ABCD.srm");
  });

  it("falls back to the lone save only when there is exactly one ROM and one save", () => {
    // Base names differ (Retrode checksum suffix changed), but the volume is
    // unambiguous: one ROM, one save => attach it.
    const names = ["GAME.ABCD.sfc", "GAME.0000.srm"];
    expect(findSaveFile(names, "GAME.ABCD.sfc")).toBe("GAME.0000.srm");
  });

  it("does NOT cross-attach a different game's save with two carts each saved", () => {
    // Two ROMs + two saves, neither save's base matches the queried ROM.
    // Guessing here would flash the wrong bytes back, so it must be null.
    const names = ["A.1111.sfc", "A.9999.srm", "B.2222.bin", "B.8888.srm"];
    expect(findSaveFile(names, "A.1111.sfc")).toBeNull();
  });

  it("still returns the exact save when two ROMs are present", () => {
    const names = ["A.1111.sfc", "A.1111.srm", "B.2222.bin"];
    expect(findSaveFile(names, "A.1111.sfc")).toBe("A.1111.srm");
  });

  it("returns null when there is no save at all", () => {
    expect(findSaveFile(["GAME.sfc"], "GAME.sfc")).toBeNull();
  });

  it("does not fall back when one ROM but multiple saves exist", () => {
    // One ROM, two saves => ambiguous, and no exact base match => null.
    const names = ["GAME.ABCD.sfc", "X.srm", "Y.srm"];
    expect(findSaveFile(names, "GAME.ABCD.sfc")).toBeNull();
  });

  it("honors a custom sramExt and is case-insensitive on it", () => {
    const names = ["GAME.ABCD.sfc", "GAME.ABCD.SAV"];
    expect(findSaveFile(names, "GAME.ABCD.sfc", "sav")).toBe("GAME.ABCD.SAV");
  });
});

describe("deriveTitle", () => {
  it("strips the extension", () => {
    expect(deriveTitle("Plain.sfc")).toBe("Plain");
  });

  it("strips a trailing 4-hex checksum segment", () => {
    expect(deriveTitle("GAME.ABCD.sfc")).toBe("GAME");
    expect(deriveTitle("My Game.1f3e.bin")).toBe("My Game");
  });

  it("leaves a non-hex trailing segment intact", () => {
    // "GHIJ" is not 4 hex digits, so it is part of the title.
    expect(deriveTitle("GAME.GHIJ.sfc")).toBe("GAME.GHIJ");
    // Wrong length (not exactly 4) is also kept.
    expect(deriveTitle("GAME.ABC.sfc")).toBe("GAME.ABC");
    expect(deriveTitle("GAME.ABCDE.sfc")).toBe("GAME.ABCDE");
  });

  it("returns the bare name when there is no checksum or extension", () => {
    expect(deriveTitle("README")).toBe("README");
  });
});
