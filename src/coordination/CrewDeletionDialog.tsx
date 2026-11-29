import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type {
  CrewDeletionBlocker,
  CrewDeletionStatus,
} from "../../src-shared/session/session-crew-deletion.js";
import { useDialogA11y } from "../ui/a11y.js";
import { LaunchDialogShell } from "../launch/launch-dialog-shell.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { ButtonContent } from "../ui/button-content.js";

/** 対象世代の Crew を削除できるか確かめ、妨げがある場合は理由と参照先を表示する。 */
export function CrewDeletionDialog({
  api,
  sessionId,
  incarnationId,
  title,
  onClose,
  onDeleted,
}: {
  api: WithMateWindowApi;
  sessionId: string;
  incarnationId: string;
  title: string;
  /** 確認を閉じる処理。削除済みの通知とは区別する。 */
  onClose(): void;
  /** 削除 API の成功を呼び出し元に通知する。 */
  onDeleted(): void;
}) {
  const [status, setStatus] = useState<CrewDeletionStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [actionError, setActionError] = useState("");
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const pendingDelete = useRef(false);
  const headingId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  /** 削除の結果を待っている間は確認を閉じない。 */
  const cancel = () => {
    if (!pendingDelete.current) onClose();
  };
  const retry = useCallback(() => {
    generation.current += 1;
    setRevision((value) => value + 1);
  }, []);
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open: true,
    onClose: cancel,
    initialFocusRef: cancelRef,
  });
  useEffect(() => {
    const current = ++generation.current;
    setLoading(true);
    void api
      .getCrewDeletionStatus(sessionId, incarnationId)
      .then((value) => {
        if (generation.current === current) {
          setStatus(value);
          setStatusError("");
        }
      })
      .catch((reason: unknown) => {
        if (generation.current === current)
          setStatusError(
            reason instanceof Error
              ? reason.message
              : "Could not check Crew deletion.",
          );
      })
      .finally(() => {
        if (generation.current === current) setLoading(false);
      });
    return () => {
      generation.current += 1;
    };
  }, [api, sessionId, incarnationId, revision]);
  useEffect(() => {
    const coordination = api.subscribeCoordinationChanged(retry);
    const live = api.subscribeLiveSessionRunStatus(() => retry());
    return () => {
      coordination();
      live();
    };
  }, [api, retry]);
  /** 妨げとなる相談の正確な起点を読み、その相談を開けた場合だけ確認を閉じる。 */
  const openBlocker = async (blocker: CrewDeletionBlocker) => {
    setActionError("");
    try {
      const result = await api.executeCoordination({
        operation: "get",
        id: blocker.id,
      });
      if (!("record" in result))
        throw new Error("The Coordination record is no longer available.");
      await api.openCoordination({
        ...result.record.initiator,
        id: result.record.id,
      });
      onClose();
    } catch (reason) {
      setActionError(
        reason instanceof Error
          ? reason.message
          : "Could not open Coordination.",
      );
    }
  };
  /** 削除が許可され確認エラーもない場合に一度だけ実行し、失敗時は条件を再取得する。 */
  const remove = async () => {
    if (pendingDelete.current || loading || !status?.allowed || statusError)
      return;
    pendingDelete.current = true;
    dialogRef.current?.focus();
    setDeleting(true);
    setActionError("");
    try {
      await api.deleteSession(sessionId);
      onDeleted();
    } catch (reason) {
      setActionError(
        reason instanceof Error ? reason.message : "Crew was not deleted.",
      );
      retry();
    } finally {
      pendingDelete.current = false;
      setDeleting(false);
    }
  };
  return createPortal(
    <LaunchDialogShell
      onClose={cancel}
      dialogRef={dialogRef}
      dialogTabIndex={-1}
      onKeyDown={handleDialogKeyDown}
      ariaLabelledBy={headingId}
      className="launch-modal crew-deletion-modal"
      dialogClassName="crew-deletion-dialog"
      closeOnBackdropClick={false}
      showDismissControl={false}
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            className="drawer-toggle compact secondary"
            disabled={deleting}
            onClick={cancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="drawer-toggle compact danger"
            disabled={
              deleting || loading || !status?.allowed || Boolean(statusError)
            }
            aria-busy={deleting}
            onClick={() => void remove()}
          >
            <ButtonContent busy={deleting} busyLabel="Deleting Crew">
              Delete Crew
            </ButtonContent>
          </button>
        </>
      }
    >
      <h2 id={headingId}>Delete “{title}”?</h2>
      {loading ? <LoadingIndicator label="Checking Crew deletion" /> : null}
      {statusError ? <LoadError message={statusError} onRetry={retry} /> : null}
      {actionError ? <LoadError message={actionError} /> : null}
      {status?.blockers.length ? (
        <ul className="crew-deletion-blockers">
          {status.blockers.map((blocker) => (
            <li key={`${blocker.kind}:${blocker.id}`}>
              <p>{blocker.message}</p>
              {blocker.kind === "coordination" ? (
                <button
                  className="drawer-toggle compact secondary"
                  type="button"
                  onClick={() => void openBlocker(blocker)}
                >
                  Open Coordination
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {!loading && !statusError && status && !status.allowed ? (
        <button
          className="drawer-toggle compact secondary crew-deletion-refresh"
          type="button"
          onClick={() => {
            cancelRef.current?.focus();
            retry();
          }}
        >
          Refresh Status
        </button>
      ) : null}
    </LaunchDialogShell>,
    document.body,
  );
}
