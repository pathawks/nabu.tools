import type {
  SystemHandler,
  ConfigValues,
  CartridgeInfo,
  ResolvedConfigField,
  ValidationResult,
  ReadConfig,
  OutputFile,
  VerificationHashes,
  VerificationDB,
  VerificationResult,
  DumpSummary,
} from "@/lib/types";
import { crc32, sha1Hex, sha256Hex } from "@/lib/core/hashing";
import { CONTROLLER_PAK_SIZE, parseControllerPak } from "./controller-pak";

/**
 * N64 Controller Pak ("Mempak") — a 32 KB battery-backed memory accessory.
 * Save-only, like the PS1 memory card: there's no verification database, so the
 * dump's worth is its internal consistency (the ID-block checksum) and its
 * note directory, surfaced via {@link summarizeDump}. The Retrode writes these
 * as `.mpk` files on its volume; the driver routes them here.
 */
export class N64ControllerPakHandler implements SystemHandler {
  readonly systemId = "n64_controller_pak";
  readonly displayName = "N64 Controller Pak";
  readonly fileExtension = ".mpk";

  getConfigFields(
    _currentValues: ConfigValues,
    _autoDetected?: CartridgeInfo,
  ): ResolvedConfigField[] {
    return [];
  }

  estimateDumpSize(_values: ConfigValues): number {
    return CONTROLLER_PAK_SIZE;
  }

  validate(_values: ConfigValues): ValidationResult {
    return { valid: true };
  }

  buildReadConfig(_values: ConfigValues): ReadConfig {
    return { systemId: "n64_controller_pak", params: {} };
  }

  buildOutputFile(rawData: Uint8Array, _config: ReadConfig): OutputFile {
    const now = new Date();
    const stamp =
      now.getFullYear().toString() +
      (now.getMonth() + 1).toString().padStart(2, "0") +
      now.getDate().toString().padStart(2, "0");
    return {
      data: rawData,
      filename: `n64_controller_pak_${stamp}.mpk`,
      mimeType: "application/octet-stream",
      meta: { Format: "N64 Controller Pak", Size: `${rawData.length} bytes` },
      acceptExtensions: [".mpk", ".pak", ".n64"],
      actionLabel: "Save Controller Pak",
    };
  }

  async computeHashes(rawData: Uint8Array): Promise<VerificationHashes> {
    const [sha1, sha256] = await Promise.all([
      sha1Hex(rawData),
      sha256Hex(rawData),
    ]);
    return { crc32: crc32(rawData), sha1, sha256, size: rawData.length };
  }

  verify(
    _hashes: VerificationHashes,
    _db: VerificationDB | null,
  ): VerificationResult {
    // No verification DB for user-written Controller Pak contents — the
    // ID-checksum integrity (summarizeDump) is the consistency signal.
    return { matched: false, confidence: "none" };
  }

  summarizeDump(rawData: Uint8Array): DumpSummary | null {
    const pak = parseControllerPak(rawData);
    if (!pak) return null;

    // The ID-block checksum is the "is this a real, formatted pak" signal —
    // a failing one means a corrupt / unformatted / bad dump (e.g. dirty
    // contacts), so we don't list the (garbage) note directory.
    const integrity = pak.idValid
      ? { ok: true as const }
      : {
          ok: false as const,
          message:
            "No valid Controller Pak ID block — corrupt or unformatted dump",
        };

    const rows = pak.notes.map((n) => [
      n.name || "(unnamed)",
      n.code,
      String(n.pages),
    ]);

    const noteCount = pak.notes.length;
    const footer = pak.idValid
      ? `${noteCount} note${noteCount === 1 ? "" : "s"} · ` +
        `${pak.pagesUsed}/${pak.totalDataPages} pages used`
      : "Not a valid Controller Pak";

    return {
      title: "Controller Pak contents",
      columns: ["Note", "Game", "Pages"],
      monoColumns: [1],
      rightAlignColumns: [2],
      rows,
      footer,
      integrity,
    };
  }
}
