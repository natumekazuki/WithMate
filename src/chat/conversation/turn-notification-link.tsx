import { useState } from "react";
import { z } from "zod";
import {
  localPrCiRunSchema,
  type LocalPrCiCompletion,
} from "../../../src-shared/local-pr/local-pr-ci-contract.js";
import {
  localPrNotificationName,
  type SessionSteerOrigin,
  type SessionTurnQueueOrigin,
} from "../../../src-shared/session/session-turn-queue.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";
import { LocalPrIcon } from "../../local-pr/LocalPrIcon.js";
import { ErrorDetailsButton } from "../../ui/error-details.js";
import { ComposerIcon } from "../composer/composer-icon.js";
import type { TurnInputReadContext } from "./turn-input-details.js";

const localPrCiCompletionSchema = z.strictObject({
  prId: z.uuid(),
  version: z.number().int().positive(),
  runId: localPrCiRunSchema.shape.id,
  state: localPrCiRunSchema.shape.state,
}) satisfies z.ZodType<LocalPrCiCompletion>;

/** 差し替えずに保存している CI 完了通知のペイロードから PR を特定する。 */
function getCiPrId(text: string): string | undefined {
  const prefix = `${localPrNotificationName("local-pr-ci")}: `;
  if (!text.startsWith(prefix)) return;
  try {
    const completion = localPrCiCompletionSchema.safeParse(
      JSON.parse(text.slice(prefix.length)),
    );
    if (completion.success) return completion.data.prId;
  } catch {
    return;
  }
}

/** アプリが配送した通知にだけ、対応するコマンド実行や PR を開く操作を出す。 */
export function TurnNotificationLink({
  origin,
  text,
  context,
}: {
  origin: SessionTurnQueueOrigin | SessionSteerOrigin | null | undefined;
  text: string;
  context: TurnInputReadContext | undefined;
}) {
  const api = getWithMateApi();
  if (
    !api ||
    !context ||
    !origin ||
    origin.targetSessionId !== context.target.sessionId ||
    origin.targetIncarnationId !== context.target.incarnationId
  )
    return null;

  const commandNotification =
    origin.kind === "command"
      ? origin.command?.executionId
        ? {
            executionId: origin.command.executionId,
            label: "Open Command Result",
            errorLabel: "Could Not Open Command Result",
          }
        : undefined
      : origin.kind === "command-check-in"
        ? origin.commandCheckIn?.executionId
          ? {
              executionId: origin.commandCheckIn.executionId,
              label: "Open Command Status",
              errorLabel: "Could Not Open Command Status",
            }
          : undefined
        : undefined;
  const prId =
    origin.kind === "local-pr-review"
      ? origin.localPrReview?.prId
      : origin.kind === "local-pr-ci"
        ? getCiPrId(text)
        : undefined;
  if (commandNotification)
    return (
      <CommandExecutionLink target={context.target} {...commandNotification} />
    );
  if (!prId) return null;
  return (
    <NotificationLink
      label="Open Pull Request"
      errorLabel="Could Not Open Pull Request"
      open={() => api.openSessionLocalPr(context.ownerSessionId, prId)}
    />
  );
}

/** 受付・経過・結果のいずれからも同じ実行の詳細を開く。 */
export function CommandExecutionLink({
  accessibleLabel,
  target,
  executionId,
  label,
  errorLabel = "Could Not Open Command Details",
}: {
  accessibleLabel?: string;
  target: TurnInputReadContext["target"];
  executionId: string;
  label: string;
  errorLabel?: string;
}) {
  const api = getWithMateApi();
  if (!api) return null;
  return (
    <NotificationLink
      command
      accessibleLabel={accessibleLabel}
      label={label}
      errorLabel={errorLabel}
      open={() => api.openHomeSchedules({ target, executionId })}
    />
  );
}

/** 詳細を開けなかった場合は、操作した行にだけエラーを表示する。 */
function NotificationLink({
  accessibleLabel,
  command,
  label,
  errorLabel,
  open,
}: {
  accessibleLabel?: string;
  command?: boolean;
  label: string;
  errorLabel: string;
  open: () => Promise<unknown>;
}) {
  const [failure, setFailure] = useState("");
  return (
    <div className="coordination-notice">
      <button
        type="button"
        aria-label={accessibleLabel}
        className="related-session-route coordination-notice-link"
        onClick={() => {
          setFailure("");
          void open().catch((error: unknown) =>
            setFailure(error instanceof Error ? error.message : String(error)),
          );
        }}
      >
        {command ? (
          <ComposerIcon name="terminal" />
        ) : (
          <LocalPrIcon name="comment" />
        )}
        <span className="related-session-title">{label}</span>
        <span aria-hidden="true">›</span>
      </button>
      {failure && <ErrorDetailsButton message={failure} label={errorLabel} />}
    </div>
  );
}
