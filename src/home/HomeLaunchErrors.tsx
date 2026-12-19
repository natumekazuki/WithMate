import { useRef, useState } from "react";

import { ButtonContent } from "../ui/button-content.js";
import { CloseButton } from "../ui/close-button.js";
import { ErrorDetailsButton, ErrorDetailsIcon } from "../ui/error-details.js";
import type { HomeLaunchIssue } from "./home-launch-actions.js";

/** 作成済みなら窓だけを開き直し、確認できていない要求は履歴へ案内する。 */
function LaunchErrorRow({
  issue,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  issue: HomeLaunchIssue;
  onDismiss: () => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  const rowRef = useRef<HTMLElement>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string>();
  const unconfirmed = issue.kind === "unconfirmed";
  const label = unconfirmed ? "Creation Unconfirmed" : "Could Not Open Session";
  const detail = openError ?? issue.detail;
  const detailsLabel = unconfirmed
    ? "Session Creation Details"
    : "Session Window Error Details";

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
    <article ref={rowRef} className="home-launch-error">
      {detail ? (
        <ErrorDetailsButton
          label={`${detailsLabel} for ${issue.title}`}
          message={detail}
          neutral={unconfirmed}
        />
      ) : (
        <ErrorDetailsIcon neutral={unconfirmed} />
      )}
      <p
        className="home-launch-error-copy"
        role={unconfirmed ? "status" : "alert"}
      >
        <strong>{issue.title}</strong>: {label}
      </p>
      <button
        className="drawer-toggle compact secondary"
        type="button"
        disabled={opening}
        aria-busy={opening || undefined}
        onClick={async () => {
          if (issue.kind !== "window-failed") {
            onShowRecentSessions();
            return;
          }
          setOpening(true);
          try {
            await onOpenSession(issue.sessionId);
            dismiss();
          } catch (error) {
            setOpenError(error instanceof Error ? error.message : undefined);
          } finally {
            setOpening(false);
          }
        }}
      >
        <ButtonContent busy={opening}>
          {unconfirmed ? "Recent Sessions" : "Open Session"}
        </ButtonContent>
      </button>
      <CloseButton
        ariaLabel={`Dismiss Launch Issue for ${issue.title}`}
        onClose={dismiss}
      />
    </article>
  );
}

/** 起動欄の外で対応が必要な結果だけを、タブに関係なく表示する。 */
export function HomeLaunchErrors({
  issues,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  issues: readonly HomeLaunchIssue[];
  onDismiss: (requestId: string) => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  if (!issues.length) return null;
  return (
    <section className="home-launch-errors" aria-label="Session Launch Issues">
      {issues.map((issue) => (
        <LaunchErrorRow
          key={issue.requestId}
          issue={issue}
          onOpenSession={onOpenSession}
          onShowRecentSessions={onShowRecentSessions}
          onDismiss={() => onDismiss(issue.requestId)}
        />
      ))}
    </section>
  );
}
