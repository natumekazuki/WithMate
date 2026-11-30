import { useEffect, useState } from "react";
import type {
  LocalPrData,
  LocalPrInput,
  LocalPrWindowApi,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { ButtonContent } from "../ui/button-content.js";
import { formatAnchor } from "./local-pr-review.js";
import "./local-pr.css";

/** Main がこの Window に保存した位置だけを読み、PR 側の表示選択からは独立させる。 */
export function LocalPrCommentWindow({ api }: { api: LocalPrWindowApi }) {
  const [context, setContext] = useState<LocalPrData<"get_comment_editor">>();
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    void api.execute("get_comment_editor", {}).then(
      (result) => {
        if (active && result.ok) setContext(result.data);
        else if (active && !result.ok) setLoadError(result.message);
      },
      (error) => {
        if (active) setLoadError(String(error));
      },
    );
    return () => {
      active = false;
    };
  }, [api, retry]);
  return (
    <main className="page-shell session-page local-pr-app local-pr-comment-window">
      {context ? (
        <CommentForm api={api} context={context} />
      ) : loadError ? (
        <div role="alert">
          <p>{loadError}</p>
          <button
            type="button"
            onClick={() => {
              setLoadError("");
              setRetry((count) => count + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : (
        <LoadingIndicator label="Loading Comment Location" />
      )}
    </main>
  );
}

/** 固定した位置に投稿し、結果が不明なら同じ要求を再試行する。 */
function CommentForm({
  api,
  context,
}: {
  api: LocalPrWindowApi;
  context: LocalPrData<"get_comment_editor">;
}) {
  const { draftId, ...location } = context.target;
  const [body, setBody] = useState(context.body);
  const [pending, setPending] = useState<LocalPrInput<"post_comment">>();
  const [operation, setOperation] = useState<"post" | "retry" | "draft">();
  const busy = operation !== undefined;
  const posting = operation === "post" || operation === "retry";
  const [failure, setFailure] = useState("");
  /** 投稿結果が不明な場合だけ、同じ本文と投稿 ID を使って確認する。 */
  async function submit(asDraft: boolean) {
    if (busy || (!pending && !body.trim())) return;
    const request = asDraft
      ? undefined
      : (pending ?? {
          ...location,
          body,
          requestId: draftId ?? crypto.randomUUID(),
          ...(draftId ? { draftId } : {}),
        });
    if (request) setPending(request);
    setOperation(asDraft ? "draft" : pending ? "retry" : "post");
    setFailure("");
    try {
      const result = request
        ? await api.execute("post_comment", request)
        : await api.execute("save_draft", {
            ...location,
            body,
            commentId: draftId,
          });
      if (!result.ok) {
        setFailure(result.message);
        if (!pending && result.effect === "none") setPending(undefined);
        return;
      }
      const closed = await api.execute("close_comment_editor", {});
      if (!closed.ok) setFailure(closed.message);
    } catch (error) {
      setFailure(`The result could not be confirmed. ${String(error)}`);
    } finally {
      setOperation(undefined);
    }
  }

  return (
    <form
      className="local-pr-comment-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(false);
      }}
    >
      <header>
        <h2>
          {draftId
            ? "Edit Draft"
            : location.replyTo
              ? "Reply to Comment"
              : "New PR Comment"}
        </h2>
        <p>
          {context.title} · v{location.version}
        </p>
        <p className="local-pr-anchor-label">
          {location.anchor ? formatAnchor(location.anchor) : "Pull Request"}
        </p>
      </header>
      <div className="local-pr-comment-body-field">
        <textarea
          aria-label="Comment"
          autoFocus
          required
          maxLength={20000}
          value={body}
          disabled={busy || !!pending}
          onChange={(event) => setBody(event.target.value)}
        />
      </div>
      {failure && (
        <p className="app-notification error" role="alert">
          {failure}
        </p>
      )}
      <div className="local-pr-actions">
        <button
          className="local-pr-primary"
          type="submit"
          disabled={busy || (!pending && !body.trim())}
          aria-busy={posting || undefined}
        >
          <ButtonContent busy={posting}>
            {pending && operation !== "post"
              ? "Retry Post"
              : location.replyTo
                ? "Post Reply"
                : "Post Comment"}
          </ButtonContent>
        </button>
        {(draftId || !location.replyTo) && (
          <button
            type="button"
            disabled={busy || !!pending || !body.trim()}
            aria-busy={operation === "draft" || undefined}
            onClick={() => void submit(true)}
          >
            <ButtonContent busy={operation === "draft"}>
              Save Draft
            </ButtonContent>
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void api.execute("close_comment_editor", {}).then(
              (result) => {
                if (!result.ok) setFailure(result.message);
              },
              (error) => setFailure(String(error)),
            );
          }}
        >
          {pending ? "Close" : "Cancel"}
        </button>
      </div>
    </form>
  );
}
