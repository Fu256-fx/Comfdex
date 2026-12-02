import { AppError } from "./errors";
import releaseConfig from "../release.json";

export const PLUGIN_VERSION = releaseConfig.version;
export const UPDATE_REPOSITORY = releaseConfig.repository;

export interface UpdateRelease {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  name: string;
  notes: string;
  publishedAt: string | null;
  releaseUrl: string;
  downloadUrl: string | null;
  assetName: string | null;
  bundleDownloadUrl: string | null;
  bundleAssetName: string | null;
  desktopInstallerUrl: string | null;
  desktopInstallerName: string | null;
  checkedAt: string;
}

export function stableVersion(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
  )
    throw new AppError(
      "UPDATE_VERSION",
      "发布版本号无效，请使用 v0.0.27 这样的正式版本标签。",
    );
  const version = value.replace(/^v/, "");
  if (version.split(".").some((part) => !Number.isSafeInteger(Number(part))))
    throw new AppError("UPDATE_VERSION", "发布版本号超出支持范围。");
  return version;
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = stableVersion(latest).split(".").map(Number);
  const b = stableVersion(current).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function repositoryUrl(repository = UPDATE_REPOSITORY): string {
  if (
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9_.-]{1,100}$/.test(
      repository,
    ) ||
    repository.endsWith("/.") ||
    repository.endsWith("/..")
  )
    throw new AppError("UPDATE_REPOSITORY", "更新仓库配置无效。");
  return `https://github.com/${repository}`;
}

function verifiedAsset(
  assets: unknown[],
  base: string,
  tag: string,
  assetName: string,
): { name: string | null; url: string | null } {
  const expectedDownload = `${base}/releases/download/${tag}/${assetName}`;
  const downloadable = assets.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const asset = entry as Record<string, unknown>;
    return (
      asset.name === assetName &&
      asset.state === "uploaded" &&
      typeof asset.size === "number" &&
      asset.size > 0 &&
      asset.browser_download_url === expectedDownload
    );
  });
  return {
    name: downloadable ? assetName : null,
    url: downloadable ? expectedDownload : null,
  };
}

export function hasAutoUpdatePackage(
  release: UpdateRelease | undefined,
  isDesktop: boolean,
): boolean {
  if (!release?.updateAvailable) return false;
  return isDesktop
    ? Boolean(release.bundleDownloadUrl)
    : Boolean(release.bundleDownloadUrl || release.downloadUrl);
}

export function parseUpdateRelease(
  value: unknown,
  repository = UPDATE_REPOSITORY,
  currentVersion = PLUGIN_VERSION,
): UpdateRelease {
  const base = repositoryUrl(repository);
  const data = value as Record<string, unknown> | null;
  if (
    !data ||
    typeof data !== "object" ||
    data.draft !== false ||
    data.prerelease !== false
  )
    throw new AppError("UPDATE_RELEASE", "GitHub 未返回可用的正式版本。");
  const latestVersion = stableVersion(data.tag_name);
  const tag = encodeURIComponent(data.tag_name as string);
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const pluginAsset = verifiedAsset(
    assets,
    base,
    tag,
    `Comfdex-${latestVersion}-PLUGINS.zip`,
  );
  const bundleAsset = verifiedAsset(
    assets,
    base,
    tag,
    `Comfdex-${latestVersion}-Windows-Update.zip`,
  );
  const desktopAsset = verifiedAsset(
    assets,
    base,
    tag,
    `Comfdex-Desktop-${latestVersion}-Windows-x64.exe`,
  );
  const published =
    typeof data.published_at === "string" ? Date.parse(data.published_at) : NaN;
  return {
    currentVersion: stableVersion(currentVersion),
    latestVersion,
    updateAvailable: isNewerVersion(latestVersion, currentVersion),
    name:
      typeof data.name === "string"
        ? data.name.slice(0, 200)
        : `Comfdex ${latestVersion}`,
    notes:
      typeof data.body === "string" ? data.body.trim().slice(0, 16000) : "",
    publishedAt: Number.isFinite(published)
      ? new Date(published).toISOString()
      : null,
    releaseUrl: `${base}/releases/tag/${tag}`,
    downloadUrl: pluginAsset.url,
    assetName: pluginAsset.name,
    bundleDownloadUrl: bundleAsset.url,
    bundleAssetName: bundleAsset.name,
    desktopInstallerUrl: desktopAsset.url,
    desktopInstallerName: desktopAsset.name,
    checkedAt: new Date().toISOString(),
  };
}

export async function checkForUpdate(
  fetcher: typeof fetch = (url, init) => fetch(url, init),
  timeoutMs = 12000,
): Promise<UpdateRelease> {
  repositoryUrl();
  const controller =
    typeof AbortController === "undefined" ? undefined : new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = async () => {
      const response = await fetcher(
        `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          signal: controller?.signal,
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        },
      );
      if (response.status === 404)
        throw new AppError(
          "UPDATE_NOT_PUBLISHED",
          "暂未找到公开的正式版本，请确认仓库已公开并发布 Release。",
        );
      if (response.status === 403 || response.status === 429)
        throw new AppError(
          "UPDATE_RATE_LIMIT",
          "GitHub 暂时限制了查询，请稍后重试，也可打开项目主页查看版本。",
        );
      if (!response.ok)
        throw new AppError(
          "UPDATE_HTTP",
          `检查更新失败（HTTP ${response.status}），请稍后重试。`,
          true,
        );
      const text = await response.text();
      if (text.length > 1024 * 1024)
        throw new AppError(
          "UPDATE_RESPONSE",
          "更新信息过大，请打开项目主页查看。",
        );
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new AppError(
          "UPDATE_RESPONSE",
          "GitHub 未返回有效的更新信息，请稍后重试。",
        );
      }
      return parseUpdateRelease(data);
    };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new AppError(
            "UPDATE_TIMEOUT",
            "检查更新超时，请检查 GitHub 网络连接后重试。",
            true,
          ),
        );
        controller?.abort();
      }, timeoutMs);
    });
    return await Promise.race([request(), timeout]);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "UPDATE_NETWORK",
      "无法连接 GitHub，请检查网络，或打开项目主页手动查看。",
      true,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}
