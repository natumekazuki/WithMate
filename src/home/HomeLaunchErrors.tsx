import { useRef, useState } from "react";

import { ButtonContent } from "../ui/button-content.js";
import { CloseButton } from "../ui/close-button.js";
import type { HomeLaunchFailure } from "./home-launch-actions.js";

/** 作成済みなら窓だけを開き直し、確認できていない要求は履歴へ案内する。 */
function LaunchErrorRow({
  failure,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  failure: HomeLaunchFailure;
  onDismiss: () => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  const rowRef = useRef<HTMLElement>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string>();
  const label =
    failure.kind === "window-failed"
      ? "Could Not Open Session"
      : failure.kind === "creation-error"
        ? "Could Not Start Session"
        : "Could Not Confirm Session Creation";
  const detail = openError ?? failure.detail;

  /** 操作中の行だけを除いたときに操作を続けられるようにし、別の操作に移ったフォーカスは奪わない。 */
  const dismiss = () => {
    const row = rowRef.current;
    if (row?.contains(row.ownerDocument.activeElement)) {
      row
        .closest(".home-page-dashboard")
        ?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true });
    }
    onDismiss();
  };

  return (
    <article ref={rowRef} className="load-error home-launch-error">
      <div className="home-launch-error-copy" role="alert">
        <p>
          <strong>{failure.title}</strong>: {label}
        </p>
        {detail ? <p>{detail}</p> : null}
      </div>
      <button
        className="drawer-toggle compact secondary"
        type="button"
        disabled={opening}
        aria-busy={opening || undefined}
        onClick={async () => {
          if (failure.kind !== "window-failed") {
            onShowRecentSessions();
            return;
          }
          setOpening(true);
          try {
            await onOpenSession(failure.sessionId);
            dismiss();
          } catch (error) {
            setOpenError(error instanceof Error ? error.message : undefined);
          } finally {
            setOpening(false);
          }
        }}
      >
        <ButtonContent busy={opening}>
          {failure.kind === "window-failed"
            ? "Open Session"
            : "Recent Sessions"}
        </ButtonContent>
      </button>
      <CloseButton
        ariaLabel={`Dismiss error for ${failure.title}`}
        onClose={dismiss}
      />
    </article>
  );
}

/** 通常の Home では、起動欄の外で起きた失敗だけをタブに関係なく表示する。 */
export function HomeLaunchErrors({
  failures,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  failures: readonly HomeLaunchFailure[];
  onDismiss: (requestId: string) => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  if (!failures.length) return null;
  return (
    <section className="home-launch-errors" aria-label="Session Launch Errors">
      {failures.map((failure) => (
        <LaunchErrorRow
          key={failure.requestId}
          failure={failure}
          onOpenSession={onOpenSession}
          onShowRecentSessions={onShowRecentSessions}
          onDismiss={() => onDismiss(failure.requestId)}
        />
      ))}
    </section>
  );
}
