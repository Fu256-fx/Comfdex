import type { CSSProperties } from "react";
const paths: Record<string, React.ReactNode> = {
  chat: (
    <>
      <path d="M21 11a9 9 0 0 1-9 9H4l-2 2V11a9 9 0 1 1 19 0Z" />
      <path d="M7 10h10M7 14h6" />
    </>
  ),
  history: (
    <>
      <path d="M3 11a9 9 0 1 1 2 7M3 4v7h7" />
      <path d="M12 6v6l4 2" />
    </>
  ),
  download: <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />,
  send: <path d="M12 19V5m-6 6 6-6 6 6" />,
  chevron: <path d="m6 9 6 6 6-6" />,
  next: <path d="m9 6 6 6-6 6" />,
  more: <path d="M4 12h.01M12 12h.01M20 12h.01" strokeWidth={3} />,
  palette: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" />
    </>
  ),
  workflow: (
    <>
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="15" y="15" width="6" height="6" rx="1" />
      <path d="M9 6h6a3 3 0 0 1 3 3v6M6 9v6a3 3 0 0 0 3 3h6" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </>
  ),
  arrow: (
    <>
      <path d="M6 18 18 6M7 6h11v11" />
    </>
  ),
  back: <path d="m14 6-6 6 6 6M8 12h12" />,
  cutout: (
    <>
      <path d="M5 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5" />
      <path d="M9 16c0-4 6-4 6 0M9 9a3 3 0 1 0 6 0 3 3 0 0 0-6 0Z" />
    </>
  ),
  expand: (
    <>
      <path d="M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5" />
      <rect x="8" y="8" width="8" height="8" rx="1" />
      <path d="m3 3 4 4m14-4-4 4M3 21l4-4m14 4-4-4" />
    </>
  ),
  erase: (
    <>
      <path d="m4 13 9-9a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-9 9H8l-4-4a2 2 0 0 1 0-3Z" />
      <path d="m9 8 8 8M11 20h10" />
    </>
  ),
  upscale: (
    <>
      <rect x="3" y="9" width="12" height="12" rx="2" />
      <path d="M9 3h12v12M21 3l-9 9M7 17l4-4" />
    </>
  ),
  edit: (
    <>
      <path d="m5 15 10-10 4 4L9 19l-5 1Z" />
      <path d="m13 7 4 4M4 4h5M4 4v5M20 15v5h-5" />
    </>
  ),
  relight: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2" />
    </>
  ),
  outfit: <path d="m8 4-5 3-1 5 4 2 1-2v8h10v-8l1 2 4-2-1-5-5-3a4 4 0 0 1-8 0Z" />,
  layers: (
    <>
      <path d="m12 3 10 6-10 6L2 9Z" />
      <path d="m3 13 9 5 9-5M3 17l9 5 9-5" />
    </>
  ),
  focus: (
    <>
      <path d="M3 8V3h5m8 0h5v5M3 16v5h5m8 0h5v-5" />
      <circle cx="12" cy="12" r="4" />
    </>
  ),
  style: (
    <>
      <path d="M12 3 3 12l9 9 9-9Z" />
      <path d="M12 3v18M3 12h18" />
    </>
  ),
  spark: (
    <>
      <path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z" />
    </>
  ),
  cloud: (
    <>
      <path d="M6 18a5 5 0 1 1 1-10 6 6 0 0 1 11 2 4 4 0 1 1 0 8" />
      <path d="M12 12v9m-3-3 3 3 3-3" />
    </>
  ),
  upload: (
    <>
      <path d="M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5" />
    </>
  ),
  check: <path d="m5 12 4 4L19 6" />,
  copy: (
    <>
      <rect x="8" y="8" width="12" height="13" rx="2" />
      <path d="M16 8V3H3v13h5" />
    </>
  ),
  close: <path d="m6 6 12 12M6 18 18 6" />,
  refresh: (
    <>
      <path d="M20 10a8 8 0 0 0-14-5L3 8m0-5v5h5M4 14a8 8 0 0 0 14 5l3-3m0 5v-5h-5" />
    </>
  ),
  folder: <path d="M3 20V5h7l2 3h9v12Z" />,
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6M12 7h.01" />
    </>
  ),
  trash: (
    <>
      <path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />
    </>
  ),
  plus: <path d="M12 4v16M4 12h16" />,
  image: <><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m3 18 5-5 3 3 4-5 6 7" /></>,
  camera: <><path d="M3 7h4l2-3h6l2 3h4v13H3Z" /><circle cx="12" cy="13" r="4" /></>,
  droplet: <path d="M12 3c3.6 4.3 6 7 6 11a6 6 0 0 1-12 0c0-4 2.4-6.7 6-11Zm-3 11a3 3 0 0 0 3 3" />,
  sliders: <path d="M4 6h5m4 0h7M4 12h10m4 0h2M4 18h3m4 0h9M9 3v6m5 0v6M7 15v6" />,
  brush: <path d="M9 16c-3-1-5 1-5 3a3 3 0 0 1-1 2c4 1 8 0 7-4m-1-1L19 4a1.5 1.5 0 0 1 2 2L11 18Z" />,
  wand: <path d="m4 20 13-13 3 3L7 23Zm9-9 3 3M6 3v6M3 6h6m10-4v4m-2-2h4m0 12v4m-2-2h4" />,
  landscape: <><path d="m2 19 7-11 4 6 3-4 6 9Z" /><circle cx="17" cy="5" r="2" /></>,
  moon: <path d="M20 15a8.5 8.5 0 0 1-11-11A8.5 8.5 0 1 0 20 15Z" />,
  film: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 4v16M17 4v16M3 9h4m-4 6h4m10-6h4m-4 6h4" /></>,
  grid: <path d="M4 4h6v6H4Zm10 0h6v6h-6ZM4 14h6v6H4Zm10 0h6v6h-6Z" />,
  crop: (
    <>
      <path d="M6 3v15h15M3 6h15v15" />
      <path d="M6 6h12v12" />
    </>
  ),
  mask: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="m8 8 13 13M8 16 21 3" />
    </>
  ),
  maximize: (
    <>
      <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
    </>
  ),
  minimize: (
    <>
      <path d="M4 14h6v6M20 10h-6V4M10 14l-7 7M14 10l7-7" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </>
  ),
  window: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
      <path d="M13 13h4v4m0-4-5 5" />
    </>
  ),
  studio: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M12 4v16" />
      <path d="M7.5 12h2m5 0h2" />
    </>
  ),
  nodes: (
    <>
      <rect x="3" y="4" width="6" height="6" rx="1.5" />
      <rect x="15" y="4" width="6" height="6" rx="1.5" />
      <rect x="9" y="14" width="6" height="6" rx="1.5" />
      <path d="M9 7h6M6 10v3a2 2 0 0 0 2 2h1m9-5v3a2 2 0 0 1-2 2h-1" />
    </>
  ),
  split: (
    <>
      <path d="M12 3v18M8 9l-3 3 3 3M16 9l3 3-3 3" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
};
export function Icon({
  name,
  size = 20,
  spin = false,
  className,
  style,
}: {
  name: string;
  size?: number;
  spin?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const classes = [spin ? "icon-spin" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={classes || undefined}
      style={style}
    >
      {paths[name] ?? paths.spark}
    </svg>
  );
}
export function BrandMark() {
  return (
    <svg
      className="brand-mark"
      width="32"
      height="32"
      viewBox="0 0 32 32"
      aria-hidden="true"
    >
      <path className="brand-primary" d="M2 2h14v28H2z" />
      <path className="brand-secondary" d="M19 2a11 11 0 0 1 11 11H19Z" />
      <circle className="brand-detail" cx="24.5" cy="24.5" r="5.5" />
    </svg>
  );
}
