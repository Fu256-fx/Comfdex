import { CHAT_IMAGE_SIDE } from "../core/prompt-chat";

export function isChatImageFile(file: Pick<File, "name" | "type">): boolean {
  return (
    /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(file.name) ||
    /^image\/(png|jpeg|webp|bmp|gif|avif)$/i.test(file.type)
  );
}

export async function chatImagePng(file: File): Promise<string> {
  if (!file.size || file.size > 20 * 1024 * 1024)
    throw new Error(`${file.name} 为空或超过 20 MB。`);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`无法读取图片 ${file.name}。`);
  }
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(
      1,
      CHAT_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height),
    );
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前面板无法处理拖入的图片。");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}
