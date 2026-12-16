import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  localPrGuiInput,
  type LocalPrCondition,
  type LocalPrData,
  type LocalPrInput,
  type LocalPrRepositoryCondition,
  type LocalPrWindowApi,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { filterLocalPrConditions } from "../../src-shared/local-pr/local-pr-conditions.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { ButtonContent } from "../ui/button-content.js";

/** 版の履歴表示と編集可否を一緒に受け取る。 */
type Conditions = LocalPrData<"pr_conditions_list">;
/** ダイアログから送る共有の更新入力。 */
type ConditionChange = LocalPrInput<"pr_condition_update">["change"];
/** 開いた時点の対象を、選択や検索が変わっても保持する。 */
type Editor =
  | { kind: "edit"; entry?: LocalPrCondition }
  | { kind: "judge"; entry: LocalPrCondition }
  | { kind: "include" };

const judgmentStates = {
  OK: "OK",
  NG: "NG",
  OutOfScope: "Out of Scope",
} as const;
const times = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

/** 共通観点と PR 固有条件は、出所を添えて同じ版の一覧に並べる。 */
export function LocalPrConditions({
  api,
  repositoryId,
  data,
  disabled,
}: {
  api: LocalPrWindowApi;
  repositoryId: string;
  data: Conditions;
  disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const toolbar = useRef<HTMLButtonElement>(null);
  const tags = [
    ...new Map(
      data.entries
        .flatMap((item) => item.tags)
        .map((value) => [value.toLowerCase(), value]),
    ).values(),
  ];
  const selectedTag =
    tags.find((value) => value.toLowerCase() === tag.toLowerCase()) ?? "";
  const entries = filterLocalPrConditions(data.entries, {
    query,
    tags: selectedTag ? [selectedTag] : [],
  });
  const editable = data.editable && !disabled;
  return (
    <>
      <div className="local-pr-section-heading local-pr-conditions-toolbar">
        <div
          className="local-pr-ci-group"
          role="group"
          aria-label="Filter Conditions"
        >
          <input
            type="search"
            aria-label="Search Conditions"
            placeholder="Search Conditions"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select
            aria-label="Filter by Tag"
            value={selectedTag}
            onChange={(event) => setTag(event.target.value)}
          >
            <option value="">All Tags</option>
            {tags.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </div>
        <div className="local-pr-ci-group">
          <button
            type="button"
            disabled={!editable}
            onClick={() => setEditor({ kind: "include" })}
          >
            Include Common Condition
          </button>
          <button
            ref={toolbar}
            type="button"
            className="local-pr-primary"
            disabled={!editable}
            onClick={() => setEditor({ kind: "edit" })}
          >
            Add Condition
          </button>
        </div>
      </div>
      <ul
        className="local-pr-conditions-list"
        aria-label="Acceptance Conditions"
      >
        {entries.map((entry) => (
          <li key={entry.id} className="local-pr-condition">
            <div className="local-pr-condition-heading">
              <div className="local-pr-ci-group">
                <span
                  className="local-pr-status"
                  data-state={
                    entry.judgment?.status === "OK"
                      ? "succeeded"
                      : entry.judgment?.status === "NG"
                        ? "failed"
                        : undefined
                  }
                >
                  {entry.judgment
                    ? judgmentStates[entry.judgment.status]
                    : "Unjudged"}
                </span>
                <span className="local-pr-condition-source">
                  {entry.origin.kind === "repository"
                    ? "Repository"
                    : "Pull Request"}
                </span>
              </div>
              <div className="local-pr-ci-group">
                <button
                  type="button"
                  disabled={!editable}
                  aria-label={`Edit: ${entry.text}`}
                  onClick={() => setEditor({ kind: "edit", entry })}
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={!editable}
                  aria-label={`Judge: ${entry.text}`}
                  onClick={() => setEditor({ kind: "judge", entry })}
                >
                  Judge
                </button>
              </div>
            </div>
            <div className="local-pr-condition-text">{entry.text}</div>
            {entry.tags.length > 0 && (
              <div className="local-pr-ci-group" aria-label="Tags">
                {entry.tags.map((value) => (
                  <button
                    key={value}
                    className="local-pr-condition-tag"
                    type="button"
                    aria-pressed={
                      selectedTag.toLowerCase() === value.toLowerCase()
                    }
                    onClick={() =>
                      setTag((previous) =>
                        previous.toLowerCase() === value.toLowerCase()
                          ? ""
                          : value,
                      )
                    }
                  >
                    {value}
                  </button>
                ))}
              </div>
            )}
            {entry.judgment && (
              <dl className="local-pr-condition-evidence">
                <dt>Judged by</dt>
                <dd>
                  {entry.judgment.actor.kind === "user"
                    ? "User"
                    : entry.judgment.actorTitle || "Session"}{" "}
                  ·{" "}
                  <time dateTime={entry.judgment.judgedAt}>
                    {times.format(new Date(entry.judgment.judgedAt))}
                  </time>
                </dd>
                {entry.judgment.reason && (
                  <>
                    <dt>Reason</dt>
                    <dd>{entry.judgment.reason}</dd>
                  </>
                )}
                <dt>Evidence</dt>
                <dd>{entry.judgment.evidence}</dd>
              </dl>
            )}
          </li>
        ))}
      </ul>
      {!entries.length && (
        <p className="local-pr-ci-empty">
          {data.entries.length ? "No Matches" : "No Conditions"}
        </p>
      )}
      {editor && (
        <ConditionDialog
          editor={editor}
          api={api}
          repositoryId={repositoryId}
          data={data}
          onClose={() => {
            setEditor(null);
            if (
              !document.activeElement ||
              document.activeElement === document.body
            )
              toolbar.current?.focus();
          }}
        />
      )}
    </>
  );
}

/** 編集・判定は開いた時点の版と項目を対象にする。 */
function ConditionDialog({
  editor,
  api,
  repositoryId,
  data,
  onClose,
}: {
  editor: Editor;
  api: LocalPrWindowApi;
  repositoryId: string;
  data: Conditions;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const existing = editor.kind !== "include" ? editor.entry : undefined;
  const [body, setBody] = useState(existing?.text ?? "");
  const [tags, setTags] = useState(existing?.tags ?? []);
  const [tag, setTag] = useState("");
  const [status, setStatus] = useState(existing?.judgment?.status ?? "OK");
  const [evidence, setEvidence] = useState(existing?.judgment?.evidence ?? "");
  const [reason, setReason] = useState(existing?.judgment?.reason ?? "");
  const [included, selectIncluded] = useState("");
  const [removing, setRemoving] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const title = removing
    ? "Remove Condition"
    : editor.kind === "judge"
      ? "Judge Condition"
      : editor.kind === "include"
        ? "Include Common Condition"
        : existing
          ? "Edit Condition"
          : "Add Condition";
  const nextTags =
    tag.trim() &&
    !tags.some((value) => value.toLowerCase() === tag.trim().toLowerCase())
      ? [...tags, tag.trim()]
      : tags;
  const change: ConditionChange =
    removing && existing
      ? { action: "remove", id: existing.id }
      : editor.kind === "judge"
        ? {
            action: "judge",
            id: editor.entry.id,
            judgment: {
              status,
              evidence,
              ...(status === "OutOfScope" ? { reason } : {}),
            },
          }
        : editor.kind === "include"
          ? { action: "include", repositoryConditionId: included }
          : {
              action: "put",
              ...(existing ? { id: existing.id } : {}),
              text: body,
              tags: nextTags,
            };
  const request = localPrGuiInput.pr_condition_update.safeParse({
    prId: data.prId,
    version: data.version,
    change,
  });

  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="local-pr-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        if (pending) event.preventDefault();
      }}
    >
      <h3 id={titleId}>{title}</h3>
      <form
        className="local-pr-condition-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!request.success || pending) return;
          setPending(true);
          setError("");
          void api
            .execute("pr_condition_update", request.data)
            .then((result) => {
              if (result.ok) {
                dialog.current?.close();
              } else {
                setError(
                  result.effect === "unknown"
                    ? `${result.message} Refresh before retrying.`
                    : result.message,
                );
              }
            })
            .catch((failure: unknown) => setError(String(failure)))
            .finally(() => setPending(false));
        }}
      >
        {(removing || editor.kind === "judge") && existing && (
          <div className="local-pr-condition-text">{existing.text}</div>
        )}
        {!removing && editor.kind === "edit" && (
          <>
            <label>
              Condition
              <textarea
                value={body}
                maxLength={4000}
                rows={3}
                required
                onChange={(event) => setBody(event.target.value)}
              />
            </label>
            <div role="group" aria-label="Tags" className="local-pr-ci-group">
              {tags.map((value) => (
                <button
                  key={value}
                  className="local-pr-condition-tag"
                  type="button"
                  aria-label={`Remove Tag: ${value}`}
                  onClick={() => setTags(tags.filter((tag) => tag !== value))}
                >
                  {value} ×
                </button>
              ))}
            </div>
            <div className="local-pr-ci-group">
              <input
                aria-label="Tag"
                placeholder="Tag"
                value={tag}
                maxLength={100}
                onChange={(event) => setTag(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    setTags(nextTags);
                    setTag("");
                  }
                }}
              />
              <button
                type="button"
                disabled={!tag.trim()}
                onClick={() => {
                  setTags(nextTags);
                  setTag("");
                }}
              >
                Add Tag
              </button>
            </div>
          </>
        )}
        {editor.kind === "judge" && (
          <>
            <label>
              Result
              <select
                value={status}
                onChange={(event) =>
                  setStatus(event.target.value as keyof typeof judgmentStates)
                }
              >
                {Object.entries(judgmentStates).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {status === "OutOfScope" && (
              <label>
                Reason
                <textarea
                  value={reason}
                  maxLength={4000}
                  required
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
            )}
            <label>
              Evidence
              <textarea
                value={evidence}
                maxLength={10000}
                rows={3}
                required
                onChange={(event) => setEvidence(event.target.value)}
              />
            </label>
          </>
        )}
        {editor.kind === "include" && (
          <RepositoryConditionPicker
            api={api}
            repositoryId={repositoryId}
            entries={data.entries}
            selected={included}
            select={selectIncluded}
          />
        )}
        {error && (
          <div className="app-notification error local-pr-error" role="alert">
            {error}
          </div>
        )}
        <footer className="local-pr-condition-actions">
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              removing ? setRemoving(false) : dialog.current?.close()
            }
          >
            Cancel
          </button>
          <div className="local-pr-ci-group">
            {editor.kind === "edit" && existing && !removing && (
              <button
                type="button"
                disabled={pending}
                onClick={() => setRemoving(true)}
              >
                Remove…
              </button>
            )}
            <button
              className="local-pr-primary"
              type="submit"
              disabled={pending || !request.success}
              aria-busy={pending}
            >
              <ButtonContent busy={pending}>
                {removing
                  ? "Remove Condition"
                  : editor.kind === "include"
                    ? "Include"
                    : "Save"}
              </ButtonContent>
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}

/** 追加候補は現在の共通観点だけを表示し、取り込み済みの条件は選択させない。 */
function RepositoryConditionPicker({
  api,
  repositoryId,
  entries,
  selected,
  select,
}: {
  api: LocalPrWindowApi;
  repositoryId: string;
  entries: Conditions["entries"];
  selected: string;
  select: (id: string) => void;
}) {
  const [data, setData] = useState<LocalPrRepositoryCondition[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .execute("pr_repository_conditions_list", { repositoryId })
      .then((result) => {
        if (!active) return;
        if (result.ok) setData(result.data.entries);
        else setError(result.message);
      })
      .catch((failure: unknown) => {
        if (active) setError(String(failure));
      });
    return () => {
      active = false;
    };
  }, [api, repositoryId, attempt]);
  if (error)
    return (
      <div className="local-pr-read-error" role="alert">
        {error}{" "}
        <button
          type="button"
          onClick={() => {
            setError("");
            setAttempt((value) => value + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  if (!data)
    return <LoadingIndicator inline label="Loading Common Conditions" />;
  const available = filterLocalPrConditions(
    data.filter(({ id }) => !entries.some((entry) => entry.id === id)),
    { query },
  );
  return (
    <>
      <input
        type="search"
        aria-label="Search Common Conditions"
        placeholder="Search Common Conditions"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          select("");
        }}
      />
      {available.length === 0 ? (
        <div className="local-pr-ci-empty">
          {query ? "No Matches" : "No Conditions to Include"}
        </div>
      ) : (
        <fieldset
          className="local-pr-condition-picker"
          aria-label="Common Conditions"
        >
          {available.map(({ id, text, tags }) => (
            <label key={id}>
              <input
                type="radio"
                name="condition"
                checked={selected === id}
                onChange={() => select(id)}
              />
              <span>
                {text}
                {tags.length > 0 && <small>{tags.join(" · ")}</small>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
    </>
  );
}
