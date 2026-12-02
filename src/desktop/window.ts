import "./window.css";
import type {} from "../services/bridge";

const controls = window.comfdexDesktopWindow;
const pin = document.querySelector<HTMLButtonElement>("#window-pin");
const feedback = document.getElementById("window-feedback");

function normalizeHex(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  const match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(trimmed);
  if (!match) return fallback;
  return (
    "#" +
    match
      .slice(1, 4)
      .map((channel) =>
        Math.max(0, Math.min(255, Number(channel)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

function syncWindowTheme() {
  if (!controls?.syncTitleBar) return;
  const styles = getComputedStyle(document.documentElement);
  const color = normalizeHex(styles.getPropertyValue("--cd-nav-bg"), "#161a22");
  const symbolColor = normalizeHex(styles.getPropertyValue("--cd-text"), "#dfe7f4");
  const background = normalizeHex(styles.getPropertyValue("--cd-bg"), "#12151b");
  void controls.syncTitleBar({ color, symbolColor, background }).catch(() => {});
}

if (controls) {
  syncWindowTheme();
  const observer = new MutationObserver(() => syncWindowTheme());
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
}

if (controls && pin && feedback) {
  let pinned = false;
  const render = (value: boolean) => {
    pinned = value;
    pin.setAttribute("aria-pressed", String(value));
    pin.title = value ? "取消始终置顶" : "始终置顶";
  };
  void controls
    .alwaysOnTop()
    .then(render)
    .catch(() => {
      feedback.textContent = "无法读取置顶状态";
    })
    .finally(() => {
      pin.disabled = false;
    });
  pin.addEventListener("click", async () => {
    pin.disabled = true;
    feedback.textContent = "";
    try {
      render(await controls.alwaysOnTop(!pinned));
    } catch {
      feedback.textContent = "无法更改置顶状态";
    } finally {
      pin.disabled = false;
    }
  });
}
