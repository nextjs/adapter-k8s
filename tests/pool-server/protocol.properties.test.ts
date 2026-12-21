import { fc, it } from "@fast-check/vitest";
import net from "node:net";
import { PassThrough } from "node:stream";
import { expect } from "vitest";
import { createRespClient, RespError } from "../../src/pool-server/valkey-cache/resp-client.js";
import {
  injectTunnelCloseFrame,
  trackTunnelFraming,
} from "../../src/pool-server/websocket-frame-cursor.js";

function encodeWsFrame(opcode: number, payload: Buffer, masked = false): Buffer {
  const firstByte = 0x80 | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([firstByte, maskBit | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = maskBit | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = firstByte;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  if (!masked) return Buffer.concat([header, payload]);
  const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const maskedPayload = Buffer.from(payload);
  for (let i = 0; i < maskedPayload.length; i++) {
    maskedPayload[i] = maskedPayload[i]! ^ maskKey[i % 4]!;
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function splitAtPoints(buf: Buffer, cuts: readonly number[]): Buffer[] {
  if (buf.length === 0) return [];
  const points = [...new Set(cuts.map((c) => c % (buf.length + 1)))]
    .filter((p) => p > 0 && p < buf.length)
    .sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let prev = 0;
  for (const p of points) {
    chunks.push(buf.subarray(prev, p));
    prev = p;
  }
  chunks.push(buf.subarray(prev));
  return chunks;
}

const wsDataOpcode = fc.constantFrom(0x0, 0x1, 0x2, 0x9, 0xa);
const wsPayload = fc.oneof(
  fc.uint8Array({ minLength: 0, maxLength: 125 }),
  fc.uint8Array({ minLength: 126, maxLength: 300 }),
);

it.prop([
  fc.array(fc.tuple(wsDataOpcode, wsPayload), { minLength: 1, maxLength: 6 }),
  fc.array(fc.nat(4096), { maxLength: 16 }),
  fc.nat(4096),
])(
  "WebSocket frame cursor reports a boundary only between complete unmasked frames across arbitrary splits",
  (frameSpecs, cuts, headCut) => {
    const frames = frameSpecs.map(([opcode, bytes]) => encodeWsFrame(opcode, Buffer.from(bytes)));
    const wire = Buffer.concat(frames);
    const boundaries = new Set<number>([0]);
    let pos = 0;
    for (const f of frames) {
      pos += f.length;
      boundaries.add(pos);
    }

    // Check every split position: feeding bytes[0..k) yields boundary iff k is in boundaries.
    const probeOffsets = [...new Set([0, wire.length, ...cuts.map((c) => c % (wire.length + 1))])];
    for (const offset of probeOffsets) {
      const prefix = wire.subarray(0, offset);
      const splitPoint = prefix.length === 0 ? 0 : headCut % (prefix.length + 1);
      const relayedHead = prefix.subarray(0, splitPoint);
      const remainder = prefix.subarray(splitPoint);

      const client = new PassThrough();
      const pool = new PassThrough();
      pool.pipe(client);
      trackTunnelFraming(client, pool, relayedHead);
      for (const chunk of splitAtPoints(remainder, cuts)) {
        pool.write(chunk);
      }

      const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe9]);
      const injected = injectTunnelCloseFrame(client, closeFrame);
      expect(injected).toBe(boundaries.has(offset));
      // Second injection always returns false (relay already stopped or not at boundary).
      expect(injectTunnelCloseFrame(client, closeFrame)).toBe(false);
    }
  },
);

it.prop([
  fc.uint8Array({ minLength: 0, maxLength: 16 }),
  fc.array(fc.tuple(wsDataOpcode, fc.uint8Array({ minLength: 0, maxLength: 16 })), {
    maxLength: 3,
  }),
])(
  "WebSocket frame cursor never injects a close frame after a relayed close or masked server frame",
  (closePayload, trailingFrames) => {
    const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe9]);
    const trailing = trailingFrames.map(([op, b]) => encodeWsFrame(op, Buffer.from(b)));

    for (const trigger of [
      encodeWsFrame(0x8, Buffer.from(closePayload), false),
      encodeWsFrame(0x1, Buffer.from(closePayload), true),
    ]) {
      const client = new PassThrough();
      const pool = new PassThrough();
      pool.pipe(client);
      trackTunnelFraming(client, pool, Buffer.alloc(0));
      pool.write(Buffer.concat([trigger, ...trailing]));
      expect(injectTunnelCloseFrame(client, closeFrame)).toBe(false);
    }
  },
);

it.prop([fc.bigInt({ min: BigInt(Number.MAX_SAFE_INTEGER) + 1n, max: (1n << 64n) - 1n })])(
  "WebSocket frame cursor fails closed on 64-bit payload lengths above MAX_SAFE_INTEGER",
  (len) => {
    const header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(len, 2);
    const client = new PassThrough();
    const pool = new PassThrough();
    pool.pipe(client);
    trackTunnelFraming(client, pool, header);
    expect(injectTunnelCloseFrame(client, Buffer.from([0x88, 0x00]))).toBe(false);
  },
);

// RESP2 wire encoding helper for testing RespClient frame scanner + parser over arbitrary TCP splits.
type RespValue =
  | { kind: "simple"; value: string }
  | { kind: "int"; value: number }
  | { kind: "bulk"; value: Buffer | null }
  | { kind: "array"; value: RespValue[] | null };

function encodeResp(v: RespValue): Buffer {
  switch (v.kind) {
    case "simple":
      return Buffer.from(`+${v.value}\r\n`, "utf8");
    case "int":
      return Buffer.from(`:${v.value}\r\n`, "utf8");
    case "bulk":
      if (v.value === null) return Buffer.from("$-1\r\n");
      return Buffer.concat([Buffer.from(`$${v.value.length}\r\n`), v.value, Buffer.from("\r\n")]);
    case "array":
      if (v.value === null) return Buffer.from("*-1\r\n");
      return Buffer.concat([Buffer.from(`*${v.value.length}\r\n`), ...v.value.map(encodeResp)]);
  }
}

function expectedRespJs(v: RespValue): unknown {
  switch (v.kind) {
    case "simple":
      return v.value;
    case "int":
      return v.value;
    case "bulk":
      return v.value;
    case "array":
      return v.value === null ? null : v.value.map(expectedRespJs);
  }
}

const safeSimpleText = fc
  .string({ maxLength: 32 })
  .filter((s) => !s.includes("\r") && !s.includes("\n"));

const respLeaf: fc.Arbitrary<RespValue> = fc.oneof(
  safeSimpleText.map((value): RespValue => ({ kind: "simple", value })),
  fc
    .integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER })
    .map((value): RespValue => ({ kind: "int", value })),
  fc
    .option(
      fc.uint8Array({ maxLength: 64 }).map((b) => Buffer.from(b)),
      { nil: null },
    )
    .map((value): RespValue => ({ kind: "bulk", value })),
);

const respValueArb: fc.Arbitrary<RespValue> = fc.letrec((tie) => ({
  node: fc.oneof(
    { weight: 4, arbitrary: respLeaf },
    {
      weight: 1,
      arbitrary: fc
        .option(fc.array(tie("node") as fc.Arbitrary<RespValue>, { maxLength: 4 }), { nil: null })
        .map((value): RespValue => ({ kind: "array", value })),
    },
  ),
})).node;

async function withMockRespServer(
  onConnection: (socket: net.Socket) => void,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("unexpected address");
  try {
    await run(address.port);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it.prop(
  [
    fc.array(respValueArb, { minLength: 1, maxLength: 4 }),
    fc.array(fc.nat(512), { maxLength: 12 }),
  ],
  { numRuns: 40 },
)(
  "RESP2 client parses arbitrary nested replies identically across arbitrary TCP chunk boundaries",
  async (replies, cuts) => {
    const wire = Buffer.concat(replies.map(encodeResp));
    const chunks = splitAtPoints(wire, cuts);
    await withMockRespServer(
      (socket) => {
        let seen = "";
        let sent = false;
        socket.on("data", (buf) => {
          seen += buf.toString("utf8");
          if (sent) {
            if (seen.includes("$4\r\nQUIT\r\n")) socket.end("+OK\r\n");
            return;
          }
          // Each `eval("return <idx>", 0)` encodes a single `*3\r\n` command array.
          const commandCount = (seen.match(/\*3\r\n/g) ?? []).length;
          if (commandCount < replies.length) return;
          sent = true;
          let i = 0;
          const sendNext = () => {
            if (i >= chunks.length || socket.destroyed) return;
            socket.write(chunks[i++]!, () => setImmediate(sendNext));
          };
          sendNext();
        });
      },
      async (port) => {
        const client = createRespClient({
          url: `redis://127.0.0.1:${port}`,
          commandTimeoutMs: 2000,
          connectTimeoutMs: 2000,
          circuitBreakerMs: 0,
        });
        try {
          const results = await Promise.all(
            replies.map((_, idx) => client.eval(`return ${idx}`, 0)),
          );
          expect(results).toEqual(replies.map(expectedRespJs));
        } finally {
          await client.quit();
        }
      },
    );
  },
);

it.prop(
  [
    fc.constantFrom("$-1\r\n", "*-1\r\n", "+OK\r\n", ":42\r\n", "$3\r\nabc\r\n", "*0\r\n"),
    fc.integer({ min: 1, max: 12 }),
  ],
  {
    numRuns: 30,
    examples: [
      ["$-1\r\n", 4],
      ["*-1\r\n", 4],
    ],
  },
)(
  "RESP2 maxReplyBytes enforces the frame byte cap uniformly across every reply type including nulls",
  async (frame, maxReplyBytes) => {
    await withMockRespServer(
      (socket) => {
        let sent = false;
        socket.on("data", (buf) => {
          if (!sent) {
            sent = true;
            socket.write(frame);
          } else if (buf.toString("utf8").includes("QUIT")) {
            socket.end("+OK\r\n");
          }
        });
      },
      async (port) => {
        const client = createRespClient({
          url: `redis://127.0.0.1:${port}`,
          maxReplyBytes,
          commandTimeoutMs: 1000,
          connectTimeoutMs: 1000,
          circuitBreakerMs: 0,
        });
        try {
          const promise = client.eval("return 1", 0);
          if (Buffer.byteLength(frame) > maxReplyBytes) {
            await expect(promise).rejects.toThrow(RespError);
          } else {
            await expect(promise).resolves.toBeDefined();
          }
        } finally {
          await client.quit();
        }
      },
    );
  },
);

it.prop([
  fc.stringMatching(/^[A-Za-z0-9]{6,20}$/),
  fc.constantFrom("http://", "redis://", "rediss://", "ftp://"),
  fc.constantFrom("bad host:6379", ":6379", "host:99999", "host:0", ""),
])(
  "invalid Valkey URLs never leak embedded credentials in the rejection error",
  async (secret, scheme, badAuthority) => {
    const url = `${scheme}user:${secret}@${badAuthority}`;
    const client = createRespClient({ url, circuitBreakerMs: 0 });
    try {
      await expect(client.get("k")).rejects.toSatisfy((err: unknown) => {
        const text = err instanceof Error ? `${err.message} ${JSON.stringify(err)}` : String(err);
        return !text.includes(secret) && !text.includes("user:");
      });
    } finally {
      await client.quit();
    }
  },
);
