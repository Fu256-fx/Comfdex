import { AppError } from "../core/errors";

// Classify provider evidence without displaying raw responses, prompts or credentials.
export function imageServiceError(
  value: unknown,
  httpStatus?: number,
): AppError | undefined {
  let text = "";
  try {
    text = JSON.stringify(value).slice(0, 20000).toLowerCase();
  } catch {
    return undefined;
  }
  if (
    /moderation|content[_ -]?(policy|filter)|safety|prohibited|violation|审核|审查|敏感|blocked|responsible_ai/.test(
      text,
    )
  )
    return new AppError(
      "API_IMAGE_REVIEW",
      "未通过服务商内容审核，请调整提示词或参考图后再试。",
    );
  if (
    /timed?[_ -]?out|timeout|deadline|超时/.test(text) ||
    [408, 504, 524].includes(httpStatus ?? 0)
  )
    return new AppError(
      "API_TIMEOUT",
      "连接或生成响应超时，请检查服务商任务记录后再决定是否重新提交。",
      true,
    );
  if (/insufficient|quota|billing|余额|额度/.test(text))
    return new AppError(
      "API_QUOTA",
      "服务商余额或可用额度不足，请检查账户额度。",
    );
  if (httpStatus === 429 || /rate[_ -]?limit|too many requests/.test(text))
    return new AppError(
      "API_RATE_LIMIT",
      "服务商请求过于频繁，请稍后重试。",
      true,
    );
  if (
    /unsupported.*(image|format)|invalid.*image|image.*(too large|invalid)|图片.*(格式|过大)/.test(
      text,
    )
  )
    return new AppError(
      "API_IMAGE_INPUT",
      "服务商不接受当前参考图格式或大小，请检查图像接口要求。",
    );
  return undefined;
}
