// src/next-runtime/image-png.ts
//
// Pre-decode PNG hardening before invoking sharp / is-animated:
// Rejects PNG chunk floods (excessive pre-IDAT ancillary chunks or APNG animation chunks) and
// IHDR dimension bombs (> 65_535 px in either axis) so crafted inputs cannot burn CPU or
// trigger oversized allocations inside libpng / libvips / is-animated.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const MAX_PNG_DIMENSION = 65_535;
export const MAX_PNG_PRE_IDAT_CHUNKS = 1_000;
export const MAX_PNG_ANIMATION_CHUNKS = 100_000;

export type PngValidationFailureReason =
  | "dimensions-exceed-limit"
  | "too-many-pre-idat-chunks"
  | "too-many-animation-chunks";

export type PngValidationResult =
  | { ok: true }
  | { ok: false; reason: PngValidationFailureReason; detail: string };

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
  let animationChunks = 0;

  while (offset + 8 <= buffer.length) {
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
