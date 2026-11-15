import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import type { ApiService } from "./api-center";
import type { GrsTask } from "./grsai";
import { decodeBase64 } from "../core/base64";
import { imageServiceError } from "./image-errors";

export interface ImageGenerationRequest {
  modelId: string;
  prompt: string;
  aspectRatio: string;
  imageSize: string;
  images?: string[];
}
export const imageRatios = [
  "auto",
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
];
export const imagePixelSizes = [
  "auto",
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "1792x1024",
  "1024x1792",
];
export function imageOptions(service: ApiService, modelId: string) {
  const pixels =
    service.protocol === "openai-compatible" ||
    (service.protocol === "grsai" && modelId.startsWith("gpt-image-"));
  return {
    pixels,
    ratios: pixels
      ? service.protocol === "grsai"
        ? imagePixelSizes.slice(0, 4)
        : imagePixelSizes
      : imageRatios,
    sizes: ["auto", "1K", "2K", "4K"],
    gifOnly:
      service.protocol === "grsai" &&
      /^gpt-image-2\.6-(sunburst|flare)$/.test(modelId),
  };
}
export function validateImageRequest(
  service: ApiService,
  request: ImageGenerationRequest,
) {
  if (
    !service.models.some(
      (model) =>
        model.id === request.modelId &&
        (model.capabilities.includes("image-generate") ||
          model.capabilities.includes("image-edit")),
    )
  )
    throw new AppError(
      "API_MODEL",
      "请在设置中为当前服务选择并保存一个生图模型。",
    );
  if (
    typeof request.prompt !== "string" ||
    !request.prompt.trim() ||
    request.prompt.length > 20000
  )
    throw new AppError("API_PROMPT", "请输入 1–20,000 字提示词。");
  const options = imageOptions(service, request.modelId);
  if (
    request.images !== undefined &&
    (!Array.isArray(request.images) ||
      request.images.length > 6 ||
      request.images.some(
        (image) =>
          typeof image !== "string" ||
          image.length > 28 * 1024 * 1024 ||
          !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(
            image,
          ),
      ))
  )
    throw new AppError(
      "API_IMAGE_INPUT",
      "请提供最多 6 张有效的 PNG、JPEG 或 WebP 参考图。",
    );
  if (
    !options.ratios.includes(request.aspectRatio) ||
    !options.sizes.includes(request.imageSize)
  )
    throw new AppError(
      "API_IMAGE_SIZE",
      "请选择当前图像接口支持的尺寸与比例。",
    );
}

type ImageRequester = (
  path: string,
  body: unknown,
  multipart?: { contentType: string; bytes: Uint8Array },
) => Promise<any>;
export function imageEditMultipart(request: ImageGenerationRequest) {
  const boundary = `comfdex-${createUuid().replace(/-/g, "")}`;
  const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
  const utf8 = (text: string) => {
    const bytes: number[] = [];
    for (const character of text) {
      const point = character.codePointAt(0)!;
      if (point < 128) bytes.push(point);
      else if (point < 2048) bytes.push(192 | (point >> 6), 128 | (point & 63));
      else if (point < 65536)
        bytes.push(
          224 | (point >> 12),
          128 | ((point >> 6) & 63),
          128 | (point & 63),
        );
      else
        bytes.push(
          240 | (point >> 18),
          128 | ((point >> 12) & 63),
          128 | ((point >> 6) & 63),
          128 | (point & 63),
        );
    }
    return new Uint8Array(bytes);
  };
  const chunks: Uint8Array[] = [];
  for (const [name, value] of Object.entries({
    model: request.modelId,
    prompt: request.prompt,
    n: "1",
    ...(request.aspectRatio !== "auto" ? { size: request.aspectRatio } : {}),
  })) {
    chunks.push(
      ascii(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`,
      ),
      utf8(value),
      ascii("\r\n"),
    );
  }
  request.images!.forEach((image, i) => {
    const match = image.match(/^data:(image\/(png|jpeg|webp));base64,(.+)$/)!;
    chunks.push(
      ascii(
        `--${boundary}\r\nContent-Disposition: form-data; name="${request.images!.length === 1 ? "image" : "image[]"}"; filename="reference-${i}.${match[2] === "jpeg" ? "jpg" : match[2]}"\r\nContent-Type: ${match[1]}\r\n\r\n`,
      ),
      decodeBase64(match[3], 20 * 1024 * 1024),
      ascii("\r\n"),
    );
  });
  chunks.push(ascii(`--${boundary}--\r\n`));
  const bytes = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { contentType: `multipart/form-data; boundary=${boundary}`, bytes };
}
export async function generateCompatibleImage(
  service: ApiService,
  request: ImageGenerationRequest,
  post: ImageRequester,
): Promise<GrsTask> {
  validateImageRequest(service, request);
  const id = `image-${createUuid()}`;
  if (service.protocol === "openai-compatible") {
    const data = request.images?.length
      ? await post("/images/edits", undefined, imageEditMultipart(request))
      : await post("/images/generations", {
          model: request.modelId,
          prompt: request.prompt,
          n: 1,
          ...(request.aspectRatio !== "auto"
            ? { size: request.aspectRatio }
            : {}),
        });
    const item = data?.data?.[0];
    if (typeof item?.b64_json === "string" && item.b64_json)
      return {
        id,
        status: "succeeded",
        results: [{ dataUrl: `data:image/png;base64,${item.b64_json}` }],
      };
    if (typeof item?.url === "string" && item.url)
      return { id, status: "succeeded", results: [{ url: item.url }] };
    throw new AppError(
      "API_IMAGE_RESPONSE",
      "图像接口没有返回图片。请确认该服务支持 OpenAI Images 的 /images/generations 接口。",
    );
  }
  if (service.protocol === "google-genai") {
    const imageConfig = {
      ...(request.aspectRatio !== "auto"
        ? { aspectRatio: request.aspectRatio }
        : {}),
      ...(request.imageSize !== "auto" ? { imageSize: request.imageSize } : {}),
    };
    const data = await post(
      `/models/${encodeURIComponent(request.modelId.replace(/^models\//, ""))}:generateContent`,
      {
        contents: [
          {
            role: "user",
            parts: [
              { text: request.prompt },
              ...(request.images ?? []).map((image) => {
                const match = image.match(/^data:([^;]+);base64,(.+)$/)!;
                return { inlineData: { mimeType: match[1], data: match[2] } };
              }),
            ],
          },
        ],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          ...(Object.keys(imageConfig).length ? { imageConfig } : {}),
        },
      },
    );
    const part = data?.candidates?.[0]?.content?.parts?.find(
      (part: any) =>
        !part.thought && (part.inlineData?.data || part.inline_data?.data),
    );
    const inline = part?.inlineData ?? part?.inline_data;
    const blocked = imageServiceError({
      blockReason: data?.promptFeedback?.blockReason,
      finishReason: data?.candidates?.[0]?.finishReason,
    });
    if (!inline && blocked) throw blocked;
    if (
      !inline ||
      typeof inline.data !== "string" ||
      !/^image\/(png|jpeg|webp)$/.test(
        inline.mimeType ?? inline.mime_type ?? "",
      )
    )
      throw new AppError(
        "API_IMAGE_RESPONSE",
        "Google 接口未返回图片，请确认所选模型支持图像生成，并检查提示词或服务限制。",
      );
    return {
      id,
      status: "succeeded",
      results: [
        {
          dataUrl: `data:${inline.mimeType ?? inline.mime_type};base64,${inline.data}`,
        },
      ],
    };
  }
  throw new AppError("API_IMAGE_PROTOCOL", "当前服务的图像协议尚未接入。");
}
