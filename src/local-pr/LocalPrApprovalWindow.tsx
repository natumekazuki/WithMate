import { useEffect, useState } from "react";
import type {
  LocalPrApprovalReview,
  LocalPrApprovalWindowApi,
} from "../../src-shared/local-pr/local-pr-ipc.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import "./local-pr.css";

/** Main が固定した提出版を表示し、ユーザーの選択だけを返す。 */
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
      void api.decide(false).catch((cause) => setError(String(cause)));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [api]);

  return (
    <div className="page-shell session-page local-pr-app local-pr-approval-window">
      <main
        className="panel local-pr-approval"
        aria-labelledby="approval-title"
      >
        <header>
          <h1 id="approval-title">Approve This Submission?</h1>
          {review && <p>{review.title}</p>}
        </header>
        {review ? (
          <dl>
            <dt>Submission v{review.version}</dt>
            <dd>
              <code>{review.headCommit}</code>
            </dd>
            <dt>
              Target · {review.targetBranch.replace(/^refs\/heads\//, "")}
            </dt>
            <dd>
              <code>{review.targetCommit}</code>
            </dd>
          </dl>
        ) : !error ? (
          <LoadingIndicator label="Loading Submission" />
        ) : null}
        {error && <p role="alert">{error}</p>}
        <footer className="local-pr-actions">
          <button
            type="button"
            autoFocus
            onClick={() =>
              void api.decide(false).catch((cause) => setError(String(cause)))
            }
          >
            Cancel
          </button>
          <button
            type="button"
            className="local-pr-primary"
            disabled={!review}
            onClick={(event) => {
              if (event.nativeEvent.isTrusted)
                void api.decide(true).catch((cause) => setError(String(cause)));
            }}
          >
            Approve
          </button>
        </footer>
      </main>
    </div>
  );
}
