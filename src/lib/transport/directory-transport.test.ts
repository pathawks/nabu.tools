import { describe, it, expect } from "vitest";
import { DirectoryTransport } from "./directory-transport";

// ── helpers ──────────────────────────────────────────────────────────────────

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

function bytes(...vals: number[]): Uint8Array {
  return Uint8Array.from(vals);
}

// ── Fake File System Access API objects ───────────────────────────────────────
// These are deliberately minimal: only the surface DirectoryTransport touches.
// They are plain objects cast to the DOM handle types where the transport needs
// them, so the cast lives at the boundary and the test body stays untyped-free.

/** Records the call order across a writable's lifecycle methods. */
interface WriteRecorder {
  readonly order: string[];
  /** Bytes/strings handed to write(). */
  readonly written: (ArrayBufferView | string)[];
  abortCalls: number;
}

/**
 * A fake FileSystemWritableFileStream. `failOn` lets a test force write() or
 * close() to throw so we can exercise the abort-and-rethrow path.
 */
function makeWritable(
  rec: WriteRecorder,
  failOn?: "write" | "close",
  failMessage = "disk full",
): FileSystemWritableFileStream {
  const writable = {
    write(data: ArrayBufferView | string): Promise<void> {
      rec.order.push("write");
      if (failOn === "write") return Promise.reject(new Error(failMessage));
      rec.written.push(data);
      return Promise.resolve();
    },
    close(): Promise<void> {
      rec.order.push("close");
      if (failOn === "close") return Promise.reject(new Error(failMessage));
      return Promise.resolve();
    },
    abort(): Promise<void> {
      rec.abortCalls += 1;
      rec.order.push("abort");
      return Promise.resolve();
    },
  };
  return writable as unknown as FileSystemWritableFileStream;
}

/** A fake FileSystemFileHandle whose createWritable returns the given writable. */
function makeFileHandle(writable: FileSystemWritableFileStream): FileSystemFileHandle {
  const handle = {
    kind: "file" as const,
    createWritable(): Promise<FileSystemWritableFileStream> {
      return Promise.resolve(writable);
    },
  };
  return handle as unknown as FileSystemFileHandle;
}

/**
 * A directory handle that resolves getFileHandle(name, {create:true}) to a
 * handle whose createWritable yields `writable`. Used for the writeFile tests.
 */
function dirForWrite(writable: FileSystemWritableFileStream): FileSystemDirectoryHandle {
  const dir = {
    name: "vol",
    getFileHandle(): Promise<FileSystemFileHandle> {
      return Promise.resolve(makeFileHandle(writable));
    },
  };
  return dir as unknown as FileSystemDirectoryHandle;
}

/** A fake File. `streamChunks`, when present, backs file.stream(). */
function makeFile(
  data: Uint8Array,
  streamChunks?: Uint8Array[],
): File {
  const file = {
    size: data.length,
    arrayBuffer(): Promise<ArrayBuffer> {
      // Hand back a fresh, exact-length copy (not the backing store's buffer).
      const copy = data.slice();
      return Promise.resolve(
        copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
      );
    },
    stream(): ReadableStream<Uint8Array> {
      let i = 0;
      const chunks = streamChunks ?? [data];
      const reader = {
        read(): Promise<ReadableStreamReadResult<Uint8Array>> {
          if (i >= chunks.length) {
            return Promise.resolve({ done: true, value: undefined });
          }
          const value = chunks[i];
          i += 1;
          return Promise.resolve({ done: false, value });
        },
        releaseLock(): void {},
      };
      return {
        getReader() {
          return reader;
        },
      } as unknown as ReadableStream<Uint8Array>;
    },
  };
  return file as unknown as File;
}

/** A directory handle that serves the given File via getFileHandle/getFile. */
function dirForRead(name: string, file: File): FileSystemDirectoryHandle {
  const dir = {
    name: "vol",
    getFileHandle(requested: string): Promise<FileSystemFileHandle> {
      if (requested !== name) {
        return Promise.reject(new Error(`NotFoundError: ${requested}`));
      }
      const handle = {
        kind: "file" as const,
        getFile(): Promise<File> {
          return Promise.resolve(file);
        },
      };
      return Promise.resolve(handle as unknown as FileSystemFileHandle);
    },
  };
  return dir as unknown as FileSystemDirectoryHandle;
}

/** Mount a directory handle onto a fresh transport via adopt(). */
function mounted(dir: FileSystemDirectoryHandle): DirectoryTransport {
  const t = new DirectoryTransport();
  t.adopt(dir);
  return t;
}

// ── writeFile: success ─────────────────────────────────────────────────────────

describe("DirectoryTransport.writeFile — success", () => {
  it("calls createWritable -> write(data) -> close() in order, bytes reach the writable", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const writable = makeWritable(rec);
    const t = mounted(dirForWrite(writable));

    const payload = bytes(0xde, 0xad, 0xbe, 0xef);
    await t.writeFile("RETRODE.CFG", payload);

    expect(rec.order).toEqual(["write", "close"]);
    expect(rec.abortCalls).toBe(0);
    expect(rec.written).toHaveLength(1);
    expectBytesEqual(rec.written[0] as Uint8Array, payload);
  });

  it("passes a string payload straight through to write()", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const t = mounted(dirForWrite(makeWritable(rec)));

    await t.writeFile("notes.txt", "hello");

    expect(rec.order).toEqual(["write", "close"]);
    expect(rec.written[0]).toBe("hello");
  });
});

// ── writeFile: failure (the recently-changed behavior) ──────────────────────────

describe("DirectoryTransport.writeFile — failure aborts + rethrows with context", () => {
  it("aborts the writable when write() throws and rejects with 'Failed to write <name>'", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const writable = makeWritable(rec, "write", "device offline");
    const t = mounted(dirForWrite(writable));

    await expect(t.writeFile("save.srm", bytes(1, 2, 3))).rejects.toThrow(
      /^Failed to write save\.srm/,
    );

    // abort() must have been invoked exactly once to discard staged changes
    // and release the stream lock.
    expect(rec.abortCalls).toBe(1);
    // write() was attempted, then abort fired; close() never ran.
    expect(rec.order).toEqual(["write", "abort"]);
  });

  it("includes the original error's message in the thrown context", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const t = mounted(dirForWrite(makeWritable(rec, "write", "device offline")));

    const err = await t.writeFile("save.srm", bytes(1)).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe("Failed to write save.srm: device offline");
  });

  it("aborts and rethrows when close() throws (write succeeded but flush failed)", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const writable = makeWritable(rec, "close", "flush interrupted");
    const t = mounted(dirForWrite(writable));

    await expect(t.writeFile("RETRODE.CFG", bytes(7, 7))).rejects.toThrow(
      "Failed to write RETRODE.CFG: flush interrupted",
    );

    expect(rec.abortCalls).toBe(1);
    // write() and close() both ran, then abort cleaned up.
    expect(rec.order).toEqual(["write", "close", "abort"]);
  });

  it("does not mask the original failure even if abort() itself rejects", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const writable = {
      write(): Promise<void> {
        rec.order.push("write");
        return Promise.reject(new Error("primary failure"));
      },
      close(): Promise<void> {
        rec.order.push("close");
        return Promise.resolve();
      },
      abort(): Promise<void> {
        rec.abortCalls += 1;
        rec.order.push("abort");
        return Promise.reject(new Error("abort also failed"));
      },
    } as unknown as FileSystemWritableFileStream;
    const t = mounted(dirForWrite(writable));

    // The .catch(() => {}) on abort() means the abort rejection is swallowed and
    // the caller still sees the original write failure.
    const err = await t.writeFile("save.srm", bytes(0)).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err!.message).toBe("Failed to write save.srm: primary failure");
    expect(rec.abortCalls).toBe(1);
  });

  it("maps QuotaExceededError to a read-only-volume message (the synthesized-FAT swap-file case)", async () => {
    const rec: WriteRecorder = { order: [], written: [], abortCalls: 0 };
    const writable = {
      write(): Promise<void> {
        rec.order.push("write");
        // createWritable's temp .crswap can't be allocated on a read-mostly
        // synthesized FAT with no free clusters → QuotaExceededError.
        const e = Object.assign(new Error("quota"), {
          name: "QuotaExceededError",
        });
        return Promise.reject(e);
      },
      close: () => Promise.resolve(),
      abort: () => {
        rec.abortCalls += 1;
        return Promise.resolve();
      },
    } as unknown as FileSystemWritableFileStream;
    const t = mounted(dirForWrite(writable));

    await expect(t.writeFile("RETRODE.CFG", bytes(1, 2))).rejects.toThrow(
      /read-only through the browser/,
    );
    expect(rec.abortCalls).toBe(1);
  });
});

// ── readFile: one-shot path (no onProgress) ─────────────────────────────────────

describe("DirectoryTransport.readFile — without onProgress", () => {
  it("returns file.arrayBuffer() bytes in one shot", async () => {
    const payload = bytes(10, 20, 30, 40, 50);
    const t = mounted(dirForRead("game.bin", makeFile(payload)));

    const out = await t.readFile("game.bin");
    expectBytesEqual(out, payload);
  });

  it("falls back to one-shot read when the File has no stream() method", async () => {
    const payload = bytes(1, 2, 3);
    // A File whose stream isn't a function: even with onProgress, the transport
    // must take the arrayBuffer() path.
    const file = {
      size: payload.length,
      arrayBuffer(): Promise<ArrayBuffer> {
        const copy = payload.slice();
        return Promise.resolve(
          copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
        );
      },
      stream: undefined,
    } as unknown as File;
    const t = mounted(dirForRead("game.bin", file));

    const progress: { read: number; total: number }[] = [];
    const out = await t.readFile("game.bin", (read, total) =>
      progress.push({ read, total }),
    );
    expectBytesEqual(out, payload);
    expect(progress).toHaveLength(0); // never streamed
  });
});

// ── readFile: streaming path (with onProgress) ──────────────────────────────────

describe("DirectoryTransport.readFile — with onProgress (streamed)", () => {
  it("streams via file.stream(), reports monotonic progress, reassembles the source bytes", async () => {
    const chunks = [bytes(1, 2, 3), bytes(4, 5), bytes(6, 7, 8, 9)];
    const full = bytes(1, 2, 3, 4, 5, 6, 7, 8, 9);
    const t = mounted(dirForRead("rom.bin", makeFile(full, chunks)));

    const progress: { read: number; total: number }[] = [];
    const out = await t.readFile("rom.bin", (read, total) =>
      progress.push({ read, total }),
    );

    expectBytesEqual(out, full);

    // One tick per non-empty chunk.
    expect(progress).toHaveLength(chunks.length);
    // total is constant and equals file.size for every tick.
    for (const tick of progress) expect(tick.total).toBe(full.length);
    // read is strictly increasing (monotonic) and the final tick reaches total.
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i].read).toBeGreaterThan(progress[i - 1].read);
    }
    expect(progress[progress.length - 1].read).toBe(full.length);
    // Fraction reaches read === total.
    const last = progress[progress.length - 1];
    expect(last.read).toBe(last.total);
  });

  it("skips empty/undefined chunks without emitting a progress tick for them", async () => {
    // A stream that yields a real chunk, then a falsy value, then the rest.
    const data = bytes(0xaa, 0xbb, 0xcc, 0xdd);
    const file = {
      size: data.length,
      arrayBuffer(): Promise<ArrayBuffer> {
        return Promise.reject(new Error("should not be called on stream path"));
      },
      stream(): ReadableStream<Uint8Array> {
        const seq: (Uint8Array | undefined)[] = [
          bytes(0xaa, 0xbb),
          undefined,
          bytes(0xcc, 0xdd),
        ];
        let i = 0;
        const reader = {
          read(): Promise<ReadableStreamReadResult<Uint8Array>> {
            if (i >= seq.length) {
              return Promise.resolve({ done: true, value: undefined });
            }
            const value = seq[i];
            i += 1;
            // The undefined slot models a reader yielding {done:false,value:undefined}.
            return Promise.resolve({
              done: false,
              value: value as Uint8Array,
            });
          },
          releaseLock(): void {},
        };
        return {
          getReader() {
            return reader;
          },
        } as unknown as ReadableStream<Uint8Array>;
      },
    } as unknown as File;
    const t = mounted(dirForRead("rom.bin", file));

    const progress: number[] = [];
    const out = await t.readFile("rom.bin", (read) => progress.push(read));

    expectBytesEqual(out, data);
    // Only the two real chunks produced ticks; the undefined slot was skipped.
    expect(progress).toEqual([2, 4]);
  });

  it("releases the reader lock after streaming completes", async () => {
    const data = bytes(1, 2, 3, 4);
    let released = 0;
    const file = {
      size: data.length,
      arrayBuffer(): Promise<ArrayBuffer> {
        return Promise.reject(new Error("unused"));
      },
      stream(): ReadableStream<Uint8Array> {
        let done = false;
        const reader = {
          read(): Promise<ReadableStreamReadResult<Uint8Array>> {
            if (done) return Promise.resolve({ done: true, value: undefined });
            done = true;
            return Promise.resolve({ done: false, value: data });
          },
          releaseLock(): void {
            released += 1;
          },
        };
        return {
          getReader() {
            return reader;
          },
        } as unknown as ReadableStream<Uint8Array>;
      },
    } as unknown as File;
    const t = mounted(dirForRead("rom.bin", file));

    await t.readFile("rom.bin", () => {});
    expect(released).toBe(1);
  });
});

// ── listFiles & hasFile ─────────────────────────────────────────────────────────

describe("DirectoryTransport.listFiles", () => {
  it("returns only kind==='file' entries, skipping directories", async () => {
    const entries = [
      { kind: "file", name: "rom.bin" },
      { kind: "directory", name: "subdir" },
      { kind: "file", name: "RETRODE.CFG" },
      { kind: "directory", name: "System Volume Information" },
      { kind: "file", name: "save.srm" },
    ];
    const dir = {
      name: "vol",
      values() {
        // An async iterator over the entries.
        let i = 0;
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          next(): Promise<IteratorResult<unknown>> {
            if (i >= entries.length) {
              return Promise.resolve({ done: true, value: undefined });
            }
            const value = entries[i];
            i += 1;
            return Promise.resolve({ done: false, value });
          },
        };
      },
    } as unknown as FileSystemDirectoryHandle;
    const t = mounted(dir);

    const names = await t.listFiles();
    expect(names).toEqual(["rom.bin", "RETRODE.CFG", "save.srm"]);
  });
});

describe("DirectoryTransport.hasFile", () => {
  it("returns true when getFileHandle resolves", async () => {
    const dir = {
      name: "vol",
      getFileHandle(): Promise<FileSystemFileHandle> {
        return Promise.resolve({} as FileSystemFileHandle);
      },
    } as unknown as FileSystemDirectoryHandle;
    const t = mounted(dir);

    expect(await t.hasFile("rom.bin")).toBe(true);
  });

  it("returns false (does not throw) when getFileHandle rejects", async () => {
    const dir = {
      name: "vol",
      getFileHandle(name: string): Promise<FileSystemFileHandle> {
        return Promise.reject(new Error(`NotFoundError: ${name}`));
      },
    } as unknown as FileSystemDirectoryHandle;
    const t = mounted(dir);

    await expect(t.hasFile("missing.bin")).resolves.toBe(false);
  });
});

// ── directory guard ─────────────────────────────────────────────────────────────

describe("DirectoryTransport — directory guard", () => {
  it("throws when a file helper is used before a directory is mounted", async () => {
    const t = new DirectoryTransport();
    expect(t.connected).toBe(false);
    await expect(t.listFiles()).rejects.toThrow(/No directory mounted/);
  });
});

// ── friendly errors when getFileHandle fails (cart/volume pulled, perm lost) ──

/** A directory whose getFileHandle always rejects with a DOMException-like
 *  error carrying the given `.name`. */
function dirThatRejects(errName: string): FileSystemDirectoryHandle {
  const dir = {
    name: "vol",
    getFileHandle(): Promise<FileSystemFileHandle> {
      return Promise.reject(Object.assign(new Error("raw boom"), { name: errName }));
    },
  };
  return dir as unknown as FileSystemDirectoryHandle;
}

describe("DirectoryTransport — friendly getFileHandle errors", () => {
  it("maps NotFoundError (file gone) to a clear message", async () => {
    const t = mounted(dirThatRejects("NotFoundError"));
    await expect(t.readFile("Game.sfc")).rejects.toThrow(
      /no longer on the device/,
    );
  });

  it("maps NotAllowedError (permission lost) on the write path", async () => {
    const t = mounted(dirThatRejects("NotAllowedError"));
    await expect(t.writeFile("RETRODE.CFG", bytes(1, 2))).rejects.toThrow(
      /denied/,
    );
  });

  it("passes an unrecognized error through unchanged", async () => {
    const t = mounted(dirThatRejects("WeirdError"));
    await expect(t.readText("x")).rejects.toThrow(/raw boom/);
  });
});
