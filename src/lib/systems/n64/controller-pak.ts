/**
 * N64 Controller Pak ("Mempak") parsing — pure, no DOM. The Controller Pak is a
 * 32 KB battery-backed memory accessory: 128 pages × 256 bytes.
 *
 *   page 0      ID area — four 32-byte ID-block copies (@ 0x20/0x60/0x80/0xC0),
 *               each ending in a checksum + complement
 *   page 1      inode table — per-page chain links (0x01 = last, 0x03 = free,
 *               5-127 = next page); page 2 is its backup
 *   pages 3-4   note table — 16 × 32-byte directory entries
 *   pages 5-127 note data
 *
 * The note-name field uses the N64 menu font (not ASCII). This mirrors the PS1
 * memory-card parsing that feeds that system's dump summary.
 */

export const CONTROLLER_PAK_SIZE = 32768;
const PAGE_SIZE = 256;
const FIRST_DATA_PAGE = 5;
const TOTAL_PAGES = 128;
const INODE_OFFSET = 1 * PAGE_SIZE; // page 1
const NOTE_TABLE_OFFSET = 3 * PAGE_SIZE; // pages 3-4
const NOTE_ENTRY_SIZE = 32;
const NOTE_COUNT = 16;
const ID_BLOCK_OFFSETS = [0x20, 0x60, 0x80, 0xc0];
const INODE_LAST = 0x01;
const INODE_FREE = 0x03;

export interface ControllerPakNote {
  /** 4-char game code + 2-char publisher, e.g. "ABCD01". */
  code: string;
  /** Decoded note name in the N64 menu font, e.g. "MY SAVE". */
  name: string;
  /** First data page of the note. */
  startPage: number;
  /** Pages the note occupies (256 bytes each). */
  pages: number;
}

export interface ControllerPak {
  /** A valid ID block (checksum + complement) was found — i.e. a real,
   *  formatted Controller Pak rather than noise / a bad dump. */
  idValid: boolean;
  notes: ControllerPakNote[];
  /** Data pages in use across all notes. */
  pagesUsed: number;
  /** Free (0x03) data pages. */
  pagesFree: number;
  /** Total addressable data pages (123: pages 5-127). */
  totalDataPages: number;
}

// N64 Controller Pak note-name font. Confirmed against real Controller Pak
// dumps: 0x0F = space, 0x10-0x19 = 0-9, 0x1A-0x33 = A-Z, then punctuation.
const FONT: Record<number, string> = (() => {
  const t: Record<number, string> = { 0x0f: " " };
  for (let i = 0; i < 10; i++) t[0x10 + i] = String(i);
  for (let i = 0; i < 26; i++) t[0x1a + i] = String.fromCharCode(65 + i);
  const punct = '!"#`*+,-./:=?@';
  for (let i = 0; i < punct.length; i++) t[0x34 + i] = punct[i];
  return t;
})();

/** Decode an N64-menu-font note name; stops at NUL, drops trailing spaces. */
export function decodeNoteName(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) {
    if (b === 0x00) break;
    s += FONT[b] ?? "?";
  }
  return s.replace(/\s+$/, "");
}

const be16 = (data: Uint8Array, off: number): number =>
  (data[off] << 8) | data[off + 1];

/**
 * Validate an ID block: the sum of its 14 leading big-endian words equals the
 * stored checksum at +0x1C, and 0xFFF2 − checksum equals the stored complement
 * at +0x1E. (The four copies let the console tolerate a damaged block.)
 */
function idBlockValid(data: Uint8Array, base: number): boolean {
  let sum = 0;
  for (let i = 0; i < 28; i += 2) sum = (sum + be16(data, base + i)) & 0xffff;
  const checksum = be16(data, base + 0x1c);
  const complement = be16(data, base + 0x1e);
  return sum === checksum && ((0xfff2 - sum) & 0xffff) === complement;
}

/**
 * Parse a 32 KB Controller Pak image. Returns null only when the size is wrong;
 * a structurally-invalid pak still parses (with `idValid: false`) so the caller
 * can report a bad/unformatted dump rather than silently failing.
 */
export function parseControllerPak(data: Uint8Array): ControllerPak | null {
  if (data.length !== CONTROLLER_PAK_SIZE) return null;

  const idValid = ID_BLOCK_OFFSETS.some((o) => idBlockValid(data, o));

  // Inode link for a page: low byte of its big-endian entry.
  const link = (page: number) => be16(data, INODE_OFFSET + page * 2) & 0xff;

  const notes: ControllerPakNote[] = [];
  let pagesUsed = 0;
  // Only trust the note directory when the pak validated — otherwise we'd be
  // decoding noise into bogus entries.
  if (idValid) {
    for (let i = 0; i < NOTE_COUNT; i++) {
      const off = NOTE_TABLE_OFFSET + i * NOTE_ENTRY_SIZE;
      if (data[off] === 0) continue; // empty directory slot
      const startPage = data[off + 0x07];
      if (startPage < FIRST_DATA_PAGE || startPage >= TOTAL_PAGES) continue;

      const code = Array.from(data.subarray(off, off + 6))
        .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ""))
        .join("");
      const name = decodeNoteName(data.subarray(off + 0x10, off + 0x20));

      // Walk the page chain (cap hops as a loop/bad-link guard).
      let pages = 0;
      let page = startPage;
      for (let hop = 0; hop < TOTAL_PAGES; hop++) {
        pages++;
        const next = link(page);
        if (next === INODE_LAST) break;
        if (next < FIRST_DATA_PAGE || next >= TOTAL_PAGES) break;
        page = next;
      }
      pagesUsed += pages;
      notes.push({ code, name, startPage, pages });
    }
  }

  let pagesFree = 0;
  for (let p = FIRST_DATA_PAGE; p < TOTAL_PAGES; p++) {
    if (link(p) === INODE_FREE) pagesFree++;
  }

  return {
    idValid,
    notes,
    pagesUsed,
    pagesFree,
    totalDataPages: TOTAL_PAGES - FIRST_DATA_PAGE,
  };
}
