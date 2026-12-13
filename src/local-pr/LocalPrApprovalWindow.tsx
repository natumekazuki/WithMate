import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  LOCAL_PR_APPROVAL_BUTTON_ID,
  type LocalPrApprovalReview,
  type LocalPrApprovalWindowApi,
} from "../../src-shared/local-pr/local-pr-ipc.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { repositoryName } from "../../src-shared/local-pr/repository-labels.js";
import { branchName } from "./local-pr-review.js";
import "./local-pr.css";

/** Main が固定した提出版を表示する。 */
export function LocalPrApprovalWindow({
  api,
}: {
  api: LocalPrApprovalWindowApi;
}) {
  const [review, setReview] = useState<LocalPrApprovalReview>();
  const [error, setError] = useState("");
  const main = useRef<HTMLElement>(null);
  const sized = useRef(false);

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

  useLayoutEffect(() => {
    if ((!review && !error) || sized.current || !main.current) return;
    sized.current = true;
    const element = main.current;
    void (async () => {
      await document.fonts.ready;
      const limits = await api.limits();
      const shell = element.parentElement!;
      const content = element.querySelector<HTMLElement>(
        ".local-pr-approval-content",
      )!;
      const footer = element.querySelector<HTMLElement>("footer")!;
      const shellStyle = getComputedStyle(shell);
      const horizontalPadding =
        parseFloat(shellStyle.paddingLeft) +
        parseFloat(shellStyle.paddingRight);
      const verticalPadding =
        parseFloat(shellStyle.paddingTop) +
        parseFloat(shellStyle.paddingBottom);
      element.classList.add("is-measuring");
      const width = Math.min(
        limits.maxWidth,
        Math.max(
          limits.minWidth,
          element.getBoundingClientRect().width + horizontalPadding,
        ),
      );
      element.classList.remove("is-measuring");
      element.style.flex = "none";
      element.style.width = `${width - horizontalPadding}px`;
      element.style.height = "max-content";
      const height = Math.min(
        limits.maxHeight,
        content.scrollHeight +
          footer.offsetHeight +
          parseFloat(getComputedStyle(element).gap) +
          verticalPadding,
      );
      element.style.removeProperty("flex");
      element.style.removeProperty("width");
      element.style.removeProperty("height");
      await api.show({ width, height });
    })().catch((cause) => api.layoutFailed(String(cause)));
  }, [api, review, error]);

  return (
    <div className="page-shell session-page local-pr-app local-pr-approval-window">
      <main
        ref={main}
        className="local-pr-approval"
        aria-labelledby="approval-title"
      >
        <div className="local-pr-approval-content" tabIndex={0}>
          <h1 id="approval-title">{review?.title}</h1>
          {review ? (
            <dl className="local-pr-approval-details">
              <dt>Repository</dt>
              <dd>{repositoryName(review.repositoryPath)}</dd>
              <dt>Version</dt>
              <dd>v{review.version}</dd>
              <dt>From</dt>
              <dd>
                {branchName(review.sourceBranch)} ·{" "}
                <code>{review.headCommit.slice(0, 12)}</code>
              </dd>
              <dt>{review.targetAdvanced ? "Updated Target" : "To"}</dt>
              <dd>
                {branchName(review.targetBranch)} ·{" "}
                <code>{review.targetCommit.slice(0, 12)}</code>
              </dd>
            </dl>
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
