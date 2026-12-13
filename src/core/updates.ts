import { AppError } from "./errors";
import releaseConfig from "../release.json";
import type { AppConfig } from "../types";

export const PLUGIN_VERSION = releaseConfig.version;
export const UPDATE_REPOSITORY = releaseConfig.repository;
type UpdateOptions = Pick<AppConfig, "updateSource" | "updateMirrorUrl"> & {
  cnbRepository?: string;
  githubProxies?: string[];
  desktop?: boolean;
};
type MirrorDefaults = {
  cnbRepository?: string;
  mirrorBaseUrl?: string;
  githubProxies?: string[];
};
const defaults =
  (releaseConfig as { updateMirror?: MirrorDefaults }).updateMirror ?? {};
export const defaultGithubProxies: readonly string[] = (
  Array.isArray(defaults.githubProxies) ? defaults.githubProxies : []
).flatMap((entry) => {
  try {
    const normalized = normalizeMirrorUrl(entry);
    return normalized ? [normalized] : [];
  } catch {
    return [];
  }
});
export const hasDefaultMirror = Boolean(
  defaults.mirrorBaseUrl ||
    defaults.cnbRepository ||
    defaultGithubProxies.length,
);

export function normalizeMirrorUrl(raw: unknown): string {
  if (raw == null || raw === "") return "";
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return "";
    if (/^https:\/\/[^/?#]+/i.test(text) && !/[\s\\?#@]/.test(text)) {
      try {
        const url = new URL(text);
        if (
          url.protocol === "https:" &&
          url.hostname &&
          !url.username &&
          !url.password
        )
          return url.href.replace(/\/+$/, "");
      } catch {
        /* Report a single validation error below. */
      }
    }
  }
  throw new AppError(
    "UPDATE_MIRROR",
    "镜像地址需为 HTTPS 网址，不能包含账号、密码、查询参数或片段。",
  );
}

export function mirrorBase(options: UpdateOptions = {}) {
  const custom = normalizeMirrorUrl(
    options.updateMirrorUrl || defaults.mirrorBaseUrl,
  );
  if (custom) return custom;
  const repo = options.cnbRepository ?? defaults.cnbRepository;
  if (!repo) return "";
  if (!/^[\w-][\w.-]*(\/[\w-][\w.-]*)+$/.test(repo))
    throw new AppError("UPDATE_MIRROR", "CNB 仓库路径无效。");
  return `https://cnb.cool/${repo}/-/releases/download`;
}

export interface UpdateRelease {
  source?: "github" | "mirror";
  updateSource?: AppConfig["updateSource"];
  cnbRepository?: string;
  mirrorBaseUrl?: string;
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
    source: "github",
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

// Mirrors expose latest.json and v<version>/<filename> under the same base.
// Only names are read from the manifest. Never follow an asset URL from JSON.
function parseMirrorRelease(
  value: unknown,
  base: string,
  desktop = false,
): UpdateRelease {
  const data = value as Record<string, unknown> | null;
  if (
    !data ||
    (data.draft !== undefined && data.draft !== false) ||
    (data.prerelease !== undefined && data.prerelease !== false)
  )
    throw new AppError("UPDATE_RELEASE", "镜像未返回正式版本。");
  const version = stableVersion(data.tag_name ?? data.version);
  const tag = "v" + version;
  const result = parseUpdateRelease({
    ...data,
    draft: false,
    prerelease: false,
    tag_name: tag,
    assets: [],
  });
  const assets = data.assets;
  function asset(name: string) {
    // A compact version-only manifest advertises the standard joint package.
    if (assets === undefined)
      return name.endsWith("-Windows-Update.zip") ? name : null;
    if (!Array.isArray(assets)) return null;
    return assets.some(
      (a) =>
        a === name ||
        (a?.name === name &&
          (a.state === undefined || a.state === "uploaded") &&
          (a.size === undefined ||
            (Number.isSafeInteger(a.size) && a.size > 0))),
    )
      ? name
      : null;
  }
  const assetName = asset(`Comfdex-${version}-PLUGINS.zip`);
  const bundleAssetName = asset(`Comfdex-${version}-Windows-Update.zip`);
  const desktopInstallerName = asset(
    `Comfdex-Desktop-${version}-Windows-x64.exe`,
  );
  if (!bundleAssetName && (desktop || !assetName))
    throw new AppError("UPDATE_RELEASE", "镜像缺少更新包。");
  const url = (name: string | null) => name && `${base}/${tag}/${name}`;
  return {
    ...result,
    source: "mirror",
    assetName,
    bundleAssetName,
    desktopInstallerName,
    downloadUrl: url(assetName),
    bundleDownloadUrl: url(bundleAssetName),
    desktopInstallerUrl: url(desktopInstallerName),
  };
}

async function fetchRelease(
  fetcher: typeof fetch,
  timeoutMs: number,
  mirror = "",
  desktop = false,
  githubProxy = "",
): Promise<UpdateRelease> {
  const controller =
    typeof AbortController === "undefined" ? undefined : new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const officialApiUrl = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`;
  const requestUrl = mirror
    ? `${mirror}/latest.json`
    : githubProxy
      ? `${githubProxy}/${officialApiUrl}`
      : officialApiUrl;
  try {
    const request = async () => {
      const response = await fetcher(requestUrl, {
        headers: mirror
          ? { Accept: "application/json" }
          : {
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
            },
        signal: controller?.signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
      });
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
      if (mirror) return parseMirrorRelease(data, mirror, desktop);
      const parsed = parseUpdateRelease(data);
      return githubProxy ? { ...parsed, source: "mirror" as const } : parsed;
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

export async function checkForUpdate(
  fetcher: typeof fetch = (url, init) => fetch(url, init),
  timeoutMs = 12000,
  options: UpdateOptions = {},
): Promise<UpdateRelease> {
  repositoryUrl();
  const updateSource = options.updateSource ?? "auto";
  const cnbRepository = options.cnbRepository ?? defaults.cnbRepository ?? "";
  let fallback = false;
  if (updateSource !== "github") {
    const base = mirrorBase(options);
    if (base) {
      try {
        const release = await fetchRelease(
          fetcher,
          Math.min(5000, timeoutMs),
          base,
          options.desktop,
        );
        return {
          ...release,
          updateSource,
          cnbRepository,
          mirrorBaseUrl: normalizeMirrorUrl(
            options.updateMirrorUrl || defaults.mirrorBaseUrl,
          ),
        };
      } catch {
        // Use a fresh timeout and abort controller for the official fallback.
        fallback = true;
      }
    } else {
      const proxies = (
        options.githubProxies ?? [...defaultGithubProxies]
      ).flatMap((entry) => {
        try {
          const normalized = normalizeMirrorUrl(entry);
          return normalized ? [normalized] : [];
        } catch {
          return [];
        }
      });
      if (proxies.length) {
        for (const proxy of proxies) {
          try {
            const release = await fetchRelease(
              fetcher,
              Math.min(4500, timeoutMs),
              "",
              options.desktop,
              proxy,
            );
            return {
              ...release,
              updateSource,
              cnbRepository,
              mirrorBaseUrl: "",
            };
          } catch {
            // Try the next acceleration node before falling back to GitHub official.
          }
        }
        fallback = true;
      }
    }
  }
  return {
    ...(await fetchRelease(fetcher, timeoutMs)),
    updateSource: fallback ? "github" : updateSource,
    cnbRepository,
    mirrorBaseUrl: "",
  };
}
