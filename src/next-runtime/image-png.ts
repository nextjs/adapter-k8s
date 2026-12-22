// src/next-runtime/image-png.ts
//
// Pre-decode PNG hardening before invoking sharp / is-animated:
// Rejects PNG chunk floods (excessive pre-IDAT ancillary chunks or APNG animation chunks) and
// IHDR dimension bombs (> 65_535 px in either axis) so crafted inputs cannot burn CPU or
// trigger oversized allocations inside libpng / libvips / is-animated.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const MAX_PNG_DIMENSION = 65_535;
export const MAX_PNG_PRE_IDAT_CHUNKS = 1_000;
export const MAX_PNG_POST_IDAT_CHUNKS = 10_000;
export const MAX_PNG_ANIMATION_CHUNKS = 100_000;
export const MAX_PNG_TOTAL_CHUNKS = 110_000;
export const MAX_WEBP_CHUNKS = 10_000;
export const MAX_JPEG_SEGMENTS = 10_000;

export type PngValidationFailureReason =
  | "dimensions-exceed-limit"
  | "too-many-pre-idat-chunks"
  | "too-many-animation-chunks"
  | "too-many-chunks";

export type PngValidationResult =
  | { ok: true }
  | { ok: false; reason: PngValidationFailureReason; detail: string };

export type ImageContainerValidationFailureReason =
  | PngValidationFailureReason
  | "too-many-webp-chunks"
  | "too-many-jpeg-segments";

export type ImageContainerValidationResult =
  | { ok: true }
  | { ok: false; reason: ImageContainerValidationFailureReason; detail: string };

function hasPngSignature(buffer: Buffer): boolean {
  if (buffer.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Inspect PNG chunk framing and IHDR dimensions in O(chunks) without decompressing pixel data.
 * Non-PNG buffers pass through immediately (`{ ok: true }`).
 */
export function validatePngBuffer(buffer: Buffer): PngValidationResult {
  if (!hasPngSignature(buffer)) return { ok: true };

  let offset = PNG_SIGNATURE.length;
  let seenIhdr = false;
  let seenIdat = false;
  let preIdatChunks = 0;
  let postIdatOrdinaryChunks = 0;
  let animationChunks = 0;
  let totalChunks = 0;

  while (offset + 8 <= buffer.length) {
    totalChunks++;
    if (totalChunks > MAX_PNG_TOTAL_CHUNKS) {
      return {
        ok: false,
        reason: "too-many-chunks",
        detail: `PNG has more than ${MAX_PNG_TOTAL_CHUNKS} total chunks`,
      };
    }

    const chunkLength = buffer.readUInt32BE(offset);
    const chunkType = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;

    if (chunkType === "IHDR" && !seenIhdr) {
      seenIhdr = true;
      if (chunkLength >= 8 && dataStart + 8 <= buffer.length) {
        const width = buffer.readUInt32BE(dataStart);
        const height = buffer.readUInt32BE(dataStart + 4);
        if (
          width === 0 ||
          height === 0 ||
          width > MAX_PNG_DIMENSION ||
          height > MAX_PNG_DIMENSION
        ) {
          return {
            ok: false,
            reason: "dimensions-exceed-limit",
            detail: `PNG dimensions ${width}x${height} exceed ${MAX_PNG_DIMENSION}px limit`,
          };
        }
      }
    }

    if (!seenIdat) {
      if (chunkType === "IDAT") {
        seenIdat = true;
      } else if (chunkType !== "IHDR") {
        preIdatChunks++;
        if (preIdatChunks > MAX_PNG_PRE_IDAT_CHUNKS) {
          return {
            ok: false,
            reason: "too-many-pre-idat-chunks",
            detail: `PNG has more than ${MAX_PNG_PRE_IDAT_CHUNKS} pre-IDAT chunks`,
          };
        }
      }
    } else if (chunkType !== "fcTL" && chunkType !== "fdAT" && chunkType !== "IEND") {
      postIdatOrdinaryChunks++;
      if (postIdatOrdinaryChunks > MAX_PNG_POST_IDAT_CHUNKS) {
        return {
          ok: false,
          reason: "too-many-chunks",
          detail: `PNG has more than ${MAX_PNG_POST_IDAT_CHUNKS} post-IDAT chunks`,
        };
      }
    }

    if (chunkType === "fcTL" || chunkType === "fdAT") {
      animationChunks++;
      if (animationChunks > MAX_PNG_ANIMATION_CHUNKS) {
        return {
          ok: false,
          reason: "too-many-animation-chunks",
          detail: `PNG has more than ${MAX_PNG_ANIMATION_CHUNKS} animation chunks`,
        };
      }
    }

    if (chunkType === "IEND") break;

    // PNG chunk lengths are unsigned 31-bit ints (<= 2^31 - 1). Stop cleanly on truncation.
    if (chunkLength > 0x7fffffff) break;
    const nextOffset = offset + 12 + chunkLength;
    if (nextOffset > buffer.length || nextOffset <= offset) break;
    offset = nextOffset;
  }

  return { ok: true };
}

function isWebpBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  );
}

function isJpegBuffer(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
}

/**
 * Pre-decode container chunk/segment flood guard (O(1) memory, zero allocations) covering PNG
 * (dimensions + pre-IDAT + animation + total chunks), WebP (RIFF chunk count), and JPEG
 * (pre-SOS marker segment count).
 */
export function validateImageContainerBuffer(buffer: Buffer): ImageContainerValidationResult {
  if (hasPngSignature(buffer)) {
    return validatePngBuffer(buffer);
  }
  if (isWebpBuffer(buffer)) {
    let offset = 12;
    let chunks = 0;
    while (offset + 8 <= buffer.length) {
      chunks++;
      if (chunks > MAX_WEBP_CHUNKS) {
        return {
          ok: false,
          reason: "too-many-webp-chunks",
          detail: `WebP has more than ${MAX_WEBP_CHUNKS} chunks`,
        };
      }
      const size = buffer.readUInt32LE(offset + 4);
      const nextOffset = offset + 8 + size + (size & 1);
      if (nextOffset > buffer.length || nextOffset <= offset) break;
      offset = nextOffset;
    }
    return { ok: true };
  }
  if (isJpegBuffer(buffer)) {
    let offset = 2;
    let segments = 0;
    while (offset < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      while (offset < buffer.length && buffer[offset] === 0xff) offset++;
      if (offset >= buffer.length) break;
      const marker = buffer[offset]!;
      offset++;
      if (marker === 0xda || marker === 0xd9) break;
      segments++;
      if (segments > MAX_JPEG_SEGMENTS) {
        return {
          ok: false,
          reason: "too-many-jpeg-segments",
          detail: `JPEG has more than ${MAX_JPEG_SEGMENTS} header segments`,
        };
      }
      if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buffer.length) break;
      const segLen = buffer.readUInt16BE(offset);
      if (segLen < 2) break;
      const nextOffset = offset + segLen;
      if (nextOffset > buffer.length || nextOffset <= offset) break;
      offset = nextOffset;
    }
    return { ok: true };
  }
  return { ok: true };
}
