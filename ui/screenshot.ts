export type Region = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

export function selection(a: Point, b: Point): Region {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

// Convert CSS coordinates into pixels in the original screenshot, including
// scaled displays. A drag may leave the image while the pointer is captured.
export function pixelPoint(
  frame: HTMLCanvasElement,
  pointer: { clientX: number; clientY: number },
) {
  const rect = frame.getBoundingClientRect();
  const pixel = (value: number, total: number) =>
    Math.max(0, Math.min(total, Math.round(value * total)));
  return {
    x: pixel((pointer.clientX - rect.left) / rect.width, frame.width),
    y: pixel((pointer.clientY - rect.top) / rect.height, frame.height),
  };
}

// Called directly from the local screenshot button. The system picker owns
// source selection. Only a still frame survives into the crop dialog.
export async function takeFrame(signal: AbortSignal) {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false,
  });
  const video = document.createElement("video");
  try {
    signal.throwIfAborted();
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState === "ended") throw Error("No video track");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error("No frame")), 10000);
      const stopped = () => finish(new DOMException("Cancelled", "AbortError"));
      function finish(error?: unknown) {
        clearTimeout(timeout);
        signal.removeEventListener("abort", stopped);
        track.removeEventListener("ended", stopped);
        if (error) reject(error);
        else resolve();
      }
      signal.addEventListener("abort", stopped);
      track.addEventListener("ended", stopped);
      video.play().then(() => finish(), finish);
    });
    signal.throwIfAborted();
    const frame = document.createElement("canvas");
    frame.width = video.videoWidth;
    frame.height = video.videoHeight;
    const ctx = frame.getContext("2d", { alpha: false });
    if (!ctx || !frame.width || !frame.height) throw Error("Empty screenshot");
    ctx.drawImage(video, 0, 0);
    return frame;
  } finally {
    stream.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
  }
}

export async function screenshotFile(
  frame: HTMLCanvasElement,
  region?: Region,
) {
  let output = frame;
  if (region) {
    const { x, y, width, height } = region;
    output = document.createElement("canvas");
    output.width = width;
    output.height = height;
    const ctx = output.getContext("2d");
    if (!ctx || !width || !height) throw Error("Empty selection");
    ctx.drawImage(frame, x, y, width, height, 0, 0, width, height);
  }
  const png = await new Promise<Blob | null>((resolve) =>
    output.toBlob(resolve, "image/png"),
  );
  if (!png?.size) throw Error("Image encoding failed");
  const time = new Date()
    .toLocaleTimeString("zh-CN", { hour12: false })
    .replace(/:/g, "-");
  return new File([png], "截图 " + time + ".png", { type: "image/png" });
}
