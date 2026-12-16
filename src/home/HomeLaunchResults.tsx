import { useState } from "react";

import { ButtonContent } from "../ui/button-content.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import type { HomeLaunchResult } from "./home-launch-actions.js";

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
    <div className="home-session-list-feedback">
      <p className="settings-feedback" role="status">
        <strong>{result.title}</strong>
        {": "}
        {status}
      </p>
      {detail ? (
        <ErrorDetailsButton
          label={
            unconfirmed ? "Session Creation Details" : "Open Session Details"
          }
          message={detail}
          neutral={unconfirmed}
        />
      ) : null}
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
  );
}

/** 一覧の選択に関係なく、元のタイトル付きで確定・未確定の起動結果を表示する。 */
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
  if (results.length === 0) return null;
  return (
    <section
      className="home-header-feedback home-launch-results"
      aria-label="New Session Results"
    >
      {results.map((result) => (
        <LaunchResultRow
          key={result.requestId}
          result={result}
          onDismiss={() => onDismiss(result)}
          onOpenSession={onOpenSession}
          onShowRecentSessions={onShowRecentSessions}
        />
      ))}
    </section>
  );
}
