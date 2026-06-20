import type {
  Transport,
  TransportType,
  TransportConnectOptions,
  TransportEvents,
  DeviceIdentity,
} from "@/lib/types";

/**
 * Transport for "filesystem" devices like the Retrode 2, which present
 * themselves to the host as a USB mass-storage volume rather than a streamable
 * device. The user grants access to the mounted directory via the File System
 * Access API; the driver then reads/writes files directly (the synthesized ROM
 * file, RETRODE.CFG, the .srm save) instead of streaming bytes.
 *
 * The byte-stream surface every other transport exposes — send()/receive() —
 * is intentionally unsupported here; the driver calls the file helpers below.
 *
 * Note: the File System Access API cannot re-authorize a directory handle
 * across page reloads (unlike Web Serial's getPorts()), so a filesystem device
 * is always re-picked each session — there is no silent auto-reconnect.
 */
export class DirectoryTransport implements Transport {
  readonly type: TransportType = "directory";
  private dir: FileSystemDirectoryHandle | null = null;
  private readonly events: Partial<TransportEvents> = {};

  get connected(): boolean {
    return this.dir !== null;
  }

  /** The mounted directory handle. Throws if nothing is mounted. */
  get directory(): FileSystemDirectoryHandle {
    if (!this.dir) throw new Error("No directory mounted");
    return this.dir;
  }

  async connect(_options?: TransportConnectOptions): Promise<DeviceIdentity> {
    if (!("showDirectoryPicker" in window)) {
      throw new Error(
        "This browser does not support the File System Access API. Use a " +
          "Chromium-based browser to mount the Retrode 2's directory.",
      );
    }
    const dir = await window.showDirectoryPicker({
      id: "retrode",
      mode: "readwrite",
    });
    // showDirectoryPicker(mode:"readwrite") bundles the write grant, but the
    // user can still downgrade to read-only. Confirm now so a read-only mount
    // fails here with a clear message instead of deep inside the first write
    // (a failed config/save write is otherwise a late, cryptic surprise).
    const perm = await dir.requestPermission?.({ mode: "readwrite" });
    if (perm && perm !== "granted") {
      throw new Error(
        "Read-write access to the Retrode volume wasn't granted. Re-mount the " +
          "directory and allow editing so configuration and save writes can be saved.",
      );
    }
    return this.adopt(dir);
  }

  /**
   * getFileHandle with friendly errors for the common post-mount failures —
   * the cartridge/volume pulled mid-session (NotFoundError) or permission
   * revoked (NotAllowedError) — instead of a raw DOMException reaching the UI.
   */
  private async fileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FileSystemFileHandle> {
    try {
      return await this.directory.getFileHandle(name, options);
    } catch (err) {
      const e = err as DOMException;
      if (e?.name === "NotFoundError") {
        throw new Error(
          `"${name}" is no longer on the device — was the cartridge or volume removed?`,
        );
      }
      if (e?.name === "NotAllowedError") {
        throw new Error(
          `Access to "${name}" was denied — re-mount the device with read-write permission.`,
        );
      }
      throw err;
    }
  }

  /** Adopt an already-granted directory handle. */
  adopt(dir: FileSystemDirectoryHandle): DeviceIdentity {
    this.dir = dir;
    return { name: dir.name, transport: "directory", raw: dir };
  }

  async disconnect(): Promise<void> {
    this.dir = null;
  }

  closeNow(): void {
    this.dir = null;
  }

  // ── File helpers (used by the driver instead of send/receive) ─────────────

  /** Names of all regular files in the mounted directory. */
  async listFiles(): Promise<string[]> {
    const names: string[] = [];
    for await (const entry of this.directory.values()) {
      if (entry.kind === "file") names.push(entry.name);
    }
    return names;
  }

  async hasFile(name: string): Promise<boolean> {
    try {
      await this.directory.getFileHandle(name);
      return true;
    } catch {
      return false;
    }
  }

  async readFile(
    name: string,
    onProgress?: (read: number, total: number) => void,
  ): Promise<Uint8Array> {
    const handle = await this.fileHandle(name);
    const file = await handle.getFile();
    // Without a progress callback (or stream support), read in one shot.
    if (!onProgress || typeof file.stream !== "function") {
      return new Uint8Array(await file.arrayBuffer());
    }
    // The mounted volume reads at cartridge-bus speed, so stream the file and
    // report progress per chunk rather than blocking on one big read.
    const total = file.size;
    const reader = file.stream().getReader();
    const chunks: Uint8Array[] = [];
    let read = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value);
        read += value.length;
        onProgress(read, total);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(read);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  async readText(name: string): Promise<string> {
    const handle = await this.fileHandle(name);
    const file = await handle.getFile();
    return file.text();
  }

  async writeFile(name: string, data: Uint8Array | string): Promise<void> {
    const handle = await this.fileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(data);
      await writable.close();
    } catch (err) {
      // A failed/interrupted write must not leave a half-written file or a
      // leaked stream lock: abort() discards the staged changes (the original
      // is preserved) and releases the lock.
      await writable.abort().catch(() => {});
      // QuotaExceededError here is NOT a real out-of-space: createWritable()
      // writes via a temp .crswap file + atomic rename, and a read-mostly
      // synthesized FAT (e.g. the Retrode's) has no free clusters for that swap.
      // An in-place overwrite would work, but the File System Access API offers
      // no swap-less write for a picked directory — so this volume is read-only
      // through the browser. Say so, rather than implying a retry will help.
      if ((err as DOMException)?.name === "QuotaExceededError") {
        throw new Error(
          `Can't write ${name}: this volume is read-only through the browser. ` +
            "The File System Access API can't create the temporary file it needs " +
            "on the device's synthesized filesystem. Edit the file with your " +
            "computer's file manager / a text editor instead.",
        );
      }
      throw new Error(`Failed to write ${name}: ${(err as Error).message}`);
    }
  }

  // ── Byte-stream surface (unsupported for filesystem devices) ──────────────

  async send(): Promise<void> {
    throw new Error("DirectoryTransport does not support streaming I/O");
  }

  async receive(): Promise<Uint8Array> {
    throw new Error("DirectoryTransport does not support streaming I/O");
  }

  on<K extends keyof TransportEvents>(
    event: K,
    handler: TransportEvents[K],
  ): void {
    this.events[event] = handler;
  }
}
