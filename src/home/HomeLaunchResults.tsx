import { useEffect, useId, useRef, useState, type RefObject } from "react";

import { ButtonContent } from "../ui/button-content.js";
import { CloseButton } from "../ui/close-button.js";
import type { HomeLaunchResult } from "./home-launch-actions.js";
import { renderHomeLaunchResultsIcon } from "./home-icons.js";

/** 元の Session を開き直す操作だけを扱い、作成要求は再送しない。 */
function LaunchResultRow({
  result,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  result: HomeLaunchResult;
  onDismiss: (continueFocus?: boolean) => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(
    result.kind === "window-failed" ? result.detail : null,
  );
  const unconfirmed = result.kind === "unconfirmed";
  const detail = unconfirmed ? result.detail : openError;
  const status = unconfirmed
    ? "Could Not Confirm Session Creation"
    : openError !== null
      ? "Could Not Open Session"
      : "Session Created";

  return (
    <article className="home-launch-result">
      <div className="home-session-list-feedback">
        <p className="settings-feedback" role="status">
          <strong>{result.title}</strong>
          {": "}
          {status}
        </p>
        <button
          className="launch-toggle home-session-retry-button"
          type="button"
          aria-busy={opening}
          disabled={opening}
          onClick={async () => {
            if (result.kind === "unconfirmed") {
              onShowRecentSessions();
              return;
            }
            setOpening(true);
            try {
              await onOpenSession(result.sessionId);
              onDismiss();
            } catch (error) {
              setOpenError(error instanceof Error ? error.message : "");
            } finally {
              setOpening(false);
            }
          }}
        >
          <ButtonContent busy={opening}>
            {unconfirmed ? "Recent Sessions" : "Open Session"}
          </ButtonContent>
        </button>
        <button
          className="launch-toggle home-session-retry-button"
          type="button"
          aria-label={`Dismiss result for ${result.title}`}
          onClick={(event) =>
            onDismiss(
              event.currentTarget.ownerDocument.activeElement ===
                event.currentTarget,
            )
          }
        >
          Dismiss
        </button>
      </div>
      {detail ? (
        <details className="home-launch-result-details">
          <summary>
            {unconfirmed ? "Session Creation Details" : "Open Session Details"}
          </summary>
          <p>{detail}</p>
        </details>
      ) : null}
    </article>
  );
}

/** 結果の到着ではナビの件数だけを更新し、復旧操作は入口を開いたときに表示する。 */
export function HomeLaunchResults({
  panelRef,
  results,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  panelRef: RefObject<HTMLElement | null>;
  results: readonly HomeLaunchResult[];
  onDismiss: (result: HomeLaunchResult) => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const count = results.length;
  const hasResults = count > 0;
  useEffect(() => {
    const resultsPanel = panelRef.current;
    if (!hasResults || !resultsPanel) return;
    const owner = resultsPanel.ownerDocument;
    let triggerPress: "pressed" | "deferred-close" | null = null;
    /** 入口のクリックに伴うフォーカスでは、先に閉じずネイティブの開閉に任せる。 */
    const rememberTriggerPress = (event: MouseEvent) => {
      triggerPress =
        event.button === 0 && triggerRef.current?.contains(event.target as Node)
          ? "pressed"
          : null;
    };
    /** 欄の開閉をまたいだ押下や、ウィンドウを離れた押下を持ち越さない。 */
    const clearTriggerPress = () => {
      triggerPress = null;
    };
    /** 入口の外で解放してクリックにならなければ、見送った閉鎖を行う。 */
    const finishTriggerPress = (event: MouseEvent) => {
      const trigger = triggerRef.current;
      const shouldClose =
        triggerPress === "deferred-close" &&
        trigger?.contains(owner.activeElement) &&
        !trigger.contains(event.target as Node);
      clearTriggerPress();
      if (shouldClose) panelRef.current?.hidePopover?.();
    };
    /** focusout の途中ではなく移動後に閉じ、ブラウザーのフォーカス復帰で移動先を奪わない。 */
    const closeOnOutsideFocus = (event: FocusEvent) => {
      const target = event.target as Node;
      const panel = panelRef.current;
      if (triggerPress === "pressed" && triggerRef.current?.contains(target)) {
        triggerPress = "deferred-close";
        return;
      }
      clearTriggerPress();
      if (panel && !panel.contains(target)) panel.hidePopover?.();
    };
    owner.addEventListener("mousedown", rememberTriggerPress, true);
    owner.addEventListener("mouseup", finishTriggerPress, true);
    owner.addEventListener("focusin", closeOnOutsideFocus);
    owner.defaultView?.addEventListener("blur", clearTriggerPress);
    resultsPanel.addEventListener("beforetoggle", clearTriggerPress);
    return () => {
      owner.removeEventListener("mousedown", rememberTriggerPress, true);
      owner.removeEventListener("mouseup", finishTriggerPress, true);
      owner.removeEventListener("focusin", closeOnOutsideFocus);
      owner.defaultView?.removeEventListener("blur", clearTriggerPress);
      resultsPanel.removeEventListener("beforetoggle", clearTriggerPress);
    };
  }, [hasResults, panelRef]);
  /** 復旧先へ移るときは、開いた結果欄を閉じて移動先を覆わない。 */
  const closePanel = () => panelRef.current?.hidePopover?.();

  /** フォーカス中のDismissを削除する前に、残る操作へ移す。 */
  const dismissResult = (result: HomeLaunchResult, continueFocus?: boolean) => {
    if (continueFocus) {
      if (count > 1) {
        panelRef.current
          ?.querySelector<HTMLButtonElement>(
            ".home-launch-results-heading button",
          )
          ?.focus();
      } else {
        triggerRef.current
          ?.closest(".home-nav-rail")
          ?.querySelector<HTMLButtonElement>(
            '[role="tab"][aria-selected="true"]',
          )
          ?.focus({ preventScroll: true });
      }
    }
    onDismiss(result);
  };
  return (
    <>
      <button
        ref={triggerRef}
        className="launch-toggle home-nav-icon-button"
        type="button"
        aria-label="New Session Results"
        title="New Session Results"
        disabled={count === 0}
        popoverTarget={panelId}
      >
        <span className="home-nav-icon">
          {renderHomeLaunchResultsIcon()}
          {count > 0 ? (
            <span className="home-launch-result-count" aria-hidden="true">
              {count.toLocaleString("en-US")}
            </span>
          ) : null}
        </span>
      </button>
      <span className="sr-only" role="status">
        {count > 0
          ? `New Session Results: ${count.toLocaleString("en-US")}`
          : ""}
      </span>
      {count > 0 ? (
        <section
          id={panelId}
          ref={panelRef}
          popover="auto"
          className="home-launch-results"
          aria-label="New Session Results"
        >
          <div className="home-launch-results-heading">
            <strong>New Session Results</strong>
            <CloseButton
              ariaLabel="Close New Session Results"
              onClose={closePanel}
            />
          </div>
          {results.map((result) => (
            <LaunchResultRow
              key={result.requestId}
              result={result}
              onDismiss={(continueFocus) =>
                dismissResult(result, continueFocus)
              }
              onOpenSession={onOpenSession}
              onShowRecentSessions={() => {
                closePanel();
                onShowRecentSessions();
              }}
            />
          ))}
        </section>
      ) : null}
    </>
  );
}
