import { describe, it, expect } from "vitest";
import { Retrode2Driver } from "./retrode2-driver";
import type { DirectoryTransport } from "@/lib/transport/directory-transport";
import type { ReadConfig, SystemId } from "@/lib/types";

// ── Fake volume ──────────────────────────────────────────────────────────────
// A lightweight in-memory stand-in for DirectoryTransport, backed by a
// filename→bytes map. Only the surface the driver actually touches is
// implemented: listFiles, readFile(name, onProgress?), readText, writeFile,
// hasFile, and `directory.getFileHandle(name).getFile().size`.

interface ProgressTick {
  read: number;
  total: number;
}

class FakeVolume {
  readonly files = new Map<string, Uint8Array>();
  /** Records every (read,total) the driver's readROM streamed through. */
  readonly progress: ProgressTick[] = [];

  put(name: string, bytes: Uint8Array | string): void {
    this.files.set(
      name,
      typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
    );
  }

  remove(name: string): void {
    this.files.delete(name);
  }

  /** A `DirectoryTransport`-shaped object the driver can be constructed with. */
  asTransport(): DirectoryTransport {
    const files = this.files;
    const progress = this.progress;
    const fake = {
      get directory() {
        return {
          getFileHandle(name: string) {
            if (!files.has(name)) {
              return Promise.reject(new Error(`NotFoundError: ${name}`));
            }
            return Promise.resolve({
              getFile() {
                return Promise.resolve({ size: files.get(name)!.length });
              },
            });
          },
        };
      },
      listFiles(): Promise<string[]> {
        return Promise.resolve([...files.keys()]);
      },
      hasFile(name: string): Promise<boolean> {
        return Promise.resolve(files.has(name));
      },
      readFile(
        name: string,
        onProgress?: (read: number, total: number) => void,
      ): Promise<Uint8Array> {
        const data = files.get(name);
        if (!data) return Promise.reject(new Error(`NotFoundError: ${name}`));
        // Mimic the real transport's chunked progress reporting: hand the
        // bytes back in a couple of slices so onProgress fires more than once.
        if (onProgress) {
          const mid = Math.floor(data.length / 2);
          onProgress(mid, data.length);
          onProgress(data.length, data.length);
          progress.push({ read: mid, total: data.length });
          progress.push({ read: data.length, total: data.length });
        }
        return Promise.resolve(data);
      },
      readText(name: string): Promise<string> {
        const data = files.get(name);
        if (!data) return Promise.reject(new Error(`NotFoundError: ${name}`));
        return Promise.resolve(new TextDecoder().decode(data));
      },
      writeFile(name: string, data: Uint8Array | string): Promise<void> {
        files.set(
          name,
          typeof data === "string" ? new TextEncoder().encode(data) : data,
        );
        return Promise.resolve();
      },
    };
    return fake as unknown as DirectoryTransport;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function bytes(...vals: number[]): Uint8Array {
  return Uint8Array.from(vals);
}

/** Byte-equality without the pathological cost of toEqual on big arrays. */
function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(
        `byte mismatch at ${i}: got ${actual[i]}, expected ${expected[i]}`,
      );
    }
  }
}

function readConfig(systemId: SystemId): ReadConfig {
  return { systemId, params: {} };
}

/** Drives the driver and collects every onLog message it emits. */
function withLogs(driver: Retrode2Driver): { level: string; message: string }[] {
  const logs: { level: string; message: string }[] = [];
  driver.on("onLog", (message, level) => logs.push({ message, level }));
  return logs;
}

/** The active selection's filename, via the `active` flag on detectedRoms. */
function activeName(driver: Retrode2Driver): string | null {
  return driver.detectedRoms.find((r) => r.active)?.name ?? null;
}

const SNES_ROM = "Game.ABCD.sfc";
const GEN_ROM = "Other.1234.bin";

describe("Retrode2Driver — single cartridge", () => {
  it("detectSystem returns the ROM's system + cartInfo and selects it", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4, 5, 6, 7, 8));
    const driver = new Retrode2Driver(vol.asTransport());

    const result = await driver.detectSystem();
    expect(result).not.toBeNull();
    expect(result!.systemId).toBe("snes");
    expect(result!.unsupported).toBeUndefined();
    expect(result!.cartInfo.romSize).toBe(8);
    expect(result!.cartInfo.summary).toContain(SNES_ROM);
    // No title on cartInfo: the synthesized filename must not feed the naming
    // layer (output names come from the header/CRC). The filename-derived title
    // survives only as DISPLAY metadata on detectedRoms below.
    expect(result!.cartInfo.title).toBeUndefined();

    expect(driver.detectedRoms).toHaveLength(1);
    expect(driver.detectedRoms[0].name).toBe(SNES_ROM);
    expect(driver.detectedRoms[0].systemId).toBe("snes");
    expect(driver.detectedRoms[0].title).toBe("Game"); // display only
    expect(driver.detectedRoms[0].label).toBe("Super Nintendo");
    expect(driver.detectedRoms[0].supported).toBe(true);

    expect(activeName(driver)).toBe(SNES_ROM);
  });

  it("does not log the multi-cart warning with a single ROM", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(0, 0));
    const driver = new Retrode2Driver(vol.asTransport());
    const logs = withLogs(driver);

    await driver.detectSystem();
    expect(logs.some((l) => l.level === "warn")).toBe(false);
  });
});

describe("Retrode2Driver — save (SRAM) detection", () => {
  // The save file shares the ROM's base name (Game.ABCD) with the .srm ext.
  const SNES_SAVE = "Game.ABCD.srm";

  it("reports saveSize + saveType when a matching save is on the volume", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    vol.put(SNES_SAVE, new Uint8Array(2048));
    const driver = new Retrode2Driver(vol.asTransport());

    const result = await driver.detectSystem();
    // saveSize is the gate that makes the shared pipeline auto-back-up the save.
    expect(result!.cartInfo.saveSize).toBe(2048);
    expect(result!.cartInfo.saveType).toBe("SRAM");
  });

  it("leaves saveSize unset when no save file is present (ROM-only)", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    const driver = new Retrode2Driver(vol.asTransport());

    const result = await driver.detectSystem();
    expect(result!.cartInfo.saveSize).toBeUndefined();
    expect(result!.cartInfo.saveType).toBeUndefined();
  });
});

describe("Retrode2Driver — two cartridges", () => {
  function loaded(): { vol: FakeVolume; driver: Retrode2Driver } {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    vol.put(GEN_ROM, bytes(9, 8, 7, 6, 5));
    return { vol, driver: new Retrode2Driver(vol.asTransport()) };
  }

  it("lists BOTH roms with name/systemId/label/supported", async () => {
    const { driver } = loaded();
    await driver.detectSystem();

    const roms = driver.detectedRoms;
    expect(roms).toHaveLength(2);
    const byName = Object.fromEntries(roms.map((r) => [r.name, r]));

    expect(byName[SNES_ROM].systemId).toBe("snes");
    expect(byName[SNES_ROM].label).toBe("Super Nintendo");
    expect(byName[SNES_ROM].supported).toBe(true);

    expect(byName[GEN_ROM].systemId).toBe("genesis");
    expect(byName[GEN_ROM].label).toBe("Genesis / Mega Drive");
    expect(byName[GEN_ROM].supported).toBe(true);
  });

  it("defaults the active ROM to the first candidate", async () => {
    const { driver } = loaded();
    const result = await driver.detectSystem();
    expect(result!.systemId).toBe("snes");
    expect(activeName(driver)).toBe(SNES_ROM);
  });

  it("logs a warning naming both files when two carts are present", async () => {
    const { driver } = loaded();
    const logs = withLogs(driver);

    await driver.detectSystem();
    const warn = logs.find((l) => l.level === "warn");
    expect(warn).toBeDefined();
    expect(warn!.message).toContain(SNES_ROM);
    expect(warn!.message).toContain(GEN_ROM);
  });

  it("selectRom switches the active cart; detect* reflect the choice", async () => {
    const { driver } = loaded();
    await driver.detectSystem(); // defaults to SNES

    driver.selectRom(GEN_ROM);
    const result = await driver.detectSystem();
    expect(result!.systemId).toBe("genesis");
    expect(activeName(driver)).toBe(GEN_ROM);

    const cart = await driver.detectCartridge("genesis");
    expect(cart).not.toBeNull();
    expect(cart!.summary).toContain(GEN_ROM);
    expect(cart!.romSize).toBe(5);
  });

  it("scanRoms returns every ROM for the auto-load-all flow", async () => {
    const { driver } = loaded();
    const roms = await driver.scanRoms();
    expect(roms.map((r) => r.name).sort()).toEqual([GEN_ROM, SNES_ROM].sort());
  });
});

describe("Retrode2Driver — volumeSignature (change detection)", () => {
  it("includes file sizes, so a same-name re-dump and a new file both move it", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    const driver = new Retrode2Driver(vol.asTransport());

    const before = await driver.volumeSignature();
    expect(before).toContain(SNES_ROM);

    // Same filename, new length — what a forceSize re-dump produces.
    vol.put(SNES_ROM, bytes(1, 2, 3, 4, 5, 6, 7, 8));
    const afterResize = await driver.volumeSignature();
    expect(afterResize).not.toBe(before);

    // A new file (cart inserted) also moves it.
    vol.put(GEN_ROM, bytes(9, 9));
    const afterAdd = await driver.volumeSignature();
    expect(afterAdd).not.toBe(afterResize);
    expect(afterAdd).toContain(GEN_ROM);
  });
});

describe("Retrode2Driver — stale-cache revalidation on cart removal", () => {
  it("drops the active selection when its file is gone, and readROM throws", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    vol.put(GEN_ROM, bytes(5, 6, 7));
    const driver = new Retrode2Driver(vol.asTransport());

    driver.selectRom(GEN_ROM);
    expect((await driver.detectSystem())!.systemId).toBe("genesis");
    expect(activeName(driver)).toBe(GEN_ROM);

    // Cart removed: its file disappears from the volume.
    vol.remove(GEN_ROM);

    const after = await driver.detectSystem();
    // The active selection no longer points at the gone file; detect now
    // falls back to the remaining cart rather than serving stale state.
    expect(after).not.toBeNull();
    expect(after!.systemId).toBe("snes");
    expect(activeName(driver)).toBe(SNES_ROM);

    // A read for the removed system has no matching ROM and must throw.
    await expect(driver.readROM(readConfig("genesis"))).rejects.toThrow(
      /No matching ROM/,
    );
  });

  it("detectSystem returns null once the volume holds no ROMs", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    const driver = new Retrode2Driver(vol.asTransport());

    expect((await driver.detectSystem())!.systemId).toBe("snes");
    vol.remove(SNES_ROM);

    expect(await driver.detectSystem()).toBeNull();
    expect(activeName(driver)).toBeNull();
  });

  it("findRom re-scans per call: readROM after a swap with no detectSystem throws", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    vol.put(GEN_ROM, bytes(5, 6, 7));
    const driver = new Retrode2Driver(vol.asTransport());
    driver.selectRom(GEN_ROM);
    await driver.detectSystem(); // active = genesis

    // Cart pulled; NO detectSystem() between the removal and the read, so it is
    // findRom's OWN per-call scan() (not detectSystem's) that must catch it.
    vol.remove(GEN_ROM);
    await expect(driver.readROM(readConfig("genesis"))).rejects.toThrow(
      /No matching ROM/,
    );
  });
});

describe("Retrode2Driver — unsupported system", () => {
  it("flags a cart the device can produce but nabu can't yet process", async () => {
    const vol = new FakeVolume();
    // TG16 / PC Engine is in the .25a firmware's forceSystem tokens (the device
    // can dump it with the adapter), but nabu has no tg16 SystemHandler yet
    // (RetroSpector doesn't cover it, so it wasn't ported).
    vol.put("Homebrew.0000.pce", bytes(1, 2, 3, 4)); // tg16 ∉ SUPPORTED_SYSTEMS
    const driver = new Retrode2Driver(vol.asTransport());

    const result = await driver.detectSystem();
    expect(result).not.toBeNull();
    expect(result!.systemId).toBe("tg16");
    expect(result!.unsupported).toBeDefined();
    expect(result!.unsupported!.reason).toContain("Homebrew.0000.pce");
  });
});

describe("Retrode2Driver — readROM", () => {
  it("streams the file bytes back and fires onProgress", async () => {
    const vol = new FakeVolume();
    const payload = bytes(10, 20, 30, 40, 50, 60);
    vol.put(SNES_ROM, payload);
    const driver = new Retrode2Driver(vol.asTransport());
    const progress: number[] = [];
    driver.on("onProgress", (p) => {
      expect(p.phase).toBe("rom");
      expect(p.totalBytes).toBe(payload.length);
      progress.push(p.bytesRead);
    });

    const data = await driver.readROM(readConfig("snes"));
    expectBytesEqual(data, payload);

    expect(progress.length).toBeGreaterThan(1);
    expect(progress[progress.length - 1]).toBe(payload.length);
    // Final fraction should reach 1.
    expect(vol.progress[vol.progress.length - 1].read).toBe(payload.length);
  });
});

describe("Retrode2Driver — writeSave targets THIS rom's base, never the fallback", () => {
  it("writes the SNES save to <snesbase>.srm, leaving the Genesis save alone", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    vol.put(GEN_ROM, bytes(5, 6, 7, 8));
    const snesSave = "Game.ABCD.srm";
    const genSave = "Other.1234.srm";
    vol.put(snesSave, bytes(0xaa, 0xaa));
    vol.put(genSave, bytes(0xbb, 0xbb));
    const driver = new Retrode2Driver(vol.asTransport());

    const newSnes = bytes(0x11, 0x22, 0x33);
    await driver.writeSave(newSnes, readConfig("snes"));

    // SNES save rewritten; Genesis save untouched (no lone-file misfire).
    expectBytesEqual(vol.files.get(snesSave)!, newSnes);
    expectBytesEqual(vol.files.get(genSave)!, bytes(0xbb, 0xbb));
  });

  it("derives <rombase>.<sramExt> when no save file exists yet", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    vol.put(GEN_ROM, bytes(5, 6, 7, 8));
    const driver = new Retrode2Driver(vol.asTransport());

    const payload = bytes(7, 7, 7, 7);
    await driver.writeSave(payload, readConfig("genesis"));

    // Target derived from the Genesis ROM base, default srm extension.
    const expected = "Other.1234.srm";
    expect(vol.files.has(expected)).toBe(true);
    expectBytesEqual(vol.files.get(expected)!, payload);
    // The SNES base never got a save.
    expect(vol.files.has("Game.ABCD.srm")).toBe(false);
  });

  it("ignores a lone NON-matching save and writes the derived name instead", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    // Exactly one ROM + one save whose base does NOT match — the only case
    // findSaveFile's lone-fallback would fire. writeSave must NOT reuse it
    // (flashing a different game's save back to the cart would corrupt it).
    const leftover = "Leftover.9999.srm";
    vol.put(leftover, bytes(0xcc, 0xcc));
    const driver = new Retrode2Driver(vol.asTransport());

    const payload = bytes(0x42, 0x42, 0x42);
    await driver.writeSave(payload, readConfig("snes"));

    expect(vol.files.has("Game.ABCD.srm")).toBe(true);
    expectBytesEqual(vol.files.get("Game.ABCD.srm")!, payload);
    expectBytesEqual(vol.files.get(leftover)!, bytes(0xcc, 0xcc)); // untouched
  });
});

describe("Retrode2Driver — readSave", () => {
  it("returns the matching save's bytes", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    const save = bytes(0xde, 0xad, 0xbe, 0xef);
    vol.put("Game.ABCD.srm", save);
    const driver = new Retrode2Driver(vol.asTransport());

    const out = await driver.readSave(readConfig("snes"));
    expectBytesEqual(out, save);
  });

  it("throws when no save file exists for the cartridge", async () => {
    const vol = new FakeVolume();
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    const driver = new Retrode2Driver(vol.asTransport());

    await expect(driver.readSave(readConfig("snes"))).rejects.toThrow(
      /No save file/,
    );
  });

  it("reads sramExt case-insensitively from the config header", async () => {
    const vol = new FakeVolume();
    // Uppercase key — the config layer keys by original case, so a naive
    // values["sramExt"] lookup would miss it and fall back to "srm".
    vol.put("RETRODE.CFG", "; Retrode .25a - Config\r\n[SRAMEXT] abc\r\n");
    vol.put(SNES_ROM, bytes(1, 2, 3, 4));
    const save = bytes(0xde, 0xad);
    vol.put("Game.ABCD.abc", save);
    const driver = new Retrode2Driver(vol.asTransport());
    await driver.initialize();

    // Found only if sramExt resolved to "abc" (not the "srm" default).
    expectBytesEqual(await driver.readSave(readConfig("snes")), save);
  });
});

describe("Retrode2Driver — force overrides (system + size)", () => {
  const CFG = (sys: string, size: number) =>
    `; Retrode .25a - Config\r\n[forceSystem] ${sys}\r\n[forceSize] ${size}\r\n`;

  it("forceSystem / forceSize / hasOverride reflect the config", async () => {
    const vol = new FakeVolume();
    vol.put("RETRODE.CFG", CFG("SNES", 8));
    const driver = new Retrode2Driver(vol.asTransport());
    await driver.initialize();
    expect(driver.forceSystem).toBe("SNES");
    expect(driver.forceSize).toBe(8);
    expect(driver.hasOverride).toBe(true);

    const vol2 = new FakeVolume();
    vol2.put("RETRODE.CFG", CFG("auto", 0));
    const d2 = new Retrode2Driver(vol2.asTransport());
    await d2.initialize();
    expect(d2.forceSystem).toBe("auto");
    expect(d2.forceSize).toBe(0);
    expect(d2.hasOverride).toBe(false);
  });

  it("a size-only override still counts (the under-dump case)", async () => {
    const vol = new FakeVolume();
    vol.put("RETRODE.CFG", CFG("auto", 4));
    const driver = new Retrode2Driver(vol.asTransport());
    await driver.initialize();
    expect(driver.hasOverride).toBe(true);
    expect(driver.forceSize).toBe(4);
  });
});
