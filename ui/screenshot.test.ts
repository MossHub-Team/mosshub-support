import { afterEach, expect, it, vi } from "vitest";
import { pixelPoint, screenshotFile, selection, takeFrame } from "./screenshot";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function display() {
  const track = Object.assign(new EventTarget(), {
    readyState: "live",
    stop: vi.fn(),
  });
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  const getDisplayMedia = vi.fn(async () => stream);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(
    2400,
  );
  vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(
    1350,
  );
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  return { play, track, drawImage, getDisplayMedia };
}

it("选择窗口后只读取一帧，生成静态图时已经停止采集", async () => {
  const { getDisplayMedia, track, drawImage } = display();
  const frame = await takeFrame(new AbortController().signal);
  expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
  expect(frame).toMatchObject({ width: 2400, height: 1350 });
  expect(drawImage).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});

it("系统选择器返回前会话结束，丢弃迟到的选择结果", async () => {
  const { play, track, drawImage } = display();
  const controller = new AbortController();
  const capture = takeFrame(controller.signal);
  controller.abort();
  await expect(capture).rejects.toMatchObject({ name: "AbortError" });
  expect(play).not.toHaveBeenCalled();
  expect(drawImage).not.toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalledOnce();
});

it.each(["abort", "ended", "timeout", "play"])(
  "首帧等待中断也会释放画面 %s",
  async (reason) => {
    vi.useFakeTimers();
    const { play, track, drawImage } = display();
    if (reason === "play") play.mockRejectedValueOnce(new Error("No frame"));
    else play.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const capture = takeFrame(controller.signal);
    await Promise.resolve();
    expect(play).toHaveBeenCalledOnce();
    if (reason === "abort") controller.abort();
    if (reason === "ended") track.dispatchEvent(new Event("ended"));
    if (reason === "timeout") vi.advanceTimersByTime(10001);
    await expect(capture).rejects.toBeDefined();
    expect(drawImage).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("高分屏逆向框选和越界拖动按原图像素裁剪，仅导出选区", async () => {
  const { drawImage } = display();
  const frame = document.createElement("canvas");
  frame.width = 2400;
  frame.height = 1350;
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(
    new DOMRect(50, 85, 800, 450),
  );
  const a = pixelPoint(frame, { clientX: 750, clientY: 600 });
  const b = pixelPoint(frame, { clientX: 10, clientY: 115 });
  const region = selection(a, b);
  expect(region).toEqual({ x: 0, y: 90, width: 2100, height: 1260 });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    (cb, mime) => {
      expect(mime).toBe("image/png");
      cb(new Blob(["png"]));
    },
  );
  const file = await screenshotFile(frame, region);
  expect(drawImage).toHaveBeenCalledWith(
    frame,
    0,
    90,
    2100,
    1260,
    0,
    0,
    2100,
    1260,
  );
  expect(file.type).toBe("image/png");
  expect(file.name).toMatch(/^截图 [^:]+\.png$/);
});

it("裁剪编码失败时不把完整画面作为备用附件", async () => {
  display();
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
    cb(null),
  );
  await expect(
    screenshotFile(document.createElement("canvas"), {
      x: 0,
      y: 0,
      width: 2,
      height: 2,
    }),
  ).rejects.toThrow();
});
