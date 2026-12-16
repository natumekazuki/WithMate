import { useId, useRef, useState } from "react";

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
  onDismiss: () => void;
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
          onClick={onDismiss}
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
  results,
  onDismiss,
  onOpenSession,
  onShowRecentSessions,
}: {
  results: readonly HomeLaunchResult[];
  onDismiss: (result: HomeLaunchResult) => void;
  onOpenSession: (sessionId: string) => Promise<void>;
  onShowRecentSessions: () => void;
}) {
  const panelId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const count = results.length;
  /** 復旧先へ移るときは、開いた結果欄を閉じて移動先を覆わない。 */
  const closePanel = () => panelRef.current?.hidePopover?.();
  return (
    <>
      <button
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
              onDismiss={() => onDismiss(result)}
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
