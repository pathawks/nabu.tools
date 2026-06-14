/**
 * Kazzo — WebUSB device wrapper.
 *
 * Low-level protocol primitives over vendor control transfers. The Kazzo
 * firmware has no dictionary layer — each `bRequest` is the opcode, and
 * wValue / wIndex carry operands directly. Reads buffer a page at a time
 * in firmware (256 B per transfer); larger regions are chunked here.
 *
 * Reimplemented from the documented protocol (see kazzo-opcodes.ts); the
 * reference host is anago's reader_kazzo.c.
 */

import {
  KAZZO_DEVICE_FILTER,
  REFUSED_REQUESTS,
  READ_PACKET_SIZE,
  REQUEST,
  INDEX,
  VERSION_STRING_SIZE,
  WRITE_XOR_MASK,
} from "./kazzo-opcodes";

/** CPU bus address ceiling (64 KiB) — reads must not run past it. */
const CPU_ADDR_CEILING = 0x10000;
/** PPU/CHR bus address ceiling (8 KiB). */
const PPU_ADDR_CEILING = 0x2000;

/** Progress callback fired at 256-byte page boundaries inside a read. */
export type KazzoProgressCb = (bytesRead: number, totalBytes: number) => void;

export class KazzoDevice {
  private device: USBDevice | null = null;
  private onDisconnect?: () => void;
  private _firmwareVersion: string | null = null;
  private _firmwareVersionBytes: Uint8Array | null = null;

  get connected(): boolean {
    return this.device?.opened ?? false;
  }

  get productName(): string {
    return this.device?.productName ?? "kazzo";
  }

  /** Firmware version string from FIRMWARE_VERSION, or "unknown" until fetched. */
  get firmwareVersion(): string {
    return this._firmwareVersion ?? "unknown";
  }

  /**
   * Raw FIRMWARE_VERSION response bytes, or null until fetched. The driver
   * fingerprints these to classify the firmware era (see ./firmware-m2):
   * the INL-distributed clipped build has the version section erased (all
   * 0xFF, no terminator), which the decoded string can't represent.
   */
  get firmwareVersionBytes(): Uint8Array | null {
    return this._firmwareVersionBytes;
  }

  /** Prompt user to select device. */
  async connect(): Promise<void> {
    const device = await navigator.usb!.requestDevice({
      filters: [KAZZO_DEVICE_FILTER],
    });
    await this.openDevice(device);
  }

  /** Reconnect to a previously authorized device. */
  async connectWithDevice(device: USBDevice): Promise<void> {
    await this.openDevice(device);
  }

  private async openDevice(device: USBDevice): Promise<void> {
    await device.open();
    await device.selectConfiguration(1);
    await device.claimInterface(0);
    this.device = device;
    navigator.usb!.addEventListener("disconnect", this.handleDisconnect);
  }

  async disconnect(): Promise<void> {
    navigator.usb!.removeEventListener("disconnect", this.handleDisconnect);
    if (this.device?.opened) {
      try {
        await this.device.releaseInterface(0);
      } catch {
        /* best-effort */
      }
      try {
        await this.device.close();
      } catch {
        /* best-effort */
      }
    }
    this.device = null;
    this._firmwareVersion = null;
    this._firmwareVersionBytes = null;
  }

  onDisconnected(handler: () => void): void {
    this.onDisconnect = handler;
  }

  private handleDisconnect = (event: USBConnectionEvent) => {
    if (event.device !== this.device) return;
    // Physical unplug. The hook's disconnect handler checks transport
    // .connected (false once we null the device below) and so skips
    // transport.disconnect(), meaning our disconnect() never runs — tear
    // down the same state here: drop the global listener (the gone device
    // can't be released/closed) and clear the firmware caches so they can't
    // outlive the device.
    navigator.usb!.removeEventListener("disconnect", this.handleDisconnect);
    this.device = null;
    this._firmwareVersion = null;
    this._firmwareVersionBytes = null;
    this.onDisconnect?.();
  };

  // ─── Raw control transfers ──────────────────────────────────────────────

  /**
   * Hardware safety: nabu is a read-only dumper and must never program a
   * cartridge's flash, firmware, or disk — nor drive flash command cycles onto
   * the cart bus. Refuse every such request the firmware exposes (see
   * REFUSED_REQUESTS) before it goes out.
   */
  private assertReadOnly(request: number): void {
    if (REFUSED_REQUESTS.has(request)) {
      throw new Error(
        `Refusing Kazzo flash/firmware request ${request}: nabu only ` +
          `reads cartridges and never programs them.`,
      );
    }
  }

  /** Issue a vendor IN control transfer and return the response bytes. */
  async controlIn(
    request: number,
    value: number,
    index: number,
    length: number,
  ): Promise<Uint8Array> {
    this.assertReadOnly(request);
    if (!this.device) throw new Error("Device not connected");

    const result = await this.device.controlTransferIn(
      {
        requestType: "vendor",
        recipient: "device",
        request,
        value: value & 0xffff,
        index: index & 0xffff,
      },
      length,
    );

    if (result.status !== "ok") {
      throw new Error(
        `Kazzo control IN failed (request=${request}, status=${result.status})`,
      );
    }

    // A status-ok transfer can still carry fewer bytes than requested. Every
    // caller wants exactly the length it asked for (pages, the version section,
    // the 1-byte status/VRAM reads), so surface a short read as an error rather
    // than fabricating empty/undefined data downstream.
    const received = result.data?.byteLength ?? 0;
    if (received < length) {
      throw new Error(
        `Kazzo control IN short read (request=${request}, addr=$${(value & 0xffff).toString(16)}, got ${received}, expected ${length})`,
      );
    }
    return new Uint8Array(
      result.data!.buffer,
      result.data!.byteOffset,
      result.data!.byteLength,
    );
  }

  /**
   * Issue a vendor OUT control transfer. The payload is XORed with
   * {@link WRITE_XOR_MASK} before transmission to work around V-USB losing
   * bits on long runs of 0xFF; the firmware un-masks on receive.
   */
  async controlOut(
    request: number,
    value: number,
    index: number,
    data: Uint8Array,
  ): Promise<void> {
    this.assertReadOnly(request);
    if (!this.device) throw new Error("Device not connected");

    const masked = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      masked[i] = data[i] ^ WRITE_XOR_MASK;
    }

    const result = await this.device.controlTransferOut(
      {
        requestType: "vendor",
        recipient: "device",
        request,
        value: value & 0xffff,
        index: index & 0xffff,
      },
      masked,
    );

    if (result.status !== "ok" || result.bytesWritten !== data.length) {
      throw new Error(
        `Kazzo control OUT failed (request=${request}, status=${result.status}, wrote=${result.bytesWritten}/${data.length})`,
      );
    }
  }

  // ─── Chunked bus-access helpers ─────────────────────────────────────────

  /**
   * Read `length` bytes starting at `address` using `request`, looping
   * 256-byte page transfers. Mirrors reader_kazzo.c's `read_main`. Checks
   * the abort signal and reports progress at each page boundary.
   */
  private async readChunked(
    request: number,
    address: number,
    length: number,
    ceiling: number,
    onProgress?: KazzoProgressCb,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    // Fail loud rather than wrap: the control-transfer wValue is 16-bit, so a
    // region running past the bus's address ceiling would silently alias to
    // low addresses and reassemble a wrong-but-plausible dump.
    if (address < 0 || address + length > ceiling) {
      throw new Error(
        `Kazzo read out of range: $${address.toString(16)}+${length} exceeds $${ceiling.toString(16)}`,
      );
    }

    const result = new Uint8Array(length);
    let offset = 0;
    let addr = address;

    while (offset < length) {
      signal?.throwIfAborted();
      const n = Math.min(length - offset, READ_PACKET_SIZE);
      // controlIn throws on a short read, so each chunk is exactly `n` bytes.
      const chunk = await this.controlIn(request, addr, INDEX.IMPLIED, n);
      result.set(chunk, offset);
      offset += n;
      addr += n;
      onProgress?.(offset, length);
    }

    return result;
  }

  // ─── Domain methods ─────────────────────────────────────────────────────

  /**
   * The firmware's ECHO opcode: returns `[value_lo, value_hi, index_lo,
   * index_hi]`. Unused — init's connectivity touch is fetchFirmwareVersion();
   * kept to document the opcode surface.
   */
  async echo(value: number, index: number): Promise<Uint8Array> {
    return this.controlIn(REQUEST.ECHO, value, index, 4);
  }

  /**
   * Drive PHI2 (the CPU clock) before bus access — the firmware needs it
   * initialized to synthesize read/write cycles. Issued once per dump
   * region by the bus adapter's `setup()`.
   */
  async phi2Init(): Promise<void> {
    await this.controlIn(REQUEST.PHI2_INIT, 0, 0, 1);
  }

  /**
   * Read PRG (CPU bus) starting at `address` for `length` bytes. The
   * firmware synthesizes NES bus cycles per byte; mapper banking is the
   * host's responsibility (poke registers via {@link cpuWrite} first).
   */
  async cpuRead(
    address: number,
    length: number,
    onProgress?: KazzoProgressCb,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.readChunked(
      REQUEST.CPU_READ,
      address,
      length,
      CPU_ADDR_CEILING,
      onProgress,
      signal,
    );
  }

  /** Read CHR (PPU bus) starting at `address` for `length` bytes. */
  async ppuRead(
    address: number,
    length: number,
    onProgress?: KazzoProgressCb,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.readChunked(
      REQUEST.PPU_READ,
      address,
      length,
      PPU_ADDR_CEILING,
      onProgress,
      signal,
    );
  }

  /**
   * Write every byte of `bytes` to CPU-bus `address` in a single
   * CPU_WRITE_6502 transfer — the firmware runs one 6502 write cycle per byte
   * at the same address. This is how a serially-loaded register (MMC1's shift
   * register) is clocked atomically: all five shifted bytes ride in one USB
   * transfer instead of five. `controlOut` applies the 0xA5 mask to the whole
   * payload.
   */
  async cpuWriteBytes(address: number, bytes: Uint8Array): Promise<void> {
    await this.controlOut(REQUEST.CPU_WRITE_6502, address, INDEX.IMPLIED, bytes);
  }

  /**
   * Write one byte to the CPU bus at `address` via the firmware's
   * 6502-style write cycle. Used to poke mapper registers (banking,
   * UxROM/MMC3 latches, etc.).
   */
  async cpuWrite(address: number, byte: number): Promise<void> {
    await this.cpuWriteBytes(address, new Uint8Array([byte & 0xff]));
  }

  /** Write one byte to the PPU bus at `address`. */
  async ppuWrite(address: number, byte: number): Promise<void> {
    await this.controlOut(
      REQUEST.PPU_WRITE,
      address,
      INDEX.IMPLIED,
      new Uint8Array([byte & 0xff]),
    );
  }

  /**
   * Query and cache the firmware version string. Returns the same value on
   * subsequent calls; safe to call once at init.
   */
  async fetchFirmwareVersion(): Promise<string> {
    if (this._firmwareVersion !== null) return this._firmwareVersion;

    const bytes = await this.controlIn(
      REQUEST.FIRMWARE_VERSION,
      0,
      0,
      VERSION_STRING_SIZE,
    );
    this._firmwareVersionBytes = bytes;
    const nul = bytes.indexOf(0);
    const end = nul === -1 ? bytes.length : nul;
    this._firmwareVersion = new TextDecoder("ascii").decode(
      bytes.subarray(0, end),
    );
    return this._firmwareVersion;
  }

  /**
   * Probe nametable mirroring via the firmware's VRAM A10 check. Returns
   * the 4-bit pattern documented at VRAM_CONNECTION.
   */
  async vramConnection(): Promise<number> {
    const bytes = await this.controlIn(REQUEST.VRAM_CONNECTION, 0, 0, 1);
    return bytes[0] & 0x0f;
  }
}
