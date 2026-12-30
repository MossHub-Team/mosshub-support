// The original v1 header remains readable by unmodified peers. The high bit is
// reserved for independent DEFLATE blocks on a mutually agreed v2 transfer.
export const chunk = 16 * 1024;
export const prefix = 40;
export const digestBytes = 32;
export const packedFlag = 0x80000000;
export const maxChatBytes = 32000;
export const canHash = () => !!globalThis.crypto?.subtle;
export const canZip = () =>
  typeof CompressionStream !== "undefined" &&
  typeof DecompressionStream !== "undefined";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function digest(blob: Blob) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
  );
}

// Limit output while decoding. Never allocate based on a size from the peer.
async function transform(bytes: Uint8Array, encode: boolean, max: number) {
  const input = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(bytes.slice());
      controller.close();
    },
  });
  const codec = encode
    ? new CompressionStream("deflate")
    : new DecompressionStream("deflate");
  const reader = input.pipeThrough(codec).getReader();
  const result = new Uint8Array(max);
  let used = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (used + part.value.byteLength > max) {
        await reader.cancel();
        throw new Error("Oversized support frame");
      }
      result.set(part.value, used);
      used += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return result.slice(0, used);
}

export async function shrink(bytes: Uint8Array) {
  if (bytes.length < 512 || !canZip()) return bytes;
  try {
    const zipped = await transform(bytes, true, bytes.length + 256);
    if (zipped.length + 16 <= bytes.length * 0.95) return zipped;
  } catch {
    /* An unavailable encoder must not stop a transfer. */
  }
  return bytes;
}

export async function encodeChat(text: string) {
  const raw = encoder.encode(text);
  if (raw.length > maxChatBytes) return text;
  const compressed = await shrink(raw);
  if (compressed === raw) return text;
  const frame = new Uint8Array(compressed.length + 1);
  frame[0] = 0xff;
  frame.set(compressed, 1);
  return frame.buffer;
}

export async function decodeChat(data: ArrayBuffer) {
  if (data.byteLength > maxChatBytes || data.byteLength <= 1) throw Error();
  const raw = await transform(new Uint8Array(data, 1), false, maxChatBytes);
  return JSON.parse(decoder.decode(raw));
}

export async function unpack(
  data: ArrayBuffer,
  expected: number,
  final: boolean,
) {
  const zipped = (new DataView(data).getUint32(36) & packedFlag) !== 0;
  const end = data.byteLength - (final ? digestBytes : 0);
  if (end <= prefix || end - prefix > expected) throw Error("Invalid length");
  const payload = new Uint8Array(data, prefix, end - prefix);
  const bytes = zipped ? await transform(payload, false, expected) : payload;
  if (bytes.length !== expected) throw Error("Incomplete block");
  return bytes.slice().buffer;
}

export function makePacket(
  id: string,
  offset: number,
  data: Uint8Array,
  compressed: boolean,
  checksum?: Uint8Array,
) {
  const frame = new Uint8Array(prefix + data.length + (checksum?.length ?? 0));
  frame.set(encoder.encode(id));
  new DataView(frame.buffer).setUint32(
    36,
    compressed ? packedFlag + offset : offset,
  );
  frame.set(data, prefix);
  if (checksum) frame.set(checksum, prefix + data.length);
  return frame.buffer;
}
