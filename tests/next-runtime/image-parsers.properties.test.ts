// tests/next-runtime/image-parsers.properties.test.ts
//
// Property-based hardening tests for pre-sharp binary image parsers:
//  - `src/next-runtime/image-exif.ts` (GHSA-9gj6-8569-mff3 cyclic IFD EXIF sanitizer)
//  - `src/next-runtime/image-png.ts` (PNG chunk-flood and IHDR dimension-bomb validator)
import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import {
  buildMinimalExifTiff,
  extractExifOrientation,
  sanitizeImageExif,
} from "../../src/next-runtime/image-exif.js";
import {
  MAX_PNG_ANIMATION_CHUNKS,
  MAX_PNG_DIMENSION,
  MAX_PNG_PRE_IDAT_CHUNKS,
  validatePngBuffer,
} from "../../src/next-runtime/image-png.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXIF_PREFIX = Buffer.from("Exif\0\0", "ascii");
const MINIMAL_TIFF_LEN = 26;

const TIFF_INT_TYPES = [
  { type: 1, size: 1 }, // BYTE
  { type: 3, size: 2 }, // SHORT
  { type: 4, size: 4 }, // LONG
  { type: 8, size: 2 }, // SSHORT
  { type: 9, size: 4 }, // SLONG
] as const;

type TiffIntType = (typeof TIFF_INT_TYPES)[number];

interface JunkIfdEntry {
  tag: number;
  type: number;
  count: number;
  value: number;
}

/** Build a TIFF block with arbitrary junk IFD0 entries, a cyclic/arbitrary nextIfdOffset, and optional Orientation. */
function buildCraftedTiff(opts: {
  littleEndian: boolean;
  orientation?: { value: number; intType: TiffIntType; insertIndex: number };
  junkEntries: JunkIfdEntry[];
  nextIfdOffset: number;
  trailingBytes?: Uint8Array;
}): Buffer {
  const entries: Array<{
    tag: number;
    type: number;
    count: number;
    value: number;
    byteSize: number;
  }> = opts.junkEntries.map((e) => ({
    tag: e.tag === 0x0112 ? 0x0113 : e.tag,
    type: e.type,
    count: e.count,
    value: e.value,
    byteSize: 4,
  }));

  if (opts.orientation) {
    const idx = Math.min(opts.orientation.insertIndex, entries.length);
    entries.splice(idx, 0, {
      tag: 0x0112,
      type: opts.orientation.intType.type,
      count: 1,
      value: opts.orientation.value,
      byteSize: opts.orientation.intType.size,
    });
  }

  const trailingLen = opts.trailingBytes?.length ?? 0;
  const buf = Buffer.alloc(8 + 2 + entries.length * 12 + 4 + trailingLen);
  if (opts.littleEndian) {
    buf.write("II", 0, "ascii");
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    buf.writeUInt16LE(entries.length, 8);
  } else {
    buf.write("MM", 0, "ascii");
    buf.writeUInt16BE(42, 2);
    buf.writeUInt32BE(8, 4);
    buf.writeUInt16BE(entries.length, 8);
  }

  let off = 10;
  for (const e of entries) {
    if (opts.littleEndian) {
      buf.writeUInt16LE(e.tag & 0xffff, off);
      buf.writeUInt16LE(e.type & 0xffff, off + 2);
      buf.writeUInt32LE(e.count >>> 0, off + 4);
      if (e.byteSize === 1) buf[off + 8] = e.value & 0xff;
      else if (e.byteSize === 2) buf.writeUInt16LE(e.value & 0xffff, off + 8);
      else buf.writeUInt32LE(e.value >>> 0, off + 8);
    } else {
      buf.writeUInt16BE(e.tag & 0xffff, off);
      buf.writeUInt16BE(e.type & 0xffff, off + 2);
      buf.writeUInt32BE(e.count >>> 0, off + 4);
      if (e.byteSize === 1) buf[off + 8] = e.value & 0xff;
      else if (e.byteSize === 2) buf.writeUInt16BE(e.value & 0xffff, off + 8);
      else buf.writeUInt32BE(e.value >>> 0, off + 8);
    }
    off += 12;
  }

  if (opts.littleEndian) buf.writeUInt32LE(opts.nextIfdOffset >>> 0, off);
  else buf.writeUInt32BE(opts.nextIfdOffset >>> 0, off);
  if (opts.trailingBytes && trailingLen > 0) {
    Buffer.from(opts.trailingBytes).copy(buf, off + 4);
  }
  return buf;
}

function makePngChunkRaw(
  type: string,
  data: Buffer = Buffer.alloc(0),
  lengthOverride?: number,
): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE((lengthOverride ?? data.length) >>> 0, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  return out;
}

function makeIhdrChunk(width: number, height: number): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width >>> 0, 0);
  data.writeUInt32BE(height >>> 0, 4);
  data[8] = 8;
  data[9] = 2;
  return makePngChunkRaw("IHDR", data);
}

function makeJpegSegment(marker: number, payload: Buffer, lengthOverride?: number): Buffer {
  const hdr = Buffer.alloc(4);
  hdr[0] = 0xff;
  hdr[1] = marker & 0xff;
  hdr.writeUInt16BE((lengthOverride ?? 2 + payload.length) & 0xffff, 2);
  return Buffer.concat([hdr, payload]);
}

function makeWebpFromChunks(
  chunks: Array<{ fourCC: string; data: Buffer; sizeOverride?: number | undefined }>,
): Buffer {
  const parts: Buffer[] = [];
  for (const c of chunks) {
    const hdr = Buffer.alloc(8);
    hdr.write(c.fourCC, 0, "ascii");
    hdr.writeUInt32LE((c.sizeOverride ?? c.data.length) >>> 0, 4);
    parts.push(hdr, c.data);
    if ((c.data.length & 1) !== 0 && c.sizeOverride === undefined) {
      parts.push(Buffer.from([0]));
    }
  }
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), ...parts]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length >>> 0, 4);
  return Buffer.concat([riff, body]);
}

function makeIsoBox(type: string, payload: Buffer, sizeOverride?: number): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE((sizeOverride ?? out.length) >>> 0, 0);
  out.write(type, 4, "ascii");
  payload.copy(out, 8);
  return out;
}

function makeIsoFullBox(type: string, version: number, flags: number, payload: Buffer): Buffer {
  const vf = Buffer.alloc(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >> 16) & 0xff;
  vf[2] = (flags >> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeIsoBox(type, Buffer.concat([vf, payload]));
}

function buildAvifWithExifItems(
  items: Array<{
    itemId: number;
    payload: Buffer;
    /** Optional explicit fileOffset/length override to test overlapping/OOB extents. */
    fileOffsetOverride?: number | undefined;
    lengthOverride?: number | undefined;
    infeType?: string | undefined;
  }>,
  opts: {
    offsetSize?: 0 | 4 | 8;
    lengthSize?: 0 | 4 | 8;
    extentCountOverride?: number | undefined;
    itemCountOverride?: number | undefined;
  } = {},
): Buffer {
  const offsetSize = opts.offsetSize ?? 4;
  const lengthSize = opts.lengthSize ?? 4;

  const ftypPayload = Buffer.alloc(12);
  ftypPayload.write("avif", 0, "ascii");
  ftypPayload.writeUInt32BE(0, 4);
  ftypPayload.write("mif1", 8, "ascii");
  const ftyp = makeIsoBox("ftyp", ftypPayload);

  const infes = items.map((item) => {
    const p = Buffer.alloc(9);
    p.writeUInt16BE(item.itemId & 0xffff, 0);
    p.writeUInt16BE(0, 2);
    p.write(item.infeType ?? "Exif", 4, "ascii");
    return makeIsoFullBox("infe", 2, 0, p);
  });
  const iinfCount = Buffer.alloc(2);
  iinfCount.writeUInt16BE(items.length, 0);
  const iinf = makeIsoFullBox("iinf", 0, 0, Buffer.concat([iinfCount, ...infes]));

  const buildIloc = (mdatPayloadStart: number): Buffer => {
    const extentEntrySize = offsetSize + lengthSize;
    const itemEntrySize = 2 + 2 + 2 + extentEntrySize;
    const ilocBody = Buffer.alloc(2 + 2 + items.length * itemEntrySize);
    ilocBody[0] = ((offsetSize & 0x0f) << 4) | (lengthSize & 0x0f);
    ilocBody[1] = 0; // baseOffsetSize = 0
    ilocBody.writeUInt16BE((opts.itemCountOverride ?? items.length) & 0xffff, 2);

    let cursor = 4;
    let payloadCursor = mdatPayloadStart;
    for (const item of items) {
      ilocBody.writeUInt16BE(item.itemId & 0xffff, cursor);
      cursor += 2;
      ilocBody.writeUInt16BE(0, cursor); // data_reference_index
      cursor += 2;
      ilocBody.writeUInt16BE((opts.extentCountOverride ?? 1) & 0xffff, cursor);
      cursor += 2;
      const offVal = item.fileOffsetOverride ?? payloadCursor;
      const lenVal = item.lengthOverride ?? item.payload.length;
      if (offsetSize === 4) ilocBody.writeUInt32BE(offVal >>> 0, cursor);
      else if (offsetSize === 8) ilocBody.writeBigUInt64BE(BigInt(Math.max(0, offVal)), cursor);
      cursor += offsetSize;
      if (lengthSize === 4) ilocBody.writeUInt32BE(lenVal >>> 0, cursor);
      else if (lengthSize === 8) ilocBody.writeBigUInt64BE(BigInt(Math.max(0, lenVal)), cursor);
      cursor += lengthSize;
      payloadCursor += item.payload.length;
    }
    return makeIsoFullBox("iloc", 0, 0, ilocBody);
  };

  const placeholderMeta = makeIsoFullBox("meta", 0, 0, Buffer.concat([iinf, buildIloc(0)]));
  const mdatPayloadStart = ftyp.length + placeholderMeta.length + 8;
  const meta = makeIsoFullBox("meta", 0, 0, Buffer.concat([iinf, buildIloc(mdatPayloadStart)]));
  const mdat = makeIsoBox("mdat", Buffer.concat(items.map((i) => i.payload)));
  return Buffer.concat([ftyp, meta, mdat]);
}

const junkEntryArb: fc.Arbitrary<JunkIfdEntry> = fc.record({
  tag: fc.oneof(
    fc.constantFrom(0x8769, 0x8825, 0xa005, 0x010f, 0x0110, 0x0131),
    fc.integer({ min: 0, max: 0xffff }),
  ),
  type: fc.constantFrom(1, 2, 3, 4, 5, 7, 8, 9),
  count: fc.constantFrom(0, 1, 2, 10, 0xffffffff),
  value: fc.constantFrom(0, 8, 10, 26, 0xffffffff),
});

const craftedTiffArb = fc
  .record({
    littleEndian: fc.boolean(),
    hasOrientation: fc.boolean(),
    orientationVal: fc.integer({ min: 1, max: 8 }),
    intType: fc.constantFrom(...TIFF_INT_TYPES),
    insertIndex: fc.integer({ min: 0, max: 6 }),
    junkEntries: fc.array(junkEntryArb, { maxLength: 6 }),
    nextIfdOffset: fc.constantFrom(0, 8, 10, 16, 0xffffffff),
    trailingBytes: fc.uint8Array({ maxLength: 16 }),
  })
  .map((r) => ({
    expectedOrientation: r.hasOrientation ? r.orientationVal : null,
    tiff: buildCraftedTiff({
      littleEndian: r.littleEndian,
      ...(r.hasOrientation
        ? {
            orientation: {
              value: r.orientationVal,
              intType: r.intType,
              insertIndex: r.insertIndex,
            },
          }
        : {}),
      junkEntries: r.junkEntries,
      nextIfdOffset: r.nextIfdOffset,
      trailingBytes: r.trailingBytes,
    }),
  }));

const mutatedJpegArb = fc
  .record({
    fillBytes: fc.integer({ min: 0, max: 3 }),
    segments: fc.array(
      fc.oneof(
        fc
          .tuple(
            fc.constantFrom(0xe0, 0xe1, 0xe2, 0xdb, 0xc0, 0xfe),
            fc.uint8Array({ maxLength: 48 }),
            fc.option(fc.constantFrom(0, 1, 2, 0xffff), { nil: undefined }),
          )
          .map(([m, p, ov]) => makeJpegSegment(m, Buffer.from(p), ov)),
        fc
          .tuple(craftedTiffArb, fc.option(fc.constantFrom(0, 1, 2, 8, 0xffff), { nil: undefined }))
          .map(([t, ov]) => makeJpegSegment(0xe1, Buffer.concat([EXIF_PREFIX, t.tiff]), ov)),
        fc.constantFrom(
          Buffer.from([0xff, 0xd8]),
          Buffer.from([0xff, 0xd0]),
          Buffer.from([0xff, 0x01]),
        ),
      ),
      { maxLength: 6 },
    ),
    tail: fc.uint8Array({ maxLength: 24 }),
    truncateTo: fc.option(fc.integer({ min: 0, max: 120 }), { nil: undefined }),
  })
  .map((r) => {
    const full = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.alloc(r.fillBytes, 0xff),
      ...r.segments,
      Buffer.from([0xff, 0xda]),
      Buffer.from(r.tail),
      Buffer.from([0xff, 0xd9]),
    ]);
    return r.truncateTo !== undefined ? full.subarray(0, r.truncateTo) : full;
  });

const mutatedWebpArb = fc
  .record({
    chunks: fc.array(
      fc.oneof(
        fc.record({
          fourCC: fc.constantFrom("VP8X", "VP8 ", "VP8L", "ICCP", "XMP ", "ALPH"),
          data: fc.uint8Array({ maxLength: 32 }).map((b) => Buffer.from(b)),
          sizeOverride: fc.option(fc.constantFrom(0, 1, 0x7fffffff, 0xffffffff), {
            nil: undefined,
          }),
        }),
        fc.record({
          fourCC: fc.constant("EXIF"),
          data: fc.oneof(
            craftedTiffArb.map((t) => t.tiff),
            fc.uint8Array({ maxLength: 40 }).map((b) => Buffer.from(b)),
          ),
          sizeOverride: fc.option(fc.constantFrom(0, 1, 0x7fffffff, 0xffffffff), {
            nil: undefined,
          }),
        }),
      ),
      { maxLength: 6 },
    ),
    truncateTo: fc.option(fc.integer({ min: 0, max: 120 }), { nil: undefined }),
  })
  .map((r) => {
    const full = makeWebpFromChunks(r.chunks);
    return r.truncateTo !== undefined ? full.subarray(0, r.truncateTo) : full;
  });

const mutatedPngArb = fc
  .record({
    chunks: fc.array(
      fc.oneof(
        fc
          .tuple(
            fc.constantFrom("IHDR", "tEXt", "zTXt", "iTXt", "acTL", "fcTL", "fdAT", "IDAT", "IEND"),
            fc.uint8Array({ maxLength: 32 }),
            fc.option(fc.constantFrom(0, 1, 0x7fffffff, 0x80000000, 0xffffffff), {
              nil: undefined,
            }),
          )
          .map(([t, d, ov]) => makePngChunkRaw(t, Buffer.from(d), ov)),
        fc
          .tuple(
            fc.oneof(
              craftedTiffArb.map((t) => t.tiff),
              fc.uint8Array({ maxLength: 40 }).map((b) => Buffer.from(b)),
            ),
            fc.option(fc.constantFrom(0, 0x7fffffff, 0xffffffff), { nil: undefined }),
          )
          .map(([d, ov]) => makePngChunkRaw("eXIf", d, ov)),
        fc
          .uint8Array({ maxLength: 24 })
          .map((d) =>
            makePngChunkRaw(
              "tEXt",
              Buffer.concat([Buffer.from("Raw profile type exif\0"), Buffer.from(d)]),
            ),
          ),
      ),
      { maxLength: 6 },
    ),
    truncateTo: fc.option(fc.integer({ min: 0, max: 140 }), { nil: undefined }),
  })
  .map((r) => {
    const full = Buffer.concat([PNG_SIG, ...r.chunks]);
    return r.truncateTo !== undefined ? full.subarray(0, r.truncateTo) : full;
  });

const mutatedAvifArb = fc
  .record({
    items: fc.array(
      fc.record({
        itemId: fc.integer({ min: 1, max: 8 }),
        payload: fc.oneof(
          craftedTiffArb.map((t) => Buffer.concat([Buffer.alloc(4), t.tiff])),
          fc.uint8Array({ maxLength: 48 }).map((b) => Buffer.from(b)),
        ),
        fileOffsetOverride: fc.option(fc.constantFrom(0, 4, 16, 24, 48, 0xffffffff), {
          nil: undefined,
        }),
        lengthOverride: fc.option(fc.constantFrom(0, 1, 16, 30, 64, 0xffffffff), {
          nil: undefined,
        }),
        infeType: fc.constantFrom("Exif", "Exif", "av01", "mime"),
      }),
      { minLength: 1, maxLength: 4 },
    ),
    offsetSize: fc.constantFrom(0 as const, 4 as const, 8 as const),
    lengthSize: fc.constantFrom(0 as const, 4 as const, 8 as const),
    extentCountOverride: fc.option(fc.constantFrom(0, 1, 2, 100, 65535), { nil: undefined }),
    truncateTo: fc.option(fc.integer({ min: 0, max: 200 }), { nil: undefined }),
  })
  .map((r) => {
    const full = buildAvifWithExifItems(r.items, {
      offsetSize: r.offsetSize,
      lengthSize: r.lengthSize,
      ...(r.extentCountOverride !== undefined
        ? { extentCountOverride: r.extentCountOverride }
        : {}),
    });
    return r.truncateTo !== undefined ? full.subarray(0, r.truncateTo) : full;
  });

// --- 1. Crash & hang freedom on arbitrary and mutated buffers ---

it.prop([fc.uint8Array({ maxLength: 256 })], { numRuns: 200 })(
  "extractExifOrientation, sanitizeImageExif, and validatePngBuffer never throw on arbitrary byte arrays",
  (bytes) => {
    const buf = Buffer.from(bytes);
    const orient = extractExifOrientation(bytes);
    expect(orient === null || (Number.isInteger(orient) && orient >= 1 && orient <= 8)).toBe(true);
    const sanitized = sanitizeImageExif(buf);
    expect(Buffer.isBuffer(sanitized)).toBe(true);
    const pngRes = validatePngBuffer(buf);
    expect(typeof pngRes.ok).toBe("boolean");
  },
);

it.prop([fc.oneof(mutatedJpegArb, mutatedWebpArb, mutatedPngArb, mutatedAvifArb)], {
  numRuns: 200,
  examples: [
    // AVIF iloc amplification case: offsetSize=0, lengthSize=0, extentCount=65535 across multiple items.
    [
      buildAvifWithExifItems(
        Array.from({ length: 16 }, (_, idx) => ({
          itemId: idx + 1,
          payload: Buffer.alloc(4),
        })),
        { offsetSize: 0, lengthSize: 0, extentCountOverride: 65535 },
      ),
    ],
  ],
})(
  "mutated JPEG, WebP, PNG, and AVIF buffers with adversarial lengths, truncation, and cycles never throw or hang",
  (buf) => {
    const start = performance.now();
    const out = sanitizeImageExif(buf);
    const pngRes = validatePngBuffer(buf);
    const elapsedMs = performance.now() - start;
    expect(Buffer.isBuffer(out)).toBe(true);
    expect(typeof pngRes.ok).toBe("boolean");
    // Prompt termination bound per buffer (catches amplification/loops without flaking on busy CI).
    expect(elapsedMs).toBeLessThan(500);
  },
);

// --- 2. Idempotence across all 4 formats ---

it.prop([fc.oneof(mutatedJpegArb, mutatedWebpArb, mutatedPngArb, mutatedAvifArb)], {
  numRuns: 200,
  examples: [
    // Overlapping AVIF Exif items: item 1 has valid orientation, item 2 overlaps item 1's payload.
    [
      (() => {
        const tiffWithOrient = Buffer.concat([
          Buffer.alloc(4),
          buildCraftedTiff({
            littleEndian: true,
            orientation: { value: 6, intType: TIFF_INT_TYPES[1], insertIndex: 0 },
            junkEntries: [{ tag: 0x8769, type: 4, count: 1, value: 8 }],
            nextIfdOffset: 8,
            trailingBytes: new Uint8Array(12),
          }),
        ]);
        const base = buildAvifWithExifItems([
          { itemId: 1, payload: tiffWithOrient },
          { itemId: 2, payload: Buffer.alloc(8) },
        ]);
        // Build overlapping items where item 2 points at the exact same mdat offset as item 1.
        const mdatPos = base.indexOf(Buffer.from("mdat", "ascii"));
        return buildAvifWithExifItems([
          { itemId: 1, payload: tiffWithOrient },
          {
            itemId: 2,
            payload: Buffer.alloc(8),
            fileOffsetOverride: mdatPos + 4,
            lengthOverride: tiffWithOrient.length,
          },
        ]);
      })(),
    ],
    // Self-overlapping AVIF Exif extent pointing into its own meta/iloc box.
    [
      buildAvifWithExifItems([
        {
          itemId: 2,
          payload: Buffer.concat([Buffer.alloc(4), buildMinimalExifTiff(6)]),
          fileOffsetOverride: 20,
          lengthOverride: 60,
        },
      ]),
    ],
  ],
})(
  "sanitizeImageExif is byte-for-byte idempotent across clean, cyclic, overlapping, and malformed JPEG/WebP/PNG/AVIF inputs",
  (buf) => {
    const once = sanitizeImageExif(buf);
    const twice = sanitizeImageExif(once);
    expect(twice.equals(once)).toBe(true);
  },
);

// --- 3. Zero-copy untouched invariant ---

it.prop(
  [
    fc.oneof(
      // Non-EXIF JPEG (only APP0 / APP2 / DQT / SOS)
      fc
        .uint8Array({ maxLength: 32 })
        .map((body) =>
          Buffer.concat([
            Buffer.from([0xff, 0xd8]),
            makeJpegSegment(0xe0, Buffer.from("JFIF\0\x01\x01", "ascii")),
            makeJpegSegment(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x/>", "ascii")),
            Buffer.from([0xff, 0xda]),
            Buffer.from(body),
            Buffer.from([0xff, 0xd9]),
          ]),
        ),
      // Non-EXIF WebP
      fc.uint8Array({ maxLength: 32 }).map((body) =>
        makeWebpFromChunks([
          { fourCC: "VP8X", data: Buffer.alloc(10) },
          { fourCC: "VP8 ", data: Buffer.from(body) },
        ]),
      ),
      // Non-EXIF PNG
      fc
        .uint8Array({ maxLength: 32 })
        .map((body) =>
          Buffer.concat([
            PNG_SIG,
            makeIhdrChunk(16, 16),
            makePngChunkRaw("tEXt", Buffer.from("Author\0Test", "ascii")),
            makePngChunkRaw("IDAT", Buffer.from(body)),
            makePngChunkRaw("IEND"),
          ]),
        ),
      // Non-EXIF AVIF
      fc
        .uint8Array({ maxLength: 32 })
        .map((body) =>
          buildAvifWithExifItems([{ itemId: 1, payload: Buffer.from(body), infeType: "av01" }]),
        ),
      // Non-EXIF formats (GIF, SVG, ICO)
      fc.constantFrom(
        Buffer.from("GIF89a\x01\x00\x01\x00", "ascii"),
        Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8"),
        Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]),
      ),
    ),
  ],
  { numRuns: 150 },
)(
  "sanitizeImageExif returns the exact input buffer reference (zero-copy) when no EXIF block is present",
  (buf) => {
    expect(sanitizeImageExif(buf)).toBe(buf);
  },
);

// --- 4. Orientation round-trip & cycle/junk elimination across all 4 formats ---

function extractTiffFromSanitizedJpeg(buf: Buffer): Buffer | null {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++]!;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) break;
    const segEnd = Math.min(offset + segLen, buf.length);
    if (
      marker === 0xe1 &&
      segEnd - (offset + 2) >= 6 &&
      buf.subarray(offset + 2, offset + 8).equals(EXIF_PREFIX)
    ) {
      return buf.subarray(offset + 8, segEnd);
    }
    offset = segEnd;
  }
  return null;
}

function extractTiffFromSanitizedWebp(buf: Buffer): Buffer | null {
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourCC = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (fourCC === "EXIF") {
      return buf.subarray(offset + 8, offset + 8 + size);
    }
    offset += 8 + size + (size & 1);
  }
  return null;
}

function extractTiffFromSanitizedPng(buf: Buffer): Buffer | null {
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    if (type === "eXIf") {
      return buf.subarray(offset + 8, offset + 8 + len);
    }
    if (type === "IEND") break;
    offset += 12 + len;
  }
  return null;
}

function assertCanonicalMinimalTiff(tiff: Buffer | null, expectedOrientation: number): void {
  expect(tiff).not.toBeNull();
  expect(tiff!.length).toBe(MINIMAL_TIFF_LEN);
  expect(tiff!.equals(buildMinimalExifTiff(expectedOrientation))).toBe(true);
  // Single IFD0 entry (Orientation only), zero junk tags, nextIfdOffset = 0 (cycle-free).
  expect(tiff!.readUInt16LE(8)).toBe(1);
  expect(tiff!.readUInt16LE(10)).toBe(0x0112);
  expect(tiff!.readUInt32LE(22)).toBe(0);
  expect(extractExifOrientation(tiff!)).toBe(expectedOrientation);
}

it.prop(
  [
    fc.boolean(),
    fc.integer({ min: 1, max: 8 }),
    fc.constantFrom(...TIFF_INT_TYPES),
    fc.integer({ min: 0, max: 6 }),
    fc.array(junkEntryArb, { minLength: 1, maxLength: 6 }),
    fc.constantFrom(8, 10, 0xdeadbeef),
  ],
  { numRuns: 150 },
)(
  "sanitizing JPEG, WebP, PNG, and AVIF with junk IFD0 tags, cyclic nextIfdOffset, and valid Orientation (any TIFF int type) preserves exact Orientation and eliminates all cycles and junk",
  (littleEndian, orientationVal, intType, insertIndex, junkEntries, cyclicNextIfd) => {
    const craftedTiff = buildCraftedTiff({
      littleEndian,
      orientation: { value: orientationVal, intType, insertIndex },
      junkEntries,
      nextIfdOffset: cyclicNextIfd,
      // Ensure >= 26 bytes so AVIF in-place rewrite always has room (>= 30 bytes with 4-byte prefix).
      trailingBytes: new Uint8Array(16),
    });

    // Direct extraction
    expect(extractExifOrientation(craftedTiff)).toBe(orientationVal);

    // JPEG round-trip
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      makeJpegSegment(0xe1, Buffer.concat([EXIF_PREFIX, craftedTiff])),
      Buffer.from([0xff, 0xda, 0x00, 0x01, 0xff, 0xd9]),
    ]);
    const cleanJpeg = sanitizeImageExif(jpeg);
    assertCanonicalMinimalTiff(extractTiffFromSanitizedJpeg(cleanJpeg), orientationVal);

    // WebP round-trip
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x08;
    const webp = makeWebpFromChunks([
      { fourCC: "VP8X", data: vp8x },
      { fourCC: "VP8 ", data: Buffer.from([1, 2, 3, 4]) },
      { fourCC: "EXIF", data: craftedTiff },
    ]);
    const cleanWebp = sanitizeImageExif(webp);
    assertCanonicalMinimalTiff(extractTiffFromSanitizedWebp(cleanWebp), orientationVal);

    // PNG round-trip
    const png = Buffer.concat([
      PNG_SIG,
      makeIhdrChunk(16, 16),
      makePngChunkRaw("eXIf", craftedTiff),
      makePngChunkRaw("IDAT", Buffer.from([0])),
      makePngChunkRaw("IEND"),
    ]);
    const cleanPng = sanitizeImageExif(png);
    assertCanonicalMinimalTiff(extractTiffFromSanitizedPng(cleanPng), orientationVal);

    // AVIF round-trip
    const avifPayload = Buffer.concat([Buffer.alloc(4), craftedTiff]);
    const avif = buildAvifWithExifItems([{ itemId: 2, payload: avifPayload }]);
    const cleanAvif = sanitizeImageExif(avif);
    expect(cleanAvif.length).toBe(avif.length);
    const mdatIdx = cleanAvif.indexOf(Buffer.from("mdat", "ascii"));
    expect(mdatIdx).toBeGreaterThan(0);
    // `mdatIdx` points to the 4-byte box type ("mdat"); payload starts at `mdatIdx + 4`:
    // 4-byte BE exif_tiff_header_offset must be 0, followed by exact 26-byte minimal TIFF.
    expect(cleanAvif.readUInt32BE(mdatIdx + 4)).toBe(0);
    assertCanonicalMinimalTiff(
      cleanAvif.subarray(mdatIdx + 8, mdatIdx + 8 + MINIMAL_TIFF_LEN),
      orientationVal,
    );
  },
);

// --- 5. PNG validator totality & exact bounds ---

it.prop(
  [
    fc.oneof(
      fc.constant(0),
      fc.integer({ min: 1, max: MAX_PNG_DIMENSION }),
      fc.integer({ min: MAX_PNG_DIMENSION + 1, max: 0xffffffff }),
    ),
    fc.oneof(
      fc.constant(0),
      fc.integer({ min: 1, max: MAX_PNG_DIMENSION }),
      fc.integer({ min: MAX_PNG_DIMENSION + 1, max: 0xffffffff }),
    ),
  ],
  { numRuns: 200 },
)(
  "validatePngBuffer rejects IHDR width/height === 0 or > 65535 and accepts valid 1..65535 dimensions",
  (width, height) => {
    const png = Buffer.concat([
      PNG_SIG,
      makeIhdrChunk(width, height),
      makePngChunkRaw("IDAT", Buffer.from([0])),
      makePngChunkRaw("IEND"),
    ]);
    const result = validatePngBuffer(png);
    const invalid =
      width === 0 || height === 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION;
    if (invalid) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("dimensions-exceed-limit");
    } else {
      expect(result).toEqual({ ok: true });
    }
  },
);

const ONE_TEXT_CHUNK = makePngChunkRaw("tEXt", Buffer.from("a\0b"));
const ONE_FCTL_CHUNK = makePngChunkRaw("fcTL");
const ONE_FDAT_CHUNK = makePngChunkRaw("fdAT");

function repeatChunk(chunk: Buffer, count: number): Buffer {
  const out = Buffer.allocUnsafe(chunk.length * count);
  for (let i = 0; i < count; i++) {
    chunk.copy(out, i * chunk.length);
  }
  return out;
}

it.prop(
  [
    fc.oneof(
      fc.integer({ min: 0, max: MAX_PNG_PRE_IDAT_CHUNKS }),
      fc.integer({ min: MAX_PNG_PRE_IDAT_CHUNKS + 1, max: MAX_PNG_PRE_IDAT_CHUNKS + 500 }),
    ),
  ],
  { numRuns: 100 },
)(
  "validatePngBuffer rejects pre-IDAT chunk counts > 1000 and accepts counts <= 1000",
  (preIdatCount) => {
    const png = Buffer.concat([
      PNG_SIG,
      makeIhdrChunk(16, 16),
      repeatChunk(ONE_TEXT_CHUNK, preIdatCount),
      makePngChunkRaw("IDAT", Buffer.from([0])),
      makePngChunkRaw("IEND"),
    ]);
    const result = validatePngBuffer(png);
    if (preIdatCount > MAX_PNG_PRE_IDAT_CHUNKS) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("too-many-pre-idat-chunks");
    } else {
      expect(result).toEqual({ ok: true });
    }
  },
);

// Prebuild a 100_000-chunk slab once so APNG bound property runs stay fast (~100 runs in <200ms).
const FCTL_FDAT_PAIR = Buffer.concat([ONE_FCTL_CHUNK, ONE_FDAT_CHUNK]);
const ANIM_SLAB_99900 = repeatChunk(FCTL_FDAT_PAIR, 49_950); // 99_900 animation chunks

it.prop([fc.integer({ min: 0, max: 200 }), fc.boolean()], {
  numRuns: 50,
  examples: [
    [100, false], // exact 100_000 limit (accepted)
    [101, true], // 100_001 (rejected)
  ],
})(
  "validatePngBuffer rejects APNG fcTL/fdAT chunk counts > 100_000 and accepts counts <= 100_000",
  (extraChunks, useFctl) => {
    const totalAnimChunks = 99_900 + extraChunks;
    const png = Buffer.concat([
      PNG_SIG,
      makeIhdrChunk(16, 16),
      makePngChunkRaw("IDAT", Buffer.from([0])),
      ANIM_SLAB_99900,
      repeatChunk(useFctl ? ONE_FCTL_CHUNK : ONE_FDAT_CHUNK, extraChunks),
      makePngChunkRaw("IEND"),
    ]);
    const result = validatePngBuffer(png);
    if (totalAnimChunks > MAX_PNG_ANIMATION_CHUNKS) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("too-many-animation-chunks");
    } else {
      expect(result).toEqual({ ok: true });
    }
  },
);
