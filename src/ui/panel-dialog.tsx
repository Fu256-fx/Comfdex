import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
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
  function dismiss() {
    if (!closeDisabled) onDismiss();
  }
  return (
    <PanelPage className={"panel-dialog " + className} titleId={titleId} onBack={dismiss}>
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
    </PanelPage>
  );
}

// Keep editors inside the webview. An open non-modal dialog supplies the
// accessible name, while the previous page stays mounted with its scroll state.
export function PanelPage({className,titleId,onBack,children}:{
  className:string; titleId:string; onBack:()=>void; children:ReactNode;
}) {
  const page = useRef<HTMLDialogElement>(null);
  const back = useRef(onBack);
  back.current = onBack;
  useLayoutEffect(() => {
    const element = page.current!;
    const opener = document.activeElement;
    const previous = Array.from(document.querySelectorAll<HTMLElement>("body > #root, body > .panel-page"))
      .filter(item => item !== element && !item.hasAttribute("inert"));
    previous.forEach(item => item.setAttribute("inert",""));
    (element.querySelector<HTMLElement>(".chat-editor-fields input, button:not(:disabled)") ?? element).focus({preventScroll:true});
    const key = (event:KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !element.hasAttribute("inert")) {
        event.preventDefault();
        back.current();
      }
    };
    window.addEventListener("keydown",key);
    return () => {
      window.removeEventListener("keydown",key);
      previous.forEach(item => item.removeAttribute("inert"));
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll:true});
    };
  },[]);
  return createPortal(<dialog ref={page} open className={"panel-page " + className}
    aria-labelledby={titleId}>{children}</dialog>,document.body);
}
