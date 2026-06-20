import { useState, useCallback, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ScanlineOverlay } from "@/components/shared/scanline-overlay";
import { StatusBadge } from "@/components/shared/status-badge";
import { LogPanel } from "@/components/layout/log-panel";
import { ConnectStep } from "@/components/wizard/connect-step";
import { ConfigureStep } from "@/components/wizard/configure-step";
import { DumpStep } from "@/components/wizard/dump-step";
import { CompleteStep } from "@/components/wizard/complete-step";
import { useLog } from "@/hooks/use-log";
import { useDumpJob } from "@/hooks/use-dump-job";
import { useNoIntro } from "@/hooks/use-nointro";
import { useAmiiboDb } from "@/hooks/use-amiibo-db";
import { useConnection } from "@/hooks/use-connection";
import { useRetrode2 } from "@/hooks/use-retrode2";
import { DatabasePanel } from "@/components/shared/database-panel";
import { GBSystemHandler } from "@/lib/systems/gb/gb-system-handler";
import { GBASystemHandler } from "@/lib/systems/gba/gba-system-handler";
import { SNESSystemHandler } from "@/lib/systems/snes/snes-system-handler";
import { GenesisSystemHandler } from "@/lib/systems/genesis/genesis-system-handler";
import { N64SystemHandler } from "@/lib/systems/n64/n64-system-handler";
import { SMSSystemHandler } from "@/lib/systems/sms/sms-system-handler";
import { NESSystemHandler } from "@/lib/systems/nes/nes-system-handler";
import { N64ControllerPakHandler } from "@/lib/systems/n64/n64-controller-pak-handler";
import { VirtualBoySystemHandler } from "@/lib/systems/vboy/vboy-system-handler";
import { Atari2600SystemHandler } from "@/lib/systems/atari2600/atari2600-system-handler";
import { Ps1SystemHandler } from "@/lib/systems/ps1/ps1-system-handler";
import { NOINTRO_SYSTEM_NAMES } from "@/lib/core/nointro";
import { AmiiboScanner } from "@/components/wizard/amiibo-scanner";
import { InfinityScanner } from "@/components/wizard/infinity-scanner";
import { NDSScanner } from "@/components/wizard/nds-scanner";
import { Retrode2Panel } from "@/components/wizard/retrode2-panel";
import type { InfinityDriver } from "@/lib/drivers/infinity/infinity-driver";
import type { NDSDeviceDriver } from "@/lib/systems/nds/nds-header";
import type { Retrode2Driver } from "@/lib/drivers/retrode2/retrode2-driver";
import type {
  DeviceDriver,
  DeviceInfo,
  DeviceCapability,
  SystemHandler,
  ConfigValues,
  CartridgeInfo,
  DumpJobState,
} from "@/lib/types";

// Available system handlers (only systems with working device support)
const ALL_SYSTEMS: SystemHandler[] = [
  new GBSystemHandler("gb"),
  new GBSystemHandler("gbc"),
  new GBASystemHandler(),
  new SNESSystemHandler(),
  new GenesisSystemHandler(),
  new N64SystemHandler(),
  new N64ControllerPakHandler(),
  new SMSSystemHandler("sms"),
  new SMSSystemHandler("gg"),
  new NESSystemHandler(),
  new VirtualBoySystemHandler(),
  new Atari2600SystemHandler(),
  new Ps1SystemHandler(),
];

/** True when the driver exposes both ROM and save dumping as separate ops. */
const hasSeparateSaveRead = (cap: DeviceCapability | undefined): boolean =>
  !!cap &&
  cap.operations.includes("dump_rom") &&
  cap.operations.includes("dump_save");

const ACTIVE_STATES: ReadonlySet<DumpJobState> = new Set<DumpJobState>([
  "dumping_rom",
  "dumping_save",
  "hashing",
  "verifying",
  "connecting",
  "detecting",
  "aborting",
]);
const isDumping = (s: DumpJobState): boolean => ACTIVE_STATES.has(s);

/**
 * How a connected device is presented: its own bespoke panel, or the standard
 * detect → configure → dump wizard. One source of truth for both render
 * routing and autoDetect suppression (previously four ad-hoc booleans plus a
 * separately-maintained scanner list).
 */
type DeviceUiKind = "amiibo" | "infinity" | "nds" | "retrode" | "standard";

function deviceUiKind(driver: DeviceDriver | null): DeviceUiKind {
  if (!driver) return "standard";
  if (driver.id === "RETRODE2") return "retrode";
  const has = (id: string) => driver.capabilities.some((c) => c.systemId === id);
  if (has("amiibo")) return "amiibo";
  if (has("disney-infinity")) return "infinity";
  if (has("nds_save")) return "nds";
  return "standard";
}

/** Kinds that run their own detection loop, so App must NOT auto-detect them.
 *  The Retrode auto-loads every ROM itself (useRetrode2), so it's here too. */
const SCANNER_KINDS: ReadonlySet<DeviceUiKind> = new Set([
  "amiibo",
  "infinity",
  "nds",
  "retrode",
]);

/** Merge config field defaults with pre-filled values from auto-detection. */
function seedConfigDefaults(
  system: SystemHandler,
  prefilled: ConfigValues,
  cartInfo?: CartridgeInfo,
): ConfigValues {
  const fields = system.getConfigFields(prefilled, cartInfo);
  return fields.reduce<ConfigValues>(
    (acc, f) =>
      f.value !== undefined && !(f.key in acc)
        ? { ...acc, [f.key]: f.value }
        : acc,
    prefilled,
  );
}

function App() {
  const { entries, log } = useLog();
  const dumpJob = useDumpJob(log);
  const nointro = useNoIntro();
  const amiiboDb = useAmiiboDb();

  const [selectedSystem, setSelectedSystem] = useState<SystemHandler | null>(
    null,
  );
  const [configValues, setConfigValues] = useState<ConfigValues>({});
  // User edits to the NES 2.0 header on the completion screen, for unverified
  // dumps only. Keyed by header-field key; empty means "use the defaults the
  // computed header already carries". Reset on every new dump / teardown.
  const [headerOverrides, setHeaderOverrides] = useState<ConfigValues>({});
  // Completion-screen opt-in: swap the dumped ROM for the heuristically trimmed
  // variant the dump job pre-computed (DumpResult.trimSuggestion). Off by
  // default — a heuristic trim is never applied silently. Reset on every dump.
  const [useTrimmed, setUseTrimmed] = useState(false);
  const [autoDetected, setAutoDetected] = useState<CartridgeInfo | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [unsupportedDetection, setUnsupportedDetection] = useState<{
    title: string;
    reason: string;
  } | null>(null);

  /** Build prefilled config values from detected CartridgeInfo. */
  const prefillFromCartInfo = useCallback(
    (
      system: SystemHandler,
      info: CartridgeInfo,
      hasSeparateSaveRead: boolean,
    ): ConfigValues => {
      const prefilled: ConfigValues = {};
      if (info.romSize) prefilled.romSizeBytes = info.romSize;
      if (info.saveSize) {
        prefilled.saveSizeBytes = info.saveSize;
        // Only request a second readSave() pass when the driver declares
        // dump_rom and dump_save as separate operations. Save-only drivers
        // (e.g. PS3 MCA) emit the save image directly from readROM().
        if (hasSeparateSaveRead) {
          prefilled.backupSave = info.saveSize > 0;
        }
      }
      if (info.mapper?.name) prefilled.mbcType = info.mapper.name;
      if (info.mapper?.id !== undefined) prefilled.mapper = info.mapper.id;
      if (info.meta?.mirroring) prefilled.mirroring = info.meta.mirroring;
      if (info.title) prefilled.title = info.title;

      // Look up in No-Intro DB for better title and GBA ROM size
      const db = nointro.getDb(system.systemId);
      if (db && info.meta?.gameCode) {
        const match = db.lookupBySerial?.(info.meta.gameCode as string);
        if (match) {
          prefilled.title = match.name;
          if (system.systemId === "gba") {
            prefilled.romSizeBytes = match.size;
          }
          log(`No-Intro: ${match.name}`);
        }
      }
      return prefilled;
    },
    [nointro, log],
  );

  /** Run detectSystem() and pre-select the matching SystemHandler. */
  const autoDetectSystem = useCallback(
    async (drv: DeviceDriver) => {
      setDetecting(true);
      setUnsupportedDetection(null);
      log("Auto-detecting cartridge system...");
      try {
        let result: Awaited<ReturnType<DeviceDriver["detectSystem"]>> = null;
        try {
          result = await drv.detectSystem();
        } catch (e) {
          log((e as Error).message, "error");
        }

        // Driver flagged the cartridge as detectable but not dumpable.
        if (result?.unsupported) {
          const reason = result.unsupported.reason;
          log(reason, "warn");
          setUnsupportedDetection({
            title: result.cartInfo.title ?? "Unsupported cartridge",
            reason,
          });
          setSelectedSystem(null);
          setAutoDetected(null);
          setConfigValues({});
          return;
        }

        if (!result) {
          log("No cartridge detected", "warn");
          setAutoDetected(null);
          setConfigValues({});
          // If the driver has exactly one dumpable system, pre-select it so
          // the user has a Start Dump button once they insert the right card.
          const dumpableIds = new Set(
            drv.capabilities
              .filter((c) => c.operations.length > 0)
              .map((c) => c.systemId),
          );
          const dumpable = ALL_SYSTEMS.filter((s) =>
            dumpableIds.has(s.systemId),
          );
          if (dumpable.length === 1) {
            setSelectedSystem(dumpable[0]);
          }
          return;
        }

        const system = ALL_SYSTEMS.find((s) => s.systemId === result.systemId);
        if (!system) return;

        // Header-bearing systems report a title; drivers whose carts carry
        // none (e.g. NES) supply a `summary` of what detection found instead.
        log(
          result.cartInfo.mapper
            ? `Detected: ${result.cartInfo.title ?? result.cartInfo.summary ?? "Unknown"} (${result.cartInfo.mapper.name ?? "unknown mapper"})`
            : `Detected: ${result.cartInfo.title ?? result.cartInfo.summary ?? "Unknown"}`,
        );
        const cap = drv.capabilities.find((c) => c.systemId === result.systemId);
        const prefilled = prefillFromCartInfo(
          system,
          result.cartInfo,
          hasSeparateSaveRead(cap),
        );
        const seeded = seedConfigDefaults(system, prefilled, result.cartInfo);

        setSelectedSystem(system);
        setAutoDetected(result.cartInfo);
        setConfigValues(seeded);
      } finally {
        setDetecting(false);
      }
    },
    [log, prefillFromCartInfo],
  );

  const onDeviceReady = useCallback(
    (_driver: DeviceDriver, _info: DeviceInfo) => {
      // Scanner-based devices run their own detection loop; everything else
      // (incl. the Retrode) goes through the standard auto-detect.
      if (!SCANNER_KINDS.has(deviceUiKind(_driver))) autoDetectSystem(_driver);
    },
    [autoDetectSystem],
  );

  /**
   * Clear per-session wizard + dump state. Runs on every disconnect — the
   * explicit Disconnect button AND a device-initiated disconnect (physical
   * unplug) — via useConnection's onDisconnected hook, so a replug/auto-
   * reconnect starts fresh instead of showing the previous dump's report.
   */
  // Clear the shared dump state (job result, trim choice, header edits). Used
  // by the disconnect teardown and the Retrode hook's "Back" action.
  const resetDumpState = useCallback(() => {
    dumpJob.reset();
    setUseTrimmed(false);
    setHeaderOverrides({});
  }, [dumpJob]);

  const clearSessionState = useCallback(() => {
    setSelectedSystem(null);
    setConfigValues({});
    setAutoDetected(null);
    setUnsupportedDetection(null);
    resetDumpState(); // retrode's own dump list resets in useRetrode2 on driver change
  }, [resetDumpState]);

  const connection = useConnection({
    log,
    onReady: onDeviceReady,
    onDisconnected: clearSessionState,
  });

  // Disconnect button: tear down the connection; clearSessionState runs from
  // useConnection's onDisconnected for both this path and physical unplug.
  const handleDisconnect = useCallback(async () => {
    await connection.handleDisconnect();
  }, [connection]);

  // Filter systems to what the connected device supports
  const availableSystems = useMemo(() => {
    if (!connection.driver) return ALL_SYSTEMS;
    const supported = new Set(
      connection.driver.capabilities.map((c) => c.systemId),
    );
    return ALL_SYSTEMS.filter((s) => supported.has(s.systemId));
  }, [connection.driver]);

  // Single routing classifier — drives both the render and the Retrode hook.
  const uiKind = deviceUiKind(connection.driver);

  /** Build a ROM's dump config from its detected CartridgeInfo — the same
   *  prefill + seed the standard wizard uses, packaged for the Retrode hook
   *  (which dumps every ROM on the volume itself). */
  const buildRetrodeConfig = useCallback(
    (handler: SystemHandler, cartInfo: CartridgeInfo | null): ConfigValues => {
      const cap = connection.driver?.capabilities.find(
        (c) => c.systemId === handler.systemId,
      );
      const prefilled = cartInfo
        ? prefillFromCartInfo(handler, cartInfo, hasSeparateSaveRead(cap))
        : {};
      return seedConfigDefaults(handler, prefilled, cartInfo ?? undefined);
    },
    [connection.driver, prefillFromCartInfo],
  );

  // The Retrode auto-loads every ROM on its volume itself (own lifecycle +
  // change polling), so it doesn't ride App's single-dump state.
  const retrode = useRetrode2({
    driver: uiKind === "retrode" ? (connection.driver as Retrode2Driver) : null,
    systems: ALL_SYSTEMS,
    getDb: nointro.getDb,
    getMultiDb: nointro.getMultiDb,
    buildConfig: buildRetrodeConfig,
    log,
    onDisconnect: handleDisconnect,
  });

  const badgeState = useMemo(() => {
    if (dumpJob.state !== "idle") return dumpJob.state;
    if (connection.driver) return "configuring" as const;
    return "idle" as const;
  }, [dumpJob.state, connection.driver]);

  // Apply the user's header edits (unverified dumps only) to the produced ROM.
  // Identity passthrough whenever there's nothing to apply — verified dump, no
  // edits, or a system without an editable header — so downstream memos (e.g.
  // the icon-allocating PS1 summary) don't churn on unrelated re-renders.
  const editedResult = useMemo(() => {
    let result = dumpJob.result;
    // Heuristic over-dump trim is a completion-screen opt-in: when enabled,
    // swap in the trimmed variant (rom/hashes/verification) the dump job
    // pre-computed. Header edits below then apply on top of the chosen base.
    if (useTrimmed && result?.trimSuggestion) {
      const t = result.trimSuggestion;
      result = {
        ...result,
        rom: t.rom,
        hashes: t.hashes,
        verification: t.verification,
      };
    }
    if (
      !result?.rom ||
      result.verification.matched ||
      !selectedSystem?.applyHeaderOverrides ||
      Object.keys(headerOverrides).length === 0
    ) {
      return result;
    }
    const data = selectedSystem.applyHeaderOverrides(
      result.rom.data,
      headerOverrides,
    );
    return {
      ...result,
      rom: {
        ...result.rom,
        data,
        // Refresh the report meta from the edited header so the saved report
        // matches the saved bytes (e.g. an edited Mirroring / Region).
        meta: { ...result.rom.meta, ...(selectedSystem.headerMeta?.(data) ?? {}) },
      },
    };
  }, [dumpJob.result, selectedSystem, headerOverrides, useTrimmed]);

  // Decoding the PS1 dump summary allocates fresh icon arrays per call, which
  // would restart the IconCanvas animation on every unrelated re-render
  // (e.g. log-panel updates). Memoize on the rom data reference.
  const dumpSummary = useMemo(() => {
    const data = editedResult?.rom?.data;
    if (!data) return null;
    return selectedSystem?.summarizeDump?.(data) ?? null;
  }, [selectedSystem, editedResult?.rom?.data]);

  // Device-independent title parsed from the dumped ROM's OWN internal header
  // (SNES $7FC0, N64 0x20, GB 0x134, GBA 0xA0, Genesis name field, …). Derived
  // from the FINAL bytes so a header edit / trim is reflected. Undefined for
  // systems without a header title (SMS/GG, NES, …) or handlers that don't
  // implement headerTitle, in which case CompleteStep keeps its existing
  // title → "(Unverified) <CRC32>" fallback. Keyed on the rom data reference
  // + handler, like dumpSummary.
  const headerTitle = useMemo(() => {
    const data = editedResult?.rom?.data;
    if (!data) return undefined;
    return selectedSystem?.headerTitle?.(data);
  }, [selectedSystem, editedResult?.rom?.data]);

  // Editable NES 2.0 header fields, offered only for an unverified dump (the
  // verified path uses the canonical DB header). Built from the ORIGINAL ROM
  // bytes overlaid with the user's edits — never the already-edited file.
  const headerFields = useMemo(() => {
    const result = dumpJob.result;
    if (!result?.rom || result.verification.matched) return null;
    const fields = selectedSystem?.getHeaderFields?.(
      result.rom.data,
      headerOverrides,
    );
    return fields && fields.length > 0 ? fields : null;
  }, [dumpJob.result, selectedSystem, headerOverrides]);

  const handleSelectSystem = useCallback(
    async (system: SystemHandler) => {
      dumpJob.reset();
      setHeaderOverrides({});
      setUseTrimmed(false);

      // Do auto-detection BEFORE updating state, so the UI renders once
      // with the final values instead of flashing empty then populated.
      let detected: CartridgeInfo | null = null;
      let prefilled: ConfigValues = {};

      if (connection.driver) {
        const cap = connection.driver.capabilities.find(
          (c) => c.systemId === system.systemId,
        );
        const canAutoDetect = !!cap?.autoDetect;
        if (canAutoDetect) {
          log(`Auto-detecting ${system.displayName} cartridge...`);
          const info = await connection.driver.detectCartridge(system.systemId);
          if (info) {
            detected = info;
            // See autoDetectSystem: title for header-bearing systems,
            // driver-supplied summary for the rest.
            log(
              info.mapper
                ? `Detected: ${info.title ?? info.summary ?? "Unknown"} (${info.mapper.name ?? "unknown mapper"})`
                : `Detected: ${info.title ?? info.summary ?? "Unknown"}`,
            );
            prefilled = prefillFromCartInfo(system, info, hasSeparateSaveRead(cap));
          } else {
            log("No cartridge detected", "warn");
          }
        }
      }

      const seeded = seedConfigDefaults(
        system,
        prefilled,
        detected ?? undefined,
      );

      // Single batch update — no flash
      setSelectedSystem(system);
      setAutoDetected(detected);
      setConfigValues(seeded);
    },
    [connection.driver, log, prefillFromCartInfo, dumpJob],
  );

  const handleConfigChange = useCallback((key: string, value: unknown) => {
    setConfigValues((prev) => {
      const next = { ...prev, [key]: value };
      // When mapper changes, clear dependent fields so they re-default
      if (key === "mapper") {
        delete next.prgSizeKB;
        delete next.chrSizeKB;
        delete next.mirroring;
        delete next.battery;
      }
      return next;
    });
  }, []);

  const handleStartDump = useCallback(async () => {
    if (!connection.driver || !selectedSystem) return;
    // A fresh dump starts with no header edits or trim choice carried over.
    setHeaderOverrides({});
    setUseTrimmed(false);
    // Resolve field defaults for locked/unset keys (e.g. backupSave, battery)
    // so locked checkbox values that the user can't interact with are included.
    const resolved = seedConfigDefaults(
      selectedSystem,
      configValues,
      autoDetected ?? undefined,
    );
    log("Starting dump...");
    const result = await dumpJob.run(
      connection.driver,
      selectedSystem,
      resolved,
      nointro.getDb(selectedSystem.systemId),
    );
    if (result) {
      log(`Dump complete in ${(result.durationMs / 1000).toFixed(1)}s`);
    }
  }, [
    connection.driver,
    selectedSystem,
    configValues,
    autoDetected,
    dumpJob,
    log,
    nointro,
  ]);

  const handleReset = useCallback(async () => {
    dumpJob.reset();
    await handleDisconnect();
  }, [dumpJob, handleDisconnect]);

  /** Re-run cartridge detection on hot-swap devices. Resets any prior dump
   *  result so transitioning from a completed dump back to detect feels
   *  natural. */
  const handleScan = useCallback(() => {
    dumpJob.reset();
    setUseTrimmed(false);
    setAutoDetected(null);
    setUnsupportedDetection(null);
    if (connection.driver) autoDetectSystem(connection.driver);
  }, [dumpJob, connection.driver, autoDetectSystem]);

  const hotSwap = connection.deviceInfo?.hotSwap === true;

  return (
    <TooltipProvider>
      <ScanlineOverlay />
      <div className="flex h-screen">
        {/* Main content */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <header className="flex items-center justify-between border-b border-border px-6 py-3">
            <button
              className="cursor-pointer font-display text-2xl font-bold text-primary hover:text-primary/80 transition-colors"
              onClick={handleReset}
            >
              nabu
            </button>
            <div className="flex items-center gap-4">
              <a
                href="https://github.com/pathawks/nabu.tools"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="View source on GitHub"
                title="View source on GitHub"
                className="text-muted-foreground transition-colors hover:text-foreground"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  className="h-5 w-5"
                  aria-hidden="true"
                >
                  <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.4 3-.405 1.02.005 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
                </svg>
              </a>
              <StatusBadge state={badgeState} />
            </div>
          </header>

          <main className="flex-1 overflow-y-auto p-6">
            {!connection.connected ? (
              <ConnectStep
                onConnect={connection.handleConnect}
                onMockConnect={connection.handleMockConnect}
                error={connection.connectError}
                availableDevices={connection.availableDevices}
              />
            ) : uiKind === "amiibo" ? (
              <AmiiboScanner
                driver={connection.driver!}
                deviceInfo={connection.deviceInfo}
                onDisconnect={handleDisconnect}
                log={log}
              />
            ) : uiKind === "infinity" ? (
              <InfinityScanner
                driver={connection.driver! as InfinityDriver}
                deviceInfo={connection.deviceInfo}
                onDisconnect={handleDisconnect}
                log={log}
              />
            ) : uiKind === "nds" ? (
              <NDSScanner
                driver={connection.driver! as NDSDeviceDriver}
                deviceInfo={connection.deviceInfo}
                onDisconnect={handleDisconnect}
                log={log}
                nointroDb={nointro.getDb("nds_save")}
              />
            ) : uiKind === "retrode" ? (
              <Retrode2Panel
                driver={connection.driver! as Retrode2Driver}
                deviceInfo={connection.deviceInfo}
                dumps={retrode.dumps}
                scanning={retrode.scanning}
                hiddenCount={retrode.hiddenCount}
                onReload={retrode.onReload}
                onDisconnect={handleDisconnect}
                log={log}
              />
            ) : (
              <div className="flex flex-col gap-6">
                {/* Persistent device header — Disconnect (and Scan, on
                    hot-swap devices) stays visible across all wizard states. */}
                <div className="flex items-center justify-between text-sm">
                  {connection.deviceInfo && (
                    <span className="text-muted-foreground">
                      {connection.deviceInfo.deviceName}
                      {connection.deviceInfo.firmwareVersion && (
                        <>
                          {" "}
                          <span className="ml-1 text-muted-foreground/50">
                            {connection.deviceInfo.firmwareVersion}
                          </span>
                        </>
                      )}
                    </span>
                  )}
                  <div className="flex items-center gap-2">
                    {hotSwap && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleScan}
                        disabled={
                          detecting ||
                          (dumpJob.state !== "idle" &&
                            dumpJob.state !== "complete" &&
                            dumpJob.state !== "error" &&
                            dumpJob.state !== "aborted")
                        }
                      >
                        Scan
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleDisconnect}
                    >
                      Disconnect
                    </Button>
                  </div>
                </div>
                {dumpJob.state !== "complete" && (
                  <ConfigureStep
                    systems={availableSystems}
                    selectedSystem={selectedSystem}
                    onSelectSystem={handleSelectSystem}
                    configValues={configValues}
                    onConfigChange={handleConfigChange}
                    autoDetected={autoDetected}
                    capability={connection.driver?.capabilities.find(
                      (c) => c.systemId === selectedSystem?.systemId,
                    )}
                    unsupportedDetection={unsupportedDetection}
                    suggestLoadDat={
                      !!selectedSystem &&
                      NOINTRO_SYSTEM_NAMES[selectedSystem.systemId] !==
                        undefined &&
                      !nointro.getDb(selectedSystem.systemId) &&
                      !!connection.driver?.capabilities
                        .find((c) => c.systemId === selectedSystem.systemId)
                        ?.operations.includes("dump_rom")
                    }
                    detecting={detecting}
                    busy={
                      dumpJob.state !== "idle" &&
                      dumpJob.state !== "error" &&
                      dumpJob.state !== "aborted"
                    }
                    onStartDump={handleStartDump}
                    hotSwap={hotSwap}
                    compatibilityNote={connection.deviceInfo?.compatibilityNote}
                  />
                )}
                {isDumping(dumpJob.state) && (
                  <DumpStep
                    state={dumpJob.state}
                    progress={dumpJob.progress}
                    error={dumpJob.error}
                    onAbort={dumpJob.abort}
                    onRetry={handleReset}
                  />
                )}
                {dumpJob.state === "error" && (
                  <DumpStep
                    state={dumpJob.state}
                    progress={dumpJob.progress}
                    error={dumpJob.error}
                    onAbort={dumpJob.abort}
                    onRetry={handleReset}
                  />
                )}
                {dumpJob.state === "complete" && dumpJob.result && (
                  <CompleteStep
                    result={editedResult ?? dumpJob.result}
                    // No placeholder default: CompleteStep owns the fallback
                    // chain (verified name → title → "(Unverified) <CRC32>"),
                    // and a truthy placeholder here would short-circuit it.
                    title={configValues.title as string | undefined}
                    // Device-independent: parsed from the dumped bytes' own
                    // header, preferred over `title` (which may be a device
                    // filename) for the unverified output name.
                    headerTitle={headerTitle}
                    fileExtension={selectedSystem?.fileExtension ?? ""}
                    deviceInfo={connection.deviceInfo}
                    cartInfo={autoDetected}
                    systemDisplayName={selectedSystem?.displayName ?? ""}
                    hotSwap={hotSwap}
                    saveOnly={
                      !connection.driver?.capabilities
                        .find((c) => c.systemId === selectedSystem?.systemId)
                        ?.operations.includes("dump_rom")
                    }
                    summary={dumpSummary}
                    headerFields={headerFields}
                    onHeaderFieldChange={(key, value) =>
                      setHeaderOverrides((prev) => ({ ...prev, [key]: value }))
                    }
                    overdump={
                      dumpJob.result.trimSuggestion
                        ? {
                            fullSize: dumpJob.result.hashes.size,
                            trimmedSize: dumpJob.result.trimSuggestion.size,
                            note: dumpJob.result.trimSuggestion.note,
                            verifiedWhenTrimmed:
                              dumpJob.result.trimSuggestion.verification.matched,
                            trimmed: useTrimmed,
                            onToggle: setUseTrimmed,
                          }
                        : undefined
                    }
                    log={log}
                  />
                )}
              </div>
            )}
          </main>
        </div>

        {/* Sidebar: Databases + Event Log */}
        <div className="hidden h-screen w-80 flex-col overflow-hidden lg:flex">
          <DatabasePanel nointro={nointro} amiiboDb={amiiboDb} />
          <LogPanel entries={entries} />
        </div>
      </div>
    </TooltipProvider>
  );
}

export default App;
