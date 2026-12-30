const formats = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
};
const types = new Set(Object.values(formats));
// Shared by the attachment picker, screenshot encoder and the optional transport.
export const maxFile = 32 * 1024 * 1024;
export const imageAccept = [...types].join(",");

// File pickers and the clipboard don't always provide a MIME type. Never
// promote an unrelated extension or active content (e.g. SVG) to an image.
export function chatImageType({ name, type }: { name: string; type: string }) {
  const mime = type
    .trim()
    .toLowerCase()
    .replace(/^image\/jpg$/, "image/jpeg");
  const suffix = name.trim().toLowerCase().split(".");
  if (suffix.length === 1) return types.has(mime) ? mime : undefined;
  const ext = suffix.at(-1)!;
  if (!Object.prototype.hasOwnProperty.call(formats, ext)) return undefined;
  const expected = formats[ext as keyof typeof formats];
  if (!mime || mime === "application/octet-stream" || mime === expected)
    return expected;
}

// Check the first decompressed block before retaining an auto-received file.
export function matchesImageHeader(type: string, block: ArrayBuffer) {
  const bytes = new Uint8Array(block, 0, Math.min(64, block.byteLength));
  const header = String.fromCharCode(...bytes);
  switch (type) {
    case "image/png":
      return header.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg":
      return header.startsWith("\xff\xd8\xff");
    case "image/gif":
      return header.startsWith("GIF87a") || header.startsWith("GIF89a");
    case "image/webp":
      return header.startsWith("RIFF") && header.startsWith("WEBP", 8);
    case "image/bmp":
      return header.startsWith("BM");
    case "image/avif":
      return header.startsWith("ftyp", 4) && /avi[fs]/.test(header.slice(8));
    default:
      return false;
  }
}
