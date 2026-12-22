// src/next-runtime/image-exif.ts
//
// GHSA-9gj6-8569-mff3: libvips / libexif can hang or spin indefinitely on crafted EXIF blocks
// containing cyclic IFD pointers (e.g. IFD0 -> IFD0 or sub-IFD cycles) BEFORE sharp's pixel
// processing timeout fires. Next's image optimizer only needs EXIF Orientation (tag 0x0112,
// values 1..8) for auto-rotation and strips all other EXIF metadata on output.
//
// Sanitize JPEG, WebP, PNG, and AVIF EXIF blocks before invoking sharp by reading ONLY IFD0
// (bounded entry count, never following nextIfdOffset or sub-IFD pointers), extracting a valid
// Orientation (1..8) if present, and rebuilding a minimal 26-byte cycle-free TIFF payload (or
// stripping/neutralizing EXIF when no valid Orientation exists).

const EXIF_HEADER_PREFIX = Buffer.from("Exif\0\0", "ascii");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RAW_EXIF_TEXT_PREFIX = Buffer.from("Raw profile type exif\0", "ascii");

const TAG_ORIENTATION = 0x0112;
const TYPE_BYTE = 1;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_SBYTE = 6;
const TYPE_SSHORT = 8;
const TYPE_SLONG = 9;
const MAX_IFD0_ENTRIES = 1024;
const MINIMAL_TIFF_BYTES = 26;
const AVIF_MINIMAL_EXIF_BYTES = 4 + MINIMAL_TIFF_BYTES; // 4-byte exif_tiff_header_offset + TIFF
// Hard bounds on AVIF `iloc` parsing and EXIF extent assembly to prevent zero-stride CPU/memory
// DoS and overlapping-extent OOM amplification on crafted containers.
const MAX_AVIF_ILOC_ITEMS = 65_536;
const MAX_AVIF_ILOC_EXTENTS = 1024;
const MAX_AVIF_EXIF_BYTES = 1024 * 1024;

// Pure-JS IEEE 802.3 CRC-32 table so PNG chunk rewriting works on Node 20.16+ as well as 22/24.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(parts: readonly Uint8Array[]): number {
  let crc = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      crc = CRC32_TABLE[(crc ^ part[i]!) & 0xff]! ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUInt16(buf: Uint8Array, offset: number, littleEndian: boolean): number {
  return littleEndian
    ? buf[offset]! | (buf[offset + 1]! << 8)
    : (buf[offset]! << 8) | buf[offset + 1]!;
}

function readUInt32(buf: Uint8Array, offset: number, littleEndian: boolean): number {
  return littleEndian
    ? (buf[offset]! |
        (buf[offset + 1]! << 8) |
        (buf[offset + 2]! << 16) |
        (buf[offset + 3]! << 24)) >>>
        0
    : ((buf[offset]! << 24) |
        (buf[offset + 1]! << 16) |
        (buf[offset + 2]! << 8) |
        buf[offset + 3]!) >>>
        0;
}

function stripOptionalExifPrefix(data: Uint8Array): Uint8Array {
  if (
    data.length >= 6 &&
    data[0] === 0x45 &&
    data[1] === 0x78 &&
    data[2] === 0x69 &&
    data[3] === 0x66 &&
    data[4] === 0x00 &&
    data[5] === 0x00
  ) {
    return data.subarray(6);
  }
  return data;
}

/**
 * Extract EXIF Orientation (1..8) from raw TIFF bytes (or `Exif\0\0`-prefixed TIFF bytes).
 * Reads ONLY IFD0 with a hard entry cap and never follows `nextIfdOffset` or sub-IFD pointers,
 * making cyclic IFD loops impossible.
 */
export function extractExifOrientation(raw: Uint8Array): number | null {
  const tiff = stripOptionalExifPrefix(raw);
  if (tiff.length < 8) return null;

  let littleEndian: boolean;
  if (tiff[0] === 0x49 && tiff[1] === 0x49 && tiff[2] === 0x2a && tiff[3] === 0x00) {
    littleEndian = true;
  } else if (tiff[0] === 0x4d && tiff[1] === 0x4d && tiff[2] === 0x00 && tiff[3] === 0x2a) {
    littleEndian = false;
  } else {
    return null;
  }

  const ifd0Offset = readUInt32(tiff, 4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiff.length) return null;

  const entryCount = Math.min(readUInt16(tiff, ifd0Offset, littleEndian), MAX_IFD0_ENTRIES);
  let cursor = ifd0Offset + 2;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 12 > tiff.length) break;
    const tag = readUInt16(tiff, cursor, littleEndian);
    if (tag === TAG_ORIENTATION) {
      const type = readUInt16(tiff, cursor + 2, littleEndian);
      const count = readUInt32(tiff, cursor + 4, littleEndian);
      // Accept every TIFF integer type that libvips/libexif honors for Orientation (BYTE, SHORT,
      // LONG, SBYTE, SSHORT, SLONG), reading inline only when `count * typeSize <= 4` so an
      // out-of-line TIFF offset is never misinterpreted as an orientation value.
      if (count < 1) return null;
      let value: number | null = null;
      if ((type === TYPE_BYTE || type === TYPE_SBYTE) && count <= 4) {
        value = tiff[cursor + 8]!;
      } else if ((type === TYPE_SHORT || type === TYPE_SSHORT) && count <= 2) {
        value = readUInt16(tiff, cursor + 8, littleEndian);
      } else if ((type === TYPE_LONG || type === TYPE_SLONG) && count === 1) {
        value = readUInt32(tiff, cursor + 8, littleEndian);
      }
      return value !== null && value >= 1 && value <= 8 ? value : null;
    }
    cursor += 12;
  }
  return null;
}

/**
 * Build a minimal, cycle-free 26-byte little-endian TIFF block containing only IFD0 with the
 * given Orientation tag (1..8) and `nextIfdOffset = 0`.
 */
export function buildMinimalExifTiff(orientation: number): Buffer {
  if (!Number.isInteger(orientation) || orientation < 1 || orientation > 8) {
    throw new RangeError(`Invalid EXIF orientation: ${orientation}`);
  }
  const out = Buffer.alloc(MINIMAL_TIFF_BYTES);
  // Header: "II", magic 42 (0x002A), IFD0 offset = 8
  out[0] = 0x49;
  out[1] = 0x49;
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(8, 4);
  // IFD0: 1 entry
  out.writeUInt16LE(1, 8);
  // Entry: Tag 0x0112 (Orientation), Type 3 (SHORT), Count 1, Value = orientation
  out.writeUInt16LE(TAG_ORIENTATION, 10);
  out.writeUInt16LE(TYPE_SHORT, 12);
  out.writeUInt32LE(1, 14);
  out.writeUInt16LE(orientation, 18);
  // nextIfdOffset = 0 (already zero-filled at bytes 22..25)
  return out;
}

function isJpeg(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8;
}

function isWebp(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  );
}

function isPng(buf: Buffer): boolean {
  if (buf.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function isAvifBrand(buf: Buffer, offset: number): boolean {
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  // "avif", "avis", "mif1", "msf1"
  return (
    (b0 === 0x61 && b1 === 0x76 && b2 === 0x69 && (b3 === 0x66 || b3 === 0x73)) ||
    (b0 === 0x6d && (b1 === 0x69 || b1 === 0x73) && b2 === 0x66 && b3 === 0x31)
  );
}

function isAvifOrHeifIsobmff(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  const ftypSize = buf.readUInt32BE(0);
  if (ftypSize < 16 || ftypSize > buf.length) return false;
  if (buf[4] !== 0x66 || buf[5] !== 0x74 || buf[6] !== 0x79 || buf[7] !== 0x70) return false;
  if (isAvifBrand(buf, 8)) return true;
  // Also check compatible_brands starting at offset 16 (major_brand=8..11, minor_version=12..15)
  for (let off = 16; off + 4 <= ftypSize; off += 4) {
    if (isAvifBrand(buf, off)) return true;
  }
  return false;
}

function hasExifPrefix(buf: Buffer, offset: number, length: number): boolean {
  if (length < 6 || offset + 6 > buf.length) return false;
  return (
    buf[offset] === 0x45 &&
    buf[offset + 1] === 0x78 &&
    buf[offset + 2] === 0x69 &&
    buf[offset + 3] === 0x66 &&
    buf[offset + 4] === 0x00 &&
    buf[offset + 5] === 0x00
  );
}

function sanitizeJpegExif(buf: Buffer): Buffer {
  // Coalesce contiguous non-EXIF byte spans so files without EXIF allocate zero subarrays and
  // files with many segments allocate only O(EXIF segments) slices.
  const keptParts: Buffer[] = [];
  let keptStart = 0;
  let offset = 2;
  let foundExif = false;
  let orientation: number | null = null;
  let insertExifAtIndex = -1;

  while (offset < buf.length) {
    // Non-marker byte means we lost framing; preserve the remainder verbatim.
    if (buf[offset] !== 0xff) {
      break;
    }

    const markerStart = offset;
    // Skip 0xFF fill bytes
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) {
      break;
    }

    const marker = buf[offset]!;
    offset++;

    // EOI or SOS: stop parsing headers; keep entropy-coded scan data untouched.
    if (marker === 0xda || marker === 0xd9) {
      break;
    }

    // Standalone markers without a 2-byte length field: TEM (0x01), RST0..RST7 (0xD0..0xD7), SOI (0xD8)
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > buf.length) {
      break;
    }

    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) {
      break;
    }

    const segEnd = Math.min(offset + segLen, buf.length);
    const payloadStart = offset + 2;
    const payloadLen = Math.max(0, segEnd - payloadStart);

    if (marker === 0xe1 && hasExifPrefix(buf, payloadStart, payloadLen)) {
      if (markerStart > keptStart) {
        keptParts.push(buf.subarray(keptStart, markerStart));
      }
      foundExif = true;
      if (orientation === null) {
        orientation = extractExifOrientation(buf.subarray(payloadStart + 6, segEnd));
      }
      if (insertExifAtIndex === -1) {
        insertExifAtIndex = keptParts.length;
      }
      keptStart = segEnd;
      offset = segEnd;
      continue;
    }

    offset = segEnd;
  }

  if (!foundExif) return buf;
  if (keptStart < buf.length) {
    keptParts.push(buf.subarray(keptStart));
  }

  if (orientation !== null) {
    const minimalTiff = buildMinimalExifTiff(orientation);
    const segLen = 2 + EXIF_HEADER_PREFIX.length + minimalTiff.length;
    const app1Header = Buffer.alloc(4);
    app1Header[0] = 0xff;
    app1Header[1] = 0xe1;
    app1Header.writeUInt16BE(segLen, 2);
    const cleanApp1 = Buffer.concat([app1Header, EXIF_HEADER_PREFIX, minimalTiff]);
    keptParts.splice(insertExifAtIndex, 0, cleanApp1);
  }

  return Buffer.concat(keptParts);
}

// ASCII FourCC constants compared via readUInt32BE to avoid allocating per-chunk strings.
const FOURCC_EXIF = 0x45584946; // "EXIF"
const FOURCC_VP8X = 0x56503858; // "VP8X"

function sanitizeWebpExif(buf: Buffer): Buffer {
  // Coalesce contiguous unchanged chunk spans so inputs without EXIF (including chunk-flood
  // payloads with millions of empty chunks) allocate O(1) memory and return `buf` directly.
  const keptParts: Buffer[] = [];
  let keptStart = 12;
  let offset = 12;
  let foundExif = false;
  let orientation: number | null = null;
  let firstExifPartIndex = -1;
  let vp8xChunkOffset = -1;

  while (offset + 8 <= buf.length) {
    const fourCC = buf.readUInt32BE(offset);
    const size = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      // Truncated chunk: if it's an EXIF chunk, drop it safely; otherwise preserve.
      if (fourCC === FOURCC_EXIF) {
        if (offset > keptStart) keptParts.push(buf.subarray(keptStart, offset));
        foundExif = true;
        if (orientation === null && dataStart < buf.length) {
          orientation = extractExifOrientation(buf.subarray(dataStart));
        }
        if (firstExifPartIndex === -1) firstExifPartIndex = keptParts.length;
        keptStart = buf.length;
      }
      break;
    }

    const paddedEnd = Math.min(dataEnd + (size & 1), buf.length);
    if (fourCC === FOURCC_EXIF) {
      if (offset > keptStart) keptParts.push(buf.subarray(keptStart, offset));
      foundExif = true;
      if (orientation === null) {
        orientation = extractExifOrientation(buf.subarray(dataStart, dataEnd));
      }
      if (firstExifPartIndex === -1) firstExifPartIndex = keptParts.length;
      keptStart = paddedEnd;
    } else if (fourCC === FOURCC_VP8X && vp8xChunkOffset === -1 && size >= 1) {
      vp8xChunkOffset = offset;
    }

    // RIFF chunks are padded to an even byte boundary.
    offset = dataEnd + (size & 1);
  }

  if (!foundExif) return buf;
  if (keptStart < buf.length) {
    keptParts.push(buf.subarray(keptStart));
  }

  // Track where VP8X lands in the rebuilt buffer if we need to clear its EXIF flag (bit 3 = 0x08).
  let vp8xFlagsOutOffset = -1;
  if (orientation !== null) {
    const minimalTiff = buildMinimalExifTiff(orientation);
    const exifChunk = Buffer.alloc(8 + minimalTiff.length);
    exifChunk.write("EXIF", 0, "ascii");
    exifChunk.writeUInt32LE(minimalTiff.length, 4);
    minimalTiff.copy(exifChunk, 8);
    keptParts.splice(firstExifPartIndex, 0, exifChunk);
  }

  let bodySize = 4; // "WEBP"
  for (const part of keptParts) {
    if (
      orientation === null &&
      vp8xChunkOffset !== -1 &&
      vp8xFlagsOutOffset === -1 &&
      part.buffer === buf.buffer
    ) {
      const partStartInBuf = part.byteOffset - buf.byteOffset;
      const partEndInBuf = partStartInBuf + part.byteLength;
      if (vp8xChunkOffset >= partStartInBuf && vp8xChunkOffset + 9 <= partEndInBuf) {
        vp8xFlagsOutOffset = 8 + bodySize + (vp8xChunkOffset - partStartInBuf) + 8;
      }
    }
    bodySize += part.byteLength;
  }

  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(bodySize, 4);
  header.write("WEBP", 8, "ascii");
  const out = Buffer.concat([header, ...keptParts]);
  if (vp8xFlagsOutOffset !== -1 && vp8xFlagsOutOffset < out.length) {
    // Clearing EXIF requires clearing the EXIF flag (bit 3 = 0x08) in VP8X so libwebp does not
    // treat the missing EXIF chunk as a malformed container.
    out[vp8xFlagsOutOffset] = out[vp8xFlagsOutOffset]! & ~0x08;
  }
  return out;
}

const PNG_TYPE_EXIF = 0x65584966; // "eXIf"
const PNG_TYPE_TEXT = 0x74455874; // "tEXt"
const PNG_TYPE_ZTXT = 0x7a545874; // "zTXt"
const PNG_TYPE_ITXT = 0x69545874; // "iTXt"
const PNG_TYPE_IEND = 0x49454e44; // "IEND"

function isLegacyExifTextChunkAt(
  buf: Buffer,
  typeCode: number,
  dataStart: number,
  length: number,
): boolean {
  if (typeCode !== PNG_TYPE_TEXT && typeCode !== PNG_TYPE_ZTXT && typeCode !== PNG_TYPE_ITXT) {
    return false;
  }
  if (length < RAW_EXIF_TEXT_PREFIX.length) return false;
  for (let i = 0; i < RAW_EXIF_TEXT_PREFIX.length; i++) {
    if (buf[dataStart + i] !== RAW_EXIF_TEXT_PREFIX[i]) return false;
  }
  return true;
}

function buildPngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32([typeBytes, data]), 8 + data.length);
  return chunk;
}

function sanitizePngExif(buf: Buffer): Buffer {
  // Coalesce contiguous non-EXIF chunk spans so PNGs without EXIF (including files with many
  // post-IDAT chunks) allocate O(1) memory and return `buf` untouched.
  const keptParts: Buffer[] = [];
  let keptStart = 0;
  let offset = 8;
  let foundExif = false;
  let orientation: number | null = null;
  let insertExifAtIndex = -1;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > buf.length) {
      break;
    }
    const typeCode = buf.readUInt32BE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;

    if (typeCode === PNG_TYPE_EXIF) {
      if (offset > keptStart) keptParts.push(buf.subarray(keptStart, offset));
      foundExif = true;
      if (orientation === null) {
        orientation = extractExifOrientation(buf.subarray(dataStart, dataEnd));
      }
      if (insertExifAtIndex === -1) {
        insertExifAtIndex = keptParts.length;
      }
      keptStart = chunkEnd;
    } else if (isLegacyExifTextChunkAt(buf, typeCode, dataStart, length)) {
      if (offset > keptStart) keptParts.push(buf.subarray(keptStart, offset));
      foundExif = true;
      keptStart = chunkEnd;
    }

    offset = chunkEnd;
    if (typeCode === PNG_TYPE_IEND) {
      break;
    }
  }

  if (!foundExif) return buf;
  if (keptStart < buf.length) {
    keptParts.push(buf.subarray(keptStart));
  }

  if (orientation !== null && insertExifAtIndex !== -1) {
    const cleanExif = buildPngChunk("eXIf", buildMinimalExifTiff(orientation));
    keptParts.splice(insertExifAtIndex, 0, cleanExif);
  }

  return Buffer.concat(keptParts);
}

// --- AVIF / ISOBMFF EXIF sanitization ---

interface IsoBox {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

function readIsoBox(buf: Buffer, offset: number, limit: number): IsoBox | null {
  if (offset + 8 > limit) return null;
  let size = buf.readUInt32BE(offset);
  const type = buf.toString("ascii", offset + 4, offset + 8);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    const big = buf.readBigUInt64BE(offset + 8);
    if (big > BigInt(limit - offset)) return null;
    size = Number(big);
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize || offset + size > limit) return null;
  return { type, start: offset, headerSize, end: offset + size };
}

function readSizedUInt(buf: Buffer, offset: number, byteSize: number): number | null {
  if (byteSize === 0) return 0;
  if (offset + byteSize > buf.length) return null;
  if (byteSize === 4) return buf.readUInt32BE(offset);
  if (byteSize === 8) {
    const v = buf.readBigUInt64BE(offset);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(v);
  }
  return null;
}

function writeSizedUInt(buf: Buffer, offset: number, byteSize: number, value: number): void {
  if (byteSize === 4) {
    buf.writeUInt32BE(value >>> 0, offset);
  } else if (byteSize === 8) {
    buf.writeBigUInt64BE(BigInt(value), offset);
  }
}

interface AvifExifItem {
  itemId: number;
  infeTypeOffset: number;
}

interface AvifIlocExtent {
  fileOffset: number;
  length: number;
  lengthFieldOffset: number;
  lengthFieldSize: number;
}

interface AvifIlocItem {
  itemId: number;
  constructionMethod: number;
  extents: AvifIlocExtent[];
}

function parseMetaBoxes(
  buf: Buffer,
  metaBox: IsoBox,
): {
  exifItems: AvifExifItem[];
  ilocItems: Map<number, AvifIlocItem>;
  protectedRanges: Array<[number, number]>;
} {
  const exifItems: AvifExifItem[] = [];
  const ilocItems = new Map<number, AvifIlocItem>();
  // `meta` is a FullBox: 4 bytes version+flags before child boxes.
  const childStart = metaBox.start + metaBox.headerSize + 4;
  const protectedRanges: Array<[number, number]> = [
    [metaBox.start, Math.min(childStart, metaBox.end)],
  ];
  if (childStart > metaBox.end) return { exifItems, ilocItems, protectedRanges };

  let idatDataOffset: number | null = null;
  let iinfBox: IsoBox | null = null;
  let ilocBox: IsoBox | null = null;

  let cursor = childStart;
  while (cursor < metaBox.end) {
    const box = readIsoBox(buf, cursor, metaBox.end);
    if (!box) {
      // Preserve any unparseable tail inside meta so in-place writes cannot alter parsing on pass 2.
      protectedRanges.push([cursor, metaBox.end]);
      break;
    }
    if (box.type === "iinf") {
      iinfBox = box;
      protectedRanges.push([box.start, box.end]);
    } else if (box.type === "iloc") {
      ilocBox = box;
      protectedRanges.push([box.start, box.end]);
    } else if (box.type === "idat") {
      idatDataOffset = box.start + box.headerSize;
      // Protect only the idat header so legitimate construction_method=1 EXIF items stored in idat
      // can still be rewritten in-place without corrupting box framing.
      protectedRanges.push([box.start, box.start + box.headerSize]);
    } else {
      protectedRanges.push([box.start, box.end]);
    }
    cursor = box.end;
  }

  if (iinfBox) {
    const versionOffset = iinfBox.start + iinfBox.headerSize;
    if (versionOffset + 6 <= iinfBox.end) {
      const version = buf[versionOffset]!;
      const countSize = version === 0 ? 2 : 4;
      if (versionOffset + 4 + countSize <= iinfBox.end) {
        let infeCursor = versionOffset + 4 + countSize;
        while (infeCursor < iinfBox.end) {
          const infe = readIsoBox(buf, infeCursor, iinfBox.end);
          if (!infe) break;
          if (infe.type === "infe") {
            const vOff = infe.start + infe.headerSize;
            if (vOff + 4 <= infe.end) {
              const infeVersion = buf[vOff]!;
              if (infeVersion === 2 && vOff + 12 <= infe.end) {
                const itemId = buf.readUInt16BE(vOff + 4);
                const typeOffset = vOff + 8;
                if (buf.toString("ascii", typeOffset, typeOffset + 4) === "Exif") {
                  exifItems.push({ itemId, infeTypeOffset: typeOffset });
                }
              } else if (infeVersion === 3 && vOff + 14 <= infe.end) {
                const itemId = buf.readUInt32BE(vOff + 4);
                const typeOffset = vOff + 10;
                if (buf.toString("ascii", typeOffset, typeOffset + 4) === "Exif") {
                  exifItems.push({ itemId, infeTypeOffset: typeOffset });
                }
              }
            }
          }
          infeCursor = infe.end;
        }
      }
    }
  }

  if (exifItems.length === 0 || !ilocBox) return { exifItems, ilocItems, protectedRanges };

  const exifIds = new Set(exifItems.map((i) => i.itemId));
  let pos = ilocBox.start + ilocBox.headerSize;
  if (pos + 6 > ilocBox.end) return { exifItems, ilocItems, protectedRanges };
  const version = buf[pos]!;
  pos += 4; // version + flags
  const byte0 = buf[pos++]!;
  const byte1 = buf[pos++]!;
  const offsetSize = (byte0 >> 4) & 0x0f;
  const lengthSize = byte0 & 0x0f;
  const baseOffsetSize = (byte1 >> 4) & 0x0f;
  const indexSize = version === 1 || version === 2 ? byte1 & 0x0f : 0;

  const validSize = (s: number) => s === 0 || s === 4 || s === 8;
  if (
    !validSize(offsetSize) ||
    !validSize(lengthSize) ||
    !validSize(baseOffsetSize) ||
    !validSize(indexSize)
  ) {
    return { exifItems, ilocItems, protectedRanges };
  }

  const itemCountSize = version < 2 ? 2 : 4;
  if (pos + itemCountSize > ilocBox.end) return { exifItems, ilocItems, protectedRanges };
  const itemCount = version < 2 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
  pos += itemCountSize;

  const idSize = version < 2 ? 2 : 4;
  const minItemHeaderSize =
    idSize + (version === 1 || version === 2 ? 2 : 0) + 2 + baseOffsetSize + 2;
  const extentStride = indexSize + offsetSize + lengthSize;
  let totalParsedExtents = 0;

  for (
    let i = 0;
    i < itemCount && i < MAX_AVIF_ILOC_ITEMS && pos + minItemHeaderSize <= ilocBox.end;
    i++
  ) {
    const itemId = version < 2 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
    pos += idSize;

    let constructionMethod = 0;
    if (version === 1 || version === 2) {
      constructionMethod = buf.readUInt16BE(pos) & 0x0f;
      pos += 2;
    }

    pos += 2; // data_reference_index
    const baseOffset = readSizedUInt(buf, pos, baseOffsetSize);
    if (baseOffset === null) break;
    pos += baseOffsetSize;
    const extentCount = buf.readUInt16BE(pos);
    pos += 2;

    if (extentStride === 0) {
      // Guard against O(itemCount * 65535) CPU/memory amplification when indexSize = offsetSize =
      // lengthSize = 0: every extent record consumes 0 bytes so `pos` would never advance.
      // Rejecting any zero-stride extent (extentCount > 0) breaks out cleanly; any unparsed Exif
      // items are neutralized safely to `"free"` in `sanitizeAvifExif`.
      if (extentCount > 0) break;
      if (!exifIds.has(itemId)) continue;
    } else {
      // Reject truncated or inflated extentCount in O(1) before looping, and skip non-Exif
      // items in O(1) so tiled AVIFs with thousands of image items do not starve Exif parsing.
      if (extentCount > Math.floor((ilocBox.end - pos) / extentStride)) break;
      if (!exifIds.has(itemId)) {
        pos += extentCount * extentStride;
        continue;
      }
    }

    // Enforce a hard global cap on extents parsed across the `iloc` box so crafted AVIFs
    // cannot hang the event loop or allocate unbounded extent arrays. Any Exif items left
    // unparsed are neutralized safely to `"free"` in `sanitizeAvifExif`.
    if (extentCount > MAX_AVIF_ILOC_EXTENTS - totalParsedExtents) break;

    const extents: AvifIlocExtent[] = [];
    let validExtents = true;
    for (let e = 0; e < extentCount; e++) {
      if (pos + extentStride > ilocBox.end) {
        validExtents = false;
        break;
      }
      totalParsedExtents++;
      pos += indexSize;
      const extOffset = readSizedUInt(buf, pos, offsetSize);
      pos += offsetSize;
      const lengthFieldOffset = pos;
      const extLength = readSizedUInt(buf, pos, lengthSize);
      pos += lengthSize;
      if (extOffset === null || extLength === null) {
        validExtents = false;
        break;
      }
      if (exifIds.has(itemId)) {
        const originBase =
          constructionMethod === 0
            ? baseOffset
            : constructionMethod === 1 && idatDataOffset !== null
              ? idatDataOffset + baseOffset
              : -1;
        if (originBase >= 0) {
          extents.push({
            fileOffset: originBase + extOffset,
            length: extLength,
            lengthFieldOffset,
            lengthFieldSize: lengthSize,
          });
        }
      }
    }
    if (!validExtents) break;

    if (exifIds.has(itemId)) {
      ilocItems.set(itemId, { itemId, constructionMethod, extents });
    }
  }

  return { exifItems, ilocItems, protectedRanges };
}

function extractOrientationFromAvifExifPayload(payload: Uint8Array): number | null {
  // ISO/IEC 23008-12: Exif item starts with 4-byte BE exif_tiff_header_offset.
  if (payload.length >= 4) {
    const tiffOffset = readUInt32(payload, 0, false);
    if (4 + tiffOffset < payload.length) {
      const parsed = extractExifOrientation(payload.subarray(4 + tiffOffset));
      if (parsed !== null) return parsed;
    }
  }
  return extractExifOrientation(payload);
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function sanitizeAvifExif(buf: Buffer): Buffer {
  // Find top-level `meta` box(es) and record container metadata ranges (`ftyp`, `meta`) that
  // in-place EXIF rewriting/zeroing must never overwrite (prevents overlapping malicious `iloc`
  // extents from corrupting box headers, breaking idempotence, or wiping canonical EXIF).
  const metaBoxes: IsoBox[] = [];
  const protectedRanges: Array<[number, number]> = [];
  let cursor = 0;
  while (cursor < buf.length) {
    const box = readIsoBox(buf, cursor, buf.length);
    if (!box) break;
    if (box.type === "ftyp") {
      protectedRanges.push([box.start, box.end]);
    } else if (box.type === "meta") {
      metaBoxes.push(box);
    } else {
      // Protect top-level box headers (e.g. `mdat` header) so in-place writes never corrupt framing.
      protectedRanges.push([box.start, box.start + box.headerSize]);
    }
    cursor = box.end;
  }
  if (metaBoxes.length === 0) return buf;

  const parsedMetas = metaBoxes.map((meta) => parseMetaBoxes(buf, meta));
  for (const m of parsedMetas) protectedRanges.push(...m.protectedRanges);
  const overlapsProtected = (start: number, end: number): boolean =>
    protectedRanges.some(([pStart, pEnd]) => rangesOverlap(start, end, pStart, pEnd));
  const hasAnyExif = parsedMetas.some((m) => m.exifItems.length > 0);
  if (!hasAnyExif) return buf;

  // Clone once so every mutation is in-place with zero box/offset shifts.
  const out = Buffer.from(buf);
  // Legitimate non-overlapping EXIF extents can never exceed the container itself (nor 1 MiB).
  // Capping cumulative extent bytes prevents overlapping-extent OOM amplification in Buffer.concat
  // and repeated multi-MiB zero-fill loops.
  const maxExifBytes = Math.min(MAX_AVIF_EXIF_BYTES, out.length);
  const isExtentInBounds = (ext: AvifIlocExtent): boolean =>
    ext.fileOffset >= 0 &&
    ext.length >= 0 &&
    ext.fileOffset <= out.length &&
    ext.length <= out.length - ext.fileOffset;

  for (const { exifItems, ilocItems } of parsedMetas) {
    if (exifItems.length === 0) continue;

    // Extract first valid Orientation across all Exif items in this meta box.
    let orientation: number | null = null;
    for (const item of exifItems) {
      const iloc = ilocItems.get(item.itemId);
      if (!iloc || iloc.extents.length === 0) continue;
      const parts: Buffer[] = [];
      let totalBytes = 0;
      let exceededLimit = false;
      for (const ext of iloc.extents) {
        if (isExtentInBounds(ext)) {
          if (ext.length > maxExifBytes - totalBytes) {
            exceededLimit = true;
            break;
          }
          totalBytes += ext.length;
          parts.push(out.subarray(ext.fileOffset, ext.fileOffset + ext.length));
        }
      }
      if (!exceededLimit && parts.length > 0) {
        const payload = parts.length === 1 ? parts[0]! : Buffer.concat(parts, totalBytes);
        const found = extractOrientationFromAvifExifPayload(payload);
        if (found !== null) {
          orientation = found;
          break;
        }
      }
    }

    let wroteCanonicalExif = false;
    for (const item of exifItems) {
      const iloc = ilocItems.get(item.itemId);
      const singleExtent =
        iloc &&
        (iloc.constructionMethod === 0 || iloc.constructionMethod === 1) &&
        iloc.extents.length === 1
          ? iloc.extents[0]!
          : null;

      if (
        !wroteCanonicalExif &&
        orientation !== null &&
        singleExtent &&
        singleExtent.length >= AVIF_MINIMAL_EXIF_BYTES &&
        singleExtent.length <= maxExifBytes &&
        isExtentInBounds(singleExtent) &&
        !overlapsProtected(singleExtent.fileOffset, singleExtent.fileOffset + singleExtent.length)
      ) {
        // Rewrite the Exif item payload in-place with 4-byte zero offset + 26-byte canonical TIFF,
        // zero-fill trailing bytes, and update iloc extent_length if present.
        out.fill(0, singleExtent.fileOffset, singleExtent.fileOffset + singleExtent.length);
        const minimalTiff = buildMinimalExifTiff(orientation);
        minimalTiff.copy(out, singleExtent.fileOffset + 4);
        if (singleExtent.lengthFieldSize > 0) {
          writeSizedUInt(
            out,
            singleExtent.lengthFieldOffset,
            singleExtent.lengthFieldSize,
            AVIF_MINIMAL_EXIF_BYTES,
          );
        }
        // Protect the canonical EXIF range so a second overlapping Exif item neutralized below
        // cannot wipe the bytes we just wrote.
        protectedRanges.push([
          singleExtent.fileOffset,
          singleExtent.fileOffset + AVIF_MINIMAL_EXIF_BYTES,
        ]);
        wroteCanonicalExif = true;
      } else {
        // Neutralize the Exif item without shifting file offsets: zero in-bounds extent bytes
        // that do not overlap container metadata or the canonical EXIF block when cumulative
        // bytes stay within `maxExifBytes` (avoiding amplified memset loops on overlapping
        // extents), then rename infe item_type to "free" so libheif/libexif never parses it as
        // EXIF.
        if (iloc) {
          let cumulativeZeroBytes = 0;
          let oversized = false;
          for (const ext of iloc.extents) {
            if (isExtentInBounds(ext)) {
              if (ext.length > maxExifBytes - cumulativeZeroBytes) {
                oversized = true;
                break;
              }
              cumulativeZeroBytes += ext.length;
            }
          }
          if (!oversized) {
            for (const ext of iloc.extents) {
              if (isExtentInBounds(ext)) {
                const extEnd = ext.fileOffset + ext.length;
                if (!overlapsProtected(ext.fileOffset, extEnd)) {
                  out.fill(0, ext.fileOffset, extEnd);
                }
              }
            }
          }
        }
        out.write("free", item.infeTypeOffset, "ascii");
      }
    }
  }

  return out;
}

/**
 * Sanitize EXIF metadata in JPEG, WebP, PNG, and AVIF buffers before passing them to sharp.
 * Returns the original buffer unchanged (zero-copy) when no EXIF block is present or for
 * non-EXIF formats (GIF, SVG, ICO, etc.).
 */
export function sanitizeImageExif(buffer: Buffer): Buffer {
  if (isJpeg(buffer)) return sanitizeJpegExif(buffer);
  if (isWebp(buffer)) return sanitizeWebpExif(buffer);
  if (isPng(buffer)) return sanitizePngExif(buffer);
  if (isAvifOrHeifIsobmff(buffer)) return sanitizeAvifExif(buffer);
  return buffer;
}
