import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Icon } from "./icons";

export function PanelDialog({
  className,
  title,
  titleId,
  closeLabel,
  closeDisabled = false,
  headerActions,
  onDismiss,
  children,
}: {
  className: string;
  title: string;
  titleId: string;
  closeLabel: string;
  closeDisabled?: boolean;
  headerActions?: ReactNode;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  function dismiss() {
    if (!closeDisabled) onDismiss();
  }

  return (
    <dialog
      ref={dialog}
      className={`panel-dialog ${className}`}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <header className="panel-dialog-header">
        <h2 id={titleId}>{title}</h2>
        <div className="panel-dialog-header-actions">
          {headerActions}
          <button
            className="icon-button"
            aria-label={closeLabel}
            disabled={closeDisabled}
            onClick={dismiss}
          >
            <Icon name="close" size={19} />
          </button>
        </div>
      </header>
      {children}
    </dialog>
  );
}
