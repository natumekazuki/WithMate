import { useId, useState } from "react";
import {
  ErrorDetailsButton,
  ErrorDetailsIcon,
} from "../../ui/error-details.js";
import { LoadErrorRetryButton } from "../../ui/load-error.js";

/** 個別に回復できる会話の読み取り障害。 */
export type ConversationReadWarning = {
  label: string;
  message: string;
  guidance?: string;
  retry: () => void;
  busy: boolean;
};

/** 対応する予約行がなくなっても確認できる操作診断。 */
export type QueueOperationWarning = {
  receiptId: string;
  label: string;
  message?: string;
  guidance?: string;
};

/** 会話切替行から、その列の読み取りと、操作行を失った診断を開く。 */
export function ConversationWarnings({
  label,
  reads,
  operations,
}: {
  label: string;
  reads: readonly ConversationReadWarning[];
  operations: readonly QueueOperationWarning[];
}) {
  if (!reads.length && !operations.length) return null;
  return (
    <ErrorDetailsButton label={label} panelWidth={300} alignEnd>
      <ConversationWarningList reads={reads} operations={operations} />
    </ErrorDetailsButton>
  );
}

/** 詳細を操作一覧の後に開き、他の回復ボタンを移動させない。 */
function ConversationWarningList({
  reads,
  operations,
}: {
  reads: readonly ConversationReadWarning[];
  operations: readonly QueueOperationWarning[];
}) {
  const id = useId();
  const [selected, select] = useState<string | null>(null);
  /** 一覧を保ったまま、対象を一つ選んで原文を表示する。 */
  const details = (key: string, name: string) => (
    <button
      type="button"
      className="error-details-trigger"
      data-neutral
      aria-label={name}
      title={name}
      aria-expanded={selected === key}
      aria-controls={selected === key ? id : undefined}
      onClick={() => select(selected === key ? null : key)}
    >
      <ErrorDetailsIcon neutral />
    </button>
  );
  const diagnostic =
    reads.find(({ label }) => label === selected)?.message ??
    operations.find(
      ({ receiptId, label }) => `${receiptId}:${label}` === selected,
    )?.message;
  return (
    <div className="conversation-warning-list">
      {reads.map(({ label, message, guidance, retry, busy }) => (
        <div key={label}>
          <div className="conversation-warning-row">
            <span>{label}</span>
            {message ? details(label, `${label} Error`) : null}
            <LoadErrorRetryButton
              label={label}
              onRetry={(event) => {
                // 再読み込み中にボタンが無効になっても、警告パネルを Esc で閉じられるようにする。
                event.currentTarget
                  .closest<HTMLElement>('[role="dialog"]')
                  ?.focus({ preventScroll: true });
                retry();
              }}
              iconOnly
              busy={busy}
            />
          </div>
          {guidance ? (
            <p className="conversation-warning-guidance">{guidance}</p>
          ) : null}
        </div>
      ))}
      {operations.length ? (
        <div className="conversation-warning-operations">
          {operations.map(({ receiptId, label, message, guidance }) => {
            const key = `${receiptId}:${label}`;
            return (
              <div key={key}>
                <div className="conversation-warning-row">
                  <span>{label}</span>
                  {message ? details(key, `${label} Details`) : null}
                </div>
                {guidance ? (
                  <p className="conversation-warning-guidance">{guidance}</p>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {diagnostic ? (
        <p id={id} className="conversation-warning-diagnostic">
          {diagnostic}
        </p>
      ) : null}
    </div>
  );
}
