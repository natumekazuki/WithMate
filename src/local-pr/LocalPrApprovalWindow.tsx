import { useEffect, useState } from "react";
import {
  LOCAL_PR_APPROVAL_BUTTON_ID,
  type LocalPrApprovalReview,
  type LocalPrApprovalWindowApi,
} from "../../src-shared/local-pr/local-pr-ipc.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { branchName, repositoryParts } from "./local-pr-review.js";
import "./local-pr.css";

/** Main が固定した提出版を表示する。 */
export function LocalPrApprovalWindow({
  api,
}: {
  api: LocalPrApprovalWindowApi;
}) {
  const [review, setReview] = useState<LocalPrApprovalReview>();
  const [error, setError] = useState("");

  useEffect(() => {
    void api.read().then(setReview, (cause) => setError(String(cause)));
    /** Escape はフォーカス中の項目によらずキャンセルとして扱う。 */
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      void api.cancel().catch((cause) => setError(String(cause)));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [api]);

  return (
    <div className="page-shell session-page local-pr-app local-pr-approval-window">
      <main className="local-pr-approval" aria-labelledby="approval-title">
        <div className="local-pr-approval-content" tabIndex={0}>
          <h1 id="approval-title">{review?.title}</h1>
          {review ? (
            <>
              <p className="local-pr-approval-repository">
                {repositoryParts(review.repositoryId).name}
              </p>
              <dl className="local-pr-approval-details">
                <dt>Version</dt>
                <dd>v{review.version}</dd>
                <dt>From</dt>
                <dd>{branchName(review.sourceBranch)}</dd>
                <dt>To</dt>
                <dd>{branchName(review.targetBranch)}</dd>
              </dl>
            </>
          ) : !error ? (
            <LoadingIndicator label="Loading Submission" />
          ) : null}
          {error && <p role="alert">{error}</p>}
        </div>
        <footer className="local-pr-actions">
          <button
            type="button"
            autoFocus
            onClick={() =>
              void api.cancel().catch((cause) => setError(String(cause)))
            }
          >
            Cancel
          </button>
          <button
            id={LOCAL_PR_APPROVAL_BUTTON_ID}
            type="button"
            className="local-pr-primary"
            disabled={!review}
          >
            Approve
          </button>
        </footer>
      </main>
    </div>
  );
}
