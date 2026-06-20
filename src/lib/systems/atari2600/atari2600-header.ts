/**
 * Atari 2600 (VCS) cartridge identification — pure, no DOM.
 *
 * The 2600 has NO ROM header: a cart is raw 6507 code with the CPU vectors at
 * the very top of its address space and nothing self-describing in front of it.
 * Identification is therefore heuristic — we recognise an image by the way it
 * drives the hardware rather than by a magic number:
 *
 *   1. Size is a valid 2600 bank size (2 KiB to 128 KiB).
 *   2. The 6507 reset vector points into cartridge ROM space (A12 set), checked
 *      at the end of the image and at every 4 KiB bank boundary — the startup
 *      bank varies by bankswitch scheme.
 *   3. The code stores to the TIA's video-timing registers (VSYNC / VBLANK /
 *      WSYNC / HMOVE). Every 2600 game must, so their presence separates real
 *      code from noise.
 *
 * References:
 *   Stella programmer's guide (TIA register addresses):
 *     https://alienbill.com/2600/101/docs/stella.html
 *   Atari 2600 TIA hardware manual:
 *     https://problemkaputt.de/2k6specs.htm#televisioninterfaceadaptortia
 *   6502 instruction set reference:
 *     https://www.masswerk.at/6502/6502_instruction_set.html
 */

// Cartridge size constraints. The 2600 maps a 4 KiB window ($1000-$1FFF); carts
// larger than that bank-switch in 4 KiB chunks, except the original 2 KiB carts
// that mirror into the upper half of the window.
const ROM_MIN_BYTES = 0x800; // 2 KiB
const ROM_MAX_BYTES = 0x20000; // 128 KiB
const BANK_STRIDE_BYTES = 0x1000; // 4 KiB banks

// The 6507 addresses only 13 lines; the reset/IRQ vectors at $FFFC mirror down
// to $1FFC. A reset target inside cartridge ROM space has A12 ($1000) set.
const VECTOR_A12_MASK = 0x1000;

// 6502 zero-page store opcodes: STY zp (0x84), STA zp (0x85), STX zp (0x86).
// The TIA registers live in zero page, so video writes use exactly these.
const TIA_STORE_OPCODE_MIN = 0x84;
const TIA_STORE_OPCODE_MAX = 0x86;

// TIA video-timing register addresses (zero page).
const TIA_VSYNC = 0x00;
const TIA_VBLANK = 0x01;
const TIA_WSYNC = 0x02;
const TIA_HMOVE = 0x2a;

// Require at least this many distinct TIA registers to be written before we
// accept the image as real 2600 code rather than a coincidental byte pattern.
const TIA_PATTERN_THRESHOLD = 3;

/** A recognised 2600 bank-size layout, with a coarse scheme guess. */
export type Atari2600Scheme = "2K" | "4K" | "bankswitched";

export interface Atari2600Info {
  /** ROM size in bytes (a validated 2600 bank size). */
  size: number;
  /**
   * Coarse layout guess. There is no header to read the exact mapper from, so
   * this is purely size-derived: 2 KiB and 4 KiB carts are unbanked; anything
   * larger is bank-switched (the specific scheme — F8/F6/F4/E0/FE/3F/… — can't
   * be told apart from the bytes alone, so we don't claim one).
   */
  scheme: Atari2600Scheme;
  /**
   * The reset vector points into cartridge ROM space, at the image end and/or
   * at a 4 KiB bank boundary. True for a structurally valid image.
   */
  resetVectorValid: boolean;
  /** Number of distinct TIA timing registers written (0-4). */
  tiaPatternCount: number;
}

/**
 * Whether any zero-page store (STY/STA/STX zp) targets the given TIA register.
 * Scans every adjacent opcode/operand pair — a deliberately loose match, since
 * we only need evidence the register is driven somewhere in the image.
 */
function hasTiaWrite(data: Uint8Array, reg: number): boolean {
  for (let i = 0; i + 1 < data.length; i++) {
    const op = data[i];
    if (
      op >= TIA_STORE_OPCODE_MIN &&
      op <= TIA_STORE_OPCODE_MAX &&
      data[i + 1] === reg
    ) {
      return true;
    }
  }
  return false;
}

/** Count how many of the four key TIA timing registers the image writes to. */
function countTiaPatterns(data: Uint8Array): number {
  return (
    (hasTiaWrite(data, TIA_VSYNC) ? 1 : 0) +
    (hasTiaWrite(data, TIA_VBLANK) ? 1 : 0) +
    (hasTiaWrite(data, TIA_WSYNC) ? 1 : 0) +
    (hasTiaWrite(data, TIA_HMOVE) ? 1 : 0)
  );
}

/** A12 of the reset vector at `[end-4 .. end-3]` (little-endian) is set. */
function resetVectorInRom(data: Uint8Array, end: number): boolean {
  const lo = data[end - 4];
  const hi = data[end - 3];
  return (((hi << 8) | lo) & VECTOR_A12_MASK) !== 0;
}

/** A valid 2600 bank size: 2 KiB, or any 4 KiB multiple up to 128 KiB. */
function isValidSize(len: number): boolean {
  if (len < ROM_MIN_BYTES || len > ROM_MAX_BYTES) return false;
  return len === ROM_MIN_BYTES || len % BANK_STRIDE_BYTES === 0;
}

function schemeForSize(len: number): Atari2600Scheme {
  if (len === ROM_MIN_BYTES) return "2K";
  if (len === BANK_STRIDE_BYTES) return "4K";
  return "bankswitched";
}

/**
 * Identify an Atari 2600 image. Returns null when the bytes don't look like a
 * 2600 cart — wrong size, reset vector outside ROM space, or too few TIA writes
 * to be real game code. A non-null result means all three heuristics passed;
 * because there is no header or checksum, that is the strongest "this is a 2600
 * ROM" signal the format affords (a heuristic, not a cryptographic verdict).
 */
export function parseAtari2600(data: Uint8Array): Atari2600Info | null {
  const len = data.length;
  if (!isValidSize(len)) return null;

  // Reset vector must land in cartridge ROM space. The startup bank varies by
  // scheme (most boot from the last bank; FE boots from bank 0), and some carts
  // append non-program data after the code, so accept a hit at the image end OR
  // at any 4 KiB bank boundary.
  let resetVectorValid = resetVectorInRom(data, len);
  if (!resetVectorValid) {
    for (let end = BANK_STRIDE_BYTES; end <= len; end += BANK_STRIDE_BYTES) {
      if (resetVectorInRom(data, end)) {
        resetVectorValid = true;
        break;
      }
    }
  }
  if (!resetVectorValid) return null;

  const tiaPatternCount = countTiaPatterns(data);
  if (tiaPatternCount < TIA_PATTERN_THRESHOLD) return null;

  return {
    size: len,
    scheme: schemeForSize(len),
    resetVectorValid,
    tiaPatternCount,
  };
}

const KIB = 1024;

/** Human-readable size label (e.g. "2 KiB", "16 KiB"). */
export function formatRomSize(bytes: number): string {
  return `${bytes / KIB} KiB`;
}

/** Human label for the coarse layout guess. */
export function schemeLabel(scheme: Atari2600Scheme): string {
  switch (scheme) {
    case "2K":
      return "2 KiB (unbanked)";
    case "4K":
      return "4 KiB (unbanked)";
    case "bankswitched":
      return "Bank-switched";
  }
}
