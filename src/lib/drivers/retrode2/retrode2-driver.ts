import type {
  CartridgeInfo,
  DeviceCapability,
  DeviceDriver,
  DeviceDriverEvents,
  DeviceInfo,
  DetectSystemResult,
  ReadConfig,
  SystemId,
} from "@/lib/types";
import type { DirectoryTransport } from "@/lib/transport/directory-transport";
import {
  RETRODE2_CONFIG_FILENAME,
  cfgEntry,
  cfgString,
  parseRetrodeCfg,
  type RetrodeCfg,
} from "./retrode2-config";
import { firmwareStatus, parseFirmwareVersion } from "./retrode2-firmware";
import {
  deriveTitle,
  extOf,
  findRomFiles,
  findSaveFile,
  stripExt,
  SUPPORTED_SYSTEMS,
  type RomFile,
} from "./retrode2-detect";

/** A cartridge ROM found on the volume, with display + support metadata. */
export interface DetectedRomInfo {
  name: string;
  systemId: SystemId;
  title: string;
  /** System display label (e.g. "Super Nintendo"). */
  label: string;
  /** True when nabu has a SystemHandler that can process this system. */
  supported: boolean;
  /** True for the cartridge currently chosen to read (the active selection). */
  active: boolean;
}

const SYSTEM_LABELS: Record<string, string> = {
  snes: "Super Nintendo",
  genesis: "Genesis / Mega Drive",
  n64: "Nintendo 64",
  gb: "Game Boy",
  gbc: "Game Boy Color",
  gba: "Game Boy Advance",
  sms: "Master System",
  gg: "Game Gear",
  atari2600: "Atari 2600",
  vboy: "Virtual Boy",
  tg16: "TurboGrafx-16",
  n64_controller_pak: "N64 Controller Pak",
};

/**
 * Driver for the Retrode 2, a USB mass-storage cartridge reader. Rather than
 * stream a cartridge bus, the Retrode writes a synthesized ROM file (+ optional
 * save) to a FAT volume; this driver reads those files through a
 * {@link DirectoryTransport} (File System Access API) and hands the raw bytes
 * to the matching SystemHandler for validation. Over-dump correction lives in
 * the dump pipeline (authoritative No-Intro match) and the SystemHandler
 * (opt-in heuristic offered post-dump), not here. It also reads the device's
 * RETRODE.CFG so the Configure screen can render the current settings; the
 * volume is read-only through the browser (its synthesized FAT rejects the File
 * System Access API's temp-write file), so edits are DOWNLOADED for the user to
 * copy onto the device — this driver never writes the config back.
 */
export class Retrode2Driver implements DeviceDriver {
  readonly id = "RETRODE2";
  readonly name = "Retrode 2";
  readonly capabilities: DeviceCapability[] = [...SUPPORTED_SYSTEMS].map(
    (systemId) => ({
      systemId,
      operations: ["dump_rom", "dump_save", "write_save"],
      autoDetect: true,
    }),
  );

  readonly transport: DirectoryTransport;

  private readonly events: Partial<DeviceDriverEvents> = {};
  private cfg: RetrodeCfg | null = null;
  private firmware = "unknown";
  /** Every ROM file currently on the volume (≥2 when both slots are loaded). */
  private candidates: RomFile[] = [];
  /** The user-chosen ROM to dump; null means "default to the first candidate". */
  private activeRomName: string | null = null;

  constructor(transport: DirectoryTransport) {
    this.transport = transport;
  }

  private get sramExt(): string {
    return (this.cfg && cfgString(this.cfg, "sramExt")) || "srm";
  }

  async initialize(): Promise<DeviceInfo> {
    await this.refreshConfig();
    const status = firmwareStatus(this.firmware);
    let outdatedNote: string | undefined;
    if (status.outdatedNote) {
      outdatedNote = status.outdatedNote;
      this.log(status.outdatedNote, "warn");
    }
    const base =
      "Reads the ROM and save the Retrode wrote to its mounted volume and " +
      "validates them, offering an over-dump trim when one is detected. " +
      "Re-mount after swapping carts.";
    return {
      firmwareVersion: this.firmware,
      deviceName: "Retrode 2",
      capabilities: this.capabilities,
      hotSwap: false,
      compatibilityNote: outdatedNote ? `${base} ${outdatedNote}` : base,
    };
  }

  /** Re-read RETRODE.CFG from the volume into `cfg`/`firmware`. Called at
   *  initialize and before every auto-reload, so the displayed settings track a
   *  config the user copied onto the device out-of-band. */
  private async refreshConfig(): Promise<void> {
    if (await this.transport.hasFile(RETRODE2_CONFIG_FILENAME)) {
      const text = await this.transport.readText(RETRODE2_CONFIG_FILENAME);
      this.cfg = parseRetrodeCfg(text);
      this.firmware = parseFirmwareVersion(text) ?? "unknown";
    }
  }

  /** Parsed RETRODE.CFG, for the config editor (null if none on the volume). */
  get config(): RetrodeCfg | null {
    return this.cfg;
  }

  /** Current [forceSystem] token ("auto" when unset/blank). */
  get forceSystem(): string {
    return (this.cfg && cfgString(this.cfg, "forceSystem")) || "auto";
  }

  /** Current [forceSize] value in 512KB units (0 = auto / header-derived). */
  get forceSize(): number {
    const v = this.cfg ? cfgEntry(this.cfg, "forceSize")?.value : undefined;
    return typeof v === "number" ? v : 0;
  }

  /** True when any sticky size/system override is active (not auto). */
  get hasOverride(): boolean {
    return this.forceSystem.toLowerCase() !== "auto" || this.forceSize !== 0;
  }

  /**
   * Re-list the volume and rebuild the ROM candidate set. Drops a stale active
   * selection whose file is gone (cart removed), so cached state never points
   * at a file that no longer exists.
   */
  private async scan(): Promise<RomFile[]> {
    const names = await this.transport.listFiles();
    this.candidates = findRomFiles(names, this.sramExt);
    if (
      this.activeRomName &&
      !this.candidates.some((c) => c.name === this.activeRomName)
    ) {
      this.activeRomName = null;
    }
    return this.candidates;
  }

  /** The ROM to act on: the user's selection if still present, else the first. */
  private activeRom(): RomFile | null {
    if (this.candidates.length === 0) return null;
    if (this.activeRomName) {
      return (
        this.candidates.find((c) => c.name === this.activeRomName) ??
        this.candidates[0]
      );
    }
    return this.candidates[0];
  }

  /** Every ROM the last scan found, with display + support metadata and an
   *  `active` flag for the current selection — for the landing chooser. */
  get detectedRoms(): DetectedRomInfo[] {
    const activeName = this.activeRom()?.name;
    return this.candidates.map((c) => ({
      name: c.name,
      systemId: c.systemId,
      title: deriveTitle(c.name),
      label: SYSTEM_LABELS[c.systemId] ?? c.systemId,
      supported: SUPPORTED_SYSTEMS.has(c.systemId),
      active: c.name === activeName,
    }));
  }

  /** Choose which cartridge to dump when multiple are on the volume. */
  selectRom(name: string): void {
    this.activeRomName = name;
  }

  /** Re-read the config and re-scan, returning every ROM on the volume — the
   *  entry point for the auto-load-all flow (which dumps each in turn). */
  async scanRoms(): Promise<DetectedRomInfo[]> {
    await this.refreshConfig();
    await this.scan();
    return this.detectedRoms;
  }

  /**
   * A signature of every file on the volume (name + size) for change detection:
   * the auto-load poll re-dumps only when this changes — a cart swap, or the
   * device regenerating its files after the user copies a new RETRODE.CFG.
   * Sizes are included so a same-name re-dump at a new length is also caught.
   */
  async volumeSignature(): Promise<string> {
    const names = await this.transport.listFiles();
    const parts = await Promise.all(
      names.map(async (name) => {
        try {
          const handle = await this.transport.directory.getFileHandle(name);
          return `${name}:${(await handle.getFile()).size}`;
        } catch {
          return `${name}:?`;
        }
      }),
    );
    return parts.sort().join("|");
  }

  async detectSystem(): Promise<DetectSystemResult | null> {
    await this.scan();
    const rom = this.activeRom();
    if (!rom) return null;
    if (this.candidates.length > 1) {
      this.log(
        `Multiple cartridges on the volume (${this.candidates
          .map((c) => c.name)
          .join(", ")}). Reading ${rom.name}; pick another in the list to switch.`,
        "warn",
      );
    }
    const cartInfo = await this.buildCartInfo(rom);
    if (!SUPPORTED_SYSTEMS.has(rom.systemId)) {
      const label = SYSTEM_LABELS[rom.systemId] ?? rom.systemId;
      return {
        systemId: rom.systemId,
        cartInfo,
        unsupported: {
          reason:
            `The file (${rom.name}) is on the volume, but nabu has no ${label} ` +
            "validator — it can't check or name this dump.",
        },
      };
    }
    return { systemId: rom.systemId, cartInfo };
  }

  async detectCartridge(systemId: SystemId): Promise<CartridgeInfo | null> {
    const rom = await this.findRom(systemId);
    return rom ? this.buildCartInfo(rom) : null;
  }

  private async buildCartInfo(rom: RomFile): Promise<CartridgeInfo> {
    const handle = await this.transport.directory.getFileHandle(rom.name);
    const size = (await handle.getFile()).size;
    const label = SYSTEM_LABELS[rom.systemId] ?? rom.systemId;
    // Report the matching save file's size when one is on the volume, so the
    // shared pipeline auto-enables the save backup (prefillFromCartInfo flips
    // `backupSave` on a truthy saveSize for a device that dumps ROM + save
    // separately, which the Retrode does). Found via the same findSaveFile the
    // readSave path uses, so detection and the read agree on "the save for this
    // ROM" — no detect-says-yes / read-throws mismatch. Absent save → unset, so
    // nothing is requested and the cart dumps ROM-only.
    const saveSize = await this.matchingSaveSize(rom.name);
    // Intentionally NO `title`: the synthesized Retrode filename is not an
    // authoritative cart title, and feeding it into the naming layer is the
    // leak the device-independent headerTitle work removed. The output name
    // comes from the SystemHandler's header parse (or the CRC fallback);
    // deriveTitle survives only for DISPLAY — the chooser (detectedRoms.title)
    // and this summary's filename.
    return {
      romSize: size,
      summary: `${label} cartridge (${rom.name})`,
      ...(saveSize > 0 ? { saveSize, saveType: "SRAM" } : {}),
    };
  }

  /** Byte length of the save file matching `romName`, or 0 when none is on the
   *  volume — used at detection time to decide whether to back the save up. */
  private async matchingSaveSize(romName: string): Promise<number> {
    const save = findSaveFile(
      await this.transport.listFiles(),
      romName,
      this.sramExt,
    );
    if (!save) return 0;
    try {
      const handle = await this.transport.directory.getFileHandle(save);
      return (await handle.getFile()).size;
    } catch {
      return 0;
    }
  }

  async readROM(readConfig: ReadConfig): Promise<Uint8Array> {
    const rom = await this.requireRom(readConfig.systemId);
    const data = await this.transport.readFile(rom.name, (read, total) => {
      this.events.onProgress?.({
        phase: "rom",
        bytesRead: read,
        totalBytes: total,
        fraction: total > 0 ? read / total : 0,
      });
    });
    this.log(`Read ${rom.name} (${data.length} bytes)`);
    return data;
  }

  async readSave(readConfig: ReadConfig): Promise<Uint8Array> {
    const rom = await this.requireRom(readConfig.systemId);
    const names = await this.transport.listFiles();
    const save = findSaveFile(names, rom.name, this.sramExt);
    if (!save) {
      throw new Error("No save file on the Retrode volume for this cartridge.");
    }
    return this.transport.readFile(save);
  }

  async writeSave(data: Uint8Array, readConfig: ReadConfig): Promise<void> {
    const rom = await this.requireRom(readConfig.systemId);
    // Write only to THIS ROM's save: the exact base-name match if it exists,
    // else a name derived from the ROM base. Never the lone-file fallback —
    // writing to an unrelated save would flash the wrong bytes back to a cart.
    const ext = this.sramExt.toLowerCase();
    const base = stripExt(rom.name);
    const names = await this.transport.listFiles();
    const save =
      names.find((n) => extOf(n) === ext && stripExt(n) === base) ??
      `${base}.${this.sramExt}`;
    await this.transport.writeFile(save, data);
    this.log(`Wrote save ${save} (${data.length} bytes)`);
  }

  /**
   * The ROM file for `systemId`. Re-scans the volume every call so a swapped or
   * removed cart can't be served from a stale cache, and honors the user's
   * active selection when it matches.
   */
  private async findRom(systemId: SystemId): Promise<RomFile | null> {
    await this.scan();
    const active = this.activeRom();
    if (active?.systemId === systemId) return active;
    return this.candidates.find((c) => c.systemId === systemId) ?? null;
  }

  private async requireRom(systemId: SystemId): Promise<RomFile> {
    const rom = await this.findRom(systemId);
    if (!rom) throw new Error("No matching ROM file on the Retrode volume.");
    return rom;
  }

  on<K extends keyof DeviceDriverEvents>(
    event: K,
    handler: DeviceDriverEvents[K],
  ): void {
    this.events[event] = handler;
  }

  private log(message: string, level: "info" | "warn" | "error" = "info"): void {
    this.events.onLog?.(message, level);
  }
}
