import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  CoordinationRecord,
  CoordinationRequest,
  CoordinationSummary,
  CoordinationIdentity,
  CoordinationAnswer,
} from "../../src-shared/coordination/coordination-contract.js";
import type { OpenCoordinationRequest } from "../../src-shared/coordination/coordination-window-contract.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { ButtonContent } from "../ui/button-content.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { MessageRichText } from "../ui/markdown/MessageRichText.js";
import { useCoordinationQuery } from "./use-coordination-query.js";
import {
  CoordinationAnswerDelivery,
  receiptStateLabel,
} from "./CoordinationAnswerDelivery.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { ComposerIcon } from "../chat/composer/composer-icon.js";
import { QuestionAnswerEditor } from "../chat/runtime/question-answer-editor.js";
import {
  coordinationIdentityKey,
  useCoordinationIdentities,
} from "./use-coordination-identities.js";

/** 保存済みの相談状態を一覧で使う表示名に写す。 */
function stateLabel(state: CoordinationSummary["state"]): string {
  return {
    open: "Open",
    resolved: "Resolved",
    withdrawn: "Withdrawn",
    corrected: "Corrected",
  }[state];
}
/** 終了状態、または対応中にユーザー回答が記録済みの場合だけ補足ラベルを返す。 */
function responseLabel(item: CoordinationSummary): string | null {
  if (item.state === "open" && item.respondent.kind === "user") {
    return item.answerRevision ? "Reply Recorded" : null;
  }
  return item.state === "open" ? null : stateLabel(item.state);
}
const loadingOriginLabel = "Loading Originating Session";

/** 添付の所有元だけを渡し、別Crewの相談にもファイル操作の権限は付けない。 */
function CoordinationMarkdown({
  text,
  ownerSessionId,
}: {
  text: string;
  ownerSessionId?: string;
}) {
  const fileContext = useMemo(
    () => (ownerSessionId ? { sessionId: ownerSessionId } : undefined),
    [ownerSessionId],
  );
  return <MessageRichText text={text} markdownLinkFileContext={fileContext} />;
}
/** 相談ごとの編集中の回答・取下げ理由と、再試行に必要な元の操作や確認済み回答。 */
type Draft = {
  body: string;
  choices: string[];
  reason: string;
  pendingRequest?: CoordinationRequest;
  feedback?: string;
  editing?: boolean;
  confirmedAnswer?: CoordinationAnswer;
};

/** 指定 Main の相談一覧と詳細を切り替え、相談ごとの下書きと一覧の閲覧位置を保持する。 */
export function CoordinationPane({
  sessionId,
  active,
  navigation,
  scrollContainerRef,
}: {
  sessionId: string;
  active: boolean;
  navigation: OpenCoordinationRequest | null;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}) {
  const [pendingOnly, setPendingOnly] = useState(true);
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [attachingAnswer, setAttachingAnswer] = useState(false);
  const [attachmentTarget, setAttachmentTarget] =
    useState<HTMLDivElement | null>(null);
  const [originError, setOriginError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const actionsTriggerRef = useRef<HTMLElement>(null);
  const operationInFlight = useRef(false);
  const savedListScrollTop = useRef(0);
  const selectedListRow = useRef<string | null>(null);
  const listRowRefs = useRef(new Map<string, HTMLButtonElement>());
  const previousView = useRef<string | null>(null);
  /** 別ページなどを表示する際に、保存済みと現在の両方の一覧位置を先頭へ戻す。 */
  const resetListScroll = () => {
    savedListScrollTop.current = 0;
    if (scrollContainerRef?.current) scrollContainerRef.current.scrollTop = 0;
  };
  const draftKey = `${sessionId}:${selectedId ?? ""}`;
  const draft = drafts[draftKey] ?? { body: "", choices: [], reason: "" };
  /** 選択中の相談だけの下書きを変更し、現在の入力に古いフィードバックを残さない。 */
  const updateDraft = (change: Partial<Draft>) =>
    setDrafts((current) => ({
      ...current,
      [draftKey]: { ...draft, feedback: undefined, ...change },
    }));
  useEffect(() => {
    setOffset(0);
    setSelectedId(null);
    savedListScrollTop.current = 0;
    selectedListRow.current = null;
  }, [sessionId]);
  useEffect(() => {
    if (!navigation) return;
    setPendingOnly(true);
    setOffset(0);
    setSelectedId(navigation.id ?? null);
  }, [navigation]);
  useLayoutEffect(() => {
    if (!active || previousView.current === selectedId) return;
    previousView.current = selectedId;
    if (scrollContainerRef?.current) {
      scrollContainerRef.current.scrollTop = selectedId
        ? 0
        : savedListScrollTop.current;
    }
    if (!selectedId && selectedListRow.current) {
      listRowRefs.current
        .get(selectedListRow.current)
        ?.focus({ preventScroll: true });
      selectedListRow.current = null;
    }
  }, [active, selectedId, scrollContainerRef]);
  const list = useCoordinationQuery(
    {
      operation: "list",
      allCrews: true,
      mainSessionId: sessionId,
      userPending: pendingOnly,
      offset,
      limit: 30,
    },
    active && !selectedId,
  );
  const detail = useCoordinationQuery(
    selectedId ? { operation: "get", id: selectedId } : null,
    active,
  );
  const page = list.result && "items" in list.result ? list.result : null;
  const fetchedRecord =
    detail.result && "record" in detail.result ? detail.result.record : null;
  const confirmedAnswer = draft.confirmedAnswer;
  const record =
    fetchedRecord &&
    confirmedAnswer &&
    confirmedAnswer.revision > fetchedRecord.answerRevision
      ? {
          ...fetchedRecord,
          answerRevision: confirmedAnswer.revision,
          answers: [confirmedAnswer],
        }
      : fetchedRecord;
  const initiatorTarget =
    detail.result && "record" in detail.result
      ? detail.result.initiatorTarget
      : undefined;
  const attachmentSessionId =
    initiatorTarget?.kind === "auxiliary"
      ? initiatorTarget.mainSessionId
      : initiatorTarget?.sessionId;
  const identities = useCoordinationIdentities(
    selectedId
      ? record
        ? [
            record.initiator,
            ...(record.respondent.kind === "user" ? [] : [record.respondent]),
            ...record.answers.flatMap((answer) =>
              answer.actor.kind === "user" ? [] : [answer.actor],
            ),
          ]
        : []
      : (page?.items.map((item) => item.initiator) ?? []),
    active,
  );
  /** 種別と世代を含むキーで、該当 Session の表示情報を引く。 */
  const identityRead = (identity: CoordinationIdentity) =>
    identities.reads[coordinationIdentityKey(identity)];
  /** 読み取り中の null、取得エラー、取得できたが存在しない状態を別々に表す。 */
  const identityTitle = (identity: CoordinationIdentity) => {
    const read = identityRead(identity);
    return (
      read?.identity?.title ??
      (read?.error
        ? "Session Identity Unavailable"
        : read
          ? "Session Unavailable"
          : null)
    );
  };
  /** タイトルが未解決の間だけ、どの識別情報を読んでいるか分かる状態表示に置き換える。 */
  const renderIdentityTitle = (title: string | null, loadingLabel: string) =>
    title ?? (
      <LoadingIndicator
        label={loadingLabel}
        inline
        className="coordination-inline-loading"
      />
    );
  /** 表示情報がなければ参加者名を推測せず、一般の Session 名にフォールバックする。 */
  const identityName = (identity: CoordinationIdentity) =>
    identityRead(identity)?.identity?.character.name ?? "Session";
  /** 表示情報が揃うまでは仮のアバターを使い、別世代の Session とは描画上も区別する。 */
  const identityAvatar = (identity: CoordinationIdentity) => (
    <CharacterAvatar
      key={coordinationIdentityKey(identity)}
      character={
        identityRead(identity)?.identity?.character ?? {
          name: "?",
          iconPath: "",
        }
      }
      size="tiny"
    />
  );
  /** Main と Auxiliary の違いをアイコンと読み上げ可能な名前で示す。 */
  const identityKind = (identity: CoordinationIdentity) => (
    <span
      className="coordination-session-kind"
      role="img"
      aria-label={identity.kind === "main" ? "Main" : "Auxiliary"}
      title={identity.kind === "main" ? "Main" : "Auxiliary"}
    >
      <ComposerIcon name={identity.kind} />
    </span>
  );
  /** 保存済みの起点に従って Main または所有元の Auxiliary を開き、失敗はこの相談に紐付ける。 */
  const openOrigin = async () => {
    if (!record || !initiatorTarget) return;
    const id = record.id;
    setOriginError(null);
    try {
      await getWithMateApi()!.openSession(
        initiatorTarget.kind === "main"
          ? initiatorTarget.sessionId
          : initiatorTarget.mainSessionId,
        initiatorTarget.kind === "auxiliary"
          ? initiatorTarget.sessionId
          : undefined,
      );
    } catch (error) {
      setOriginError({
        id,
        message:
          error instanceof Error
            ? error.message
            : "Could not open the originating Session.",
      });
    }
  };

  /** 更新を直列化し、結果が不明なら入力と元のリクエストを同じ相談に残して明示的な再試行に備える。 */
  const mutate = async (request: CoordinationRequest) => {
    if (operationInFlight.current) return;
    const api = getWithMateApi();
    if (!api) return;
    const key = draftKey;
    operationInFlight.current = true;
    setBusyId(selectedId);
    setDrafts((current) => ({
      ...current,
      [key]: {
        ...(current[key] ?? draft),
        pendingRequest: request,
        feedback: undefined,
      },
    }));
    try {
      const result = await api.executeCoordination(request);
      if ("error" in result) {
        detail.markDeleted(result.error.message);
        setDrafts((current) => ({
          ...current,
          [key]: {
            ...(current[key] ?? draft),
            pendingRequest: undefined,
            feedback: undefined,
          },
        }));
        list.refresh();
        return;
      }
      const receipt = "record" in result ? result.receipt : undefined;
      const confirmed =
        request.operation === "answer" && "record" in result
          ? result.record.answers.find(
              (answer) => answer.id === request.operationId,
            )
          : undefined;
      setDrafts((current) => ({
        ...current,
        [key]: {
          ...(current[key] ?? draft),
          pendingRequest: undefined,
          ...(confirmed ? { confirmedAnswer: confirmed, editing: false } : {}),
          feedback: confirmed
            ? undefined
            : receipt
              ? `Saved · Delivery ${receiptStateLabel(receipt.state)}`
              : "Saved",
        },
      }));
      detail.refresh();
      list.refresh();
    } catch (error) {
      // 明示的に冪等な再試行をできるよう、本文と正確な操作をどちらも残す。
      setDrafts((current) => ({
        ...current,
        [key]: {
          ...(current[key] ?? draft),
          pendingRequest: request,
          feedback: `${error instanceof Error ? error.message : "The result could not be confirmed."} Refresh to check the saved state before retrying this operation.`,
        },
      }));
    } finally {
      operationInFlight.current = false;
      setBusyId(null);
    }
  };
  const buttonsDisabled =
    busyId !== null || Boolean(draft.pendingRequest) || Boolean(detail.error);
  /** 回答者・本文・配送状況を表示し、呼び出し元が許可した場合にだけ編集操作を添える。 */
  const renderAnswer = (answer: CoordinationAnswer, onEdit?: () => void) => {
    const userAnswer = answer.actor.kind === "user";
    const actorTitle =
      answer.actor.kind === "user" ? null : identityTitle(answer.actor);
    const answerTime = new Date(answer.createdAt).toLocaleString("en-US");
    return (
      <article
        key={answer.id}
        className={`message-row coordination-answer ${userAnswer ? "user" : "assistant"}`}
      >
        <div className={`message-card ${userAnswer ? "user" : "assistant"}`}>
          <div className="message-card-content">
            <div className="coordination-detail-heading">
              {userAnswer ? (
                <time
                  dateTime={answer.createdAt}
                  className="messages-navigator-speaker-glyph user"
                  role="img"
                  tabIndex={0}
                  aria-label={`Your Answer · ${answerTime}`}
                  title={`Your Answer · ${answerTime}`}
                >
                  ↗
                </time>
              ) : (
                <time
                  dateTime={answer.createdAt}
                  className="coordination-answer-actor"
                  role={actorTitle === null ? "group" : "img"}
                  tabIndex={0}
                  aria-label={`${actorTitle ?? "Loading Answering Session"} · ${answerTime}`}
                  title={answerTime}
                >
                  {renderIdentityTitle(actorTitle, "Loading Answering Session")}
                </time>
              )}
              <CoordinationAnswerDelivery
                ownerSessionId={sessionId}
                target={initiatorTarget}
                receiptId={answer.receiptId}
                acquired={Boolean(answer.acquiredAt)}
                consumed={Boolean(answer.consumedByOperationId)}
                active={active}
                onDeliveryChange={detail.refresh}
              />
              {onEdit ? (
                <button
                  type="button"
                  className="drawer-toggle compact secondary coordination-edit-answer"
                  aria-label="Change Answer"
                  title="Change Answer"
                  onClick={onEdit}
                >
                  <ComposerIcon name="edit" />
                </button>
              ) : null}
            </div>
            <CoordinationMarkdown
              text={answer.body}
              ownerSessionId={
                answer.actor.kind === "user"
                  ? attachmentSessionId
                  : answer.actor.sessionId
              }
            />
            {answer.selectedChoices.length > 0 &&
            answer.body !== answer.selectedChoices.join("\n") ? (
              <p>{answer.selectedChoices.join(" · ")}</p>
            ) : null}
          </div>
        </div>
      </article>
    );
  };
  /** 相談の起点と回答履歴を表示し、ユーザーの回答が取得される前だけ回答編集を提示する。 */
  const renderDetail = (item: CoordinationRecord) => {
    const originTitle = identityTitle(item.initiator);
    const latestUserAnswer = [...item.answers]
      .reverse()
      .find((answer) => answer.actor.kind === "user");
    const answerAcquired = Boolean(item.answers.at(-1)?.acquiredAt);
    const showEditor =
      item.respondent.kind === "user" &&
      !answerAcquired &&
      (!latestUserAnswer || draft.editing || Boolean(draft.pendingRequest));
    const answerBody = draft.body.trim() || draft.choices.join("\n");
    /** 送信ボタンと自由回答エディターのショートカットで同じ回答を送る。 */
    const submitAnswer = () => {
      if (buttonsDisabled || attachingAnswer || !answerBody) return;
      void mutate({
        operation: "answer",
        id: item.id,
        operationId: crypto.randomUUID(),
        body: answerBody,
        selectedChoices: draft.choices,
        expectedAnswerRevision: item.answerRevision,
        send: true,
      });
    };
    const editAnswer =
      latestUserAnswer &&
      item.respondent.kind === "user" &&
      !answerAcquired &&
      !showEditor
        ? () =>
            updateDraft({
              editing: true,
              ...(draft.editing === undefined
                ? {
                    body:
                      latestUserAnswer.body ===
                      latestUserAnswer.selectedChoices.join("\n")
                        ? ""
                        : latestUserAnswer.body,
                    choices: latestUserAnswer.selectedChoices,
                  }
                : {}),
            })
        : undefined;
    return (
      <>
        <div className="coordination-origin">
          <div className="coordination-origin-heading">
            <button
              type="button"
              className="coordination-detail-origin"
              disabled={!initiatorTarget}
              aria-label={`Open Origin: ${originTitle === null ? loadingOriginLabel : `${identityName(item.initiator)} · ${originTitle}`} (${item.initiator.kind === "main" ? "Main" : "Auxiliary"})`}
              onClick={() => void openOrigin()}
            >
              {identityAvatar(item.initiator)}
              <span className="coordination-session-identity">
                {identityKind(item.initiator)}
                <span
                  className="coordination-session-title"
                  title={originTitle ?? undefined}
                >
                  {renderIdentityTitle(originTitle, loadingOriginLabel)}
                </span>
              </span>
            </button>
            <details
              key={item.id}
              className="coordination-actions"
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !event.currentTarget.open) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.open = false;
                actionsTriggerRef.current?.focus();
              }}
            >
              <summary
                ref={actionsTriggerRef}
                className="drawer-toggle compact secondary coordination-actions-trigger"
                aria-label="Consultation Actions"
                title="Consultation Actions"
              >
                <span aria-hidden="true">⋯</span>
              </summary>
              <div className="coordination-actions-menu">
                <button
                  type="button"
                  className="drawer-toggle compact secondary"
                  disabled={buttonsDisabled || item.state !== "open"}
                  onClick={() =>
                    void mutate({
                      operation: "resolve",
                      id: item.id,
                      operationId: crypto.randomUUID(),
                    })
                  }
                >
                  Resolve
                </button>
                <label>
                  Withdrawal Reason
                  <textarea
                    rows={2}
                    value={draft.reason}
                    disabled={buttonsDisabled}
                    onChange={(event) =>
                      updateDraft({ reason: event.target.value })
                    }
                  />
                </label>
                <button
                  type="button"
                  className="drawer-toggle compact secondary"
                  disabled={buttonsDisabled || item.state === "withdrawn"}
                  onClick={() =>
                    void mutate({
                      operation: "withdraw",
                      id: item.id,
                      operationId: crypto.randomUUID(),
                      reason: draft.reason,
                    })
                  }
                >
                  Withdraw
                </button>
              </div>
            </details>
          </div>
          {identityRead(item.initiator)?.error ? (
            <LoadError
              message={identityRead(item.initiator)!.error!}
              onRetry={identities.refresh}
            />
          ) : null}
          {originError?.id === item.id ? (
            <LoadError
              message={originError.message}
              onRetry={() => void openOrigin()}
            />
          ) : null}
        </div>
        {item.state !== "open" && item.state !== "withdrawn" ? (
          <p className="coordination-response-state">
            {stateLabel(item.state)}
            {item.correctionId ? (
              <>
                {" "}
                ·{" "}
                <button
                  type="button"
                  className="drawer-toggle compact secondary"
                  onClick={() => setSelectedId(item.correctionId!)}
                >
                  Open Correction
                </button>
              </>
            ) : null}
          </p>
        ) : null}
        {item.respondent.kind !== "user" ? (
          <p className="coordination-parties">
            Assigned To:{" "}
            {renderIdentityTitle(
              identityTitle(item.respondent),
              "Loading Assigned Session",
            )}
          </p>
        ) : null}
        <section className="coordination-body" aria-label="Consultation">
          <CoordinationMarkdown
            text={item.body}
            ownerSessionId={initiatorTarget?.sessionId}
          />
        </section>
        {item.escalationBody ? (
          <section className="coordination-body" aria-label="Escalation">
            <CoordinationMarkdown
              text={item.escalationBody}
              ownerSessionId={initiatorTarget?.sessionId}
            />
          </section>
        ) : null}
        {item.state === "withdrawn" ? (
          <div className="coordination-withdrawal" role="status">
            <strong>Withdrawn</strong>
            {item.withdrawalReason ? <p>{item.withdrawalReason}</p> : null}
          </div>
        ) : null}
        {item.answers.length ? (
          <section className="coordination-answers" aria-label="Saved answers">
            {renderAnswer(item.answers[item.answers.length - 1], editAnswer)}
          </section>
        ) : null}
        {answerAcquired &&
        draft.editing &&
        (draft.body || draft.choices.length) ? (
          <label className="coordination-operation-feedback">
            Answer Received · Unsent Draft Preserved
            <textarea
              readOnly
              aria-label="Unsent answer draft"
              value={[draft.body, ...draft.choices].filter(Boolean).join("\n")}
            />
          </label>
        ) : null}
        {showEditor ? (
          <form
            className="coordination-answer-form"
            onFocus={() => {
              if (!draft.editing) updateDraft({ editing: true });
            }}
            onSubmit={(event) => {
              event.preventDefault();
              submitAnswer();
            }}
          >
            <fieldset
              disabled={buttonsDisabled}
              aria-label={
                latestUserAnswer ? "Change Your Answer" : "Your Answer"
              }
            >
              {item.choices.map((choice) => (
                <label
                  key={choice}
                  className={`coordination-choice${draft.choices.includes(choice) ? " selected" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={draft.choices.includes(choice)}
                    onChange={(event) =>
                      updateDraft({
                        editing: true,
                        choices: event.target.checked
                          ? [...draft.choices, choice]
                          : draft.choices.filter((value) => value !== choice),
                      })
                    }
                  />
                  <span>{choice}</span>
                </label>
              ))}
              <QuestionAnswerEditor
                key={draftKey}
                label="Coordination answer"
                value={draft.body}
                disabled={!active || buttonsDisabled}
                sessionId={attachmentSessionId}
                attachmentTarget={attachmentTarget}
                onChange={(body) => updateDraft({ body, editing: true })}
                onBusyChange={setAttachingAnswer}
                onSubmit={submitAnswer}
              />
              <div className="coordination-answer-actions">
                <div
                  className="question-answer-attachment-actions"
                  ref={setAttachmentTarget}
                />
                {latestUserAnswer ? (
                  <button
                    type="button"
                    className="drawer-toggle compact secondary"
                    onClick={() => updateDraft({ editing: false })}
                  >
                    Cancel
                  </button>
                ) : null}
                <button
                  type="submit"
                  className="drawer-toggle composer-icon-button coordination-primary-action"
                  aria-label="Save And Send Answer"
                  title="Save And Send Answer"
                  disabled={attachingAnswer || !answerBody}
                  aria-busy={busyId === item.id}
                >
                  <ButtonContent
                    busy={busyId === item.id}
                    busyLabel="Saving answer"
                  >
                    <ComposerIcon name="send" />
                  </ButtonContent>
                </button>
              </div>
            </fieldset>
          </form>
        ) : null}
        {draft.feedback ? (
          <p className="coordination-operation-feedback" role="status">
            {draft.feedback}
          </p>
        ) : null}
        {draft.pendingRequest && busyId === null ? (
          <div className="coordination-recovery">
            <button
              className="drawer-toggle compact secondary"
              type="button"
              onClick={() => void mutate(draft.pendingRequest!)}
            >
              Retry Same Operation
            </button>
            <button
              type="button"
              className="drawer-toggle compact secondary"
              onClick={() => {
                detail.refresh();
                updateDraft({
                  pendingRequest: undefined,
                  feedback:
                    "Operation retained no longer. Check the saved answers before submitting a new operation.",
                });
              }}
            >
              Keep Draft And Check Saved State
            </button>
          </div>
        ) : null}
      </>
    );
  };
  return (
    <div
      className="coordination-pane"
      hidden={!active}
      aria-busy={(selectedId ? detail.loading : list.loading) || undefined}
    >
      <div className="coordination-toolbar coordination-navigation">
        {selectedId ? (
          <button
            type="button"
            className="drawer-toggle compact secondary coordination-toolbar-icon"
            title="Back To List"
            aria-label="Back To List"
            onClick={() => setSelectedId(null)}
          >
            <span aria-hidden="true">‹</span>
          </button>
        ) : (
          <div
            className="coordination-filter-tabs"
            role="group"
            aria-label="Coordination filter"
          >
            {(
              [
                [true, "For You", "Open Consultations For You"],
                [false, "All", "All Records"],
              ] as const
            ).map(([pending, label, accessibleLabel]) => (
              <button
                key={String(pending)}
                type="button"
                aria-label={accessibleLabel}
                title={accessibleLabel}
                aria-pressed={pendingOnly === pending}
                className={`drawer-toggle compact secondary${pendingOnly === pending ? " active" : ""}`}
                onClick={() => {
                  if (pendingOnly === pending && offset === 0) return;
                  setPendingOnly(pending);
                  setOffset(0);
                  resetListScroll();
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {!(selectedId ? detail.deleted : list.deleted) ? (
          <button
            type="button"
            className="drawer-toggle compact secondary coordination-toolbar-icon"
            title="Refresh Coordination"
            aria-label="Refresh Coordination"
            aria-disabled={selectedId ? detail.loading : list.loading}
            aria-busy={selectedId ? detail.loading : list.loading}
            onClick={() => {
              const query = selectedId ? detail : list;
              if (query.loading) return;
              query.refresh();
              identities.refresh();
            }}
          >
            <ButtonContent
              busy={selectedId ? detail.loading : list.loading}
              busyLabel="Refreshing Coordination"
            >
              <span aria-hidden="true">↻</span>
            </ButtonContent>
          </button>
        ) : null}
      </div>
      {(selectedId ? detail.deleted : list.deleted) ? (
        <section
          className="coordination-deleted"
          role="status"
          aria-label="Deleted Coordination"
        >
          <strong>Deleted</strong>
          <p>{selectedId ? detail.error : list.error}</p>
          {draft.body || draft.choices.length ? (
            <label>
              Unsent Answer Draft
              <textarea
                readOnly
                aria-label="Unsent answer draft"
                value={[draft.body, ...draft.choices]
                  .filter(Boolean)
                  .join("\n")}
              />
            </label>
          ) : null}
        </section>
      ) : (selectedId ? detail.error : list.error) ? (
        <LoadError
          message={selectedId ? detail.error : list.error}
          onRetry={selectedId ? detail.refresh : list.refresh}
        />
      ) : null}
      {selectedId ? (
        detail.deleted ? null : record ? (
          renderDetail(record)
        ) : null
      ) : (
        <>
          <div className="coordination-list">
            {page?.items.map((item) => {
              const title = identityTitle(item.initiator);
              const response = responseLabel(item);
              return (
                <button
                  type="button"
                  className="coordination-list-row"
                  aria-label={
                    title === null
                      ? [
                          item.bodyPreview,
                          item.initiator.kind === "main" ? "Main" : "Auxiliary",
                          loadingOriginLabel,
                          response,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : undefined
                  }
                  key={item.id}
                  ref={(node) => {
                    if (node) listRowRefs.current.set(item.id, node);
                    else listRowRefs.current.delete(item.id);
                  }}
                  onClick={() => {
                    savedListScrollTop.current =
                      scrollContainerRef?.current?.scrollTop ?? 0;
                    selectedListRow.current = item.id;
                    setSelectedId(item.id);
                  }}
                >
                  {identityAvatar(item.initiator)}
                  <span className="coordination-event-copy">
                    <strong className="coordination-list-preview">
                      {item.bodyPreview}
                    </strong>
                    <span className="coordination-session-identity">
                      {identityKind(item.initiator)}
                      {title !== null ? (
                        <span className="visually-hidden">
                          {identityName(item.initiator)} ·{" "}
                        </span>
                      ) : null}
                      <span
                        className="coordination-session-title"
                        title={
                          title === null
                            ? undefined
                            : `${identityName(item.initiator)} · ${title}`
                        }
                      >
                        {renderIdentityTitle(title, loadingOriginLabel)}
                      </span>
                      {response ? (
                        item.state === "open" ? (
                          <span
                            className="coordination-list-status"
                            role="img"
                            aria-label="Reply Recorded"
                            title="Reply Recorded"
                          >
                            <ComposerIcon name="submit" />
                          </span>
                        ) : (
                          <span className="coordination-list-status">
                            {response}
                          </span>
                        )
                      ) : null}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          {page && (offset > 0 || page.nextOffset !== null) ? (
            <nav
              className="coordination-toolbar"
              aria-label="Coordination pages"
            >
              <button
                type="button"
                className="drawer-toggle compact secondary"
                disabled={offset === 0}
                aria-disabled={list.loading || undefined}
                onClick={() => {
                  if (list.loading) return;
                  setOffset(Math.max(0, offset - 30));
                  resetListScroll();
                }}
              >
                Previous
              </button>
              <span>
                {offset + 1}–{offset + page.items.length} / {page.total}
              </span>
              <button
                type="button"
                className="drawer-toggle compact secondary"
                disabled={page.nextOffset === null}
                aria-disabled={list.loading || undefined}
                onClick={() => {
                  if (list.loading) return;
                  setOffset(page.nextOffset!);
                  resetListScroll();
                }}
              >
                Next
              </button>
            </nav>
          ) : null}
        </>
      )}
    </div>
  );
}
