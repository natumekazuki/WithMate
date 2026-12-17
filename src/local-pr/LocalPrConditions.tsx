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
import { localPrParticipantTitle } from "./local-pr-review.js";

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
  latestVersion,
  open,
  disabled,
  onEditing,
}: {
  api: LocalPrWindowApi;
  repositoryId: string;
  data: Conditions;
  latestVersion: number;
  open: boolean;
  disabled: boolean;
  onEditing: (active: boolean, savedVersion?: number) => void;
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
  /** 入力がある間は外部要求と最新版への追従を PR 詳細で保留する。 */
  const beginEditing = (next: Editor) => {
    onEditing(true);
    setEditor(next);
  };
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
            onClick={() => beginEditing({ kind: "include" })}
          >
            Include Common Condition
          </button>
          <button
            ref={toolbar}
            type="button"
            className="local-pr-primary"
            disabled={!editable}
            onClick={() => beginEditing({ kind: "edit" })}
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
                  onClick={() => beginEditing({ kind: "edit", entry })}
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={!editable}
                  aria-label={`Judge: ${entry.text}`}
                  onClick={() => beginEditing({ kind: "judge", entry })}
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
                  {localPrParticipantTitle(
                    entry.judgment.actor,
                    entry.judgment.actorTitle,
                  )}{" "}
                  ·{" "}
                  <time dateTime={entry.judgment.judgedAt}>
                    {times.format(new Date(entry.judgment.judgedAt))}
                  </time>
                </dd>
                {entry.judgment.status === "OutOfScope" ? (
                  <>
                    <dt>Reason</dt>
                    <dd>{entry.judgment.reason}</dd>
                  </>
                ) : (
                  <>
                    <dt>Evidence</dt>
                    <dd>{entry.judgment.evidence}</dd>
                  </>
                )}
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
          latestVersion={latestVersion}
          open={open}
          onClose={(savedVersion) => {
            setEditor(null);
            onEditing(false, savedVersion);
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
  latestVersion,
  open,
  onClose,
}: {
  editor: Editor;
  api: LocalPrWindowApi;
  repositoryId: string;
  data: Conditions;
  latestVersion: number;
  open: boolean;
  onClose: (savedVersion?: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const savedVersion = useRef<number>(undefined);
  const titleId = useId();
  const original = editor.kind !== "include" ? editor.entry : undefined;
  const [{ data: target, entry: existing }, setTarget] = useState({
    data,
    entry: original,
  });
  const [checked, setCandidate] = useState<Conditions | null>(null);
  const [bodyDraft, setBody] = useState<string>();
  const [tagsDraft, setTagsDraft] = useState<string[]>();
  const [tag, setTag] = useState("");
  const [statusDraft, setStatus] = useState<keyof typeof judgmentStates>();
  const [evidenceDraft, setEvidence] = useState<string>();
  const [reasonDraft, setReason] = useState<string>();
  const [included, selectIncluded] = useState<LocalPrRepositoryCondition>();
  const [catalog, setCatalog] = useState<LocalPrRepositoryCondition[] | null>(
    null,
  );
  const [catalogError, setCatalogError] = useState("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [removing, setRemoving] = useState(false);
  const [pending, setPending] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState("");
  // 未編集の項目は、再確認前の入力ではなく、新しく確認した対象から読む。
  const currentBody = existing?.text ?? "";
  const currentTags = existing?.tags ?? [];
  const currentStatus = existing?.judgment?.status ?? "OK";
  const currentEvidence =
    existing?.judgment && "evidence" in existing.judgment
      ? existing.judgment.evidence
      : "";
  const currentReason =
    existing?.judgment?.status === "OutOfScope" ? existing.judgment.reason : "";
  const body = bodyDraft ?? currentBody;
  const tags = tagsDraft ?? currentTags;
  const status = statusDraft ?? currentStatus;
  const evidence = evidenceDraft ?? currentEvidence;
  const reason = reasonDraft ?? currentReason;
  /** タグを元に戻した場合も、再確認では現在のタグを採用する。 */
  const setTags = (next: string[]) =>
    setTagsDraft(
      next.length === currentTags.length &&
        next.every((value, index) => value === currentTags[index])
        ? undefined
        : next,
    );
  const stale = changed || target.version < latestVersion;
  const candidate =
    checked && checked.version >= latestVersion ? checked : null;
  const candidateEntry = candidate?.entries.find(
    ({ id }) => id === original?.id,
  );
  const canUseCurrent =
    open && !!candidate?.editable && (!original || !!candidateEntry);
  const available = catalog?.filter(
    ({ id }) => !(candidate ?? target).entries.some((entry) => entry.id === id),
  );
  const selected = available?.find(
    ({ id, text }) => id === included?.id && text === included.text,
  );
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
      ? { action: "remove", id: existing.id, expectedText: existing.text }
      : editor.kind === "judge" && existing
        ? {
            action: "judge",
            id: existing.id,
            expectedText: existing.text,
            judgment:
              status === "OutOfScope"
                ? { status, reason }
                : { status, evidence },
          }
        : editor.kind === "include"
          ? {
              action: "include",
              repositoryConditionId: selected?.id ?? "",
              expectedText: selected?.text ?? "",
            }
          : {
              action: "put",
              ...(existing
                ? { id: existing.id, expectedText: existing.text }
                : {}),
              text: body,
              tags: nextTags,
            };
  const request = localPrGuiInput.pr_condition_update.safeParse({
    prId: target.prId,
    version: target.version,
    change,
  });
  const canSave =
    open && !stale && !pending && !rechecking && (!original || !!existing);

  useEffect(() => {
    if (editor.kind !== "include") return;
    let active = true;
    void api
      .execute("pr_repository_conditions_list", { repositoryId })
      .then((result) => {
        if (!active) return;
        if (result.ok) setCatalog(result.data.entries);
        else setCatalogError(result.message);
      })
      .catch((failure: unknown) => {
        if (active) setCatalogError(String(failure));
      });
    return () => {
      active = false;
    };
  }, [api, editor.kind, repositoryId, catalogAttempt]);

  /** 版だけでなく、取り込む共通観点も現在の本文と取り込み状況を確認する。 */
  const reviewCurrent = async () => {
    setRechecking(true);
    setCandidate(null);
    try {
      const pr = await api.execute("pr_get", {
        prId: target.prId,
        reviewMode: "history",
      });
      if (!pr.ok) {
        setError(pr.message);
        return;
      }
      const current = await api.execute("pr_conditions_list", {
        prId: target.prId,
        version: pr.data.latestVersion,
      });
      if (!current.ok) {
        setError(current.message);
        return;
      }
      if (editor.kind === "include") {
        const common = await api.execute("pr_repository_conditions_list", {
          repositoryId,
        });
        if (!common.ok) {
          setError(common.message);
          return;
        }
        setCatalog(common.data.entries);
        setCatalogError("");
        selectIncluded((previous) =>
          common.data.entries.find(
            ({ id, text }) =>
              id === previous?.id &&
              text === previous.text &&
              !current.data.entries.some((entry) => entry.id === id),
          ),
        );
      }
      setCandidate(current.data);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setRechecking(false);
    }
  };

  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="local-pr-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      onClose={() => onClose(savedVersion.current)}
      onCancel={(event) => {
        if (pending || rechecking) event.preventDefault();
      }}
    >
      <h3 id={titleId}>{title}</h3>
      <form
        className="local-pr-condition-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!request.success || !canSave) return;
          setPending(true);
          setError("");
          void api
            .execute("pr_condition_update", request.data)
            .then((result) => {
              if (result.ok) {
                savedVersion.current = result.data.version;
                dialog.current?.close();
              } else {
                if (
                  [
                    "CONDITION_CHANGED",
                    "CONDITION_NOT_FOUND",
                    "CONDITION_ALREADY_INCLUDED",
                    "VERSION_CHANGED",
                    "PR_CHANGED",
                    "PR_NOT_OPEN",
                  ].includes(result.code)
                ) {
                  setChanged(true);
                  setCandidate(null);
                }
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
        <span className="local-pr-target-current">v{target.version}</span>
        {(removing || editor.kind === "judge") && existing && (
          <div className="local-pr-condition-text">{existing.text}</div>
        )}
        {!removing && (
          <fieldset
            className="local-pr-condition-form local-pr-condition-fields"
            disabled={pending || rechecking}
          >
            {editor.kind === "edit" && (
              <>
                <label>
                  Condition
                  <textarea
                    value={body}
                    maxLength={4000}
                    rows={3}
                    required
                    onChange={(event) =>
                      setBody(
                        event.target.value === currentBody
                          ? undefined
                          : event.target.value,
                      )
                    }
                  />
                </label>
                <div
                  role="group"
                  aria-label="Tags"
                  className="local-pr-ci-group"
                >
                  {tags.map((value) => (
                    <button
                      key={value}
                      className="local-pr-condition-tag"
                      type="button"
                      aria-label={`Remove Tag: ${value}`}
                      onClick={() =>
                        setTags(tags.filter((tag) => tag !== value))
                      }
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
                      if (
                        event.key === "Enter" &&
                        !event.nativeEvent.isComposing
                      ) {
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
                    onChange={(event) => {
                      const next = event.target
                        .value as keyof typeof judgmentStates;
                      setStatus(next === currentStatus ? undefined : next);
                    }}
                  >
                    {Object.entries(judgmentStates).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {status === "OutOfScope" ? (
                  <label>
                    Reason
                    <textarea
                      value={reason}
                      maxLength={4000}
                      required
                      onChange={(event) =>
                        setReason(
                          event.target.value === currentReason
                            ? undefined
                            : event.target.value,
                        )
                      }
                    />
                  </label>
                ) : (
                  <label>
                    Evidence
                    <textarea
                      value={evidence}
                      maxLength={10000}
                      rows={3}
                      required
                      onChange={(event) =>
                        setEvidence(
                          event.target.value === currentEvidence
                            ? undefined
                            : event.target.value,
                        )
                      }
                    />
                  </label>
                )}
              </>
            )}
            {editor.kind === "include" &&
              (catalogError ? (
                <div className="local-pr-read-error" role="alert">
                  {catalogError}{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogError("");
                      setCatalogAttempt((value) => value + 1);
                    }}
                  >
                    Retry
                  </button>
                </div>
              ) : available ? (
                <RepositoryConditionPicker
                  entries={available}
                  selected={selected?.id}
                  select={selectIncluded}
                />
              ) : (
                <LoadingIndicator inline label="Loading Common Conditions" />
              ))}
          </fieldset>
        )}
        {error && (
          <div className="app-notification error local-pr-error" role="alert">
            {error}
          </div>
        )}
        {stale && (
          <section
            className="local-pr-condition-form"
            aria-label="Current Condition"
          >
            {target.version < latestVersion && (
              <span role="status">New Version · v{latestVersion}</span>
            )}
            {candidate && (
              <div className="local-pr-condition-text">
                v{candidate.version}
                {candidateEntry
                  ? ` · ${candidateEntry.text}`
                  : original
                    ? " · Condition Removed"
                    : ""}
              </div>
            )}
            {!canUseCurrent ? (
              <div>
                <button
                  type="button"
                  disabled={
                    !open ||
                    pending ||
                    rechecking ||
                    (editor.kind === "include" && !catalog && !catalogError)
                  }
                  onClick={() => void reviewCurrent()}
                >
                  <ButtonContent busy={rechecking}>
                    Review Current
                  </ButtonContent>
                </button>
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  disabled={pending || rechecking}
                  onClick={() => {
                    if (!candidate) return;
                    setTarget({ data: candidate, entry: candidateEntry });
                    setCandidate(null);
                    setChanged(false);
                    setError("");
                  }}
                >
                  Use Current
                </button>
              </div>
            )}
          </section>
        )}
        <footer className="local-pr-condition-actions">
          <button
            type="button"
            disabled={pending || rechecking}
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
                disabled={pending || rechecking}
                onClick={() => setRemoving(true)}
              >
                Remove…
              </button>
            )}
            <button
              className="local-pr-primary"
              type="submit"
              disabled={!canSave || !request.success}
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
  entries,
  selected,
  select,
}: {
  entries: LocalPrRepositoryCondition[];
  selected?: string;
  select: (entry?: LocalPrRepositoryCondition) => void;
}) {
  const [query, setQuery] = useState("");
  const available = filterLocalPrConditions(entries, { query });
  return (
    <>
      <input
        type="search"
        aria-label="Search Common Conditions"
        placeholder="Search Common Conditions"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          select();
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
                onChange={() => select({ id, text, tags })}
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
