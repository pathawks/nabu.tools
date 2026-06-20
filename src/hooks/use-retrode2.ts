import { useCallback, useEffect, useRef, useState } from "react";
import { DumpJobImpl } from "@/lib/core/dump-job";
import type {
  CartridgeInfo,
  ConfigValues,
  DumpProgress,
  DumpResult,
  SystemHandler,
  SystemId,
  VerificationDB,
} from "@/lib/types";
import type { Retrode2Driver } from "@/lib/drivers/retrode2/retrode2-driver";

/** Poll cadence for volume-change detection. The File System Access API has no
 *  directory-change event, so we re-list and compare a signature; 2s keeps the
 *  cost trivial on a mass-storage volume while feeling responsive to a swap. */
const POLL_MS = 2000;

/** A Retrode 2 exposes at most a couple of cartridges (SNES slot + Genesis
 *  slot). The picker can't be restricted to a drive, so a user can point us at
 *  an arbitrary folder full of ROMs; cap the auto-load well above the real
 *  device's ceiling so a wrong folder degrades to a warning instead of dumping
 *  (and rendering) hundreds of files. */
const MAX_AUTOLOAD_ROMS = 4;

/** One cartridge's auto-load: its identity, progress, and finished dump. */
export interface RetrodeDump {
  /** ROM filename on the volume — the per-ROM dump target. */
  name: string;
  /**
   * Monotonic load generation, bumped each full (re)load. Combined with `name`
   * it forms the card's React key, so a re-dump of a same-named ROM REMOUNTS
   * the card — discarding any stale per-ROM edit state (trim toggle / header
   * overrides) that must not carry over to freshly re-read bytes.
   */
  loadId: number;
  systemId: SystemId;
  /** System display label (e.g. "Super Nintendo"). */
  label: string;
  /** Display title derived from the filename (display only — never a stem). */
  title: string;
  supported: boolean;
  state: "pending" | "dumping" | "done" | "error" | "unsupported";
  progress?: DumpProgress;
  result?: DumpResult;
  cartInfo?: CartridgeInfo | null;
  handler?: SystemHandler;
  error?: string;
}

interface UseRetrode2Options {
  /** The connected Retrode 2 driver, or null when another device (or none). */
  driver: Retrode2Driver | null;
  /** All system handlers, to match each ROM's systemId to its validator. */
  systems: SystemHandler[];
  /** No-Intro DB for a system (null when no DAT is loaded for it). Used only to
   *  decide the no-match tone (neutral when the detected system's DAT is
   *  absent), not for the match itself — see `getMultiDb`. */
  getDb: (systemId: SystemId) => VerificationDB | null;
  /** A virtual DB spanning EVERY loaded DAT. The Retrode verifies against this
   *  ("does the file match any known dump?") rather than gating on its own
   *  unreliable system guess. Null when no DAT is loaded. */
  getMultiDb: () => VerificationDB | null;
  /** Build the dump config for a ROM from its detected CartridgeInfo. */
  buildConfig: (handler: SystemHandler, cartInfo: CartridgeInfo | null) => ConfigValues;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  /** Tear down the connection (back to the connect screen). Called when the
   *  volume becomes unreachable — the device was reset or unplugged, which
   *  invalidates the directory handle. */
  onDisconnect: () => void;
}

/**
 * Whether an error means the mounted volume is gone — the device was reset or
 * unplugged, so its directory handle is now invalid. Distinct from a transient
 * read failure while the device regenerates a file (which the poll just
 * retries). Matches the raw DOMException names and the friendly messages the
 * DirectoryTransport wraps them in.
 */
export function isVolumeGone(e: unknown): boolean {
  const name = (e as DOMException)?.name;
  if (name === "NotFoundError" || name === "NotAllowedError") return true;
  const msg = (e as Error)?.message ?? "";
  return (
    /No directory mounted/i.test(msg) ||
    /no longer on the device/i.test(msg) ||
    /was denied/i.test(msg)
  );
}

export interface UseRetrode2 {
  /** One entry per ROM on the volume (capped at {@link MAX_AUTOLOAD_ROMS}). */
  dumps: RetrodeDump[];
  /** True while (re)scanning + dumping the volume. */
  scanning: boolean;
  /** ROM files found beyond the cap (0 normally). >0 strongly implies the user
   *  picked the wrong folder — a Retrode never holds this many carts. */
  hiddenCount: number;
  /** Force a re-scan + re-dump now (also happens automatically on change). */
  onReload: () => void;
}

/**
 * Owns the Retrode 2's auto-load lifecycle: on connect (and whenever the volume
 * changes) it scans every ROM the device synthesized and dumps each one —
 * ROM + save — through the shared dump pipeline, with no Start button. The
 * Retrode is READ-ONLY through the browser, so config edits happen on a
 * separate Configure screen that DOWNLOADS a RETRODE.CFG to copy onto the
 * device; copying it (the device regenerates its files) is one of the changes
 * the poll picks up to reload.
 */
export function useRetrode2({
  driver,
  systems,
  getDb,
  getMultiDb,
  buildConfig,
  log,
  onDisconnect,
}: UseRetrode2Options): UseRetrode2 {
  const [dumps, setDumps] = useState<RetrodeDump[]>([]);
  const [scanning, setScanning] = useState(false);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const onReload = useCallback(() => setReloadKey((k) => k + 1), []);

  // Latest dependencies, read through a ref so the load effect depends only on
  // the driver + an explicit reload — not on the identity of these callbacks,
  // which would otherwise re-run the effect (and re-dump) on every render. Read
  // PER ROM at the point of use (not snapshotted once) so a DAT imported mid-
  // load is consulted for the ROMs still to come.
  const depsRef = useRef({
    systems,
    getDb,
    getMultiDb,
    buildConfig,
    log,
    onDisconnect,
  });
  depsRef.current = {
    systems,
    getDb,
    getMultiDb,
    buildConfig,
    log,
    onDisconnect,
  };

  // Monotonic across the hook's lifetime (survives effect re-runs), so each
  // (re)load gives every ROM a fresh card key → the card remounts and its
  // edit state can't outlive the bytes it was made for.
  const loadIdRef = useRef(0);

  useEffect(() => {
    if (!driver) {
      setDumps([]);
      setScanning(false);
      setHiddenCount(0);
      return;
    }
    let cancelled = false;
    let loading = false;
    let lastSig = "";
    // Abort the in-flight dump on teardown so a read can't keep running (and
    // logging) against a torn-down/closed transport. The driver reads aren't
    // mid-stream interruptible, but the pipeline stops at the next phase
    // boundary and reports a clean abort instead of a spurious error.
    const abort = new AbortController();

    const patch = (name: string, p: Partial<RetrodeDump>) => {
      if (!cancelled)
        setDumps((prev) =>
          prev.map((d) => (d.name === name ? { ...d, ...p } : d)),
        );
    };

    // If the volume vanished mid-load (device reset/unplugged), don't surface a
    // cryptic file error on a now-dead handle — log it plainly and return to the
    // connect screen. Returns true when it handled a gone-volume error.
    const handledVolumeGone = (e: unknown): boolean => {
      if (cancelled || !isVolumeGone(e)) return false;
      depsRef.current.log(
        "The Retrode is no longer reachable — it was reset or unplugged. " +
          "Reconnect to dump again.",
        "warn",
      );
      depsRef.current.onDisconnect();
      return true;
    };

    const loadAll = async () => {
      if (cancelled || loading) return;
      loading = true;
      setScanning(true);
      const loadId = ++loadIdRef.current;
      try {
        const found = await driver.scanRoms();
        if (cancelled) return;
        lastSig = await driver.volumeSignature();
        if (cancelled) return;
        // Cap the auto-load: a Retrode exposes only a couple of carts, so a
        // larger set means the user picked the wrong folder. Show + dump the
        // first few and warn, rather than flooding the UI / dumping hundreds.
        const roms = found.slice(0, MAX_AUTOLOAD_ROMS);
        const hidden = found.length - roms.length;
        setHiddenCount(hidden);
        if (hidden > 0) {
          depsRef.current.log(
            `Found ${found.length} ROM files on this volume — far more than a ` +
              `Retrode holds (a couple of cartridges). This looks like the wrong ` +
              `folder; showing the first ${roms.length}. Disconnect and pick the ` +
              `Retrode's drive.`,
            "warn",
          );
        }
        setDumps(
          roms.map((r) => ({
            name: r.name,
            loadId,
            systemId: r.systemId,
            label: r.label,
            title: r.title,
            supported: r.supported,
            state: r.supported ? "pending" : "unsupported",
          })),
        );
        for (const r of roms) {
          if (cancelled) return;
          if (!r.supported) continue;
          // Read deps fresh per ROM so a DAT/config change lands on the rest.
          const { systems, getDb, getMultiDb, buildConfig, log } =
            depsRef.current;
          const handler = systems.find((s) => s.systemId === r.systemId);
          if (!handler) {
            patch(r.name, { state: "unsupported" });
            continue;
          }
          patch(r.name, { state: "dumping", handler });
          try {
            driver.selectRom(r.name);
            const cartInfo = await driver.detectCartridge(r.systemId);
            if (cancelled) return;
            // Verify against EVERY loaded DAT, not just the device's (unreliable)
            // system guess — a Retrode dump is "verified" if it matches any
            // known dump. CRC+size collisions across systems don't happen, so
            // there are no false positives.
            const job = new DumpJobImpl(driver, handler, getMultiDb());
            job.on("onProgress", (pr) => patch(r.name, { progress: pr }));
            job.on("onLog", (m, l) => {
              if (!cancelled) log(m, l);
            });
            let result = await job.run(
              buildConfig(handler, cartInfo),
              abort.signal,
            );
            if (cancelled) return;
            // Searching every DAT means `databaseLoaded` (any-DAT-loaded)
            // over-reports for a no-match. Re-base it on the DETECTED system's
            // DAT so "no DAT for this system" stays the neutral "not checked"
            // state rather than an alarming "unverified" — and drop the no-match
            // suggestions in that neutral case (they imply we checked the right
            // DB, which we couldn't).
            if (!result.verification.matched) {
              const ownDbLoaded = getDb(r.systemId) != null;
              result = {
                ...result,
                verification: {
                  ...result.verification,
                  databaseLoaded: ownDbLoaded,
                  suggestions: ownDbLoaded
                    ? result.verification.suggestions
                    : undefined,
                },
              };
            }
            patch(r.name, { state: "done", result, cartInfo });
          } catch (e) {
            if (cancelled) return;
            // A gone volume mid-dump dooms the rest too — bail to the connect
            // screen instead of marking every remaining ROM "error".
            if (handledVolumeGone(e)) return;
            patch(r.name, { state: "error", error: (e as Error).message });
          }
        }
      } catch (e) {
        if (cancelled || handledVolumeGone(e)) return;
        depsRef.current.log(
          `Volume scan failed: ${(e as Error).message}`,
          "error",
        );
      } finally {
        if (!cancelled) setScanning(false);
        loading = false;
      }
    };

    void loadAll();

    // Poll for volume changes (cart swap, or the device regenerating files
    // after a config copy) — re-list and re-dump only when the signature moves.
    const id = window.setInterval(() => {
      if (cancelled || loading) return;
      driver
        .volumeSignature()
        .then((sig) => {
          if (!cancelled && !loading && sig !== lastSig) void loadAll();
        })
        .catch(() => {
          /* transient FS read while a file regenerates — retry next tick */
        });
    }, POLL_MS);

    return () => {
      cancelled = true;
      abort.abort();
      window.clearInterval(id);
    };
  }, [driver, reloadKey]);

  return { dumps, scanning, hiddenCount, onReload };
}
