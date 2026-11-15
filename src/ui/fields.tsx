import type { ReactNode } from "react";
export function Field({
  label,
  children,
  note,
}: {
  label: string;
  children: ReactNode;
  note?: string;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {note && <span className="field-note">{note}</span>}
    </label>
  );
}
