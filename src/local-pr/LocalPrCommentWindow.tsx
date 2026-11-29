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

/** 明示された宛先と固定位置で投稿し、未確認時は同じ要求だけを再試行する。 */
function CommentForm({
  api,
  context,
}: {
  api: LocalPrWindowApi;
  context: LocalPrData<"get_comment_editor">;
}) {
  const { draftId, ...location } = context.target;
  const [body, setBody] = useState(context.body);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [choices, setChoices] = useState<LocalPrData<"session_choices">>();
  const [selected, setSelected] = useState("");
  const [choiceError, setChoiceError] = useState("");
  const [choiceRetry, setChoiceRetry] = useState(0);
  const [pending, setPending] = useState<LocalPrInput<"post_comment">>();
  const [operation, setOperation] = useState<"post" | "retry" | "draft">();
  const busy = operation !== undefined;
  const posting = operation === "post" || operation === "retry";
  const [failure, setFailure] = useState("");
  useEffect(() => {
    // 検索中の応答や閉じた Window の応答を、次の候補に適用しない。
    let active = true;
    const timer = window.setTimeout(() => {
      void api
        .execute("session_choices", { prId: location.prId, query, offset })
        .then(
          (result) => {
            if (active && result.ok) setChoices(result.data);
            else if (active && !result.ok) setChoiceError(result.message);
          },
          (error) => {
            if (active) setChoiceError(String(error));
          },
        );
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [api, location.prId, query, offset, choiceRetry]);
  const recipient = choices?.sessions.find(
    (item) => JSON.stringify(item.target) === selected,
  );
  const options = choices?.sessions.map((item) => ({
    key: JSON.stringify(item.target),
    id: item.target.sessionId,
    label: [item.title.trim() || "Untitled", item.character?.trim()]
      .filter(Boolean)
      .join(" · "),
  }));

  /** 検索・ページを移動したときは、表示されなくなった宛先を送らない。 */
  function find(nextQuery: string, nextOffset: number) {
    setSelected("");
    setChoices(undefined);
    setChoiceError("");
    setQuery(nextQuery);
    setOffset(nextOffset);
  }

  /** 保存のみと Session への投稿を分け、失敗時は本文と要求 ID を保持する。 */
  async function submit(asDraft: boolean) {
    if (busy || (!pending && !body.trim())) return;
    const request = asDraft
      ? undefined
      : (pending ??
        (recipient
          ? {
              ...location,
              body,
              target: recipient.target,
              requestId: draftId ?? crypto.randomUUID(),
              ...(draftId ? { draftId } : {}),
            }
          : undefined));
    if (!asDraft && !request) return;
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
        // 一度でも受付が不明なら、後続の宛先チェックが失敗しても元の入力を解放しない。
        if (
          !pending &&
          request &&
          result.code === "PR_POST_TARGET_NOT_SAVED" &&
          result.effect === "none"
        ) {
          setFailure(`Comment was not posted. ${result.message}`);
          setPending(undefined);
          find(query, offset);
          setChoiceRetry((count) => count + 1);
        }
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
      {
        <>
          <div className="local-pr-comment-recipient">
            <label>
              <input
                aria-label="Find Session"
                placeholder="Find Session"
                value={query}
                maxLength={300}
                disabled={busy || !!pending}
                onChange={(event) => find(event.target.value, 0)}
              />
            </label>
            <label>
              <select
                aria-label="Send to Session"
                value={selected}
                disabled={!choices || busy || !!pending}
                onChange={(event) => {
                  setSelected(event.target.value);
                  setFailure("");
                }}
              >
                <option value="">Select Session</option>
                {options?.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                    {options.some(
                      (other) =>
                        other.key !== item.key && other.label === item.label,
                    )
                      ? ` · ${item.id}`
                      : ""}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {(offset > 0 || choices?.hasMore) && (
            <div className="local-pr-actions">
              <button
                type="button"
                disabled={offset === 0 || !choices || busy || !!pending}
                onClick={() => find(query, Math.max(0, offset - 50))}
              >
                Previous
              </button>
              <button
                type="button"
                disabled={!choices?.hasMore || busy || !!pending}
                onClick={() => find(query, offset + 50)}
              >
                Next
              </button>
            </div>
          )}
          {choiceError && (
            <div role="alert">
              {choiceError}{" "}
              <button
                type="button"
                onClick={() => {
                  setChoiceError("");
                  setChoiceRetry((count) => count + 1);
                }}
              >
                Retry
              </button>
            </div>
          )}
        </>
      }
      {failure && (
        <p className="app-notification error" role="alert">
          {failure}
        </p>
      )}
      <div className="local-pr-actions">
        <button
          className="local-pr-primary"
          type="submit"
          disabled={busy || (!pending && (!body.trim() || !recipient))}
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
