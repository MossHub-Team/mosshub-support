import { FileSender } from "./fileSender";
import type { OrderedChannel } from "./mossnet";
import { chatImageType, matchesImageHeader, maxFile } from "./chatImage";
import {
  chunk,
  canHash,
  canZip,
  encodeChat,
  decodeChat,
  maxChatBytes,
  digestBytes,
  prefix,
  packedFlag,
  digest,
  unpack,
} from "./wire";
// A single consented conversation survives transport reconnects, never an account change.
export interface Attachment {
  name: string;
  size: number;
  type: string;
  blob?: Blob;
  status: "offered" | "running" | "cancelled" | "done";
  offset: number;
  sentThrough?: number;
  v2?: boolean;
  retried?: boolean;
}
export interface Message {
  id: string;
  mine: boolean;
  text: string;
  quote?: string;
  delivered: boolean;
  file?: Attachment;
}
export type Draft = { text: string; quote?: string; file?: File };
export { maxFile };

const maxBuffered = 128 * 1024 * 1024;
function safeName(name: string) {
  const cleaned =
    name
      .replace(/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, "_")
      .trim() || "附件";
  // Retain the extension when shortening a long attachment name.
  return cleaned.length <= 160
    ? cleaned
    : cleaned.slice(0, 120) + "…" + cleaned.slice(-39);
}
const binaryType = "application/octet-stream";
const validId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class Conversation {
  private messages = new Map<string, Message>();
  private chunks = new Map<string, ArrayBuffer[]>();
  private channel?: OrderedChannel;
  private bulk?: OrderedChannel;
  private peerZip = false;
  private peerBulk = false;
  private chatIn?: Promise<void>;
  private chatOut?: Promise<void>;
  private chatBacklog = 0;
  private incoming = new Map<
    string,
    {
      blocks: number;
      queued: number;
      timer?: ReturnType<typeof setTimeout>;
      chain: Promise<void>;
    }
  >();
  private newSender() {
    return new FileSender(
      (id) => this.control(id, "cancel"),
      () => this.disconnected(),
    );
  }
  private files = this.newSender();
  private pending = new Map<string, number>();
  constructor(
    private change: (messages: Message[], incoming: boolean) => void,
    private disconnected: () => void,
  ) {}
  private emit(incoming = false) {
    this.change(Array.from(this.messages.values()), incoming);
  }
  private write(data: object | string): boolean {
    const channel = this.channel;
    if (!channel) return false;
    if (channel.readyState === "open") {
      try {
        if (data instanceof ArrayBuffer) channel.send(data);
        else
          channel.send(typeof data === "string" ? data : JSON.stringify(data));
        return true;
      } catch {
        // A socket can close between the readyState check and send().
      }
    }
    this.disconnected();
    return false;
  }
  private offer(m: Message) {
    const file = m.file;
    const payload = JSON.stringify({
      kind: "message",
      id: m.id,
      text: m.text,
      quote: m.quote,
      file: file && {
        name: file.name,
        type: file.type,
        size: file.size,
        v: canHash() ? 2 : undefined,
      },
    });
    const channel = this.channel;
    if (!channel) return false;
    const pack = this.peerZip && payload.length >= 256;
    if (!pack && !this.chatOut) return this.write(payload);
    // Preserve message order when the encoder is asynchronous.
    const task = (this.chatOut ?? Promise.resolve()).then(async () => {
      if (this.channel !== channel || m.file?.status === "cancelled") return;
      const frame = pack ? await encodeChat(payload) : payload;
      if (this.channel === channel && this.messages.get(m.id) === m)
        this.write(frame);
    });
    this.chatOut = task;
    void task.finally(() => {
      if (this.chatOut === task) this.chatOut = undefined;
    });
    return true;
  }
  private queueChat(data: ArrayBuffer | Record<string, unknown>) {
    const channel = this.channel;
    if (++this.chatBacklog > 64) {
      this.disconnected();
      return;
    }
    const task = (this.chatIn ?? Promise.resolve()).then(async () => {
      if (this.channel !== channel) return;
      try {
        const message =
          data instanceof ArrayBuffer ? await decodeChat(data) : data;
        if (this.channel === channel && message?.kind === "message")
          this.receive(message);
      } catch {
        /* Invalid compressed message. */
      } finally {
        if (this.channel === channel) this.chatBacklog--;
      }
    });
    this.chatIn = task;
    void task.finally(() => {
      if (this.chatIn === task) this.chatIn = undefined;
    });
  }
  private listen(channel: OrderedChannel, bulk: boolean) {
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = chunk / 4;
    channel.onbufferedamountlow = this.files.wake;
    channel.onmessage = ({ data }) => {
      if ((bulk ? this.bulk : this.channel) !== channel) return;
      try {
        if (data instanceof ArrayBuffer) {
          if (!bulk && new Uint8Array(data)[0] === 0xff) {
            if (canZip() && data.byteLength <= maxChatBytes)
              this.queueChat(data);
          } else this.receiveBytes(data);
        } else if (
          !bulk &&
          typeof data === "string" &&
          data.length < maxChatBytes
        ) {
          const command = JSON.parse(data);
          if (command?.kind === "hello" && command.v === 2) {
            this.peerZip = canZip() && command.zip === true;
            this.peerBulk = command.bulk === true;
          } else if (command?.kind === "message" && this.chatIn)
            this.queueChat(command);
          else this.receive(command);
        }
      } catch {
        /* Only typed messages and accepted attachment blocks are processed. */
      }
    };
  }
  attach(channel?: OrderedChannel, bulk?: OrderedChannel) {
    for (const previous of [this.channel, this.bulk]) {
      if (!previous) continue;
      previous.onmessage = null;
      previous.onbufferedamountlow = null;
    }
    if (this.bulk) {
      this.bulk.onopen = null;
      this.bulk.onclose = null;
    }
    this.files.clear();
    this.files = this.newSender();
    for (const entry of this.incoming.values()) clearTimeout(entry.timer);
    this.incoming.clear();
    this.chatIn = this.chatOut = undefined;
    this.chatBacklog = 0;
    this.peerZip = this.peerBulk = false;
    this.channel = channel;
    this.bulk = bulk;
    this.pending.clear();
    if (!channel) return;
    this.listen(channel, false);
    const hello = () => {
      if (this.channel === channel && channel.label === "mosshub-support-v1")
        this.write({
          kind: "hello",
          v: 2,
          zip: canZip(),
          bulk: bulk?.readyState === "open",
        });
    };
    if (bulk) {
      this.listen(bulk, true);
      bulk.onopen = hello;
      bulk.onclose = () => {
        if (this.bulk === bulk && this.peerBulk) this.disconnected();
      };
    }
    hello();
    for (const m of this.messages.values()) {
      if (this.channel !== channel) break;
      if (m.mine && !m.delivered && m.file?.status !== "cancelled")
        this.offer(m);
      if (m.file?.status === "cancelled")
        this.write({ kind: "cancel", id: m.id });
      if (
        !m.mine &&
        m.file &&
        (m.file.status === "running" || m.file.status === "done")
      )
        this.request(m.id, m.file);
    }
  }
  private request(id: string, f: Attachment) {
    this.write({
      kind: "next",
      id,
      offset: f.offset,
      ...(f.v2 ? { v: 2, zip: canZip() && !f.retried, retry: f.retried } : {}),
    });
  }
  clear() {
    this.attach();
    this.messages.clear();
    this.chunks.clear();
  }
  private available(size: number) {
    let total = size;
    for (const m of this.messages.values())
      if (m.file?.status !== "cancelled") total += m.file?.size ?? 0;
    return total <= maxBuffered && this.messages.size < 2000;
  }
  post({ text, file, quote }: Draft) {
    if (this.channel?.readyState !== "open" || (!text.trim() && !file))
      return false;
    if (
      text.length > 4000 ||
      !this.available(file?.size ?? 0) ||
      (file && (!file.size || file.size > maxFile))
    )
      return false;
    const id = crypto.randomUUID();
    const message: Message = {
      id,
      mine: true,
      text: text.trim(),
      quote: quote?.slice(0, 120),
      delivered: false,
      file: file && {
        name: safeName(file.name),
        size: file.size,
        type: chatImageType(file) ?? binaryType,
        blob: file,
        offset: 0,
        status: "offered",
      },
    };
    if (!this.offer(message)) return false;
    this.messages.set(id, message);
    this.emit();
    return true;
  }
  control(id: string, action: "accept" | "cancel") {
    const m = this.messages.get(id),
      f = m?.file;
    if (!m || !f || f.status === "done" || f.status === "cancelled") return;
    if (action === "cancel") {
      this.cancel(m);
      this.write({ kind: "cancel", id });
    } else if (action === "accept" && !m.mine && f.status === "offered") {
      f.status = "running";
      this.request(id, f);
    }
    this.emit();
  }
  private cancel(m: Message) {
    if (!m.file) return;
    m.file.status = "cancelled";
    m.file.blob = undefined;
    clearTimeout(this.incoming.get(m.id)?.timer);
    this.incoming.delete(m.id);
    this.files.remove(m.id);
    this.chunks.delete(m.id);
    this.pending.delete(m.id);
  }
  private receive(v: Record<string, unknown>) {
    if (!v || typeof v.id !== "string" || !validId.test(v.id)) return;
    const id = v.id,
      m = this.messages.get(id);
    if (v.kind === "message") {
      if (m) {
        if (!m.mine) this.write({ kind: "ack", id });
        return;
      }
      if (
        typeof v.text !== "string" ||
        v.text.length > 4000 ||
        (!v.text.trim() && !v.file)
      )
        return;
      const item: Message = {
        id,
        text: v.text,
        mine: false,
        delivered: true,
        quote: typeof v.quote === "string" ? v.quote.slice(0, 120) : undefined,
      };
      if (v.file) {
        const f = v.file as Record<string, unknown>;
        if (
          typeof f.name !== "string" ||
          typeof f.type !== "string" ||
          typeof f.size !== "number" ||
          !Number.isSafeInteger(f.size) ||
          f.size <= 0 ||
          f.size > maxFile
        )
          return;
        const type = chatImageType({ name: f.name, type: f.type });
        item.file = {
          name: safeName(f.name),
          v2: f.v === 2 && canHash(),
          type: type ?? binaryType,
          size: f.size,
          offset: 0,
          status: type ? "running" : "offered",
        };
      }
      if (!this.available(item.file?.size ?? 0)) {
        this.write({ kind: "cancel", id });
        return;
      }
      this.messages.set(id, item);
      this.write({ kind: "ack", id });
      if (item.file?.status === "running") this.request(id, item.file);
      this.emit(true);
      return;
    }
    if (!m) return;
    if (v.kind === "ack" && m.mine) {
      m.delivered = true;
      this.emit();
      return;
    }
    const f = m.file;
    if (!f || f.status === "cancelled" || f.status === "done") return;
    if (v.kind === "cancel") this.cancel(m);
    else if (v.kind === "next" && m.mine && typeof v.offset === "number") {
      const offset = v.offset;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > f.size)
        return;
      const v2 = v.v === 2 && canHash();
      if (f.v2 !== undefined && f.v2 !== v2) return;
      if (v2) {
        const retry = offset === 0 && v.retry === true && !f.retried;
        if (!retry && (offset < f.offset || offset > (f.sentThrough ?? 0)))
          return;
        if (offset !== f.size && offset % chunk !== 0) return;
        if (retry) {
          f.retried = true;
          this.files.remove(id);
          f.sentThrough = 0;
        }
      } else if (offset !== f.offset && offset !== f.sentThrough) return;
      f.v2 = v2;
      f.offset = offset;
      f.status = offset === f.size ? "done" : "running";
      if (v2 && this.channel) {
        const pipe =
          this.peerBulk && this.bulk?.readyState === "open"
            ? this.bulk
            : this.channel;
        this.files.grant(id, f, pipe, v.zip === true && !f.retried, offset);
      } else if (f.status === "running") void this.sendChunk(id, f, offset);
    } else return;
    this.emit();
  }
  private async sendChunk(id: string, f: Attachment, offset: number) {
    const channel = this.channel;
    if (!channel || !f.blob || this.pending.has(id)) return;
    this.pending.set(id, offset);
    try {
      const bytes = await f.blob.slice(offset, offset + chunk).arrayBuffer();
      if (
        this.channel !== channel ||
        channel.readyState !== "open" ||
        f.status !== "running" ||
        f.offset !== offset
      )
        return;
      if (bytes.byteLength !== Math.min(chunk, f.size - offset)) throw Error();
      const packet = new Uint8Array(bytes.byteLength + 40);
      packet.set(encoder.encode(id));
      new DataView(packet.buffer).setUint32(36, offset);
      packet.set(new Uint8Array(bytes), 40);
      if (this.write(packet.buffer)) f.sentThrough = offset + bytes.byteLength;
    } catch {
      if (this.channel === channel) this.control(id, "cancel");
    } finally {
      if (this.channel === channel) this.pending.delete(id);
    }
  }
  private validBlock(id: string, f: Attachment, data: ArrayBuffer) {
    if (f.offset || f.type === binaryType || matchesImageHeader(f.type, data))
      return true;
    this.control(id, "cancel");
    return false;
  }
  private enqueueBlock(id: string, f: Attachment, packet: ArrayBuffer) {
    const state = this.incoming.get(id) ?? {
      queued: 0,
      blocks: 0,
      chain: Promise.resolve(),
    };
    this.incoming.set(id, state);
    if (++state.queued > 80) {
      this.disconnected();
      return;
    }
    const current = () =>
      this.incoming.get(id) === state && f.status === "running";
    const acknowledge = () => {
      if (this.incoming.get(id) !== state) return;
      clearTimeout(state.timer);
      state.timer = undefined;
      state.blocks = 0;
      this.request(id, f);
      this.emit();
    };
    state.chain = state.chain.then(async () => {
      if (!current()) return;
      try {
        const offset = new DataView(packet).getUint32(36) & ~packedFlag;
        if (offset < f.offset) return;
        if (offset !== f.offset) throw Error("Unexpected offset");
        const expected = Math.min(chunk, f.size - offset);
        const final = offset + expected === f.size;
        const data = await unpack(packet, expected, final);
        if (!current() || !this.validBlock(id, f, data)) return;
        const pieces = this.chunks.get(id) ?? [];
        if (final) {
          const blob = new Blob([...pieces, data], { type: f.type });
          const hash = await digest(blob);
          if (!current()) return;
          const trailer = new Uint8Array(
            packet,
            packet.byteLength - digestBytes,
          );
          if (hash.some((b, i) => b !== trailer[i]))
            throw Error("Checksum mismatch");
          this.chunks.delete(id);
          f.blob = blob;
          f.status = "done";
        } else {
          pieces.push(data);
          this.chunks.set(id, pieces);
        }
        f.offset += data.byteLength;
        if (++state.blocks >= 4 || final || f.offset === chunk) acknowledge();
        else state.timer ??= setTimeout(acknowledge, 35);
        if (final) this.incoming.delete(id);
      } catch {
        if (!current()) return;
        if (f.retried) {
          this.control(id, "cancel");
          return;
        }
        // Never offer a corrupt file. Retry once without compression and
        // discard any remaining frames from the previous connection.
        clearTimeout(state.timer);
        this.incoming.delete(id);
        this.chunks.delete(id);
        f.offset = 0;
        f.retried = true;
        this.disconnected();
      } finally {
        state.queued--;
      }
    });
  }
  private receiveBytes(packet: ArrayBuffer) {
    if (
      packet.byteLength <= 40 ||
      packet.byteLength > chunk + prefix + digestBytes
    )
      return;
    const id = decoder.decode(new Uint8Array(packet, 0, 36)),
      m = this.messages.get(id),
      f = m?.file;
    if (m && !m.mine && f?.v2 && f.status === "running") {
      this.enqueueBlock(id, f, packet);
      return;
    }
    if (
      !m ||
      m.mine ||
      !f ||
      f.status !== "running" ||
      new DataView(packet).getUint32(36) !== f.offset
    )
      return;
    if (packet.byteLength - 40 !== Math.min(chunk, f.size - f.offset)) return;
    const data = packet.slice(40);
    if (!this.validBlock(id, f, data)) return;
    const pieces = this.chunks.get(id) ?? [];
    pieces.push(data);
    this.chunks.set(id, pieces);
    f.offset += packet.byteLength - 40;
    if (f.offset === f.size) {
      f.blob = new Blob(pieces, { type: f.type });
      f.status = "done";
      this.chunks.delete(id);
    }
    this.write({ kind: "next", id, offset: f.offset });
    this.emit();
  }
}
