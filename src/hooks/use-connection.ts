import { useState, useCallback, useEffect, useRef } from "react";
import { MockDriver } from "@/lib/core/mock-driver";
import { DEVICES, type DeviceDef } from "@/lib/core/devices";
import { CONNECTION_ENTRIES } from "@/lib/core/connection-registry";
import type { DeviceDriver, DeviceInfo, Transport } from "@/lib/types";

// ─── Device probing ──────────────────────────────────────────────────────

/**
 * Whether a WebUSB device belongs to `dev`, resolving entries that share a
 * VID/PID. A def with `usbProduct` matches only when the device's iProduct
 * string contains it; a def without one is the catch-all for its VID/PID,
 * matched only when no sibling's `usbProduct` claims this device. The Kazzo
 * and INL Retro both enumerate as 16c0:05dc — the Kazzo reports iProduct
 * "kazzo", so without this both drivers would claim either device and the
 * INL driver would run against kazzo firmware (Device error 0xff).
 */
export function webusbMatches(
  d: USBDevice,
  dev: DeviceDef,
  defs: DeviceDef[],
): boolean {
  if (d.vendorId !== dev.vendorId || d.productId !== dev.productId) return false;
  return matchesUsbProduct(d.productName ?? "", dev, defs);
}

/**
 * The iProduct-substring half of {@link webusbMatches}, split out so the
 * post-selection check can reuse it once only the product string is known. A
 * def with `usbProduct` claims the device when its product string contains the
 * substring; a def without one is the catch-all, matched only when no sibling's
 * `usbProduct` claims it.
 */
function matchesUsbProduct(
  productName: string,
  dev: DeviceDef,
  defs: DeviceDef[],
): boolean {
  if (dev.usbProduct) return productName.includes(dev.usbProduct);
  return !defs.some(
    (o) =>
      o !== dev &&
      o.vendorId === dev.vendorId &&
      o.productId === dev.productId &&
      o.usbProduct &&
      productName.includes(o.usbProduct),
  );
}

/** Check all browser device APIs for previously-authorized, currently-connected devices. */
async function probeAvailableDevices(): Promise<Set<string>> {
  const available = new Set<string>();
  const entries = Object.entries(DEVICES);

  try {
    const ports = (await navigator.serial?.getPorts()) ?? [];
    for (const port of ports) {
      const info = port.getInfo();
      for (const [id, dev] of entries) {
        if (
          dev.transport === "serial" &&
          info.usbVendorId === dev.vendorId &&
          info.usbProductId === dev.productId
        )
          available.add(id);
      }
    }
  } catch {
    /* API unavailable */
  }

  try {
    const devices = (await navigator.usb?.getDevices()) ?? [];
    const defs = entries.map(([, d]) => d);
    for (const d of devices) {
      for (const [id, dev] of entries) {
        if (dev.transport === "webusb" && webusbMatches(d, dev, defs))
          available.add(id);
      }
    }
  } catch {
    /* API unavailable */
  }

  try {
    const devices = (await navigator.hid?.getDevices()) ?? [];
    for (const d of devices) {
      for (const [id, dev] of entries) {
        if (
          dev.transport === "webhid" &&
          d.vendorId === dev.vendorId &&
          d.productId === dev.productId
        )
          available.add(id);
      }
    }
  } catch {
    /* API unavailable */
  }

  return available;
}

/** Find a previously-authorized native device/port for a given DeviceDef. */
async function findAuthorized(
  dev: DeviceDef,
): Promise<SerialPort | USBDevice | HIDDevice | null> {
  switch (dev.transport) {
    case "serial": {
      const ports = (await navigator.serial?.getPorts()) ?? [];
      return (
        ports.find((p) => {
          const info = p.getInfo();
          return (
            info.usbVendorId === dev.vendorId &&
            info.usbProductId === dev.productId
          );
        }) ?? null
      );
    }
    case "webusb": {
      const devices = (await navigator.usb?.getDevices()) ?? [];
      const defs = Object.values(DEVICES);
      return devices.find((d) => webusbMatches(d, dev, defs)) ?? null;
    }
    case "webhid": {
      const devices = (await navigator.hid?.getDevices()) ?? [];
      return (
        devices.find(
          (d) => d.vendorId === dev.vendorId && d.productId === dev.productId,
        ) ?? null
      );
    }
    default:
      return null;
  }
}

const TRANSPORT_LABEL: Record<string, string> = {
  serial: "serial port",
  webhid: "HID device",
  webusb: "USB device",
};

/** localStorage key for the last successfully-connected device id. */
const LAST_DEVICE_KEY = "nabu:last-device";

type LogFn = (msg: string, level?: "info" | "warn" | "error") => void;

interface UseConnectionOptions {
  log: LogFn;
  onReady: (driver: DeviceDriver, info: DeviceInfo) => void;
  /**
   * Called after the device is torn down, on BOTH the explicit Disconnect
   * button and a device-initiated disconnect (physical unplug). Lets the
   * caller clear per-session state (selected system, config, dump result)
   * that isn't owned by this hook, so a replug/auto-reconnect starts fresh
   * instead of resurrecting the previous cartridge's report.
   */
  onDisconnected?: () => void;
}

export function useConnection({
  log,
  onReady,
  onDisconnected,
}: UseConnectionOptions) {
  const [connected, setConnected] = useState(false);
  const [driver, setDriver] = useState<DeviceDriver | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<DeviceInfo | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [availableDevices, setAvailableDevices] = useState<Set<string>>(
    new Set(),
  );

  const driverRef = useRef<DeviceDriver | null>(null);
  const lastDeviceIdRef = useRef<string | null>(null);
  const handleConnectRef = useRef<((id: string) => Promise<void>) | null>(null);
  // Latest onDisconnected via ref so the transport's onDisconnect listener
  // (registered once at connect time) always calls the current callback
  // without re-registering whenever the callback identity changes.
  const onDisconnectedRef = useRef(onDisconnected);

  // Keep ref in sync for cleanup handler
  useEffect(() => {
    driverRef.current = driver;
  }, [driver]);

  useEffect(() => {
    onDisconnectedRef.current = onDisconnected;
  }, [onDisconnected]);

  // Close transport on page unload/refresh. Prefer the synchronous
  // closeNow teardown: the awaits inside disconnect() may never resume in
  // a dying document, leaving the port held and (on serial) hanging the
  // reload. pagehide is registered too — it fires in cases beforeunload
  // doesn't (e.g. bfcache navigations), and the teardown is idempotent.
  useEffect(() => {
    const cleanup = () => {
      try {
        const transport = driverRef.current?.transport;
        if (transport?.closeNow) transport.closeNow();
        // Fallback for transports without closeNow: disconnect() is async,
        // and the surrounding try/catch can't catch a rejected promise, so
        // swallow it here to avoid an unhandled rejection during unload.
        else transport?.disconnect()?.catch(() => {});
      } catch {
        // Best-effort — page is unloading
      }
    };
    window.addEventListener("beforeunload", cleanup);
    window.addEventListener("pagehide", cleanup);
    return () => {
      window.removeEventListener("beforeunload", cleanup);
      window.removeEventListener("pagehide", cleanup);
    };
  }, []);

  // ─── Probe for available devices ──────────────────────────────────────

  useEffect(() => {
    const reprobe = () =>
      probeAvailableDevices().then((available) => {
        setAvailableDevices(available);
        // Auto-reconnect when the last-used device reappears (e.g. cart swap)
        const lastId = lastDeviceIdRef.current;
        if (lastId && available.has(lastId) && !driverRef.current) {
          handleConnectRef.current?.(lastId);
        }
      });
    reprobe();

    const usb = navigator.usb;
    const hid = navigator.hid;
    const serial = navigator.serial;
    usb?.addEventListener("connect", reprobe);
    usb?.addEventListener("disconnect", reprobe);
    hid?.addEventListener("connect", reprobe);
    hid?.addEventListener("disconnect", reprobe);
    serial?.addEventListener("connect", reprobe);
    serial?.addEventListener("disconnect", reprobe);
    return () => {
      usb?.removeEventListener("connect", reprobe);
      usb?.removeEventListener("disconnect", reprobe);
      hid?.removeEventListener("connect", reprobe);
      hid?.removeEventListener("disconnect", reprobe);
      serial?.removeEventListener("connect", reprobe);
      serial?.removeEventListener("disconnect", reprobe);
    };
  }, []);

  const handleDisconnect = useCallback(async () => {
    // Read via ref, not closure: transport.on("onDisconnect", …) is registered
    // inside connectDevice BEFORE finishConnect publishes the driver, so a
    // device-initiated disconnect callback would otherwise see the stale
    // driver === null from the closure and skip dispose().
    const drv = driverRef.current;
    // A device-initiated disconnect can fire mid-initialize, before any driver
    // is published. There's nothing to tear down or clear then — bail before
    // emitting a spurious "Disconnected" and clearing caller state for a
    // connection that never committed. (The Disconnect button only fires with a
    // published driver, so it's unaffected.)
    if (!drv) return;
    if (drv.transport?.connected) {
      try {
        await drv.transport.disconnect();
      } catch (e) {
        const msg = (e as Error).message;
        if (!msg.includes("closed")) {
          log(`Disconnect warning: ${msg}`, "warn");
        }
      }
    }
    drv?.dispose?.();
    driverRef.current = null;
    setDriver(null);
    setDeviceInfo(null);
    setConnected(false);
    setConnectError(null);
    log("Disconnected");
    // Clear caller-owned per-session state (dump result, selected system,
    // config) on BOTH paths — button and physical unplug — so an
    // auto-reconnect on replug doesn't resurrect the previous dump's report.
    onDisconnectedRef.current?.();
    // Re-probe so the connect screen shows current availability
    probeAvailableDevices().then(setAvailableDevices);
  }, [log]);

  /** Shared post-connect: set state and notify caller. */
  const finishConnect = useCallback(
    (drv: DeviceDriver, info: DeviceInfo, deviceId?: string) => {
      if (deviceId) {
        lastDeviceIdRef.current = deviceId;
        // Persist across reloads so the page-load auto-reconnect tries the
        // device the user actually had connected before probing the rest.
        try {
          localStorage.setItem(LAST_DEVICE_KEY, deviceId);
        } catch {
          /* storage unavailable (private mode etc.) */
        }
      }
      // Set the ref synchronously so reprobe() can't race us into a duplicate
      // connection before React commits the driver state update.
      driverRef.current = drv;
      setDriver(drv);
      setDeviceInfo(info);
      setConnected(true);
      onReady(drv, info);
    },
    [onReady],
  );

  /**
   * Connect to a registered device.
   *
   * Three race-guard checkpoints (pre-I/O, post-findAuthorized, post-open)
   * make it safe to call concurrently from auto-reconnect probes and the
   * manual handleConnect path: whichever call publishes a driver first wins,
   * and any later caller observes driverRef.current and bails — closing its
   * transport on the rare 3-way tie so we don't leak a port.
   *
   * `auto: true` requires a previously-authorized device and never prompts
   * the user (page-load reconnect has no user gesture to spend).
   *
   * Returns true if this call published a driver, false otherwise.
   */
  const connectDevice = useCallback(
    async (deviceId: string, opts: { auto: boolean }): Promise<boolean> => {
      if (driverRef.current) return false;

      const entry = CONNECTION_ENTRIES[deviceId];
      const dev = DEVICES[deviceId];
      if (!entry || !dev) return false;

      const authorized = await findAuthorized(dev);
      if (opts.auto && !authorized) return false;
      if (driverRef.current) return false;

      const transport = entry.createTransport();
      const transportLabel = TRANSPORT_LABEL[dev.transport] ?? dev.transport;
      log(
        opts.auto || authorized
          ? "Connecting..."
          : `Requesting ${transportLabel}...`,
      );

      try {
        const identity = await entry.connect(transport, { authorized });

        if (driverRef.current) {
          await transport.disconnect().catch(() => {});
          return false;
        }

        // The interactive chooser can only filter by VID/PID, so on a shared
        // VID/PID (Kazzo and INL both enumerate as 16c0:05dc) the user can pick
        // the sibling unit. Verify the opened device's product string matches
        // this def before initializing, so a mis-pick fails fast with a clear
        // message instead of an opaque firmware error on the first opcode.
        if (
          dev.transport === "webusb" &&
          !matchesUsbProduct(identity.name ?? "", dev, Object.values(DEVICES))
        ) {
          await transport.disconnect().catch(() => {});
          throw new Error(
            `Selected USB device "${identity.name}" is not a ${dev.name}. ` +
              `Pick the ${dev.name} from the device chooser.`,
          );
        }

        log(`Opened ${transportLabel}: ${identity.name}`);

        transport.on("onDisconnect", () => {
          log("Device disconnected", "warn");
          handleDisconnect();
        });

        const drv = entry.createDriver(transport);
        drv.on("onLog", (msg, level) => log(msg, level));

        log(entry.preInitLog ?? "Initializing device...");
        const info = await drv.initialize();

        // Final race check — another path may have published its driver, or
        // the device may have been unplugged, while we were awaiting
        // initialize(). Don't publish a driver wrapping a closed transport.
        if (driverRef.current || !transport.connected) {
          await transport.disconnect().catch(() => {});
          return false;
        }

        log(entry.postInitLog?.(info) ?? `Connected: ${info.deviceName}`);
        finishConnect(drv, info, deviceId);
        return true;
      } catch (e) {
        // entry.connect or drv.initialize threw — close the transport so we
        // don't leak an open serial port / claimed USB interface / opened
        // HID device, then propagate.
        await transport.disconnect().catch(() => {});
        throw e;
      }
    },
    [log, handleDisconnect, finishConnect],
  );

  // ─── Auto-reconnect on page load ──────────────────────────────────────

  const autoConnectAttempted = useRef(false);
  useEffect(() => {
    if (autoConnectAttempted.current) return;
    autoConnectAttempted.current = true;

    (async () => {
      // Last-used device first (persisted across reloads), then the rest
      // in registry order — with several authorized devices present, a
      // reload should resume the one that was actually in use.
      let lastUsed: string | null = null;
      try {
        lastUsed = localStorage.getItem(LAST_DEVICE_KEY);
      } catch {
        /* storage unavailable */
      }
      const ids = Object.keys(CONNECTION_ENTRIES);
      if (lastUsed && ids.includes(lastUsed)) {
        ids.splice(ids.indexOf(lastUsed), 1);
        ids.unshift(lastUsed);
      }
      for (const id of ids) {
        try {
          if (await connectDevice(id, { auto: true })) return;
        } catch (e) {
          log(`Auto-reconnect failed: ${(e as Error).message}`, "warn");
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── Manual connect ────────────────────────────────────────────────────

  const handleConnect = useCallback(
    async (deviceId: string) => {
      const dev = DEVICES[deviceId];
      if (!dev) return;
      setConnectError(null);

      const apiAvailable: Record<string, boolean> = {
        serial: !!navigator.serial,
        webusb: !!navigator.usb,
        webhid: !!navigator.hid,
      };
      if (!apiAvailable[dev.transport]) {
        setConnectError(
          `${dev.transport} API is not available. Use Chrome or Edge.`,
        );
        return;
      }

      try {
        await connectDevice(deviceId, { auto: false });
      } catch (e) {
        const msg = (e as Error).message;
        if (
          msg.includes("No port selected") ||
          msg.includes("No device selected")
        ) {
          log("Selection cancelled", "warn");
        } else {
          setConnectError(msg);
          log(`Connection error: ${msg}`, "error");
        }
      }
    },
    [log, connectDevice],
  );

  // Keep ref in sync so the probe effect can trigger reconnection
  useEffect(() => {
    handleConnectRef.current = handleConnect;
  }, [handleConnect]);

  const handleMockConnect = useCallback(async () => {
    log("Connecting to mock device...");
    setConnectError(null);
    const mockTransport = {
      type: "serial" as const,
      connected: true,
      connect: async () => ({ name: "Mock", transport: "serial" as const }),
      disconnect: async () => {},
      send: async () => {},
      receive: async () => new Uint8Array(0),
      on: () => {},
    } satisfies Transport;

    const mockDriver = new MockDriver(mockTransport);
    const info = await mockDriver.initialize();
    log(`Connected: ${info.deviceName} (fw: ${info.firmwareVersion})`);
    finishConnect(mockDriver, info);
  }, [log, finishConnect]);

  return {
    connected,
    driver,
    deviceInfo,
    connectError,
    availableDevices,
    handleConnect,
    handleMockConnect,
    handleDisconnect,
  };
}
