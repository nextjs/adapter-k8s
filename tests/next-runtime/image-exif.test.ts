// tests/next-runtime/image-exif.test.ts
import { describe, it, expect } from "vitest";
import sharp from "sharp";
import {
  buildMinimalExifTiff,
  extractExifOrientation,
  sanitizeImageExif,
} from "../../src/next-runtime/image-exif.js";
import { createImageOptimizer } from "../../src/next-runtime/image-optimizer.js";
import path from "node:path";

/** Build a TIFF buffer with a cyclic IFD0 -> IFD0 pointer and optional Orientation + ExifIFD self-cycle. */
function buildCyclicTiff(
  options: {
    littleEndian?: boolean;
    orientation?: number | undefined;
    withSubIfdCycle?: boolean;
    paddingBytes?: number;
  } = {},
): Buffer {
  const { littleEndian = true, orientation, withSubIfdCycle = true, paddingBytes = 0 } = options;
  const entries: Array<{ tag: number; type: number; count: number; value: number }> = [];
  if (orientation !== undefined) {
    entries.push({ tag: 0x0112, type: 3, count: 1, value: orientation });
  }
  if (withSubIfdCycle) {
    // Tag 0x8769 (ExifIFDPointer) pointing straight back to IFD0 at offset 8 -> cyclic sub-IFD!
    entries.push({ tag: 0x8769, type: 4, count: 1, value: 8 });
  }
  const size = 8 + 2 + entries.length * 12 + 4 + paddingBytes;
  const buf = Buffer.alloc(size);
  if (littleEndian) {
    buf.write("II", 0, "ascii");
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    buf.writeUInt16LE(entries.length, 8);
    let off = 10;
    for (const e of entries) {
      buf.writeUInt16LE(e.tag, off);
      buf.writeUInt16LE(e.type, off + 2);
      buf.writeUInt32LE(e.count, off + 4);
      if (e.type === 3) buf.writeUInt16LE(e.value, off + 8);
      else buf.writeUInt32LE(e.value, off + 8);
      off += 12;
    }
    // Cyclic nextIfdOffset -> points back to IFD0 (offset 8)!
    buf.writeUInt32LE(8, off);
  } else {
    buf.write("MM", 0, "ascii");
    buf.writeUInt16BE(42, 2);
    buf.writeUInt32BE(8, 4);
    buf.writeUInt16BE(entries.length, 8);
    let off = 10;
    for (const e of entries) {
      buf.writeUInt16BE(e.tag, off);
      buf.writeUInt16BE(e.type, off + 2);
      buf.writeUInt32BE(e.count, off + 4);
      if (e.type === 3) buf.writeUInt16BE(e.value, off + 8);
      else buf.writeUInt32BE(e.value, off + 8);
      off += 12;
    }
    buf.writeUInt32BE(8, off);
  }
  return buf;
}

function injectJpegApp1(jpeg: Buffer, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = 0xe1;
  header.writeUInt16BE(2 + payload.length, 2);
  // Insert right after SOI (FF D8)
  return Buffer.concat([jpeg.subarray(0, 2), header, payload, jpeg.subarray(2)]);
}

function crc32(parts: Buffer[]): number {
  let crc = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      crc ^= part[i]!;
      for (let k = 0; k < 8; k++) {
        crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
      }
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32([typeBuf, data]), 8 + data.length);
  return out;
}

function injectPngChunkBeforeIdat(png: Buffer, chunk: Buffer): Buffer {
  let offset = 8;
  while (offset + 12 <= png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    if (type === "IDAT") {
      return Buffer.concat([png.subarray(0, offset), chunk, png.subarray(offset)]);
    }
    offset += 12 + len;
  }
  throw new Error("IDAT not found");
}

function wrapWebpWithExif(webp: Buffer, exifData: Buffer): Buffer {
  // Parse existing chunks after "RIFF<size>WEBP"
  const existing: Array<{ fourCC: string; data: Buffer }> = [];
  let offset = 12;
  let width = 16;
  let height = 8;
  while (offset + 8 <= webp.length) {
    const fourCC = webp.toString("ascii", offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    existing.push({ fourCC, data: webp.subarray(offset + 8, offset + 8 + size) });
    offset += 8 + size + (size & 1);
  }
  const hasVp8x = existing.some((c) => c.fourCC === "VP8X");
  const chunks: Array<{ fourCC: string; data: Buffer }> = [];
  if (!hasVp8x) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x08; // EXIF flag bit
    // Canvas width - 1 (24-bit LE), height - 1 (24-bit LE)
    vp8x[4] = (width - 1) & 0xff;
    vp8x[5] = ((width - 1) >> 8) & 0xff;
    vp8x[6] = ((width - 1) >> 16) & 0xff;
    vp8x[7] = (height - 1) & 0xff;
    vp8x[8] = ((height - 1) >> 8) & 0xff;
    vp8x[9] = ((height - 1) >> 16) & 0xff;
    chunks.push({ fourCC: "VP8X", data: vp8x });
  }
  for (const c of existing) {
    if (c.fourCC === "VP8X") {
      const patched = Buffer.from(c.data);
      patched[0] = patched[0]! | 0x08;
      chunks.push({ fourCC: "VP8X", data: patched });
    } else if (c.fourCC !== "EXIF") {
      chunks.push(c);
    }
  }
  chunks.push({ fourCC: "EXIF", data: exifData });

  let bodySize = 4;
  for (const c of chunks) bodySize += 8 + c.data.length + (c.data.length & 1);
  const out = Buffer.alloc(8 + bodySize);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(bodySize, 4);
  out.write("WEBP", 8, "ascii");
  let pos = 12;
  for (const c of chunks) {
    out.write(c.fourCC, pos, "ascii");
    out.writeUInt32LE(c.data.length, pos + 4);
    c.data.copy(out, pos + 8);
    pos += 8 + c.data.length;
    if ((c.data.length & 1) !== 0) {
      out[pos] = 0;
      pos += 1;
    }
  }
  return out;
}

function makeIsoBox(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, "ascii");
  payload.copy(out, 8);
  return out;
}

function makeIsoFullBox(type: string, version: number, flags: number, payload: Buffer): Buffer {
  const vf = Buffer.alloc(4);
  vf[0] = version;
  vf[1] = (flags >> 16) & 0xff;
  vf[2] = (flags >> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeIsoBox(type, Buffer.concat([vf, payload]));
}

/** Build a synthetic ISOBMFF AVIF container with an `Exif` item pointing into `mdat`. */
function buildSyntheticAvifWithExif(exifPayload: Buffer): Buffer {
  const ftypPayload = Buffer.alloc(12);
  ftypPayload.write("avif", 0, "ascii");
  ftypPayload.writeUInt32BE(0, 4);
  ftypPayload.write("mif1", 8, "ascii");
  const ftyp = makeIsoBox("ftyp", ftypPayload);

  // infe v2: item_ID(2)=2, item_protection_index(2)=0, item_type(4)="Exif", item_name(1)=\0
  const infePayload = Buffer.alloc(9);
  infePayload.writeUInt16BE(2, 0);
  infePayload.writeUInt16BE(0, 2);
  infePayload.write("Exif", 4, "ascii");
  const infe = makeIsoFullBox("infe", 2, 0, infePayload);

  const iinfCount = Buffer.alloc(2);
  iinfCount.writeUInt16BE(1, 0);
  const iinf = makeIsoFullBox("iinf", 0, 0, Buffer.concat([iinfCount, infe]));

  // Build iloc v0 with offsetSize=4, lengthSize=4, baseOffsetSize=0, 1 item (id=2), 1 extent
  // First compute meta size so we know exact mdat payload offset.
  const ilocTemplate = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 4 + 4);
  ilocTemplate[0] = 0x44; // offsetSize=4, lengthSize=4
  ilocTemplate[1] = 0x00; // baseOffsetSize=0
  ilocTemplate.writeUInt16BE(1, 2); // itemCount=1
  ilocTemplate.writeUInt16BE(2, 4); // itemId=2
  ilocTemplate.writeUInt16BE(0, 6); // data_reference_index=0
  ilocTemplate.writeUInt16BE(1, 8); // extentCount=1

  const placeholderMeta = makeIsoFullBox(
    "meta",
    0,
    0,
    Buffer.concat([iinf, makeIsoFullBox("iloc", 0, 0, ilocTemplate)]),
  );
  const mdatPayloadOffset = ftyp.length + placeholderMeta.length + 8;

  ilocTemplate.writeUInt32BE(mdatPayloadOffset, 10);
  ilocTemplate.writeUInt32BE(exifPayload.length, 14);
  const meta = makeIsoFullBox(
    "meta",
    0,
    0,
    Buffer.concat([iinf, makeIsoFullBox("iloc", 0, 0, ilocTemplate)]),
  );
  const mdat = makeIsoBox("mdat", exifPayload);
  return Buffer.concat([ftyp, meta, mdat]);
}

describe("TIFF/EXIF orientation extraction and canonical builder", () => {
  it("extracts valid Orientation (1..8) from both little-endian and big-endian cyclic TIFFs", () => {
    for (let orientation = 1; orientation <= 8; orientation++) {
      expect(extractExifOrientation(buildCyclicTiff({ littleEndian: true, orientation }))).toBe(
        orientation,
      );
      expect(extractExifOrientation(buildCyclicTiff({ littleEndian: false, orientation }))).toBe(
        orientation,
      );
    }
  });

  it("handles Exif\\0\\0 prefix and rejects out-of-range orientation values", () => {
    const prefixed = Buffer.concat([
      Buffer.from("Exif\0\0", "ascii"),
      buildCyclicTiff({ orientation: 6 }),
    ]);
    expect(extractExifOrientation(prefixed)).toBe(6);
    expect(extractExifOrientation(buildCyclicTiff({ orientation: 0 }))).toBeNull();
    expect(extractExifOrientation(buildCyclicTiff({ orientation: 9 }))).toBeNull();
    expect(extractExifOrientation(buildCyclicTiff({ orientation: undefined }))).toBeNull();
  });

  it("builds a minimal 26-byte cycle-free TIFF with nextIfdOffset = 0", () => {
    const tiff = buildMinimalExifTiff(6);
    expect(tiff.length).toBe(26);
    expect(extractExifOrientation(tiff)).toBe(6);
    expect(tiff.readUInt32LE(22)).toBe(0);
    expect(() => buildMinimalExifTiff(0)).toThrow(RangeError);
    expect(() => buildMinimalExifTiff(9)).toThrow(RangeError);
  });
});

describe("sanitizeImageExif across JPEG, WebP, PNG, and AVIF", () => {
  it("is a zero-copy no-op for images without EXIF and for non-EXIF formats", async () => {
    const plainJpeg = await sharp({
      create: { width: 16, height: 8, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer();
    expect(sanitizeImageExif(plainJpeg)).toBe(plainJpeg);

    const plainPng = await sharp({
      create: { width: 16, height: 8, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    expect(sanitizeImageExif(plainPng)).toBe(plainPng);

    const plainWebp = await sharp({
      create: { width: 16, height: 8, channels: 3, background: { r: 0, g: 0, b: 255 } },
    })
      .webp()
      .toBuffer();
    expect(sanitizeImageExif(plainWebp)).toBe(plainWebp);

    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8");
    expect(sanitizeImageExif(svg)).toBe(svg);
  });

  it("sanitizes cyclic JPEG EXIF while preserving Orientation=6 for sharp auto-rotation and XMP APP1", async () => {
    const baseJpeg = await sharp({
      create: { width: 16, height: 8, channels: 3, background: { r: 200, g: 100, b: 50 } },
    })
      .jpeg()
      .toBuffer();

    const xmpPayload = Buffer.from("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>", "ascii");
    const cyclicExifPayload = Buffer.concat([
      Buffer.from("Exif\0\0", "ascii"),
      buildCyclicTiff({ orientation: 6, withSubIfdCycle: true, paddingBytes: 64 }),
    ]);
    const crafted = injectJpegApp1(injectJpegApp1(baseJpeg, xmpPayload), cyclicExifPayload);

    const sanitized = sanitizeImageExif(crafted);
    expect(sanitized).not.toBe(crafted);
    expect(sanitized.includes(xmpPayload)).toBe(true);

    // Real sharp decode + auto-rotate must succeed quickly and swap 16x8 -> 8x16 for Orientation=6.
    const meta = await sharp(sanitized).metadata();
    expect(meta.orientation).toBe(6);
    const rotated = await sharp(sanitized).rotate().toBuffer({ resolveWithObject: true });
    expect(rotated.info.width).toBe(8);
    expect(rotated.info.height).toBe(16);
  });

  it("strips cyclic JPEG EXIF completely when no valid Orientation is present", async () => {
    const baseJpeg = await sharp({
      create: { width: 16, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();
    const cyclicNoOrient = Buffer.concat([
      Buffer.from("Exif\0\0", "ascii"),
      buildCyclicTiff({ orientation: undefined, withSubIfdCycle: true }),
    ]);
    const crafted = injectJpegApp1(baseJpeg, cyclicNoOrient);

    const sanitized = sanitizeImageExif(crafted);
    expect(sanitized.includes(Buffer.from("Exif\0\0"))).toBe(false);
    const meta = await sharp(sanitized).metadata();
    expect(meta.width).toBe(16);
    expect(meta.height).toBe(8);
    expect(meta.exif).toBeUndefined();
  });

  it("sanitizes cyclic WebP EXIF (preserving Orientation=6) and clears VP8X EXIF flag when stripped", async () => {
    const baseWebp = await sharp({
      create: { width: 16, height: 8, channels: 3, background: { r: 40, g: 80, b: 120 } },
    })
      .webp()
      .toBuffer();

    const withCyclicOrient = wrapWebpWithExif(
      baseWebp,
      buildCyclicTiff({ orientation: 6, withSubIfdCycle: true }),
    );
    const sanitizedOrient = sanitizeImageExif(withCyclicOrient);
    const metaOrient = await sharp(sanitizedOrient).metadata();
    expect(metaOrient.orientation).toBe(6);
    const rotated = await sharp(sanitizedOrient).rotate().toBuffer({ resolveWithObject: true });
    expect(rotated.info.width).toBe(8);
    expect(rotated.info.height).toBe(16);

    const withCyclicNoOrient = wrapWebpWithExif(
      baseWebp,
      buildCyclicTiff({ orientation: undefined, withSubIfdCycle: true }),
    );
    const sanitizedNoOrient = sanitizeImageExif(withCyclicNoOrient);
    expect(sanitizedNoOrient.includes(Buffer.from("EXIF", "ascii"))).toBe(false);
    // VP8X EXIF bit (0x08) must be cleared
    const vp8xIdx = sanitizedNoOrient.indexOf(Buffer.from("VP8X", "ascii"));
    expect(vp8xIdx).toBeGreaterThan(0);
    expect(sanitizedNoOrient[vp8xIdx + 8]! & 0x08).toBe(0);
    const metaNoOrient = await sharp(sanitizedNoOrient).metadata();
    expect(metaNoOrient.width).toBe(16);
    expect(metaNoOrient.height).toBe(8);
  });

  it("sanitizes cyclic PNG eXIf chunks (recomputing CRC-32) and drops legacy Raw profile type exif", async () => {
    const basePng = await sharp({
      create: { width: 16, height: 8, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const cyclicExifChunk = makePngChunk(
      "eXIf",
      buildCyclicTiff({ orientation: 6, withSubIfdCycle: true, paddingBytes: 32 }),
    );
    const legacyTextChunk = makePngChunk("tEXt", Buffer.from("Raw profile type exif\0deadbeef"));
    const crafted = injectPngChunkBeforeIdat(
      injectPngChunkBeforeIdat(basePng, legacyTextChunk),
      cyclicExifChunk,
    );

    const sanitized = sanitizeImageExif(crafted);
    expect(sanitized.includes(Buffer.from("Raw profile type exif\0"))).toBe(false);
    const meta = await sharp(sanitized).metadata();
    expect(meta.orientation).toBe(6);
    const rotated = await sharp(sanitized).rotate().toBuffer({ resolveWithObject: true });
    expect(rotated.info.width).toBe(8);
    expect(rotated.info.height).toBe(16);
  });

  it("sanitizes AVIF Exif items in-place when >=30 bytes and neutralizes tiny/no-orientation cycles", () => {
    // Case 1: cyclic EXIF with valid Orientation=6 and >= 30 bytes -> rewritten in-place
    const bigCyclic = Buffer.concat([
      Buffer.alloc(4), // exif_tiff_header_offset = 0
      buildCyclicTiff({ orientation: 6, withSubIfdCycle: true, paddingBytes: 16 }),
    ]);
    const avifWithOrient = buildSyntheticAvifWithExif(bigCyclic);
    const sanitizedOrient = sanitizeImageExif(avifWithOrient);
    expect(sanitizedOrient.length).toBe(avifWithOrient.length);
    // Find mdat payload and verify clean 26-byte TIFF with nextIfdOffset=0
    const mdatPos = sanitizedOrient.indexOf(Buffer.from("mdat", "ascii"));
    const tiffSlice = sanitizedOrient.subarray(mdatPos + 8, mdatPos + 8 + 26);
    expect(extractExifOrientation(tiffSlice)).toBe(6);
    expect(tiffSlice.readUInt32LE(22)).toBe(0);
    // Sub-IFD pointer tag 0x8769 is gone
    expect(sanitizedOrient.subarray(mdatPos + 4).includes(Buffer.from([0x69, 0x87]))).toBe(false);

    // Case 2: tiny 14-byte cyclic EXIF with no orientation -> neutralized via infe type="free"
    const tinyCyclic = Buffer.concat([
      Buffer.alloc(4),
      buildCyclicTiff({ orientation: undefined, withSubIfdCycle: false }),
    ]);
    const avifTiny = buildSyntheticAvifWithExif(tinyCyclic);
    const sanitizedTiny = sanitizeImageExif(avifTiny);
    expect(sanitizedTiny.length).toBe(avifTiny.length);
    expect(sanitizedTiny.includes(Buffer.from("Exif", "ascii"))).toBe(false);
    expect(sanitizedTiny.includes(Buffer.from("free", "ascii"))).toBe(true);
  });

  it("caps overlapping AVIF iloc EXIF extents to prevent OOM amplification and neutralizes the item", () => {
    const ftypPayload = Buffer.alloc(12);
    ftypPayload.write("avif", 0, "ascii");
    ftypPayload.writeUInt32BE(0, 4);
    ftypPayload.write("mif1", 8, "ascii");
    const ftyp = makeIsoBox("ftyp", ftypPayload);

    const infePayload = Buffer.alloc(9);
    infePayload.writeUInt16BE(2, 0);
    infePayload.writeUInt16BE(0, 2);
    infePayload.write("Exif", 4, "ascii");
    const infe = makeIsoFullBox("infe", 2, 0, infePayload);
    const iinfCount = Buffer.alloc(2);
    iinfCount.writeUInt16BE(1, 0);
    const iinf = makeIsoFullBox("iinf", 0, 0, Buffer.concat([iinfCount, infe]));

    // 800 overlapping extents each covering 512 KiB (~400 MiB if concatenated blindly).
    const extentCount = 800;
    const mdatPayload = Buffer.alloc(512 * 1024, 0x41);
    const ilocBody = Buffer.alloc(2 + 2 + 2 + 2 + 2 + extentCount * 8);
    ilocBody[0] = 0x44; // offsetSize=4, lengthSize=4
    ilocBody[1] = 0x00; // baseOffsetSize=0
    ilocBody.writeUInt16BE(1, 2); // itemCount=1
    ilocBody.writeUInt16BE(2, 4); // itemId=2
    ilocBody.writeUInt16BE(0, 6); // data_reference_index=0
    ilocBody.writeUInt16BE(extentCount, 8);
    for (let e = 0; e < extentCount; e++) {
      ilocBody.writeUInt32BE(0, 10 + e * 8);
      ilocBody.writeUInt32BE(mdatPayload.length, 10 + e * 8 + 4);
    }
    const meta = makeIsoFullBox(
      "meta",
      0,
      0,
      Buffer.concat([iinf, makeIsoFullBox("iloc", 0, 0, ilocBody)]),
    );
    const avif = Buffer.concat([ftyp, meta, makeIsoBox("mdat", mdatPayload)]);

    const start = performance.now();
    const sanitized = sanitizeImageExif(avif);
    expect(performance.now() - start).toBeLessThan(250);
    expect(sanitized.length).toBe(avif.length);
    // Overlapping-extent Exif item is neutralized via infe type="free" without Buffer.concat OOM.
    expect(
      sanitized.subarray(0, ftyp.length + meta.length).includes(Buffer.from("Exif", "ascii")),
    ).toBe(false);
    expect(
      sanitized.subarray(0, ftyp.length + meta.length).includes(Buffer.from("free", "ascii")),
    ).toBe(true);
  });

  it("rejects zero-stride AVIF iloc multi-extents (extentCount=65535) and caps total extents cleanly", () => {
    const ftypPayload = Buffer.alloc(12);
    ftypPayload.write("avif", 0, "ascii");
    ftypPayload.writeUInt32BE(0, 4);
    ftypPayload.write("mif1", 8, "ascii");
    const ftyp = makeIsoBox("ftyp", ftypPayload);

    const infePayload = Buffer.alloc(9);
    infePayload.writeUInt16BE(1, 0);
    infePayload.writeUInt16BE(0, 2);
    infePayload.write("Exif", 4, "ascii");
    const infe = makeIsoFullBox("infe", 2, 0, infePayload);
    const iinfCount = Buffer.alloc(2);
    iinfCount.writeUInt16BE(1, 0);
    const iinf = makeIsoFullBox("iinf", 0, 0, Buffer.concat([iinfCount, infe]));

    // 200 items with offsetSize=0, lengthSize=0, baseOffsetSize=0, indexSize=0 and
    // extentCount=65535 each (would otherwise spin for 13M+ iterations without advancing `pos`).
    const itemCount = 200;
    const ilocBody = Buffer.alloc(2 + 2 + itemCount * 6);
    ilocBody[0] = 0x00; // offsetSize=0, lengthSize=0
    ilocBody[1] = 0x00; // baseOffsetSize=0, indexSize=0
    ilocBody.writeUInt16BE(itemCount, 2);
    for (let i = 0; i < itemCount; i++) {
      const off = 4 + i * 6;
      ilocBody.writeUInt16BE(i + 1, off); // itemId (includes Exif item 1)
      ilocBody.writeUInt16BE(0, off + 2); // data_reference_index
      ilocBody.writeUInt16BE(65535, off + 4); // extentCount = 65535 with 0-byte stride
    }
    const meta = makeIsoFullBox(
      "meta",
      0,
      0,
      Buffer.concat([iinf, makeIsoFullBox("iloc", 0, 0, ilocBody)]),
    );
    const avif = Buffer.concat([ftyp, meta, makeIsoBox("mdat", Buffer.alloc(64))]);

    const start = performance.now();
    const sanitized = sanitizeImageExif(avif);
    expect(performance.now() - start).toBeLessThan(100);
    expect(sanitized.length).toBe(avif.length);
    expect(sanitized.includes(Buffer.from("Exif", "ascii"))).toBe(false);
    expect(sanitized.includes(Buffer.from("free", "ascii"))).toBe(true);
  });

  it("enforces the global MAX_AVIF_ILOC_EXTENTS cap across many Exif items and neutralizes unparsed items", () => {
    const ftypPayload = Buffer.alloc(12);
    ftypPayload.write("avif", 0, "ascii");
    ftypPayload.writeUInt32BE(0, 4);
    ftypPayload.write("mif1", 8, "ascii");
    const ftyp = makeIsoBox("ftyp", ftypPayload);

    // 1,200 Exif items each with 1 extent (exceeds MAX_AVIF_ILOC_EXTENTS = 1024).
    const itemCount = 1200;
    const infeBoxes: Buffer[] = [];
    for (let i = 1; i <= itemCount; i++) {
      const infePayload = Buffer.alloc(9);
      infePayload.writeUInt16BE(i, 0);
      infePayload.writeUInt16BE(0, 2);
      infePayload.write("Exif", 4, "ascii");
      infeBoxes.push(makeIsoFullBox("infe", 2, 0, infePayload));
    }
    const iinfCount = Buffer.alloc(2);
    iinfCount.writeUInt16BE(itemCount, 0);
    const iinf = makeIsoFullBox("iinf", 0, 0, Buffer.concat([iinfCount, ...infeBoxes]));

    // Each iloc item: itemId(2) + data_ref(2) + extentCount(2) + offset(4) + length(4) = 14 bytes
    const ilocBody = Buffer.alloc(4 + itemCount * 14);
    ilocBody[0] = 0x44; // offsetSize=4, lengthSize=4
    ilocBody[1] = 0x00; // baseOffsetSize=0
    ilocBody.writeUInt16BE(itemCount, 2);
    for (let i = 0; i < itemCount; i++) {
      const off = 4 + i * 14;
      ilocBody.writeUInt16BE(i + 1, off);
      ilocBody.writeUInt16BE(0, off + 2);
      ilocBody.writeUInt16BE(1, off + 4);
      ilocBody.writeUInt32BE(0, off + 6);
      ilocBody.writeUInt32BE(4, off + 10);
    }
    const meta = makeIsoFullBox(
      "meta",
      0,
      0,
      Buffer.concat([iinf, makeIsoFullBox("iloc", 0, 0, ilocBody)]),
    );
    const avif = Buffer.concat([ftyp, meta, makeIsoBox("mdat", Buffer.alloc(64))]);

    const start = performance.now();
    const sanitized = sanitizeImageExif(avif);
    expect(performance.now() - start).toBeLessThan(100);
    expect(sanitized.length).toBe(avif.length);
    // Every Exif item (both parsed and capped-out) is safely neutralized to "free".
    expect(sanitized.includes(Buffer.from("Exif", "ascii"))).toBe(false);
    expect(sanitized.includes(Buffer.from("free", "ascii"))).toBe(true);
  });

  it("integrates with createImageOptimizer().optimize() to safely auto-rotate cyclic EXIF JPEGs", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const optimizer = createImageOptimizer(repoRoot, path.join(repoRoot, ".next-nonexistent"));

    const baseJpeg = await sharp({
      create: { width: 32, height: 16, channels: 3, background: { r: 255, g: 128, b: 0 } },
    })
      .jpeg()
      .toBuffer();
    const cyclicJpeg = injectJpegApp1(
      baseJpeg,
      Buffer.concat([
        Buffer.from("Exif\0\0", "ascii"),
        buildCyclicTiff({ orientation: 6, withSubIfdCycle: true }),
      ]),
    );

    const result = await optimizer.optimize(cyclicJpeg, "image/jpeg", null, null, {
      href: "/photo.jpg",
      isAbsolute: false,
      isStatic: false,
      width: 16,
      quality: 75,
      mimeType: "image/jpeg",
      sizes: [16, 32],
      minimumCacheTTL: 60,
    });
    expect(result.contentType).toBe("image/jpeg");
    const outMeta = await sharp(result.buffer).metadata();
    // 32x16 rotated 90deg -> 16x32 (portrait), resized to width=16 -> 16x32!
    expect(outMeta.width).toBe(16);
    expect(outMeta.height).toBe(32);
  });
});
