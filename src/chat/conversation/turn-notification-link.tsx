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
  const [failure, setFailure] = useState("");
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
  const open = commandNotification
    ? () =>
        api.openHomeSchedules({
          target: context.target,
          executionId: commandNotification.executionId,
        })
    : prId
      ? () => api.openSessionLocalPr(context.ownerSessionId, prId)
      : null;
  if (!open) return null;
  return (
    <div className="coordination-notice">
      <button
        type="button"
        className="related-session-route coordination-notice-link"
        onClick={() => {
          setFailure("");
          void open().catch((error: unknown) =>
            setFailure(error instanceof Error ? error.message : String(error)),
          );
        }}
      >
        {commandNotification ? (
          <ComposerIcon name="terminal" />
        ) : (
          <LocalPrIcon name="comment" />
        )}
        <span className="related-session-title">
          {commandNotification
            ? commandNotification.label
            : "Open Pull Request"}
        </span>
        <span aria-hidden="true">›</span>
      </button>
      {failure && (
        <ErrorDetailsButton
          message={failure}
          label={
            commandNotification
              ? commandNotification.errorLabel
              : "Could Not Open Pull Request"
          }
        />
      )}
    </div>
  );
}
