import { useContext, useEffect, useState, type ComponentProps } from "react";
import type { SessionExecutionReadResult } from "../../../src-shared/session/session-execution-window-contract.js";
import { readManagedSubagentResults } from "../../../src-shared/session/managed-subagent-delivery.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";
import { CharacterAvatar } from "../../ui/ui-utils.js";
import { MessageRichText } from "../../ui/markdown/MessageRichText.js";
import { LoadingIndicator } from "../../ui/loading-indicator.js";
import {
  InputDetailRow,
  inputDetailStateLabel,
  SessionOriginRoute,
  ManagedSubagentResultContent,
  AdditionalInputStatus,
  type TurnInputReadContext,
} from "./turn-input-details.js";
import {
  sentInstructionKey,
  type SentInstruction,
} from "./use-sent-deliveries.js";
import { SentInstructionBodyBoundary } from "./sent-instruction-body.js";
import { CoordinationNotice } from "./coordination-notice.js";
import { ReplyQuote, ReplyQuoteNavigationContext } from "./reply-quote.js";

/** 詳細欄で使う、送信先の保存済み実行状態の取得結果。 */
type Execution = Extract<
  SessionExecutionReadResult<"get_execution">,
  { ok: true }
>;
/** 送信内容にも会話本文と同じ表示形式、添付・リンクの解決、テキスト操作を渡す。 */
type SentMessageContext = Pick<
  ComponentProps<typeof MessageRichText>,
  | "onOpenPath"
  | "markdownLinkFileContext"
  | "markdownImageContext"
  | "resolveImageSource"
  | "displayMode"
  | "responseProvider"
  | "onFind"
  | "onCopyText"
  | "onQuoteText"
>;

/** 送信元 Turn の概要。受付情報には、その出力内での正確な位置は記録されない。 */
export function SentDeliveryRow({
  item,
  context,
  inline = false,
  replyJumpHighlighted = false,
  ...messageContext
}: {
  item: SentInstruction;
  context: TurnInputReadContext;
  inline?: boolean;
  replyJumpHighlighted?: boolean;
} & SentMessageContext) {
  const receipt = "receiptId" in item ? item : null;
  const steer = "messageSeq" in item ? item : null;
  const navigation = useContext(ReplyQuoteNavigationContext);
  const location = navigation?.locateSent(context.target, item);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [execution, setExecution] = useState<Execution | null>(null);
  const [statusError, setStatusError] = useState("");
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusRevision, setStatusRevision] = useState(0);
  const identity = JSON.stringify([
    context.ownerSessionId,
    sentInstructionKey(item),
    item.target,
  ]);
  useEffect(() => {
    if (!open) return;
    const api = getWithMateApi();
    let active = true;
    let current = 0;
    /** 受付 ID または追加指示の番号で詳細を読み、閉じた行や古い要求には結果を反映しない。 */
    const refresh = async () => {
      const request = ++current;
      if (!api?.readSessionExecution) {
        setStatusError("Saved delivery state reads are unavailable.");
        return;
      }
      setStatusBusy(true);
      setStatusError("");
      try {
        const result = await api.readSessionExecution(
          context.ownerSessionId,
          "get_execution",
          {
            target: item.target,
            ...(receipt
              ? { receiptId: receipt.receiptId }
              : { messageSeq: steer!.messageSeq }),
          },
        );
        if (!active || request !== current) return;
        if (result.ok) setExecution(result);
        else setStatusError(result.message);
      } catch (failure) {
        if (active && request === current)
          setStatusError(
            failure instanceof Error
              ? failure.message
              : "Could not read delivery state.",
          );
      } finally {
        if (active && request === current) setStatusBusy(false);
      }
    };
    void refresh();
    /** 送信先のキューまたは Turn の変更に限って詳細を読み直す。 */
    const changed = (sessionId: string) => {
      if (sessionId === item.target.sessionId) void refresh();
    };
    const queueChanged = api?.onSessionTurnQueueChanged?.(changed);
    const turnUpdated = api?.onSessionTurnUpdated?.(changed);
    const sentChanged = api?.onSessionSentDeliveriesChanged?.(
      (sourceSessionId) => {
        if (sourceSessionId === context.target.sessionId) void refresh();
      },
    );
    return () => {
      active = false;
      queueChanged?.();
      turnUpdated?.();
      sentChanged?.();
    };
  }, [open, identity, item.state, statusRevision]);
  const character = item.origin.actorSnapshot?.character ?? {
    name: "Unknown Sender",
    iconPath: "",
  };
  const coordination = receipt?.coordination;
  /** 送信項目ごとに本文の読み取りを分け、返信元への移動時は先に取得できるようにする。 */
  const renderBody = (
    render: ComponentProps<typeof SentInstructionBodyBoundary>["render"],
  ) => (
    <SentInstructionBodyBoundary
      key={identity}
      source={item.bodyRead}
      requested={replyJumpHighlighted}
      render={render}
    />
  );
  const detailsButton = (
    <button
      type="button"
      className="artifact-toggle artifact-toggle-icon"
      aria-label={open ? "Hide Delivery Details" : "Show Delivery Details"}
      title="Delivery Details"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
    >
      {open ? "−" : "i"}
    </button>
  );
  const card = (
    <div
      className={`message-card assistant session-outbound${replyJumpHighlighted ? " is-reply-jump-target" : ""}`}
      data-sent-instruction-key={sentInstructionKey(item)}
    >
      <div className="message-card-content">
        <div className="sent-delivery-header">
          <SessionOriginRoute
            origin={item.origin}
            target={item.target}
            onError={setError}
            context={context}
            managedStart={"managedStart" in item && item.managedStart}
            onOpenRecipientThread={
              location && navigation
                ? () => navigation.open(location)
                : undefined
            }
          />
          {inline ? detailsButton : null}
        </div>
        {receipt?.replyTo ? (
          <ReplyQuote
            ownerSessionId={context.ownerSessionId}
            reference={receipt.replyTo}
            navigable
          />
        ) : null}
        {coordination
          ? renderBody(({ text, consultation }) => (
              <>
                <CoordinationNotice
                  id={coordination.id}
                  consultation={consultation ?? text}
                  target={item.target}
                />
                {consultation === undefined || consultation !== text ? (
                  <section aria-label="Sent Content">
                    <MessageRichText {...messageContext} text={text} />
                  </section>
                ) : null}
              </>
            ))
          : renderBody(({ text }) => {
              const results = readManagedSubagentResults(text, item.origin);
              return results ? (
                <ManagedSubagentResultContent
                  {...messageContext}
                  results={results}
                  origin={item.origin}
                  context={context}
                  onError={setError}
                />
              ) : (
                <MessageRichText {...messageContext} text={text} />
              );
            })}
        {steer ? <AdditionalInputStatus state={steer.state} /> : null}
        {error ? <p role="alert">{error}</p> : null}
        {open ? (
          <section
            className="artifact-block turn-input-details turn-input-panel"
            aria-label="Delivery Details"
          >
            <div className="artifact-section-header">
              <strong>Delivery Details</strong>
            </div>
            {statusBusy ? (
              <LoadingIndicator inline label="Loading delivery state" />
            ) : null}
            {statusError ? (
              <p role="alert">
                {statusError}{" "}
                <button
                  type="button"
                  className="drawer-toggle compact secondary"
                  disabled={statusBusy}
                  onClick={() => setStatusRevision((value) => value + 1)}
                >
                  Retry Delivery Details
                </button>
              </p>
            ) : null}
            <dl
              className="check-list turn-input-rows"
              aria-label="Delivery State"
            >
              {receipt ? (
                <InputDetailRow label="Receipt State">
                  {inputDetailStateLabel(
                    execution?.receiptState ?? receipt.state,
                    "No Receipt",
                  )}
                </InputDetailRow>
              ) : null}
              <InputDetailRow label="Turn State">
                {inputDetailStateLabel(execution?.turnState, "Not Confirmed")}
              </InputDetailRow>
              {receipt ? (
                <InputDetailRow label="Delivery Timing">
                  {receipt.origin.deliveryTiming === "after_source_turn"
                    ? "After Sender Turn"
                    : "Immediate"}
                </InputDetailRow>
              ) : null}
            </dl>
          </section>
        ) : null}
      </div>
    </div>
  );
  if (inline)
    return (
      <section
        className="session-outbound-inline"
        aria-label={`Sent Message: ${item.origin.targetSnapshot?.sessionTitle ?? "Unknown Session"}`}
        data-source-turn-id={item.sourceTurnId}
        aria-busy={(open && statusBusy) || undefined}
      >
        {card}
      </section>
    );
  return (
    <article
      className="message-row assistant session-outbound"
      aria-label={`Sent Message: ${item.origin.targetSnapshot?.sessionTitle ?? "Unknown Session"}`}
      data-source-turn-id={item.sourceTurnId}
      aria-busy={(open && statusBusy) || undefined}
    >
      <div className="message-avatar-stack">
        <CharacterAvatar
          character={character}
          size="small"
          className="message-avatar"
        />
        {detailsButton}
      </div>
      <div className="message-character-name">{character.name}</div>
      {card}
    </article>
  );
}
