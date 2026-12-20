import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { LiveSessionRunStatus } from "../../src-shared/session/live-session-run-status.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { getHomeAuxiliarySessionState } from "../home/home-session-projection.js";
import { MonitorStatusIcon } from "../home/HomeSessionCard.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import type { OpenSessionShareMenu } from "../ui/session-context-menu-trigger.js";
import { ManagedSubagentIcon } from "./managed-subagent-icon.js";
import {
  SessionSwitcher,
  SessionSwitcherArrowButton,
} from "./session-switcher.js";

/** 呼出元の一覧に属する、指定世代の子だけを既存の会話列へ開く。 */
export async function readManagedSubagentForView(
  api: WithMateWindowApi,
  caller: SessionTarget,
  childId: string,
  childIncarnationId: string,
) {
  const parentId =
    caller.kind === "main" ? caller.sessionId : caller.mainSessionId;
  const children = await api.listAuxiliarySessions(parentId, caller);
  return children.find(
    (child) => child.id === childId && child.createdAt === childIncarnationId,
  );
}

/** 呼出元の列で、同じ一覧から管理下の子を開く・切り替える。 */
export function ManagedSubagentSwitcher({
  api,
  caller,
  child,
  onSelect,
  onShareSessionMenu,
}: {
  api: WithMateWindowApi;
  caller: SessionTarget;
  child: AuxiliarySessionSummary | null;
  /** 同じ列の閲覧だけを更新し、null なら呼出元に戻す。 */
  onSelect(child: AuxiliarySessionSummary | null): void;
  onShareSessionMenu?: OpenSessionShareMenu;
}) {
  const [requested, setRequested] = useState(false);
  const [items, setItems] = useState<AuxiliarySessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [revision, retry] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const viewingChild = child !== null;
  const wasViewingChild = useRef(false);
  const parentId =
    caller.kind === "main" ? caller.sessionId : caller.mainSessionId;
  const shouldRead = requested || viewingChild;
  useEffect(() => {
    if (!shouldRead) return;
    let active = true;
    let readRevision = 0;
    const statuses = new Map<string, LiveSessionRunStatus | null>();
    /** 取得中に届いた実行状態を、同じ子の取得結果へ重ねる。 */
    const applyStatus = (item: AuxiliarySessionSummary) => {
      if (!statuses.has(item.id)) return item;
      const status = statuses.get(item.id);
      const runState = status?.runState;
      return {
        ...item,
        runState:
          runState === "running" || runState === "error" || runState === "idle"
            ? runState
            : item.runState,
        approvalPending: !!status?.approvalPending,
        cancellationState: status?.cancellationState,
      };
    };
    /** 後発の取得要求より遅れて届いた応答は反映しない。 */
    const refresh = () => {
      const read = ++readRevision;
      setLoading(true);
      void api.listAuxiliarySessions(parentId, caller).then(
        (rows) => {
          if (!active || read !== readRevision) return;
          setItems(rows.map(applyStatus));
          setError(null);
          setLoading(false);
        },
        (reason: unknown) => {
          if (!active || read !== readRevision) return;
          setError(reason instanceof Error ? reason.message : String(reason));
          setLoading(false);
        },
      );
    };
    refresh();
    const unsubscribe = api.subscribeSessionInvalidation((event) => {
      if (event.scope === "all" || event.sessionIds.includes(parentId))
        refresh();
    });
    const unsubscribeStatus = api.subscribeLiveSessionRunStatus(
      (id, status) => {
        statuses.set(id, status);
        setItems((current) =>
          current?.some((item) => item.id === id)
            ? current.map(applyStatus)
            : current,
        );
      },
    );
    return () => {
      active = false;
      unsubscribe();
      unsubscribeStatus();
    };
  }, [api, caller, shouldRead, parentId, revision]);
  useLayoutEffect(() => {
    if (viewingChild) back.current?.focus();
    else if (wasViewingChild.current)
      root.current
        ?.querySelector<HTMLButtonElement>('button[aria-label="Subagents"]')
        ?.focus();
    wasViewingChild.current = viewingChild;
  }, [viewingChild]);
  const candidates =
    child && !items?.some((item) => item.id === child.id)
      ? [child, ...(items ?? [])]
      : (items ?? []);
  const feedback =
    error !== null ? (
      <LoadError
        message={error}
        detailsLabel="Subagent List Error"
        retryIconOnly
        onRetry={() => {
          root.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
          retry((value) => value + 1);
        }}
        retryBusy={loading}
      />
    ) : items === null ? (
      <LoadingIndicator label="Loading Subagents" />
    ) : null;
  return (
    <div
      ref={root}
      className={`managed-subagent-switcher${viewingChild ? " is-viewing-child" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !child)
          return;
        event.stopPropagation();
        onSelect(null);
      }}
    >
      {child ? (
        <SessionSwitcherArrowButton
          ref={back}
          direction={-1}
          label="Back to Caller"
          title="Back to Caller"
          onClick={() => onSelect(null)}
        />
      ) : null}
      <SessionSwitcher
        key={viewingChild ? "child" : "caller"}
        ariaLabel={viewingChild ? "Managed Subagent conversation" : "Subagents"}
        className="concurrent-chat-session-switcher managed-subagent-controls"
        iconTrigger={child ? undefined : <ManagedSubagentIcon />}
        options={candidates.map((item) => {
          const status = getHomeAuxiliarySessionState(item);
          return {
            id: item.id,
            label: item.title,
            sessionRole: "subagent",
            shareTarget: {
              kind: "session",
              sessionKind: "managed",
              sessionId: item.id,
              incarnationId: item.createdAt,
            },
            icon: (
              <CharacterAvatar
                character={{
                  name: item.character ?? item.title,
                  iconPath: item.characterIconPath ?? "",
                }}
                size="tiny"
              />
            ),
            trailing: <MonitorStatusIcon {...status} />,
            status: status.label,
          };
        })}
        selectedId={child?.id ?? ""}
        emptyLabel={child?.title}
        listFeedback={feedback}
        onListOpen={() => setRequested(true)}
        onOptionContextMenu={onShareSessionMenu}
        onSelect={(id) => {
          const item = candidates.find((candidate) => candidate.id === id);
          if (item) onSelect(item);
        }}
        onMove={(direction) => {
          const index = candidates.findIndex((item) => item.id === child?.id);
          if (index >= 0 && candidates.length > 1)
            onSelect(
              candidates[
                (index + direction + candidates.length) % candidates.length
              ],
            );
        }}
      />
    </div>
  );
}
