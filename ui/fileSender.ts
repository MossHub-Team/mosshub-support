import type { Attachment } from "./conversation";
import type { OrderedChannel } from "./mossnet";
import { chunk, digest, makePacket, shrink } from "./wire";

interface Flight {
  end: number;
  bytes: number;
  sentAt: number;
}
interface Job {
  id: string;
  file: Attachment;
  channel: OrderedChannel;
  zip: boolean;
  cursor: number;
  outstanding: Flight[];
  misses: number;
  probeAt: number;
  timer?: ReturnType<typeof setTimeout>;
}
const packedName =
  /\.(?:png|jpe?g|webp|avif|gif|heic|mp[34]|mov|webm|m4a|ogg|mkv|flac|zip|gz|xz|bz2|zst|rar|7z|apk|docx|xlsx|pptx|woff2)$/i;
const checksums = new WeakMap<Blob, Uint8Array>();

// One fair writer per connection. The transport handles packet loss. This upper window
// bounds queued work across all attachments and follows cumulative receipts.
export class FileSender {
  private jobs = new Map<string, Job>();
  private pumping = false;
  private inflight = 0;
  private window = 4 * chunk;
  private best = Infinity;
  private adjusted = 0;
  constructor(
    private failed: (id: string) => void,
    private disconnected: () => void,
  ) {}

  grant(
    id: string,
    file: Attachment,
    pipe: OrderedChannel,
    zip: boolean,
    offset: number,
  ) {
    const job = this.jobs.get(id);
    if (!job) {
      this.jobs.set(id, {
        id,
        file,
        channel: pipe,
        zip: zip && !packedName.test(file.name),
        cursor: offset,
        outstanding: [],
        misses: 0,
        probeAt: 0,
      });
    } else {
      if (offset > job.cursor) return;
      let bytes = 0,
        last = 0;
      while (job.outstanding.length && job.outstanding[0].end <= offset) {
        const sample = job.outstanding.shift()!;
        bytes += sample.bytes;
        last = sample.sentAt;
      }
      if (!bytes) return;
      this.inflight -= bytes;
      const now = performance.now();
      const delay = Math.max(1, now - last);
      this.best = Math.min(this.best, delay);
      // Slow start up to a bounded bandwidth-delay product. Leave room for chat.
      if (delay > this.best * 1.75 + 80) {
        if (now - this.adjusted > delay) {
          this.window = Math.max(3 * chunk, Math.floor(this.window * 0.72));
          this.adjusted = now;
        }
      } else {
        this.window = Math.min(
          1024 * 1024,
          this.window + Math.min(bytes, 4 * chunk),
        );
      }
      clearTimeout(job.timer);
      job.timer = undefined;
      if (job.outstanding.length) this.watch(job);
    }
    if (offset === file.size) this.remove(id);
    else void this.pump();
  }
  private watch(job: Job) {
    if (job.timer !== undefined) return;
    job.timer = setTimeout(() => {
      if (this.jobs.get(job.id) === job) this.disconnected();
    }, 20000);
  }
  remove(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    for (const sample of job.outstanding) this.inflight -= sample.bytes;
    this.jobs.delete(id);
    void this.pump();
  }
  clear() {
    for (const job of this.jobs.values()) clearTimeout(job.timer);
    this.jobs.clear();
    this.inflight = 0;
  }
  wake = () => void this.pump();
  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.inflight < this.window) {
        const job = Array.from(this.jobs.values()).find(
          (j) =>
            j.cursor < j.file.size &&
            j.cursor - j.file.offset < 1024 * 1024 &&
            // Limit the local transport queue on long paths, independently of
            // the larger window already in flight over the network.
            j.channel.bufferedAmount < (this.best < 40 ? 64 * 1024 : chunk),
        );
        if (!job) return;
        const { id, file, channel, cursor } = job;
        this.jobs.delete(id);
        this.jobs.set(id, job);
        const live = () =>
          this.jobs.get(id) === job && file.status === "running";
        let frame: ArrayBuffer;
        const end = Math.min(cursor + chunk, file.size);
        try {
          const blob = file.blob!;
          let sum = checksums.get(blob);
          if (!sum) {
            sum = await digest(blob);
            if (!live()) continue;
            checksums.set(blob, sum);
          }
          const bytes = new Uint8Array(
            await blob.slice(cursor, end).arrayBuffer(),
          );
          if (!live()) continue;
          if (bytes.length !== end - cursor) throw Error("Incomplete file");
          let data: Uint8Array = bytes;
          if (job.zip && cursor >= job.probeAt) {
            data = await shrink(bytes);
            if (data === bytes) {
              // Sample again later rather than spending CPU on incompressible data.
              if (++job.misses >= 2) job.probeAt = cursor + 16 * chunk;
            } else job.misses = 0;
          }
          if (!live()) continue;
          frame = makePacket(
            id,
            cursor,
            data,
            data !== bytes,
            end === file.size ? sum : undefined,
          );
        } catch {
          if (live()) this.failed(id);
          continue;
        }
        try {
          if (channel.readyState !== "open") throw Error();
          channel.send(frame);
        } catch {
          this.disconnected();
          return;
        }
        job.cursor = end;
        file.sentThrough = end;
        this.inflight += frame.byteLength;
        job.outstanding.push({
          end,
          bytes: frame.byteLength,
          sentAt: performance.now(),
        });
        this.watch(job);
      }
    } finally {
      this.pumping = false;
    }
  }
}
