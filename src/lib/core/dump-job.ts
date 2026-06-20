import type {
  DeviceDriver,
  SystemHandler,
  DumpJobState,
  DumpJobEvents,
  DumpResult,
  DumpProgress,
  ConfigValues,
  VerificationDB,
} from "@/lib/types";
import { correctOverdump } from "@/lib/core/overdump";

export class DumpJobImpl {
  state: DumpJobState = "idle";
  driver: DeviceDriver;
  system: SystemHandler;

  private events: Partial<DumpJobEvents> = {};
  private verificationDb: VerificationDB | null;

  constructor(
    driver: DeviceDriver,
    system: SystemHandler,
    verificationDb: VerificationDB | null = null,
  ) {
    this.driver = driver;
    this.system = system;
    this.verificationDb = verificationDb;
  }

  on<K extends keyof DumpJobEvents>(event: K, handler: DumpJobEvents[K]): void {
    this.events[event] = handler;
  }

  async run(values: ConfigValues, signal?: AbortSignal): Promise<DumpResult> {
    const startTime = Date.now();

    try {
      // Validate config
      const validation = this.system.validate(values);
      if (!validation.valid) {
        throw new Error(
          `Invalid configuration: ${validation.errors.map((e) => e.message).join("; ")}`,
        );
      }
      const readConfig = this.system.buildReadConfig(values);

      // Wire up driver progress events
      this.driver.on("onProgress", (p: DumpProgress) => this.events.onProgress?.(p));
      this.driver.on("onLog", (msg: string, level: "info" | "warn" | "error") =>
        this.events.onLog?.(msg, level),
      );

      // Dump ROM
      this.setState("dumping_rom");
      const rawData = await this.driver.readROM(readConfig, signal);
      // Cancellation can land after a phase resolves but before the next one
      // begins (drivers only poll the signal mid-transfer). Re-check at each
      // boundary so a late abort is reported as aborted, not completed.
      signal?.throwIfAborted();

      // Dump save if requested. The ROM is already in hand, so a save-read
      // failure is logged and the dump finishes ROM-only rather than throwing
      // away a good ROM. An abort still propagates to the outer handler.
      let saveFile;
      if (values.backupSave) {
        this.setState("dumping_save");
        try {
          const saveData = await this.driver.readSave(readConfig, signal);
          // A real save is never a solid 0x00/0xFF block — those are the
          // electrical signatures of a save chip that was never enabled
          // onto the bus (0x00) or an unwired/erased region (0xFF).
          // Hardware-found 2026-06-13: an MMC3 cart's save dumped as pure
          // zeros and looked plausible until inspected. Warn, don't fail —
          // the bytes are still saved for inspection.
          const fill = uniformFillByte(saveData);
          if (fill === 0x00 || fill === 0xff) {
            this.log(
              `Save data is a uniform 0x${fill.toString(16).padStart(2, "0").toUpperCase()} fill — ` +
                "this is almost never real save data. Re-dump before trusting it.",
              "warn",
            );
          }
          saveFile = {
            data: saveData,
            filename: `dump.sav`,
            mimeType: "application/octet-stream",
          };
        } catch (error) {
          if (signal?.aborted) throw error;
          this.log(
            `Save backup failed, keeping ROM only: ${(error as Error).message}`,
            "warn",
          );
        }
      }

      signal?.throwIfAborted();

      // Hash + verify, with device-agnostic No-Intro over-dump correction: if
      // the full dump doesn't match a loaded DAT but a smaller geometric prefix
      // does, adopt the trimmed size. A no-op when no DAT is loaded or the full
      // dump already matches, so it's safe for every device.
      this.setState("hashing");
      const corrected = await correctOverdump(
        rawData,
        this.system,
        this.verificationDb,
      );
      const content = corrected.content;
      const hashes = corrected.hashes;
      this.log(`CRC32: ${hashes.crc32.toString(16).toUpperCase().padStart(8, "0")}  SHA-1: ${hashes.sha1}`);
      if (corrected.trimmedFrom != null) {
        this.log(
          `Over-dump corrected to a No-Intro match: ${corrected.trimmedFrom} → ${content.length} bytes`,
        );
      }

      this.setState("verifying");
      // Stamp whether a DB was actually consulted, so the UI can tell "no DAT
      // loaded for this system" (neutral) apart from a genuine no-match
      // (unverified). Device-agnostic: every system's verify() ran against the
      // same this.verificationDb, so it's the single source of truth.
      const databaseLoaded = this.verificationDb != null;
      const verification = { ...corrected.verification, databaseLoaded };
      if (verification.matched && verification.entry) {
        this.log(`Verified: ${verification.entry.name}`);
      }

      // Device- and mapper-agnostic heuristics over the (corrected) bytes (e.g.
      // PRG banks identical to bank 0). Informational only — surface them
      // in the event log; never fail the dump.
      const notes = this.system.analyzeDump?.(content, readConfig) ?? [];
      for (const note of notes) this.log(note, "warn");

      const outputFile = this.system.buildOutputFile(
        content,
        readConfig,
        verification,
      );
      // Surface any build-time warnings (e.g. a verified No-Intro header
      // whose size/trainer fields don't describe the dump). The file is
      // still emitted as verified — these only flag a suspect DAT entry.
      for (const warning of outputFile.warnings ?? [])
        this.log(warning, "warn");

      // Unverified over-dump? Offer a heuristic trim on the completion screen —
      // never applied silently. Pre-compute the trimmed variant so the UI
      // toggle is instant. (Authoritative No-Intro trimming already ran above.)
      let trimSuggestion: DumpResult["trimSuggestion"];
      if (!verification.matched) {
        const suggestion = this.system.suggestTrim?.(content);
        if (suggestion && suggestion.size < content.length) {
          const trimmed = content.subarray(0, suggestion.size);
          const tHashes = await this.system.computeHashes(trimmed);
          const tVerification = {
            ...(await this.system.verify(tHashes, this.verificationDb, trimmed)),
            databaseLoaded,
          };
          trimSuggestion = {
            size: suggestion.size,
            note: suggestion.note,
            rom: this.system.buildOutputFile(trimmed, readConfig, tVerification),
            hashes: tHashes,
            verification: tVerification,
          };
          this.log(
            `Possible over-dump: ${content.length} → ${suggestion.size} bytes ` +
              `(${suggestion.note}) — choose whether to trim on the completion screen.`,
            "warn",
          );
        }
      }

      const result: DumpResult = {
        rom: outputFile,
        save: saveFile,
        hashes,
        verification,
        trimSuggestion,
        durationMs: Date.now() - startTime,
      };

      signal?.throwIfAborted();
      this.setState("complete");
      this.events.onComplete?.(result);
      return result;
    } catch (error) {
      if (signal?.aborted) {
        this.setState("aborted");
        this.log("Dump aborted by user", "warn");
      } else {
        this.setState("error");
        this.log(`Error: ${(error as Error).message}`, "error");
        this.events.onError?.(error as Error);
      }
      throw error;
    }
  }

  private setState(state: DumpJobState) {
    this.state = state;
    this.events.onStateChange?.(state);
  }

  private log(message: string, level: "info" | "warn" | "error" = "info") {
    this.events.onLog?.(message, level);
  }
}

/**
 * The fill byte when `data` is one repeated value, else null. Saves that
 * come back as a solid block are hardware-failure signatures, not data.
 */
function uniformFillByte(data: Uint8Array): number | null {
  if (data.length === 0) return null;
  const first = data[0];
  return data.every((b) => b === first) ? first : null;
}
