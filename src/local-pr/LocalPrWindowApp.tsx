import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChatDockSplitter } from "../chat/shell/chat-dock-splitter.js";
import {
  repositoryDisplayLabels,
  repositoryName,
} from "../../src-shared/local-pr/repository-labels.js";
import {
  branchName,
  commentThreads,
  formatAnchor,
  localPrApprovalLabel,
  localPrOpenRowStatusLabel,
  localPrParticipantTitle,
  localPrReviewLabel,
  unifiedReviewRows,
} from "./local-pr-review.js";
import {
  parseUnifiedDiff,
  type UnifiedDiffContentRow,
} from "../../src-shared/file-explorer/unified-diff.js";
import { buildDiffRows } from "../../src-shared/file-explorer/line-diff.js";
import { useVirtualizer } from "@tanstack/react-virtual";
import type {
  LocalPrComment,
  LocalPrData,
  LocalPrDetail,
  LocalPrInput,
  LocalPrOperation,
  LocalPrParticipant,
  LocalPrWindowApi,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  applyLocalPrReviews,
  localPrCommitSchema,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { LocalPrCiRun } from "../../src-shared/local-pr/local-pr-ci-contract.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { ButtonContent } from "../ui/button-content.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { DiffViewer } from "../ui/DiffViewer.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { LocalPrIcon } from "./LocalPrIcon.js";
import { LocalPrConditions } from "./LocalPrConditions.js";
import "./local-pr.css";

const LocalPrCommentBody = lazy(async () => ({
  default: (await import("./LocalPrDescription.js")).LocalPrCommentBody,
}));
const LocalPrDescription = lazy(async () => ({
  default: (await import("./LocalPrDescription.js")).LocalPrDescription,
}));
const LocalPrDescriptionEditor = lazy(async () => ({
  default: (await import("./LocalPrDescription.js")).LocalPrDescriptionEditor,
}));

/** PR 全体の比較と、一つ前の版との差分を区別する。 */
type Mode = "full" | "previous";
/** 選択中の PR に対する概要と変更のタブ。 */
type Tab = "overview" | "changes" | "conditions" | "ci";
const sectionLabels: Record<Tab, string> = {
  overview: "Overview",
  changes: "Changes",
  conditions: "Conditions",
  ci: "CI",
};
const ciStateLabels: Record<LocalPrCiRun["state"], string> = {
  running: "Running",
  stopping: "Stopping",
  succeeded: "Succeeded",
  failed: "Failed",
  canceled: "Canceled",
  timed_out: "Timed Out",
  interrupted: "Interrupted",
};
/** 操作が作用しなかったことが確定している失敗と、結果不明の失敗を区別する。 */
type Failure = { message: string; effect: "none" | "unknown" };

/** 編集開始時に表示していた本文と、保存または再提出の対象を保持する。 */
type DescriptionEdit =
  | { kind: "edit"; prId: string; description: string; version: number }
  | {
      kind: "resubmit";
      prId: string;
      description: string;
      input: LocalPrInput<"pr_submit">;
      title: string;
      targetBranch?: string;
    }
  | {
      kind: "retarget";
      prId: string;
      repositoryId: string;
      description: string;
      expectedVersion: number;
      headCommit: string;
      currentTargetBranch: string;
      recommendedTargetBranch?: string;
      recommendedTargetCommit?: string;
      trigger?: HTMLElement | null;
    };

const prStateLabels: Record<LocalPrDetail["state"], string> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
};
const fileKindLabels: Record<
  LocalPrData<"pr_diff">["files"][number]["kind"],
  string
> = {
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
  renamed: "Renamed",
  copied: "Copied",
  "type-changed": "Type-Changed",
};
const comparisonLabels: Record<Mode, string> = {
  full: "Full",
  previous: "Previous",
};
const dateTimeFormatter = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

/** 保存済みの時刻を表示用に整形し、元の値は変えない。 */
function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateTimeFormatter.format(date);
}

/** 再読み込みに失敗した場合は直近の成功値を保持するが、キーが変わった場合は引き継がない。 */
function useRead<T>(
  key: string,
  load: () => Promise<{ ok: true; data: T } | ({ ok: false } & Failure)>,
  revision: number,
) {
  const [state, setState] = useState<{
    key: string;
    revision: number;
    data: T | null;
    error: Failure | null;
    loading: boolean;
  }>({ key, revision, data: null, error: null, loading: true });
  const pendingUpdates = useRef<Array<(data: T) => T> | null>(null);
  /** 読み取り途中の行更新も、新しく届いた一覧へ適用する。 */
  const update = useCallback(
    (project: (data: T) => T) => {
      pendingUpdates.current?.push(project);
      setState((old) =>
        old.key === key && old.data !== null
          ? { ...old, data: project(old.data) }
          : old,
      );
    },
    [key],
  );
  useEffect(() => {
    let active = true;
    const updates: Array<(data: T) => T> = [];
    pendingUpdates.current = updates;
    setState((old) => ({
      key,
      revision,
      data: old.key === key ? old.data : null,
      error: null,
      loading: true,
    }));
    void load()
      .then((result) => {
        if (!active) return;
        pendingUpdates.current = null;
        setState((old) =>
          result.ok
            ? {
                key,
                revision,
                data: updates.reduce(
                  (data, project) => project(data),
                  result.data,
                ),
                error: null,
                loading: false,
              }
            : {
                key,
                revision,
                data: old.key === key ? old.data : null,
                error: result,
                loading: false,
              },
        );
      })
      .catch((error: unknown) => {
        if (active) {
          pendingUpdates.current = null;
          setState((old) => ({
            key,
            revision,
            data: old.key === key ? old.data : null,
            error: { message: String(error), effect: "unknown" },
            loading: false,
          }));
        }
      });
    return () => {
      active = false;
      pendingUpdates.current = null;
    };
  }, [key, load, revision]);
  return state.key === key
    ? {
        ...state,
        loading: state.loading || state.revision !== revision,
        update,
      }
    : { key, revision, data: null, error: null, loading: true, update };
}

/** 読み込み済みの内容とは独立して、読み取りの失敗を表示する。 */
function ReadState({
  state,
  retry,
  loadingLabel = "Loading Pull Request Data",
}: {
  state: { data?: unknown; loading: boolean; error: Failure | null };
  retry: () => void;
  loadingLabel?: string;
}) {
  return (
    <>
      {state.loading && state.data == null && (
        <LoadingIndicator inline label={loadingLabel} />
      )}
      {state.error && (
        <div className="local-pr-read-error" role="alert">
          <ErrorDetailsButton
            message={state.error.message}
            label="Read Error Details"
          />
          <button
            type="button"
            className="local-pr-icon-control"
            aria-label="Retry"
            title="Retry"
            onClick={retry}
          >
            <span aria-hidden="true">↻</span>
          </button>
        </div>
      )}
    </>
  );
}

/** 操作ラベルの寸法を保ち、変更を開始したボタンを識別する。 */
function ActionButton({
  children,
  disabled,
  onAction,
  ...props
}: Omit<ComponentPropsWithRef<"button">, "onClick" | "aria-busy"> & {
  onAction: () => Promise<unknown> | undefined;
}) {
  const [pending, setPending] = useState(false);
  return (
    <button
      {...props}
      type="button"
      disabled={disabled || pending}
      aria-busy={pending}
      onClick={() => {
        const result = onAction();
        if (result) {
          setPending(true);
          void result.finally(() => setPending(false));
        }
      }}
    >
      <ButtonContent busy={pending}>{children}</ButtonContent>
    </button>
  );
}

/** 全 repo を表示し、Home や通知から開いたときは指定 PR を選択する。 */
export default function LocalPrWindowApp({
  api,
  initialPrId = null,
}: {
  api: LocalPrWindowApi;
  initialPrId?: string | null;
}) {
  const [listRevision, setListRevision] = useState(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const [listReviewRevision, setListReviewRevision] = useState(0);
  const movedRepositories = useRef(new Set<string>());
  const inspectDetail = useRef<string | null>(initialPrId);
  const [contentRevision, setContentRevision] = useState(0);
  /** 明示的な再読込では、編集中でない画面が参照するデータをすべて読み直す。 */
  const refresh = () => {
    setListReviewRevision((value) => value + 1);
    setListRevision((value) => value + 1);
    refreshReview();
    setContentRevision((value) => value + 1);
  };
  /** レビューに使う現在のコミットとマージ先の状態を確認する。 */
  const [selected, setSelected] = useState<string | null>(initialPrId);
  const refreshReview = useCallback(() => {
    inspectDetail.current = selected;
    setDetailRevision((value) => value + 1);
  }, [selected]);
  const [repositoryFilter, setRepositoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("open");
  const [search, setSearch] = useState("");
  const [version, setVersion] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [anchorComment, setAnchorComment] = useState<LocalPrComment | null>(
    null,
  );
  const [creating, setCreating] = useState(false);
  const [listExpanded, setListExpanded] = useState(true);
  const [listWidth, setListWidth] = useState<number>();
  const listDragStart = useRef(272);
  const listPane = useRef<HTMLElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [descriptionEdit, setDescriptionEdit] =
    useState<DescriptionEdit | null>(null);
  const [conditionEditVersion, setConditionEditVersion] = useState<
    number | null
  >(null);
  const [ciPermissions, setCiPermissions] = useState<{
    prId: string;
    version: number;
    headCommit: string;
    trigger: HTMLElement;
  } | null>(null);
  const deferredOpen = useRef<string | null>(null);
  const retargetFallbackFocus = useRef(false);
  const [copyStatus, setCopyStatus] = useState("");
  const listLoad = useCallback(async () => {
    const entries: LocalPrData<"pr_list">["entries"] = [];
    let offset = 0;
    for (;;) {
      const page = await api.execute("pr_list", { offset, limit: 100 });
      if (!page.ok) return page;
      entries.push(...page.data.entries);
      if (!page.data.hasMore)
        return { ok: true as const, data: { entries, hasMore: false } };
      if (page.data.entries.length === 0)
        throw new Error("PR list did not advance.");
      offset += page.data.entries.length;
    }
  }, [api]);
  const list = useRead("list", listLoad, listRevision);
  const updateList = list.update;
  const query = search.trim().toLowerCase();
  const visibleEntries = list.data?.entries.filter(
    (item) =>
      (!repositoryFilter || item.repositoryId === repositoryFilter) &&
      (statusFilter === "all" || item.state === statusFilter) &&
      (!query ||
        item.title.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query)),
  );
  const visibleScope = JSON.stringify(
    visibleEntries
      ?.filter((entry) => entry.state === "open")
      .map(({ id, repositoryId }) => ({ prId: id, repositoryId })) ?? [],
  );
  const listIntent = JSON.stringify([
    listReviewRevision,
    repositoryFilter,
    statusFilter,
    query,
  ]);
  const [inspectionFailure, setInspectionFailure] = useState<{
    intent: string;
    scope: string;
    error: Failure;
  } | null>(null);
  const listError =
    list.error ??
    (inspectionFailure?.intent === listIntent &&
    inspectionFailure.scope === visibleScope
      ? inspectionFailure.error
      : null);
  const inspectedList = useRef<{
    intent: string;
    revision: number;
    visible: Set<string>;
  } | null>(null);
  const selectedRepositoryId = list.data?.entries.find(
    ({ id }) => id === selected,
  )?.repositoryId;
  useEffect(() => {
    if (list.loading) return;
    const moved = movedRepositories.current;
    movedRepositories.current = new Set();
    if (selectedRepositoryId && moved.has(selectedRepositoryId)) {
      refreshReview();
      setContentRevision((value) => value + 1);
    }
    if (!listExpanded) {
      inspectedList.current = null;
      return;
    }
    const previous = inspectedList.current;
    if (!moved.size && previous?.intent === listIntent) return;
    const entries = JSON.parse(
      visibleScope,
    ) as LocalPrInput<"review_prs">["entries"];
    const visible = new Set<string>();
    const newlyVisible = entries.filter((entry) => {
      const key = JSON.stringify([entry.repositoryId, entry.prId]);
      visible.add(key);
      return (
        moved.has(entry.repositoryId) ||
        (previous?.intent !== listIntent && !previous?.visible.has(key))
      );
    });
    inspectedList.current = {
      intent: listIntent,
      revision: listReviewRevision,
      visible,
    };
    setInspectionFailure(null);
    const selection =
      previous?.revision === listReviewRevision ? newlyVisible : entries;
    if (!selection.length) return;
    let active = true;
    /** ほかの表示対象に移った後で、古い照合の失敗を開かない。 */
    const failed = (error: Failure) => {
      if (active)
        setInspectionFailure({
          intent: listIntent,
          scope: visibleScope,
          error,
        });
    };
    void api.execute("review_prs", { entries: selection }).then(
      (result) => {
        if (!result.ok) failed(result);
      },
      (error) => failed({ message: String(error), effect: "none" }),
    );
    return () => {
      active = false;
    };
  }, [
    api,
    listExpanded,
    list.loading,
    listIntent,
    listReviewRevision,
    refreshReview,
    selectedRepositoryId,
    visibleScope,
  ]);
  const repositories = new Map(
    list.data?.entries.map(({ repositoryId, repositoryPath }) => [
      repositoryId,
      repositoryPath,
    ]),
  );
  const repositoryLabels = repositoryDisplayLabels(
    [...repositories].map(([repositoryId, repositoryPath]) => ({
      repositoryId,
      repositoryPath,
    })),
  );
  const detailLoad = useCallback(() => {
    if (!selected) return Promise.resolve({ ok: true as const, data: null });
    const display = inspectDetail.current === selected;
    if (display) inspectDetail.current = null;
    return api.execute("pr_get", {
      prId: selected,
      ...(display ? { reviewMode: "display" } : {}),
    });
  }, [api, selected]);
  const detail = useRead(selected ?? "none", detailLoad, detailRevision);
  const pr = detail.data;
  const currentVersion =
    pr?.versions.find(
      (item) => item.version === (conditionEditVersion ?? version),
    ) ??
    pr?.versions.find((item) => item.version === pr.latestVersion) ??
    null;
  /** 入口にかかわらず、押した時点で表示中の提出版を確認対象にする。 */
  const openCiPermissions = (trigger: HTMLElement) => {
    if (pr && currentVersion)
      setCiPermissions({
        prId: pr.id,
        version: currentVersion.version,
        headCommit: currentVersion.headCommit,
        trigger,
      });
  };
  useEffect(
    () =>
      api.subscribeChanged((change) => {
        if (change.kind === "repository-moved") {
          movedRepositories.current.add(change.repositoryId);
          setListRevision((value) => value + 1);
          return;
        }
        if (change.kind === "metadata") {
          setListRevision((value) => value + 1);
          if (change.prId === selected) {
            setDetailRevision((value) => value + 1);
          }
          return;
        }
        updateList((data) => ({
          ...data,
          entries: applyLocalPrReviews(data.entries, change.entries),
        }));
        if (change.entries.some(({ prId }) => prId === selected))
          setDetailRevision((value) => value + 1);
      }),
    [api, selected, updateList],
  );

  /** 保存は変更通知で反映し、操作が古い状態を検出した場合だけレビューを再確認する。 */
  const run = useCallback(
    async <T extends LocalPrOperation>(
      operation: T,
      input: LocalPrInput<T>,
    ): Promise<LocalPrData<T> | null> => {
      setBusy(true);
      setFailure(null);
      try {
        const result = await api.execute(operation, input);
        if (!result.ok) {
          if (operation !== "approve" || result.code !== "PR_APPROVAL_CANCELED")
            setFailure(result);
          // 結果不明の変更は対象 PR の通知で読み直し、新しいレビュー通知は起こさない。
          if (
            result.effect !== "unknown" &&
            (result.code === "PR_APPROVAL_STALE" ||
              result.code === "VERSION_CHANGED" ||
              result.code === "PR_CHANGED" ||
              result.code === "PR_NOT_OPEN" ||
              result.code === "PR_NOT_CLOSED" ||
              result.code === "TARGET_CHANGED" ||
              result.code === "SOURCE_CHANGED" ||
              result.code === "STACK_TARGET_REQUIRED" ||
              (operation === "pr_submit" &&
                result.code === "BRANCH_NOT_FOUND") ||
              operation === "pr_merge")
          )
            refreshReview();
          return null;
        }
        return result.data;
      } catch (error) {
        setFailure({ message: String(error), effect: "unknown" });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [api, refreshReview],
  );

  /** PR を開いたときは最新版を選択し、一覧の表示状態は変えない。 */
  const selectPr = useCallback((id: string) => {
    deferredOpen.current = null;
    inspectDetail.current = id;
    setDetailRevision((value) => value + 1);
    setCiPermissions(null);
    setDescriptionEdit(null);
    setCopyStatus("");
    setCreating(false);
    setSelected(id);
    setVersion(null);
    setAnchorComment(null);
    setTab("overview");
  }, []);
  /** 編集が終わってから、最後に届いた明示指定を一度だけ開く。 */
  const openDeferredPr = () => {
    const id = deferredOpen.current;
    if (!id) return false;
    selectPr(id);
    return true;
  };
  useEffect(
    () =>
      api.subscribeOpen((id) => {
        // 作成プレビュー内のリンクも同じ Window へ戻るため、入力を閉じずに待たせる。
        if (creating || descriptionEdit || conditionEditVersion !== null)
          deferredOpen.current = id;
        else selectPr(id);
      }),
    [api, creating, descriptionEdit, conditionEditVersion, selectPr],
  );

  return (
    <div
      ref={workspace}
      className={`page-shell session-page local-pr-app${listExpanded ? "" : " is-list-collapsed"}`}
      style={
        listWidth === undefined
          ? undefined
          : ({ "--local-pr-list-width": `${listWidth}px` } as CSSProperties)
      }
    >
      <aside
        ref={listPane}
        id="local-pr-list"
        className="local-pr-list"
        aria-label="Pull Requests"
        hidden={!listExpanded}
      >
        <header className="local-pr-list-toolbar">
          <h1>Pull Requests</h1>
          <div className="session-file-preview-actions">
            <button
              type="button"
              className="local-pr-primary local-pr-icon-control"
              aria-label="New PR"
              title="New PR"
              disabled={creating}
              onClick={() => {
                setDescriptionEdit(null);
                setCreating(true);
                setSelected(null);
                setTab("overview");
              }}
            >
              <LocalPrIcon name="add" />
            </button>
            <button
              aria-label="Reload Pull Requests"
              title="Reload Pull Requests"
              aria-busy={list.loading}
              disabled={list.loading}
              onClick={refresh}
            >
              <ButtonContent
                busy={list.loading}
                busyLabel="Refreshing Pull Requests"
              >
                ↻
              </ButtonContent>
            </button>
          </div>
        </header>
        <div className="local-pr-list-toolbar local-pr-list-search">
          <input
            type="search"
            aria-label="Search PR Title or ID"
            placeholder="Search Title or ID"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {repositories.size > 0 && (
          <div className="local-pr-list-toolbar local-pr-list-filters">
            <select
              aria-label="Repository"
              value={repositoryFilter}
              onChange={(event) => setRepositoryFilter(event.target.value)}
            >
              <option value="">All Repositories</option>
              {[...repositories].map(([repositoryId, repositoryPath]) => (
                <option
                  key={repositoryId}
                  value={repositoryId}
                  title={repositoryPath}
                >
                  {repositoryLabels.get(repositoryId)}
                </option>
              ))}
            </select>
            <select
              aria-label="Pull Request Status"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
            >
              {Object.entries(prStateLabels).map(([state, label]) => (
                <option key={state} value={state}>
                  {label}
                </option>
              ))}
              <option value="all">All Statuses</option>
            </select>
          </div>
        )}
        <div className="local-pr-list-items">
          {visibleEntries?.map((item) => (
            <button
              className="local-pr-list-item"
              aria-current={selected === item.id ? "true" : undefined}
              key={item.id}
              disabled={creating}
              onClick={() => selectPr(item.id)}
            >
              <strong>{item.title}</strong>
              <small className="local-pr-list-repo" title={item.repositoryPath}>
                {repositoryLabels.get(item.repositoryId)}
              </small>
              <span>
                {localPrOpenRowStatusLabel(item) ?? prStateLabels[item.state]} ·
                v{item.latestVersion}
              </span>
            </button>
          ))}
          {!list.loading &&
            !listError &&
            visibleEntries?.length === 0 &&
            (query || repositoryFilter || statusFilter !== "all") && (
              <p role="status">No Matching Pull Requests</p>
            )}
        </div>
        <div className="local-pr-list-feedback">
          <ReadState state={{ ...list, error: listError }} retry={refresh} />
        </div>
      </aside>
      <ChatDockSplitter
        edge="left"
        className="local-pr-list-splitter"
        isPanelExpanded={listExpanded}
        ariaControls="local-pr-list"
        ariaLabel={
          listExpanded
            ? "Collapse Pull Request List"
            : "Expand Pull Request List"
        }
        title={
          listExpanded
            ? "Collapse Pull Request List"
            : "Expand Pull Request List"
        }
        onTogglePanel={() => setListExpanded((expanded) => !expanded)}
        onPointerDown={() => {
          listDragStart.current =
            listPane.current?.clientWidth ?? listWidth ?? 272;
        }}
        onDrag={(_event, delta) => {
          if (listExpanded)
            setListWidth(
              Math.max(
                160,
                Math.min(
                  listDragStart.current + delta.x,
                  (workspace.current?.clientWidth ?? 512) - 240,
                ),
              ),
            );
        }}
        onKeyDown={(event) => {
          if (
            !listExpanded ||
            (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
          )
            return;
          event.preventDefault();
          const width = listPane.current?.clientWidth ?? listWidth ?? 272;
          setListWidth(
            Math.max(
              160,
              Math.min(
                width + (event.key === "ArrowRight" ? 16 : -16),
                (workspace.current?.clientWidth ?? 512) - 240,
              ),
            ),
          );
        }}
      />
      <main className="local-pr-main">
        {creating ? (
          <CreatePr
            api={api}
            run={run}
            busy={busy}
            onCreated={(id) => {
              if (!openDeferredPr()) selectPr(id);
            }}
            onCancel={() => {
              setFailure(null);
              if (!openDeferredPr()) setCreating(false);
            }}
          />
        ) : selected ? (
          <>
            {pr && currentVersion && (
              <>
                <header className="local-pr-header">
                  <div className="local-pr-heading">
                    <h2>{pr.title}</h2>
                    <div className="local-pr-id">
                      <span>PR ID</span>
                      <code>{pr.id}</code>
                      <button
                        type="button"
                        aria-label="Copy Markdown Link"
                        title="Copy Markdown Link"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(
                              pr.markdownLink,
                            );
                            setCopyStatus("Copied");
                          } catch {
                            setCopyStatus("Copy failed");
                          }
                        }}
                      >
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 24 24"
                          focusable="false"
                        >
                          <path d="M8.5 15.5H7A2.5 2.5 0 0 1 4.5 13V7A2.5 2.5 0 0 1 7 4.5h6A2.5 2.5 0 0 1 15.5 7v1.5" />
                          <rect x="8.5" y="8.5" width="11" height="11" rx="3" />
                        </svg>
                      </button>
                      <span role="status">{copyStatus}</span>
                    </div>
                    <div className="local-pr-pr-meta">
                      <ReviewStatus
                        key={`${pr.id}:${currentVersion.version}`}
                        pr={pr}
                        selectedLatest={
                          currentVersion.version === pr.latestVersion
                        }
                        detailFailed={!!detail.error}
                      />
                      <code className="local-pr-repo" title={pr.repositoryPath}>
                        {repositoryLabels.get(pr.repositoryId) ??
                          repositoryName(pr.repositoryPath)}
                      </code>
                      <span
                        title={`${pr.sourceBranch ?? "Detached Head"} → ${currentVersion.targetBranch ?? pr.targetBranch}`}
                      >
                        <code>
                          {branchName(pr.sourceBranch)} →{" "}
                          {branchName(
                            currentVersion.targetBranch ?? pr.targetBranch,
                          )}
                        </code>
                      </span>
                      <div className="local-pr-created-by">
                        <span>Created by</span>
                        <Participant
                          author={pr.createdBy}
                          participant={pr.creator}
                          busy={busy}
                          open={() =>
                            run("open_participant_session", { prId: pr.id })
                          }
                        />
                      </div>
                    </div>
                  </div>
                  <ReviewControls
                    key={pr.id}
                    pr={pr}
                    submission={currentVersion}
                    refresh={refreshReview}
                    refreshing={detail.loading}
                    run={run}
                    busy={busy || detail.loading || !!detail.error}
                    onOpenCiPermissions={openCiPermissions}
                    onSelectVersion={(selectedVersion) => {
                      setAnchorComment(null);
                      setVersion(selectedVersion);
                    }}
                    onResubmit={(input, previousVersionAction) =>
                      setDescriptionEdit({
                        kind: "resubmit",
                        prId: pr.id,
                        description: pr.description,
                        input,
                        title: previousVersionAction ?? "Resubmit Pull Request",
                        targetBranch:
                          input.targetBranch ??
                          (previousVersionAction ? pr.targetBranch : undefined),
                      })
                    }
                    onRetarget={(trigger) => {
                      const latest = pr.versions.find(
                        (item) => item.version === pr.latestVersion,
                      );
                      if (!latest) return;
                      const verifiedParent =
                        pr.review?.state === "parent-merged" &&
                        pr.review.parent?.targetCommit
                          ? pr.review.parent
                          : undefined;
                      retargetFallbackFocus.current = false;
                      setDescriptionEdit({
                        kind: "retarget",
                        prId: pr.id,
                        repositoryId: pr.repositoryId,
                        description: pr.description,
                        expectedVersion: pr.latestVersion,
                        headCommit: latest.headCommit,
                        currentTargetBranch: pr.targetBranch,
                        recommendedTargetBranch: verifiedParent?.targetBranch,
                        recommendedTargetCommit: verifiedParent?.targetCommit,
                        trigger,
                      });
                    }}
                  />
                </header>
                <PrSections
                  key={`${pr.id}:${currentVersion.version}`}
                  api={api}
                  prId={pr.id}
                  version={currentVersion.version}
                  tab={tab}
                  onTabChange={(name) => {
                    if (name !== tab) setAnchorComment(null);
                    setTab(name);
                  }}
                  reloadRevision={contentRevision}
                  run={run}
                  busy={busy}
                  onOpenPermissions={openCiPermissions}
                />
                {ciPermissions?.prId === pr.id && (
                  <CiPermissionsDialog
                    api={api}
                    prId={pr.id}
                    version={ciPermissions.version}
                    headCommit={ciPermissions.headCommit}
                    repositoryPath={pr.repositoryPath}
                    repositoryName={
                      repositoryLabels.get(pr.repositoryId) ??
                      repositoryName(pr.repositoryPath)
                    }
                    run={run}
                    busy={busy}
                    failure={failure}
                    onClose={() => {
                      setCiPermissions(null);
                      if (ciPermissions.trigger.isConnected)
                        ciPermissions.trigger.focus();
                      else document.getElementById("local-pr-ci-tab")?.focus();
                    }}
                  />
                )}
                {tab === "overview" && (
                  <Overview
                    key={`overview:${pr.id}`}
                    api={api}
                    pr={pr}
                    version={currentVersion.version}
                    revision={contentRevision}
                    run={run}
                    busy={busy || detail.loading || !!detail.error}
                    onEditDescription={() =>
                      setDescriptionEdit({
                        kind: "edit",
                        prId: pr.id,
                        description: pr.description,
                        version: pr.latestVersion,
                      })
                    }
                    openAnchor={(comment) => {
                      setAnchorComment(comment);
                      setVersion(comment.version);
                      setTab("changes");
                    }}
                  />
                )}
                {descriptionEdit?.prId === pr.id &&
                  (descriptionEdit.kind === "retarget" ? (
                    <ChangeTargetDialog
                      api={api}
                      pr={pr}
                      target={descriptionEdit}
                      busy={busy}
                      saveDisabled={detail.loading || !!detail.error}
                      failure={failure}
                      onClose={() => {
                        const fallback = retargetFallbackFocus.current;
                        retargetFallbackFocus.current = false;
                        const trigger = descriptionEdit.trigger;
                        setDescriptionEdit(null);
                        if (openDeferredPr()) return;
                        if (!fallback && trigger?.isConnected) trigger.focus();
                        else
                          document
                            .getElementById("local-pr-more-actions")
                            ?.focus();
                      }}
                      onSubmit={async (input) => {
                        const saved = await run("pr_submit", input);
                        if (saved) {
                          setVersion(null);
                          if (
                            saved.review?.state !== "parent-merged" &&
                            saved.review?.state !== "target-missing"
                          )
                            retargetFallbackFocus.current = true;
                        }
                        return !!saved;
                      }}
                    />
                  ) : (
                    <DescriptionDialog
                      api={api}
                      prId={pr.id}
                      description={descriptionEdit.description}
                      title={
                        descriptionEdit.kind === "edit"
                          ? "Edit Description"
                          : descriptionEdit.title
                      }
                      action={
                        descriptionEdit.kind === "edit" ? "Save" : "Resubmit"
                      }
                      targetBranch={
                        descriptionEdit.kind === "resubmit"
                          ? descriptionEdit.targetBranch
                          : undefined
                      }
                      busy={busy}
                      saveDisabled={detail.loading || !!detail.error}
                      failure={failure}
                      onClose={() => {
                        setDescriptionEdit(null);
                        openDeferredPr();
                      }}
                      onSave={async (text, original) => {
                        if (descriptionEdit.kind === "edit")
                          return (
                            text === original ||
                            !!(await run("pr_update_description", {
                              prId: pr.id,
                              expectedVersion: descriptionEdit.version,
                              description: text,
                            }))
                          );

                        const saved = await run("pr_submit", {
                          ...descriptionEdit.input,
                          ...(text !== original ? { description: text } : {}),
                        });
                        if (saved) setVersion(null);
                        return !!saved;
                      }}
                    />
                  ))}
                {tab === "changes" && (
                  <Changes
                    key={`changes:${pr.id}:${currentVersion.version}`}
                    api={api}
                    pr={pr}
                    version={currentVersion.version}
                    revision={contentRevision}
                    run={run}
                    busy={busy || detail.loading || !!detail.error}
                    initialComment={
                      anchorComment?.version === currentVersion.version
                        ? anchorComment
                        : null
                    }
                  />
                )}
                {tab === "conditions" && (
                  <PrConditions
                    key={`conditions:${pr.id}:${currentVersion.version}`}
                    api={api}
                    pr={pr}
                    version={currentVersion.version}
                    revision={contentRevision + detailRevision}
                    disabled={busy || detail.loading || !!detail.error}
                    onEditing={(active, savedVersion) => {
                      setConditionEditVersion(
                        active ? currentVersion.version : null,
                      );
                      if (
                        !active &&
                        !openDeferredPr() &&
                        version !== null &&
                        savedVersion !== undefined &&
                        savedVersion !== version
                      )
                        setVersion(savedVersion);
                    }}
                  />
                )}
              </>
            )}
          </>
        ) : (
          list.data && <div className="local-pr-scroll local-pr-empty" />
        )}
        <div className="local-pr-main-feedback">
          {failure && (
            <div className="app-notification error local-pr-error" role="alert">
              {failure.message}
              {failure.effect === "unknown" &&
                " The result is unknown; refresh before retrying."}{" "}
              <button onClick={() => setFailure(null)}>Dismiss</button>
            </div>
          )}
          {!creating && selected && (
            <ReadState state={detail} retry={refreshReview} />
          )}
        </div>
      </main>
    </div>
  );
}

/** 既存の版選択と変更通知で、参照する条件のスナップショットを切り替える。 */
function PrConditions({
  api,
  pr,
  version,
  revision,
  disabled,
  onEditing,
}: {
  api: LocalPrWindowApi;
  pr: LocalPrDetail;
  version: number;
  revision: number;
  disabled: boolean;
  onEditing: (active: boolean, savedVersion?: number) => void;
}) {
  const [reload, setReload] = useState(0);
  const load = useCallback(
    () => api.execute("pr_conditions_list", { prId: pr.id, version }),
    [api, pr.id, version],
  );
  const state = useRead(`${pr.id}:${version}`, load, revision + reload);
  return (
    <div className="local-pr-scroll">
      <ReadState state={state} retry={() => setReload((value) => value + 1)} />
      {state.data && (
        <LocalPrConditions
          api={api}
          repositoryId={pr.repositoryId}
          data={state.data}
          latestVersion={pr.latestVersion}
          open={pr.state === "open"}
          disabled={disabled || !!state.error || state.loading}
          onEditing={onEditing}
        />
      )}
    </div>
  );
}

const ciTime = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const ciClock = new Intl.DateTimeFormat("en", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const byteFormat = new Intl.NumberFormat("en");
const ciBlankStates = {
  valid: "Not Run",
  unconfigured: "Not Configured",
  invalid: "Invalid Definition",
  unavailable: "Definition Unavailable",
} as const;

/** 実行にかかった時間を比較しやすい長さで表示する。 */
function ciDuration(run: LocalPrCiRun, end: number) {
  const seconds = Math.max(
    0,
    Math.floor((end - Date.parse(run.startedAt)) / 1000),
  );
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** 表示中の実行だけ、実行中の経過時間を更新する。 */
function CiRunStatus({ run }: { run: LocalPrCiRun }) {
  const live = run.state === "running" || run.state === "stopping";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return (
    <div className="local-pr-ci-group local-pr-ci-result">
      <span className="local-pr-status" data-state={run.state}>
        {ciStateLabels[run.state]}
      </span>
      {run.exitCode !== null && <span>Exit Code {run.exitCode}</span>}
      {(run.endedAt || live) && (
        <span>
          {ciDuration(run, run.endedAt ? Date.parse(run.endedAt) : now)}
        </span>
      )}
      {run.endedAt && (
        <time
          dateTime={run.endedAt}
          title={ciTime.format(new Date(run.endedAt))}
        >
          Ended {ciClock.format(new Date(run.endedAt))}
        </time>
      )}
    </div>
  );
}

/** 選択した版のCI状態をタブとログ画面で共有する。 */
function PrSections({
  api,
  prId,
  version,
  tab,
  onTabChange,
  reloadRevision,
  run,
  busy,
  onOpenPermissions,
}: {
  api: LocalPrWindowApi;
  prId: string;
  version: number;
  tab: Tab;
  onTabChange: (tab: Tab) => void;
  reloadRevision: number;
  run: Run;
  busy: boolean;
  onOpenPermissions: (trigger: HTMLElement) => void;
}) {
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<LocalPrCiRun>();
  const selectedId = useRef<string | undefined>(undefined);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => api.subscribeCiChanged(refresh), [api, refresh]);
  const load = useCallback(
    () =>
      api.execute("pr_ci_status", {
        prId,
        version,
        offset,
        ...(selectedId.current ? { runId: selectedId.current } : {}),
      }),
    [api, prId, version, offset],
  );
  const status = useRead("ci", load, revision + reloadRevision);
  const data = status.data;
  const active = data?.activeRun;
  const latest = data?.latestRun ?? (offset === 0 ? data?.runs[0] : undefined);
  const current = selected
    ? (data?.runs.find((item) => item.id === selected.id) ??
      (data?.selectedRun?.id === selected.id ? data.selectedRun : undefined) ??
      (active?.id === selected.id ? active : undefined) ??
      selected)
    : data?.runs[0];
  const choices = [...(data?.runs ?? [])];
  for (const item of [current, active]) {
    if (item && !choices.some(({ id }) => id === item.id))
      choices.unshift(item);
  }
  const tabState = active?.state ?? latest?.state;
  const otherActive = active && active.id !== current?.id ? active : undefined;
  const disabled = busy || status.loading || !!status.error;
  /** 取得済みの実行を選択し、次回の履歴取得でも同じ実行を保持する。 */
  const select = (item: LocalPrCiRun) => {
    selectedId.current = item.id;
    setSelected(item);
  };
  /** Stop は表示場所にかかわらず、渡された実行中のIDを対象にする。 */
  const stop = (item: LocalPrCiRun) => (
    <ActionButton
      className="local-pr-primary"
      disabled={busy || item.state === "stopping"}
      onAction={() => run("pr_ci_cancel", { prId, version, runId: item.id })}
    >
      Stop
    </ActionButton>
  );
  return (
    <>
      <nav
        className="local-pr-tabs session-file-preview-segmented"
        aria-label="PR Sections"
      >
        {(Object.keys(sectionLabels) as Tab[]).map((name) => (
          <button
            key={name}
            id={name === "ci" ? "local-pr-ci-tab" : undefined}
            className={tab === name ? "is-active" : undefined}
            aria-current={tab === name ? "page" : undefined}
            aria-description={
              name === "ci" && tabState ? ciStateLabels[tabState] : undefined
            }
            onClick={() => onTabChange(name)}
          >
            {sectionLabels[name]}
            {name === "ci" && tabState && (
              <span
                aria-hidden="true"
                className="local-pr-status"
                data-state={tabState}
                title={ciStateLabels[tabState]}
              />
            )}
          </button>
        ))}
      </nav>
      {tab === "ci" && (
        <div className="local-pr-ci">
          <ReadState state={status} retry={refresh} loadingLabel="Loading CI" />
          {data && (
            <>
              {otherActive && (
                <div
                  className="local-pr-ci-bar local-pr-ci-active"
                  role="group"
                  aria-label="Active CI Run"
                >
                  <div className="local-pr-ci-group">
                    <CiRunStatus key={otherActive.id} run={otherActive} />
                    <span>
                      Started {ciTime.format(new Date(otherActive.startedAt))}
                    </span>
                  </div>
                  <div className="local-pr-ci-group">
                    <button type="button" onClick={() => select(otherActive)}>
                      View Active
                    </button>
                    {stop(otherActive)}
                  </div>
                </div>
              )}
              <div className="local-pr-ci-bar">
                <div className="local-pr-ci-group">
                  {current && <CiRunStatus key={current.id} run={current} />}
                  {(!current || data.definition.state !== "valid") && (
                    <span>{ciBlankStates[data.definition.state]}</span>
                  )}
                </div>
                <div className="local-pr-ci-group local-pr-ci-controls">
                  {choices.length > 0 && (
                    <div className="local-pr-ci-group local-pr-ci-history">
                      <select
                        aria-label="Run History"
                        value={current?.id ?? ""}
                        onChange={(event) => {
                          const item = choices.find(
                            ({ id }) => id === event.currentTarget.value,
                          );
                          if (item) select(item);
                        }}
                      >
                        {choices.map((item) => (
                          <option value={item.id} key={item.id}>
                            {item.id === latest?.id ? "Latest · " : ""}
                            {ciTime.format(new Date(item.startedAt))} ·{" "}
                            {ciStateLabels[item.state]}
                            {item.endedAt
                              ? ` · ${ciDuration(item, Date.parse(item.endedAt))}`
                              : ""}
                          </option>
                        ))}
                      </select>
                      {(offset > 0 || data.hasMore) && (
                        <>
                          <button
                            className="local-pr-icon-control"
                            aria-label="Newer Runs"
                            title="Newer Runs"
                            disabled={status.loading || !offset}
                            onClick={() => setOffset(offset - 20)}
                          >
                            ‹
                          </button>
                          <button
                            className="local-pr-icon-control"
                            aria-label="Older Runs"
                            title="Older Runs"
                            disabled={status.loading || !data.hasMore}
                            onClick={() => setOffset(offset + 20)}
                          >
                            ›
                          </button>
                        </>
                      )}
                    </div>
                  )}
                  {(current || data.definition.source !== null) && (
                    <>
                      <button
                        type="button"
                        popoverTarget="local-pr-ci-definition"
                      >
                        ci.yml
                      </button>
                      <div
                        className="local-pr-ci-definition"
                        id="local-pr-ci-definition"
                        popover="auto"
                        aria-label="CI Definition"
                      >
                        <strong>.withmate/ci.yml</strong>
                        {current && (
                          <span>
                            {current.shell === "cmd" ? "CMD" : "sh"} ·{" "}
                            {current.timeoutSeconds}s Timeout
                          </span>
                        )}
                        <pre>{current?.source ?? data.definition.source}</pre>
                      </div>
                    </>
                  )}
                  <div className="local-pr-ci-group">
                    {data.definition.state === "valid" && !data.allowed && (
                      <span className="local-pr-warning">Not Allowed</span>
                    )}
                    <button
                      type="button"
                      disabled={data.definition.state !== "valid"}
                      onClick={(event) =>
                        onOpenPermissions(event.currentTarget)
                      }
                    >
                      Permissions…
                    </button>
                  </div>
                  {active ? (
                    !otherActive && stop(active)
                  ) : (
                    <ActionButton
                      className="local-pr-primary"
                      disabled={
                        disabled ||
                        !data.allowed ||
                        data.definition.state !== "valid"
                      }
                      onAction={async () => {
                        const started = await run("pr_ci_run", {
                          prId,
                          version,
                        });
                        if (started) {
                          setOffset(0);
                          select(started);
                        }
                      }}
                    >
                      {latest || current ? "Run Again" : "Run CI"}
                    </ActionButton>
                  )}
                </div>
              </div>
              {(data.definition.error || current?.error) && (
                <div
                  className="local-pr-warning local-pr-ci-errors"
                  role="alert"
                >
                  {data.definition.error && <div>{data.definition.error}</div>}
                  {current?.error && <div>{current.error}</div>}
                </div>
              )}
              {current && (
                <CiLog
                  key={current.id}
                  api={api}
                  prId={prId}
                  version={version}
                  current={current}
                />
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

/** 取得済みログの内容と保存ファイル上の位置。 */
type CiLogRange = LocalPrData<"pr_ci_log">;

/** OSC・CSI等の端末制御を除き、ログの改行は表示用に揃える。 */
function ciLogText(text: string) {
  return text
    .replace(
      /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c|$)|(?:\u001b\[|\u009b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\u001b[ -/]*[@-_]/gu,
      "",
    )
    .replace(/\r\n?/gu, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "");
}

/** 末尾を追う場合は1ページだけ読み、遡るときは表示中の範囲に前のページを足す。 */
function CiLog({
  api,
  prId,
  version,
  current,
}: {
  api: LocalPrWindowApi;
  prId: string;
  version: number;
  current: LocalPrCiRun;
}) {
  const [revision, setRevision] = useState(0);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState<CiLogRange | null>(null);
  const retained = useRef<CiLogRange | null>(null);
  const [earlier, setEarlier] = useState<CiLogRange | null>(null);
  const [readingEarlier, setReadingEarlier] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [wrap, setWrap] = useState(false);
  const [search, setSearch] = useState("");
  const [match, setMatch] = useState(0);
  const [copied, setCopied] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const currentMatch = useRef<HTMLElement>(null);
  const scrollBeforeRead = useRef<{ top: number; height: number } | undefined>(
    undefined,
  );
  const live = current.state === "running" || current.state === "stopping";
  const wasLive = useRef(live);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const read = useCallback(
    (beforeOffset: number | null) =>
      api.execute("pr_ci_log", {
        prId,
        version,
        runId: current.id,
        offset: 0,
        beforeOffset,
      }),
    [api, current.id, prId, version],
  );
  const load = useCallback(async () => {
    const previous = retained.current;
    if (!previous) return read(null);
    let { text, nextOffset } = previous;
    for (;;) {
      const result = await api.execute("pr_ci_log", {
        prId,
        version,
        runId: current.id,
        offset: nextOffset,
      });
      if (!result.ok) return result;
      text += result.data.text;
      if (!result.data.hasMore || result.data.nextOffset === nextOffset) {
        return {
          ok: true as const,
          data: { ...result.data, startOffset: previous.startOffset, text },
        };
      }
      nextOffset = result.data.nextOffset;
    }
  }, [api, current.id, prId, read, version]);
  const tail = useRead("tail", load, revision);
  const displayed =
    held && tail.data?.startOffset !== held.startOffset ? held : tail.data;
  useLayoutEffect(() => {
    retained.current = held ? displayed : null;
  }, [displayed, held]);
  /** 追従を止めた範囲は、再開や終了後も前から読めるよう保持する。 */
  const pause = () => {
    setHeld(held ?? displayed);
    setPaused(true);
  };
  const start = earlier?.startOffset ?? displayed?.startOffset ?? 0;
  const end = displayed?.nextOffset ?? 0;
  const text = useMemo(
    () => ciLogText((earlier?.text ?? "") + (displayed?.text ?? "")),
    [earlier?.text, displayed?.text],
  );
  useEffect(() => {
    if (wasLive.current && !live) refresh();
    wasLive.current = live;
    if (paused || !live) return;
    const timer = window.setInterval(refresh, 1000);
    return () => window.clearInterval(timer);
  }, [live, paused, refresh]);
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (!pane) return;
    const before = scrollBeforeRead.current;
    if (before) {
      pane.scrollTop = before.top + pane.scrollHeight - before.height;
      scrollBeforeRead.current = undefined;
    } else if (!paused) pane.scrollTop = pane.scrollHeight;
  }, [displayed, paused, earlier, wrap]);
  const matches = useMemo(() => {
    if (!search) return [];
    const literal = search.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return [...text.matchAll(new RegExp(literal, "giu"))].map(
      (hit) => hit.index,
    );
  }, [search, text]);
  const matchIndex = matches.length ? match % matches.length : 0;
  useLayoutEffect(() => {
    currentMatch.current?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [search, matchIndex]);
  /** 画面の位置を保持したまま、現在の範囲の直前を読み足す。 */
  const loadEarlier = async () => {
    if (!displayed) return;
    pause();
    setReadingEarlier(true);
    setActionError(undefined);
    try {
      const result = await read(start);
      if (!result.ok) {
        setActionError(result.message);
        return;
      }
      const pane = scroll.current;
      if (pane)
        scrollBeforeRead.current = {
          top: pane.scrollTop,
          height: pane.scrollHeight,
        };
      setEarlier({
        ...result.data,
        text: result.data.text + (earlier?.text ?? ""),
      });
    } catch (error) {
      setActionError(String(error));
    } finally {
      setReadingEarlier(false);
    }
  };
  return (
    <section className="local-pr-ci-log" aria-label="CI Log">
      <div className="local-pr-ci-bar local-pr-ci-log-toolbar">
        <div className="local-pr-ci-group">
          <ActionButton
            disabled={!start || readingEarlier}
            onAction={loadEarlier}
          >
            Load Earlier
          </ActionButton>
          {displayed && end > 0 && (
            <span>
              Bytes {byteFormat.format(start)}–{byteFormat.format(end)}
            </span>
          )}
          {actionError && (
            <ErrorDetailsButton
              message={actionError}
              label="Log Error Details"
            />
          )}
        </div>
        <div className="local-pr-ci-group local-pr-ci-controls">
          <input
            type="search"
            aria-label="Search Loaded Log"
            placeholder="Search loaded"
            value={search}
            onChange={(event) => {
              const query = event.currentTarget.value;
              if (query && displayed) pause();
              setSearch(query);
              setMatch(0);
            }}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.nativeEvent.isComposing ||
                !matches.length
              )
                return;
              event.preventDefault();
              setMatch(
                (matchIndex + (event.shiftKey ? -1 : 1) + matches.length) %
                  matches.length,
              );
            }}
          />
          {search && (
            <div className="local-pr-ci-group">
              <span role="status">
                {matches.length ? matchIndex + 1 : 0}/{matches.length}
              </span>
              <button
                className="local-pr-icon-control"
                aria-label="Previous Match"
                title="Previous Match"
                disabled={matches.length < 2}
                onClick={() =>
                  setMatch((matchIndex + matches.length - 1) % matches.length)
                }
              >
                ‹
              </button>
              <button
                className="local-pr-icon-control"
                aria-label="Next Match"
                title="Next Match"
                disabled={matches.length < 2}
                onClick={() => setMatch((matchIndex + 1) % matches.length)}
              >
                ›
              </button>
            </div>
          )}
          <button
            type="button"
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
          >
            Wrap
          </button>
          <button
            type="button"
            aria-label="Copy Loaded Log"
            disabled={!text}
            onClick={async () => {
              setActionError(undefined);
              setCopied(false);
              try {
                await navigator.clipboard.writeText(text);
                setCopied(true);
              } catch (error) {
                setActionError(String(error));
              }
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            className="local-pr-ci-log-end"
            aria-pressed={live ? !paused : undefined}
            disabled={!displayed || readingEarlier}
            onClick={() => {
              if (!live) {
                const pane = scroll.current;
                if (pane) pane.scrollTop = pane.scrollHeight;
              } else if (!paused) pause();
              else {
                setPaused(false);
                refresh();
              }
            }}
          >
            {live ? "Follow" : "Jump to End"}
          </button>
        </div>
      </div>
      <ReadState state={tail} retry={refresh} loadingLabel="Loading CI Log" />
      <div
        className="local-pr-ci-log-scroll"
        ref={scroll}
        role="region"
        aria-label="Log Output"
        tabIndex={0}
        onScroll={(event) => {
          const pane = event.currentTarget;
          if (
            !paused &&
            displayed &&
            pane.scrollHeight - pane.scrollTop - pane.clientHeight > 16
          )
            pause();
        }}
      >
        {text ? (
          <pre className={wrap ? "is-wrapped" : undefined}>
            {matches.map((index, ordinal) => (
              <Fragment key={index}>
                {text.slice(
                  ordinal ? matches[ordinal - 1] + search.length : 0,
                  index,
                )}
                <mark
                  ref={ordinal === matchIndex ? currentMatch : undefined}
                  className={ordinal === matchIndex ? "is-current" : undefined}
                >
                  {text.slice(index, index + search.length)}
                </mark>
              </Fragment>
            ))}
            {text.slice(
              matches.length ? matches[matches.length - 1] + search.length : 0,
            )}
          </pre>
        ) : (
          displayed && (
            <span className="local-pr-ci-empty">
              {live ? "Waiting for Output" : "No Output"}
            </span>
          )
        )}
      </div>
    </section>
  );
}

/** 固定された比較を表示し、その版と比較側に紐付く下書きアンカーを作成する。 */
function Changes({
  api,
  pr,
  version,
  revision: contentRevision,
  run,
  busy,
  initialComment,
}: {
  api: LocalPrWindowApi;
  pr: LocalPrDetail;
  version: number;
  revision: number;
  run: Run;
  busy: boolean;
  initialComment: LocalPrComment | null;
}) {
  const [mode, setMode] = useState<Mode>(
    initialComment?.anchor?.mode ?? "full",
  );
  const [selectedPath, setPath] = useState(initialComment?.anchor?.path ?? "");
  const [view, setView] = useState<"unified" | "split">("unified");
  const [showComments, setShowComments] = useState(true);
  const [collapsedThreads, setCollapsedThreads] = useState<
    Record<string, boolean>
  >({});
  const [filesExpanded, setFilesExpanded] = useState(true);
  const [filesWidth, setFilesWidth] = useState<number>();
  const filesDragStart = useRef(220);
  const reader = useRef<HTMLDivElement>(null);
  const filesPane = useRef<HTMLElement>(null);
  const [draftAnchor, setDraftAnchor] = useState<NonNullable<
    LocalPrComment["anchor"]
  > | null>(null);
  const [rangeOrigin, setRangeOrigin] = useState<number | null>(null);
  const [rangeError, setRangeError] = useState(false);
  const filesLoad = useCallback(
    () => api.execute("pr_diff", { prId: pr.id, version, mode }),
    [api, pr.id, version, mode],
  );
  const [filesRevision, setFilesRevision] = useState(0);
  const [patchRevision, setPatchRevision] = useState(0);
  const diffScope = JSON.stringify([pr.id, pr.repositoryPath, version, mode]);
  const files = useRead(diffScope, filesLoad, contentRevision + filesRevision);
  const path = selectedPath || files.data?.files[0]?.path || "";
  const selectedFile = files.data?.files.find((file) => file.path === path);
  const selectedRange =
    draftAnchor?.path === path && draftAnchor.mode === mode
      ? draftAnchor
      : null;
  const initialAnchor = initialComment?.anchor;
  const activeAnchor =
    selectedRange ??
    (initialAnchor?.path === path && initialAnchor.mode === mode
      ? initialAnchor
      : null);
  const patchLoad = useCallback(
    () =>
      path
        ? api.execute("pr_diff", { prId: pr.id, version, mode, path })
        : Promise.resolve({ ok: true as const, data: null }),
    [api, pr.id, version, mode, path],
  );
  const patch = useRead(
    `${diffScope}:${path}`,
    patchLoad,
    contentRevision + patchRevision,
  );
  const rows = useMemo(
    () =>
      !patch.data?.patch
        ? []
        : view === "split"
          ? parseUnifiedDiff(patch.data.patch).rows
          : unifiedReviewRows(patch.data.patch),
    [patch.data, view],
  );
  const lineNumbers = useMemo(() => {
    const before = new Set<number>();
    const after = new Set<number>();
    for (const row of rows) {
      if ("text" in row) continue;
      if (row.leftNumber != null) before.add(row.leftNumber);
      if (row.rightNumber != null) after.add(row.rightNumber);
    }
    return { before, after };
  }, [rows]);
  const { fileThreads, lineThreads } = useMemo(() => {
    const fileThreads: CommentThread[] = [];
    const lineThreads = new Map<string, CommentThread[]>();
    for (const thread of commentThreads(
      pr.comments.filter((comment) => comment.version === version),
    )) {
      const anchor = thread.comment.anchor;
      if (anchor?.path !== path || anchor.mode !== mode) continue;
      if (anchor.startLine === null) {
        fileThreads.push(thread);
      } else {
        const key = `${anchor.side}:${anchor.startLine}`;
        const threads = lineThreads.get(key);
        if (threads) threads.push(thread);
        else lineThreads.set(key, [thread]);
      }
    }
    return { fileThreads, lineThreads };
  }, [pr.comments, version, path, mode]);
  const fileRowCount = showComments && fileThreads.length > 0 ? 1 : 0;
  const codeRef = useRef<HTMLDivElement>(null);
  const anchoredView = useRef<typeof view | null>(null);
  const readingRow = useRef<number | "end" | null>(null);
  const [endFollowScope, setEndFollowScope] = useState<string | null>(null);
  // 画面外にある行も、コメント込みの実測高をコードだけの表示に流用しない。
  const rowScope = JSON.stringify([
    pr.id,
    version,
    mode,
    path,
    view,
    showComments,
  ]);
  const getItemKey = useCallback(
    (index: number) => `${rowScope}:${index - fileRowCount}`,
    [rowScope, fileRowCount],
  );
  const virtualRows = useVirtualizer({
    count: rows.length + fileRowCount,
    getItemKey,
    /** 差分行の仮想表示に、現在のコード領域のスクロールを使う。 */
    getScrollElement: () => codeRef.current,
    /** 差分行の描画前に用いる1行の高さの見積もり。 */
    estimateSize: () => 19,
    anchorTo: endFollowScope === rowScope ? "end" : "start",
    useAnimationFrameWithResizeObserver: true,
    overscan: 20,
  });
  const visibleRows = virtualRows.getVirtualItems();
  /** ファイルコメントの有無で仮想行の番号が変わるので、コード上の行を引き継ぐ。 */
  function toggleComments() {
    const code = codeRef.current;
    if (code && code.scrollTop > 0) {
      const item = virtualRows.getVirtualItemForOffset(code.scrollTop);
      if (item)
        readingRow.current = virtualRows.isAtEnd(1)
          ? "end"
          : item.index - fileRowCount;
    }
    setShowComments(!showComments);
  }
  useLayoutEffect(() => {
    const row = readingRow.current;
    readingRow.current = null;
    setEndFollowScope(row === "end" ? rowScope : null);
    if (row === "end") virtualRows.scrollToEnd();
    else if (row !== null)
      virtualRows.scrollToIndex(row + fileRowCount, { align: "start" });
  }, [rowScope, fileRowCount, virtualRows]);
  useLayoutEffect(() => {
    virtualRows.scrollToOffset(0);
  }, [pr.id, version, mode, path, virtualRows]);
  useLayoutEffect(() => {
    // 行ごとの実測を残し、幅が変わっても閲覧中の行より前の差だけを補正する。
    virtualRows.shouldAdjustScrollPositionOnItemSizeChange = (
      item,
      _delta,
      list,
    ) => item.end <= (list.scrollOffset ?? 0);
    const code = codeRef.current;
    const view = code?.ownerDocument.defaultView;
    if (!code || !view?.ResizeObserver) return;
    let width = code.offsetWidth;
    let height = code.clientHeight;
    let tailFrame: number | undefined;
    const observer = new view.ResizeObserver(() => {
      const previousHeight = height;
      height = code.clientHeight;
      // スレッドの開閉でスクロールバーが出入りしても、表示領域の幅変更とは扱わない。
      if (width === code.offsetWidth) return;
      width = code.offsetWidth;
      const offset = virtualRows.scrollOffset ?? 0;
      if (!offset) return;
      // 行の再計測より先に、現在の末尾または行内の位置を確保する。
      if (code.scrollHeight - previousHeight - offset <= 1) {
        // 行の ResizeObserver が次のフレームで更新した実寸に合わせる。
        if (tailFrame !== undefined) view.cancelAnimationFrame(tailFrame);
        tailFrame = view.requestAnimationFrame(() => {
          tailFrame = view.requestAnimationFrame(() =>
            virtualRows.scrollToEnd(),
          );
        });
        return;
      }
      const item = virtualRows.getVirtualItemForOffset(offset);
      if (!item) return;
      const row = code.querySelector<HTMLElement>(
        `[data-index="${item.index}"]`,
      );
      const within = offset - item.start;
      if (row && within >= row.offsetHeight)
        virtualRows.scrollBy(row.offsetHeight - 1 - within);
    });
    observer.observe(code);
    return () => {
      observer.disconnect();
      if (tailFrame !== undefined) view.cancelAnimationFrame(tailFrame);
    };
  }, [path, virtualRows]);
  useEffect(() => {
    if (anchoredView.current === view || !patch.data) return;
    const firstView = anchoredView.current === null;
    anchoredView.current = view;
    if (activeAnchor?.startLine != null) {
      const index = rows.findIndex(
        (row) =>
          !("text" in row) &&
          (activeAnchor.side === "before"
            ? row.leftNumber
            : row.rightNumber) === activeAnchor.startLine,
      );
      if (index >= 0)
        virtualRows.scrollToIndex(index + fileRowCount, { align: "start" });
    }
    if (firstView && activeAnchor)
      codeRef.current?.focus({ preventScroll: true });
  }, [rows, fileRowCount, activeAnchor, patch.data, view, virtualRows]);

  /** 同じ比較側の連続して表示された行だけを範囲にし、省略行をまたぐ選択は拒否する。 */
  function selectLine(side: "before" | "after", line: number, extend: boolean) {
    const first =
      extend &&
      draftAnchor?.path === path &&
      draftAnchor.mode === mode &&
      draftAnchor.side === side
        ? (rangeOrigin ?? line)
        : line;
    const startLine = Math.min(first, line);
    const endLine = Math.max(first, line);
    for (let number = startLine; number <= endLine; number += 1) {
      if (!lineNumbers[side].has(number)) {
        setRangeError(true);
        return;
      }
    }
    setRangeError(false);
    setRangeOrigin(first);
    const anchor = { mode, path, side, startLine, endLine };
    setDraftAnchor(anchor);
    return anchor;
  }

  /** 画面内の選択は変更できるが、Window へ渡した位置はその後更新しない。 */
  function openEditor(anchor: NonNullable<LocalPrComment["anchor"]>) {
    return run("open_comment_editor", { prId: pr.id, version, anchor });
  }

  /** 追加・削除で存在しない側はボタンを作らず、実在する行だけを対象にする。 */
  function renderLineNumber(
    row: UnifiedDiffContentRow,
    side: "before" | "after",
  ) {
    const number = side === "before" ? row.leftNumber : row.rightNumber;
    if (number == null) return <span aria-hidden="true" />;
    const hasComment = lineThreads.has(`${side}:${number}`);
    const label = `Select ${side} line ${number}`;
    const selected =
      selectedRange?.side === side &&
      selectedRange.startLine !== null &&
      selectedRange.endLine !== null &&
      number >= selectedRange.startLine &&
      number <= selectedRange.endLine;
    return (
      <button
        type="button"
        className="local-pr-line-number"
        aria-label={label}
        title={`${label} (Shift to extend selection)`}
        data-has-comment={hasComment ? "true" : undefined}
        aria-pressed={!!selected}
        disabled={busy}
        onClick={(event) => selectLine(side, number, event.shiftKey)}
        onDoubleClick={(event) => {
          const anchor = selectLine(side, number, event.shiftKey);
          if (anchor) void openEditor(anchor);
        }}
      >
        {number}
      </button>
    );
  }

  /** 左右とも同じ行の高さとスクロールを共有し、片側の実在する行の本文だけを表示する。 */
  function renderSplitSide(
    row: UnifiedDiffContentRow,
    side: "before" | "after",
    highlighted: boolean,
  ) {
    const text = side === "before" ? row.leftText : row.rightText;
    const changed = side === "before" ? "delete" : "add";
    return (
      <div
        key={side}
        className={`local-pr-split-side${text !== undefined && (row.kind === changed || row.kind === "modify") ? ` local-pr-row-${changed}` : ""}${highlighted ? " local-pr-row-anchor" : ""}`}
      >
        {renderLineNumber(row, side)}
        {text !== undefined && <pre>{text}</pre>}
      </div>
    );
  }

  /** 行やファイルに所属するスレッドを、Overview と同じカードで表示する。 */
  const renderThreads = (threads: CommentThread[]) =>
    threads.map((thread) => (
      <CommentThreadCard
        key={thread.comment.id}
        {...{ api, thread, run, busy }}
        prId={pr.id}
        revision={contentRevision}
        disclosure={{
          expanded: !collapsedThreads[thread.comment.id],
          /** 個別に開くときは、末尾ではなく見出しから読み続ける。 */
          toggle: () => {
            setEndFollowScope(null);
            setCollapsedThreads((current) => ({
              ...current,
              [thread.comment.id]: !current[thread.comment.id],
            }));
          },
        }}
      />
    ));

  const commentLabel = selectedRange
    ? selectedRange.startLine === selectedRange.endLine
      ? "Comment on Line"
      : "Comment on Lines"
    : "Comment on File";
  return (
    <div
      ref={reader}
      className={`local-pr-changes local-pr-reader${filesExpanded ? "" : " is-files-collapsed"}`}
      style={
        filesWidth === undefined
          ? undefined
          : ({ "--local-pr-files-width": `${filesWidth}px` } as CSSProperties)
      }
    >
      <header className="local-pr-reader-toolbar">
        <div
          className="session-file-preview-segmented"
          role="group"
          aria-label="Diff Comparison"
        >
          <button
            className={mode === "full" ? "is-active" : undefined}
            aria-pressed={mode === "full"}
            onClick={() => {
              setMode("full");
              setPath("");
            }}
          >
            Full Diff
          </button>
          <button
            className={mode === "previous" ? "is-active" : undefined}
            disabled={version === 1}
            aria-pressed={mode === "previous"}
            onClick={() => {
              setMode("previous");
              setPath("");
            }}
          >
            Since Previous
          </button>
        </div>
        <div
          className="session-file-preview-segmented"
          role="group"
          aria-label="Diff Layout"
        >
          <button
            className={view === "unified" ? "is-active" : undefined}
            aria-pressed={view === "unified"}
            onClick={() => setView("unified")}
          >
            Unified
          </button>
          <button
            className={view === "split" ? "is-active" : undefined}
            aria-pressed={view === "split"}
            onClick={() => setView("split")}
          >
            Split
          </button>
        </div>
        <div className="session-file-preview-segmented">
          <button
            type="button"
            className={showComments ? "is-active" : undefined}
            aria-pressed={showComments}
            title={showComments ? "Hide Comments" : "Show Comments"}
            onClick={toggleComments}
          >
            <span aria-hidden="true">✓</span> Show Comments
          </button>
        </div>
        <div className="local-pr-actions local-pr-diff-actions">
          {files.data && (
            <code className="local-pr-revision-range">
              {files.data.beforeCommit.slice(0, 12)} →{" "}
              {files.data.afterCommit.slice(0, 12)}
            </code>
          )}
        </div>
      </header>
      <aside
        ref={filesPane}
        className="local-pr-files"
        id="local-pr-changed-files"
        aria-label="Changed Files"
        hidden={!filesExpanded}
      >
        <ReadState
          state={files}
          retry={() => setFilesRevision((value) => value + 1)}
        />
        {files.data?.files.map((file) => (
          <button
            key={file.path}
            className="local-pr-file"
            aria-current={path === file.path ? "true" : undefined}
            title={file.path}
            onClick={() => setPath(file.path)}
          >
            <span>{file.path}</span>
            <small>
              {fileKindLabels[file.kind]}
              {file.previousPath ? ` · ${file.previousPath}` : ""}
            </small>
          </button>
        ))}
      </aside>
      <ChatDockSplitter
        edge="left"
        className="local-pr-files-splitter"
        isPanelExpanded={filesExpanded}
        ariaControls="local-pr-changed-files"
        ariaLabel={
          filesExpanded ? "Collapse Changed Files" : "Expand Changed Files"
        }
        title={
          filesExpanded ? "Collapse Changed Files" : "Expand Changed Files"
        }
        onTogglePanel={() => setFilesExpanded((expanded) => !expanded)}
        onPointerDown={() => {
          filesDragStart.current = filesPane.current?.clientWidth ?? 220;
        }}
        onDrag={(_event, delta) => {
          if (filesExpanded)
            setFilesWidth(
              Math.max(
                116,
                Math.min(
                  filesDragStart.current + delta.x,
                  reader.current?.clientWidth ?? 600,
                ),
              ),
            );
        }}
        onKeyDown={(event) => {
          if (
            !filesExpanded ||
            (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
          )
            return;
          event.preventDefault();
          const width = filesPane.current?.clientWidth ?? 220;
          setFilesWidth(
            Math.max(116, width + (event.key === "ArrowRight" ? 16 : -16)),
          );
        }}
      />
      <section className="local-pr-diff local-pr-reader-content">
        {path ? (
          <>
            <div className="local-pr-file-toolbar">
              <h3>{path}</h3>
              <button
                type="button"
                className="local-pr-icon-control"
                aria-label={commentLabel}
                title={commentLabel}
                disabled={
                  busy || !selectedFile || (!!selectedRange && rangeError)
                }
                onClick={() =>
                  void openEditor(
                    selectedRange ?? {
                      mode,
                      path,
                      side:
                        selectedFile?.kind === "deleted" ? "before" : "after",
                      startLine: null,
                      endLine: null,
                    },
                  )
                }
              >
                <LocalPrIcon name="comment" />
              </button>
            </div>
            {selectedRange && rangeError && (
              <p role="status" className="local-pr-warning">
                Select a range without gaps in the diff.
              </p>
            )}
            <ReadState
              state={patch}
              retry={() => setPatchRevision((value) => value + 1)}
            />
            {view === "split" && (
              <div className="local-pr-split-heading">
                <span>Before</span>
                <span>After</span>
              </div>
            )}
            <div
              ref={codeRef}
              className="local-pr-code"
              tabIndex={0}
              aria-label={`Diff for ${path}`}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget || event.key !== "End")
                  return;
                event.preventDefault();
                setEndFollowScope(rowScope);
                virtualRows.scrollToEnd();
              }}
            >
              <div
                className="local-pr-code-body"
                style={{ height: virtualRows.getTotalSize() }}
              >
                <div
                  className="local-pr-code-rows"
                  style={{ top: visibleRows[0]?.start ?? 0 }}
                >
                  {visibleRows.map((item) => {
                    const row = rows[item.index - fileRowCount];
                    if (!row)
                      return (
                        <div
                          key={item.key}
                          data-index={item.index}
                          ref={virtualRows.measureElement}
                          className="local-pr-diff-threads"
                        >
                          {renderThreads(fileThreads)}
                        </div>
                      );
                    if ("text" in row)
                      return (
                        <div
                          key={item.key}
                          data-index={item.index}
                          ref={virtualRows.measureElement}
                          className={`local-pr-code-row local-pr-row-${row.kind}`}
                        >
                          <span className="local-pr-code-metadata">
                            {row.text}
                          </span>
                        </div>
                      );
                    const anchor = activeAnchor;
                    const line =
                      anchor?.side === "before"
                        ? row.leftNumber
                        : row.rightNumber;
                    const matched =
                      anchor &&
                      anchor.startLine !== null &&
                      anchor.endLine !== null &&
                      line !== undefined &&
                      line >= anchor.startLine &&
                      line <= anchor.endLine;
                    const before = lineThreads.get(`before:${row.leftNumber}`);
                    const after = lineThreads.get(`after:${row.rightNumber}`);
                    return (
                      <div
                        key={item.key}
                        data-index={item.index}
                        ref={virtualRows.measureElement}
                      >
                        <div
                          data-anchor-start={
                            matched && line === anchor?.startLine
                              ? "true"
                              : undefined
                          }
                          className={`local-pr-code-row${view === "split" ? " local-pr-split-row" : ` local-pr-row-${row.kind}`}${matched && view === "unified" ? " local-pr-row-anchor" : ""}`}
                        >
                          {view === "split" ? (
                            <>
                              {renderSplitSide(
                                row,
                                "before",
                                !!matched && anchor?.side === "before",
                              )}
                              {renderSplitSide(
                                row,
                                "after",
                                !!matched && anchor?.side === "after",
                              )}
                            </>
                          ) : (
                            <>
                              {renderLineNumber(row, "before")}
                              {renderLineNumber(row, "after")}
                              <pre className="local-pr-unified-text">
                                <span>
                                  {row.kind === "add"
                                    ? "+"
                                    : row.kind === "delete"
                                      ? "−"
                                      : " "}{" "}
                                </span>
                                <span>
                                  {row.rightText ?? row.leftText ?? ""}
                                </span>
                              </pre>
                            </>
                          )}
                        </div>
                        {showComments && (before || after) && (
                          <div
                            className={`local-pr-diff-threads${view === "split" ? " local-pr-split-row" : ""}`}
                          >
                            {before && (
                              <div className="local-pr-diff-before">
                                {renderThreads(before)}
                              </div>
                            )}
                            {after && (
                              <div className="local-pr-diff-after">
                                {renderThreads(after)}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
              {patch.data && patch.data.patch === null && (
                <p>Patch unavailable for this file.</p>
              )}
            </div>
          </>
        ) : files.data ? (
          <p>No changed files.</p>
        ) : null}
      </section>
    </div>
  );
}

/** PR 操作ごとの入力と結果を対応させ、失敗を呼び出し元へ null として返す実行口。 */
type Run = <T extends LocalPrOperation>(
  operation: T,
  input: LocalPrInput<T>,
) => Promise<LocalPrData<T> | null>;

/** 明示的に指定したブランチの先端から、作業ツリーを変えずに PR を作成する。 */
function CreatePr({
  api,
  run,
  busy,
  onCreated,
  onCancel,
}: {
  api: LocalPrWindowApi;
  run: Run;
  busy: boolean;
  onCreated: (id: string) => void;
  onCancel: () => void;
}) {
  const form = useRef<HTMLElement>(null);
  const [retry, setRetry] = useState(0);
  const [repositoryPath, setRepositoryPath] = useState("");
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const branchesLoad = useCallback(
    () =>
      loadedPath === null
        ? Promise.resolve({ ok: true as const, data: null })
        : api.execute("pr_branches", {
            repositoryPath: loadedPath || undefined,
          }),
    [api, loadedPath],
  );
  const branches = useRead(loadedPath ?? "none", branchesLoad, retry);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [headCommit, setHeadCommit] = useState("");
  const targetRef = branches.data?.branches.find(
    (branch) => branch.ref === target,
  );
  return (
    <section ref={form} className="local-pr-form">
      <h2>New Pull Request</h2>
      <label>
        Repository Path
        <input
          value={repositoryPath}
          maxLength={32768}
          onChange={(e) => setRepositoryPath(e.target.value)}
        />
      </label>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setLoadedPath(repositoryPath.trim());
          setSource("");
          setTarget("");
          setHeadCommit("");
          setRetry((n) => n + 1);
        }}
      >
        Load Branches
      </button>
      <ReadState state={branches} retry={() => setRetry((n) => n + 1)} />
      <label>
        Title
        <input
          value={title}
          maxLength={200}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <Suspense fallback={<LoadingIndicator inline label="Loading" />}>
        <LocalPrDescriptionEditor
          api={api}
          text={description}
          onChange={setDescription}
          disabled={busy}
          onAttachmentBusy={setAttachmentBusy}
        />
      </Suspense>
      <label>
        Source Branch
        <select
          value={source}
          onChange={(e) => {
            const ref = e.target.value;
            setSource(ref);
            setHeadCommit(
              branches.data?.branches.find((item) => item.ref === ref)
                ?.commit ?? "",
            );
          }}
        >
          <option value="">Detached Head</option>
          {branches.data?.branches.map((b) => (
            <option key={b.ref} value={b.ref}>
              {branchName(b.ref)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Head Commit
        <input
          value={headCommit}
          maxLength={64}
          onChange={(e) => setHeadCommit(e.target.value)}
        />
      </label>
      <label>
        Target Branch
        <select value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Select Branch</option>
          {branches.data?.branches.map((b) => (
            <option key={b.ref} value={b.ref}>
              {branchName(b.ref)}
            </option>
          ))}
        </select>
      </label>
      <div className="local-pr-actions local-pr-create-actions">
        <button
          type="button"
          disabled={busy || attachmentBusy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <ActionButton
          className="local-pr-primary"
          disabled={
            busy ||
            attachmentBusy ||
            branches.loading ||
            !!branches.error ||
            loadedPath !== repositoryPath.trim() ||
            !title.trim() ||
            !targetRef ||
            !localPrCommitSchema.safeParse(headCommit.trim()).success
          }
          onAction={() =>
            targetRef && loadedPath !== null
              ? run("pr_create", {
                  title,
                  description,
                  ...(loadedPath ? { repositoryPath: loadedPath } : {}),
                  headCommit: headCommit.trim(),
                  ...(source ? { sourceBranch: source } : {}),
                  targetBranch: targetRef.ref,
                  expectedTargetCommit: targetRef.commit,
                }).then((result) => {
                  if (result && form.current) onCreated(result.id);
                })
              : undefined
          }
        >
          Create PR
        </ActionButton>
      </div>
    </section>
  );
}

/** 操作を押せない場合も、理由と対象の作業ツリーは状態アイコンから確認できる。 */
function ReviewStatus({
  pr,
  selectedLatest,
  detailFailed,
}: {
  pr: LocalPrDetail;
  selectedLatest: boolean;
  detailFailed: boolean;
}) {
  if (pr.state !== "open")
    return (
      <span className="local-pr-status" data-state={pr.state}>
        {prStateLabels[pr.state]}
      </span>
    );

  const review = selectedLatest && !detailFailed ? pr.review : undefined;
  const mergeState = detailFailed
    ? "unavailable"
    : (pr.mergeAvailability?.state ?? "unavailable");
  const worktree = detailFailed
    ? undefined
    : pr.mergeAvailability?.worktreePath;
  const mergeIssue = {
    ready: null,
    conflict: "Unresolved Conflicts",
    "merge-in-progress": "Merge in Progress",
    "operation-in-progress": "Git Operation in Progress",
    dirty: "Uncommitted Changes",
    "unsupported-index": "Unsupported Git Index",
    "worktree-unavailable": "Worktree Unavailable",
    "target-changed": "Worktree Changed",
    "already-included": null,
    unavailable:
      detailFailed || review?.state === "unavailable"
        ? null
        : "Worktree Status Unavailable",
  }[mergeState];
  const showMergeIssue =
    selectedLatest &&
    mergeIssue &&
    (review?.approvalTarget || worktree || mergeState === "target-changed");
  const labels = [
    !selectedLatest
      ? "Previous Submission"
      : review
        ? localPrReviewLabel(review)
        : "Review Unavailable",
  ];
  if (selectedLatest && !detailFailed && pr.approval && !review?.approved)
    labels.push("Stale Approval");
  if (review?.approved && review.state === "prediction-unavailable")
    labels.push("Prediction Unavailable");
  if (showMergeIssue) labels.push(mergeIssue);
  const waiting = review?.state === "parent-pending" && labels.length === 1;
  const neutral =
    !selectedLatest ||
    waiting ||
    (labels.length === 1 &&
      (review?.approved === true ||
        review?.state === "reviewable" ||
        review?.state === "already-included"));

  return (
    <span className="local-pr-review-status">
      <ErrorDetailsButton
        label={`Review Status: ${labels.join(", ")}`}
        message={[
          ...labels,
          ...(review?.state === "parent-ambiguous" && review.parent
            ? ["Resubmit this PR to use the replacement parent."]
            : []),
          ...(showMergeIssue && worktree ? [worktree] : []),
        ].join("\n")}
        neutral={neutral}
        icon={waiting ? <LocalPrIcon name="clock" /> : undefined}
      />
      <span className="local-pr-status" data-state={pr.state}>
        {prStateLabels[pr.state]}
      </span>
      {selectedLatest && !detailFailed && (
        <span>
          {localPrApprovalLabel(pr.approvalRequest, review?.approved)}
        </span>
      )}
      <span className="sr-only" role="status">
        {showMergeIssue ? mergeIssue : null}
      </span>
    </span>
  );
}

/** 選択中の版と、タブを切り替えても使えるレビュー操作を表示する。 */
function ReviewControls({
  pr,
  submission,
  refresh,
  refreshing,
  run,
  busy,
  onOpenCiPermissions,
  onSelectVersion,
  onResubmit,
  onRetarget,
}: {
  pr: LocalPrDetail;
  submission: LocalPrDetail["versions"][number];
  refresh: () => void;
  refreshing: boolean;
  run: Run;
  busy: boolean;
  onOpenCiPermissions: (trigger: HTMLElement) => void;
  onSelectVersion: (version: number) => void;
  onResubmit: (
    input: LocalPrInput<"pr_submit">,
    previousVersionAction?: string,
  ) => void;
  onRetarget: (trigger: HTMLElement | null) => void;
}) {
  const open = pr.state === "open";
  const [confirmClose, setConfirmClose] = useState(false);
  const confirmationButton = useRef<HTMLButtonElement>(null);
  const triggerButton = useRef<HTMLButtonElement | null>(null);
  const detailsToggle = useRef<HTMLElement>(null);
  useEffect(() => {
    if (confirmClose) confirmationButton.current?.focus();
  }, [confirmClose]);
  const latest = pr.versions.find((v) => v.version === pr.latestVersion);
  const selectedLatest = submission.version === pr.latestVersion;
  const review = pr.review;
  const approvalTarget = review?.approvalTarget;
  const isApproved = selectedLatest && review?.approved === true;
  const currentSource = review?.sourceCommit;
  const submitBase =
    open &&
    latest &&
    pr.currentTargetCommit &&
    (!pr.sourceBranch || currentSource) &&
    review?.state !== "unavailable" &&
    review?.state !== "parent-merged"
      ? {
          prId: pr.id,
          expectedVersion: pr.latestVersion,
          expectedTargetCommit: pr.currentTargetCommit,
        }
      : null;
  const reviewedSubmit =
    submitBase &&
    latest &&
    review?.state !== "already-included" &&
    (submitBase.expectedTargetCommit !== latest.targetCommit ||
      (currentSource &&
        currentSource !== (latest.sourceCommit ?? latest.headCommit)) ||
      (review?.state === "parent-ambiguous" && review.parent) ||
      (review?.state === "history-changed" &&
        pr.approval &&
        pr.approval.targetCommit !== latest.targetCommit))
      ? { ...submitBase, headCommit: latest.headCommit }
      : null;
  const newSubmit =
    submitBase && latest && currentSource && currentSource !== latest.headCommit
      ? {
          ...submitBase,
          headCommit: currentSource,
          expectedSourceCommit: currentSource,
        }
      : null;
  const primaryRetarget =
    open &&
    selectedLatest &&
    (review?.state === "parent-merged" || review?.state === "target-missing");
  const approval = pr.approval;
  const submitInMenu = !!approvalTarget || review?.state === "merge-conflict";
  const primarySubmit =
    selectedLatest && !submitInMenu ? (newSubmit ?? reviewedSubmit) : null;
  const reviewedSubmitLabel = selectedLatest
    ? "Resubmit Reviewed Changes"
    : `Resubmit Reviewed Changes (v${pr.latestVersion})`;
  const newSubmitLabel = selectedLatest
    ? "Submit New Changes"
    : `Submit New Changes (from v${pr.latestVersion})`;
  return (
    <div
      className="local-pr-review-bar"
      role="group"
      aria-label="Review and Merge"
    >
      <select
        aria-label="Version"
        value={submission.version}
        onChange={(event) => onSelectVersion(Number(event.target.value))}
      >
        {pr.versions.map((item) => (
          <option key={item.version} value={item.version}>
            v{item.version}
            {item.version === pr.latestVersion ? " (Latest)" : ""}
          </option>
        ))}
      </select>
      {open && (
        <ActionButton
          className="local-pr-primary local-pr-review-action"
          disabled={
            busy ||
            !selectedLatest ||
            !approvalTarget ||
            (isApproved && pr.mergeAvailability?.state !== "ready")
          }
          onAction={() =>
            !selectedLatest || !approvalTarget
              ? undefined
              : isApproved
                ? run("pr_merge", {
                    prId: pr.id,
                    version: submission.version,
                    expectedTargetCommit: approvalTarget.targetCommit,
                  })
                : run("approve", {
                    ...approvalTarget,
                    expectedRepositoryPath: pr.repositoryPath,
                  })
          }
          key={isApproved ? "merge" : "approve"}
        >
          {isApproved ? "Merge" : "Approve"}
        </ActionButton>
      )}
      {open && (
        <button
          type="button"
          className="local-pr-icon-control"
          aria-label="Refresh Git Status"
          title="Refresh Git Status"
          disabled={refreshing || !selectedLatest}
          onClick={refresh}
        >
          <span aria-hidden="true">↻</span>
        </button>
      )}
      {primaryRetarget && (
        <button
          type="button"
          className="local-pr-primary"
          disabled={busy || !latest}
          onClick={(event) => onRetarget(event.currentTarget)}
        >
          Change Target
        </button>
      )}
      {primarySubmit && (
        <button
          className="local-pr-primary"
          disabled={busy}
          onClick={() => onResubmit(primarySubmit)}
        >
          {newSubmit ? "Submit New Changes" : "Resubmit Reviewed Changes"}
        </button>
      )}
      <details
        className="local-pr-review-details"
        onToggle={(event) => {
          if (!event.currentTarget.open) setConfirmClose(false);
        }}
        onBlur={(event) => {
          if (
            !confirmClose &&
            !event.currentTarget.contains(event.relatedTarget)
          )
            event.currentTarget.open = false;
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            !confirmClose &&
            event.currentTarget.open
          ) {
            event.stopPropagation();
            event.currentTarget.open = false;
            detailsToggle.current?.focus();
          }
        }}
      >
        <summary
          id="local-pr-more-actions"
          ref={detailsToggle}
          className="local-pr-icon-control"
          aria-label="More Actions"
          title="More Actions"
        >
          <LocalPrIcon name="more" />
        </summary>
        <div className="local-pr-review-details-content">
          <div className="local-pr-actions">
            {open && (
              <>
                <ActionButton
                  disabled={
                    busy ||
                    !selectedLatest ||
                    pr.approvalRequest === "awaiting-approval"
                  }
                  onAction={() =>
                    run("pr_request_approval", {
                      prId: pr.id,
                      version: submission.version,
                    })
                  }
                >
                  Request Approval
                </ActionButton>
                <ActionButton
                  disabled={busy || !approval}
                  onAction={() =>
                    approval
                      ? run("revoke", {
                          prId: approval.prId,
                          version: approval.version,
                          headCommit: approval.headCommit,
                          targetCommit: approval.targetCommit,
                        })
                      : undefined
                  }
                >
                  {!selectedLatest && approval
                    ? `Revoke Approval (v${approval.version})`
                    : "Revoke Approval"}
                </ActionButton>
                {!primaryRetarget && (
                  <button
                    type="button"
                    disabled={busy || !selectedLatest || !latest}
                    onClick={(event) => {
                      const menu = event.currentTarget.closest("details");
                      if (menu) menu.open = false;
                      onRetarget(detailsToggle.current);
                    }}
                  >
                    Change Target
                  </button>
                )}
                {reviewedSubmit && reviewedSubmit !== primarySubmit && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onResubmit(
                        reviewedSubmit,
                        selectedLatest ? undefined : reviewedSubmitLabel,
                      )
                    }
                  >
                    {reviewedSubmitLabel}
                  </button>
                )}
                {newSubmit && newSubmit !== primarySubmit && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onResubmit(
                        newSubmit,
                        selectedLatest ? undefined : newSubmitLabel,
                      )
                    }
                  >
                    {newSubmitLabel}
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={(event) => {
                    triggerButton.current = event.currentTarget;
                    setConfirmClose(true);
                  }}
                >
                  Close PR
                </button>
              </>
            )}
            {pr.state === "closed" && (
              <ActionButton
                disabled={busy || !selectedLatest}
                onAction={() =>
                  run("pr_reopen", {
                    prId: pr.id,
                    version: submission.version,
                  }).then((result) => {
                    if (!result) return;
                    const trigger = detailsToggle.current;
                    const menu = trigger?.closest("details");
                    if (menu) menu.open = false;
                    trigger?.focus();
                  })
                }
              >
                Reopen PR
              </ActionButton>
            )}
            <button
              type="button"
              onClick={(event) => {
                const menu = event.currentTarget.closest("details");
                if (menu) menu.open = false;
                if (detailsToggle.current)
                  onOpenCiPermissions(detailsToggle.current);
              }}
            >
              CI Definition Permissions…
            </button>
          </div>
          {open && confirmClose && (
            <div
              className="local-pr-confirm"
              role="group"
              aria-label="Confirm Action"
              onKeyDown={(event) => {
                if (event.key === "Escape" && !busy) {
                  setConfirmClose(false);
                  triggerButton.current?.focus();
                }
              }}
            >
              <p>Close {pr.title} without merging?</p>
              <ActionButton
                ref={confirmationButton}
                disabled={busy}
                onAction={() =>
                  run("pr_close", {
                    prId: pr.id,
                    version: pr.latestVersion,
                  }).then((result) => {
                    if (result) {
                      setConfirmClose(false);
                      triggerButton.current?.focus();
                    }
                  })
                }
              >
                Confirm Close
              </ActionButton>{" "}
              <button
                disabled={busy}
                onClick={() => {
                  setConfirmClose(false);
                  triggerButton.current?.focus();
                }}
              >
                Cancel
              </button>
            </div>
          )}
          <dl className="local-pr-commit-list">
            <dt>Submitted</dt>
            <dd>{formatDateTime(submission.submittedAt)}</dd>
            <dt>Head</dt>
            <dd>
              <code>{submission.headCommit}</code>
            </dd>
            <dt>Target</dt>
            <dd>
              <code>{submission.targetCommit}</code>
            </dd>
            {selectedLatest &&
              approvalTarget &&
              approvalTarget.targetCommit !== submission.targetCommit && (
                <>
                  <dt>Effective Target</dt>
                  <dd>
                    <code>{approvalTarget.targetCommit}</code>
                  </dd>
                </>
              )}
            <dt>Merge Base</dt>
            <dd>
              <code>{submission.mergeBaseCommit}</code>
            </dd>
          </dl>
        </div>
      </details>
    </div>
  );
}

/** 開いた時点のPR・提出版について確認し、別の定義に許可が移るのを防ぐ。 */
function CiPermissionsDialog({
  api,
  prId,
  version,
  headCommit,
  repositoryPath,
  repositoryName,
  run,
  busy,
  failure,
  onClose,
}: {
  api: LocalPrWindowApi;
  prId: string;
  version: number;
  headCommit: string;
  repositoryPath: string;
  repositoryName: string;
  run: Run;
  busy: boolean;
  failure: Failure | null;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [revision, setRevision] = useState(0);
  const [attempted, setAttempted] = useState(false);
  const [showDefinition, setShowDefinition] = useState(false);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const load = useCallback(
    () => api.execute("pr_ci_permission_review", { prId, version }),
    [api, prId, version],
  );
  const status = useRead(
    `${prId}:${version}:${headCommit}:${repositoryPath}`,
    load,
    revision,
  );
  const targetMatches = status.data?.headCommit === headCommit;
  const permission = targetMatches ? status.data?.permission : null;
  const operationFailure = attempted ? failure : null;
  const definitionIssue =
    targetMatches && !permission && status.data
      ? (status.data.definition.error ??
        ciBlankStates[status.data.definition.state])
      : null;
  const previous = permission?.previous?.source;
  const current = targetMatches ? status.data?.definition.source : null;
  const diffRows = useMemo(
    () =>
      previous !== undefined && current != null
        ? buildDiffRows(previous, current)
        : null,
    [previous, current],
  );
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="local-pr-dialog local-pr-ci-permissions-dialog"
      aria-labelledby="local-pr-ci-permissions-title"
      onClose={onClose}
    >
      <h3 id="local-pr-ci-permissions-title">CI Definition Permissions</h3>
      <div className="local-pr-ci-group local-pr-ci-permission-target">
        <strong>{repositoryName}</strong>
        <span>v{version}</span>
        <code title={headCommit}>{headCommit.slice(0, 12)}</code>
        <code>.withmate/ci.yml</code>
      </div>
      <ReadState
        state={status}
        retry={refresh}
        loadingLabel="Loading CI Definition Permissions"
      />
      {status.data && !targetMatches && (
        <p className="local-pr-warning" role="alert">
          Submitted Version Changed
        </p>
      )}
      {definitionIssue && definitionIssue !== operationFailure?.message && (
        <p className="local-pr-warning" role="status">
          {definitionIssue}
        </p>
      )}
      {diffRows && (
        <div
          className="session-file-preview-segmented"
          role="group"
          aria-label="CI Definition Review"
        >
          <button
            type="button"
            className={!showDefinition ? "is-active" : undefined}
            aria-pressed={!showDefinition}
            onClick={() => setShowDefinition(false)}
          >
            Changes
          </button>
          <button
            type="button"
            className={showDefinition ? "is-active" : undefined}
            aria-pressed={showDefinition}
            onClick={() => setShowDefinition(true)}
          >
            Definition
          </button>
        </div>
      )}
      {diffRows && !showDefinition ? (
        <div className="local-pr-ci-permission-diff">
          <DiffViewer
            file={{
              path: ".withmate/ci.yml",
              kind: "edit",
              summary: "CI Definition",
              diffRows,
            }}
          />
        </div>
      ) : current !== null && current !== undefined ? (
        <pre className="local-pr-ci-permission-source" tabIndex={0}>
          {current}
        </pre>
      ) : null}
      {operationFailure && (
        <p className="local-pr-warning" role="alert">
          {operationFailure.message}
        </p>
      )}
      <div className="local-pr-actions">
        {permission && (
          <label className="local-pr-ci-permission-toggle">
            <input
              type="checkbox"
              checked={permission.allowed}
              disabled={busy || status.loading || !!status.error}
              onChange={(event) => {
                setAttempted(true);
                void run("pr_ci_set_permission", {
                  prId,
                  version,
                  headCommit,
                  blobId: permission.blobId,
                  previousBlobId: permission.previous?.blobId ?? null,
                  allowed: event.currentTarget.checked,
                }).finally(refresh);
              }}
            />
            Allow CI with Your OS Permissions
          </label>
        )}
        <button type="button" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  );
}

/** 実在するローカルブランチから新しい宛先を選び、提出済み head を変えずに新版として記録する。 */
function ChangeTargetDialog({
  api,
  pr,
  target,
  busy,
  saveDisabled,
  failure,
  onClose,
  onSubmit,
}: {
  api: LocalPrWindowApi;
  pr: LocalPrDetail;
  target: Extract<DescriptionEdit, { kind: "retarget" }>;
  busy: boolean;
  saveDisabled: boolean;
  failure: Failure | null;
  onClose: () => void;
  onSubmit: (input: LocalPrInput<"pr_submit">) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const initialActive = useRef<Element | null>(null);
  const focusedSelect = useRef(false);
  const [original] = useState(target.description);
  const [text, setText] = useState(target.description);
  const [attaching, setAttaching] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [branchRevision, setBranchRevision] = useState(0);
  const [selectedTarget, setSelectedTarget] = useState<string | null>(null);
  const branchesLoad = useCallback(
    () => api.execute("pr_branches", { repositoryPath: pr.repositoryPath }),
    [api, pr.repositoryPath],
  );
  const branches = useRead(
    `${pr.id}:${pr.repositoryId}:${pr.repositoryPath}`,
    branchesLoad,
    branchRevision,
  );
  const latestVersion = pr.versions.find(
    (item) => item.version === pr.latestVersion,
  );
  const prChanged =
    pr.id !== target.prId ||
    pr.state !== "open" ||
    pr.latestVersion !== target.expectedVersion ||
    pr.targetBranch !== target.currentTargetBranch ||
    pr.repositoryId !== target.repositoryId ||
    latestVersion?.headCommit !== target.headCommit;
  const repositoryMatches =
    !!branches.data && branches.data.repositoryId === pr.repositoryId;
  const branchList = useMemo(
    () => (branches.data && repositoryMatches ? branches.data.branches : []),
    [repositoryMatches, branches.data],
  );
  const recommended = target.recommendedTargetBranch;
  const recommendedCommit = target.recommendedTargetCommit;
  const recommendedAvailable =
    !!recommended &&
    !!recommendedCommit &&
    recommended !== target.currentTargetBranch &&
    branchList.some(
      (branch) =>
        branch.ref === recommended && branch.commit === recommendedCommit,
    );
  const effectiveTarget =
    selectedTarget !== null
      ? selectedTarget
      : recommendedAvailable
        ? recommended
        : "";
  const selectedBranch =
    branchList.find(
      (branch) =>
        branch.ref === effectiveTarget &&
        branch.ref !== target.currentTargetBranch,
    ) ?? null;
  useEffect(() => {
    if (
      !branches.loading &&
      repositoryMatches &&
      selectedTarget &&
      !branchList.some(
        (branch) =>
          branch.ref === selectedTarget &&
          branch.ref !== target.currentTargetBranch,
      )
    ) {
      setSelectedTarget("");
    }
  }, [
    branches.loading,
    repositoryMatches,
    selectedTarget,
    branchList,
    target.currentTargetBranch,
  ]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element && !element.open) {
      element.showModal();
      initialActive.current = element.ownerDocument.activeElement;
    }
  }, []);
  useEffect(() => {
    if (
      focusedSelect.current ||
      branches.loading ||
      !repositoryMatches ||
      prChanged ||
      busy ||
      saveDisabled
    )
      return;
    focusedSelect.current = true;
    const select = selectRef.current;
    const owner = select?.ownerDocument;
    const active = owner?.activeElement;
    if (
      select &&
      (!active ||
        active === owner?.body ||
        active === dialog.current ||
        active === initialActive.current)
    )
      select.focus();
  }, [branches.loading, repositoryMatches, prChanged, busy, saveDisabled]);
  return (
    <dialog
      ref={dialog}
      className="local-pr-dialog"
      aria-labelledby="local-pr-change-target-dialog-title"
      onClose={onClose}
      onCancel={(event) => {
        if (busy || attaching) event.preventDefault();
      }}
    >
      <h3 id="local-pr-change-target-dialog-title">Change Target</h3>
      <div className="local-pr-target-current">
        Current Target <code>{branchName(target.currentTargetBranch)}</code>
      </div>
      <div className="local-pr-target-picker">
        <label>
          Target Branch
          <select
            ref={selectRef}
            value={selectedBranch ? selectedBranch.ref : ""}
            disabled={
              busy ||
              saveDisabled ||
              prChanged ||
              branches.loading ||
              !repositoryMatches
            }
            onChange={(event) => {
              setSelectedTarget(event.currentTarget.value);
              setAttempted(false);
            }}
          >
            <option value="">Select Branch</option>
            {branchList.map((branch) => {
              const isCurrent = branch.ref === target.currentTargetBranch;
              const isRecommended =
                !isCurrent &&
                branch.ref === recommended &&
                !!recommendedCommit &&
                branch.commit === recommendedCommit;
              return (
                <option
                  key={branch.ref}
                  value={branch.ref}
                  disabled={isCurrent}
                >
                  {branchName(branch.ref)}
                  {isCurrent
                    ? " (Current)"
                    : isRecommended
                      ? " (Recommended)"
                      : ""}
                </option>
              );
            })}
          </select>
        </label>
        <button
          type="button"
          className="local-pr-icon-control"
          aria-label="Refresh Branches"
          title="Refresh Branches"
          aria-busy={branches.loading}
          disabled={busy || branches.loading}
          onClick={() => {
            setAttempted(false);
            setBranchRevision((value) => value + 1);
          }}
        >
          <ButtonContent busy={branches.loading} busyLabel="Loading Branches">
            ↻
          </ButtonContent>
        </button>
      </div>
      <ReadState
        state={branches}
        retry={() => {
          setAttempted(false);
          setBranchRevision((value) => value + 1);
        }}
        loadingLabel="Loading Branches"
      />
      <Suspense fallback={<LoadingIndicator inline label="Loading Editor" />}>
        <LocalPrDescriptionEditor
          api={api}
          prId={pr.id}
          text={text}
          onChange={setText}
          disabled={busy || saveDisabled || prChanged}
          onAttachmentBusy={setAttaching}
        />
      </Suspense>
      {prChanged && (
        <p className="local-pr-warning" role="alert">
          Pull Request Changed
        </p>
      )}
      {branches.data && !repositoryMatches && (
        <p className="local-pr-warning" role="alert">
          Repository Changed
        </p>
      )}
      {attempted && failure && (
        <p className="local-pr-warning" role="alert">
          {failure.message}
        </p>
      )}
      <div className="local-pr-actions">
        <button
          type="button"
          disabled={busy || attaching}
          onClick={() => dialog.current?.close()}
        >
          Cancel
        </button>
        <ActionButton
          className="local-pr-primary"
          disabled={
            busy ||
            attaching ||
            saveDisabled ||
            prChanged ||
            branches.loading ||
            !!branches.error ||
            !repositoryMatches ||
            !selectedBranch
          }
          onAction={async () => {
            if (prChanged || !selectedBranch) return;
            setAttempted(true);
            if (
              await onSubmit({
                prId: target.prId,
                expectedVersion: target.expectedVersion,
                headCommit: target.headCommit,
                targetBranch: selectedBranch.ref,
                expectedTargetCommit: selectedBranch.commit,
                ...(text !== original ? { description: text } : {}),
              })
            )
              dialog.current?.close();
            else setBranchRevision((value) => value + 1);
          }}
        >
          Change Target
        </ActionButton>
      </div>
    </dialog>
  );
}

/** PR の説明を変更し、保存が失敗した場合は編集中の内容を保持する。 */
function DescriptionDialog({
  api,
  prId,
  description,
  title,
  action,
  targetBranch,
  busy,
  saveDisabled,
  failure,
  onClose,
  onSave,
}: {
  api: LocalPrWindowApi;
  prId: string;
  description: string;
  title: string;
  action: string;
  targetBranch?: string;
  busy: boolean;
  saveDisabled: boolean;
  failure: Failure | null;
  onClose: () => void;
  onSave: (text: string, original: string) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [original] = useState(description);
  const [text, setText] = useState(description);
  const [attaching, setAttaching] = useState(false);
  const [attempted, setAttempted] = useState(false);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="local-pr-dialog"
      aria-labelledby="local-pr-description-dialog-title"
      onClose={onClose}
      onCancel={(event) => {
        if (busy || attaching) event.preventDefault();
      }}
    >
      <h3 id="local-pr-description-dialog-title">{title}</h3>
      {targetBranch && (
        <div>
          Target <code>{branchName(targetBranch)}</code>
        </div>
      )}
      <Suspense fallback={<LoadingIndicator inline label="Loading Editor" />}>
        <LocalPrDescriptionEditor
          api={api}
          prId={prId}
          text={text}
          onChange={setText}
          disabled={busy || saveDisabled}
          onAttachmentBusy={setAttaching}
        />
      </Suspense>
      {attempted && failure && (
        <p className="local-pr-warning" role="alert">
          {failure.message}
        </p>
      )}
      <div className="local-pr-actions">
        <button
          type="button"
          disabled={busy || attaching}
          onClick={() => dialog.current?.close()}
        >
          Cancel
        </button>
        <ActionButton
          className="local-pr-primary"
          disabled={busy || attaching || saveDisabled}
          onAction={async () => {
            setAttempted(true);
            if (await onSave(text, original)) dialog.current?.close();
          }}
        >
          {action}
        </ActionButton>
      </div>
    </dialog>
  );
}

/** 概要では PR 本文と選択版の会話を全幅で読めるようにする。 */
function Overview({
  api,
  pr,
  version,
  revision,
  run,
  busy,
  onEditDescription,
  openAnchor,
}: {
  api: LocalPrWindowApi;
  pr: LocalPrDetail;
  version: number;
  revision: number;
  run: Run;
  busy: boolean;
  onEditDescription: () => void;
  openAnchor: (comment: LocalPrComment) => void;
}) {
  return (
    <div className="local-pr-scroll">
      <section aria-labelledby="local-pr-description-title">
        <div className="local-pr-section-heading">
          <h3 id="local-pr-description-title">Description</h3>
          {pr.state === "open" && (
            <div className="local-pr-actions">
              <button type="button" disabled={busy} onClick={onEditDescription}>
                Edit Description
              </button>
            </div>
          )}
        </div>
        {pr.description.trim() && (
          <Suspense fallback={<LoadingIndicator inline label="Loading" />}>
            <LocalPrDescription
              api={api}
              prId={pr.id}
              text={pr.description}
              revision={`${pr.latestVersion}:${revision}`}
            />
          </Suspense>
        )}
      </section>
      <Conversation
        api={api}
        revision={revision}
        pr={pr}
        version={version}
        threads={commentThreads(pr.comments)}
        run={run}
        busy={busy}
        openAnchor={openAnchor}
      />
    </div>
  );
}

/** 本人・過去の名前・開ける Session を、作成者とコメントで同じ形に表示する。 */
function Participant({
  author,
  participant,
  savedTitle,
  busy,
  open,
}: {
  author: LocalPrComment["author"];
  participant: LocalPrParticipant | undefined;
  savedTitle?: string;
  busy: boolean;
  open: () => Promise<unknown>;
}) {
  const title = localPrParticipantTitle(
    author,
    savedTitle || participant?.title,
  );
  if (author.kind === "user" || !participant) return <strong>{title}</strong>;
  return (
    <div className="local-pr-participant">
      <CharacterAvatar
        key={participant.iconPath}
        character={participant}
        size="tiny"
      />
      <ActionButton
        className="local-pr-session-link"
        title="Open Session Window"
        disabled={busy}
        onAction={open}
      >
        {title}
      </ActionButton>
    </div>
  );
}

/** 元のコメントと、それに属する返信を一緒に表示する単位。 */
type CommentThread = ReturnType<typeof commentThreads>[number];

/** PR の会話を表示し、編集や返信は元の位置を固定した外部 Window で開く。 */
function Conversation({
  api,
  revision,
  pr,
  version,
  threads,
  run,
  busy,
  openAnchor,
}: {
  api: LocalPrWindowApi;
  revision: number;
  pr: LocalPrDetail;
  version: number;
  threads: CommentThread[];
  run: Run;
  busy: boolean;
  openAnchor?: (comment: LocalPrComment) => void;
}) {
  return (
    <section className="local-pr-conversation" aria-label="Conversation">
      <div className="local-pr-section-heading">
        <h3>Conversation</h3>
        <button
          type="button"
          className="local-pr-icon-control"
          aria-label="Comment"
          title="Comment"
          disabled={busy}
          onClick={() =>
            void run("open_comment_editor", { prId: pr.id, version })
          }
        >
          <LocalPrIcon name="comment" />
        </button>
      </div>
      {threads.map((thread) => (
        <CommentThreadCard
          key={thread.comment.id}
          {...{ api, revision, thread, run, busy, openAnchor }}
          prId={pr.id}
        />
      ))}
    </section>
  );
}

/** Overview と Diff で、同じ会話と元の版・宛先に対する操作を表示する。 */
function CommentThreadCard({
  api,
  revision,
  prId,
  thread,
  run,
  busy,
  openAnchor,
  disclosure,
}: {
  api: LocalPrWindowApi;
  revision: number;
  prId: string;
  thread: CommentThread;
  run: Run;
  busy: boolean;
  openAnchor?: (comment: LocalPrComment) => void;
  disclosure?: { expanded: boolean; toggle: () => void };
}) {
  const expanded = disclosure?.expanded ?? true;

  /** 本文と作者、当時の版・位置を示し、公開済みと下書きで使える操作を分ける。 */
  function commentBody(comment: LocalPrComment, root?: LocalPrComment) {
    const recipient = comment.draft ? undefined : comment.recipient;
    return (
      <article
        className="local-pr-comment"
        key={comment.id}
        id={`local-pr-comment-${comment.id}`}
      >
        <div
          className="local-pr-comment-head"
          id={`comment-head-${comment.id}`}
        >
          <div className="local-pr-comment-route">
            {!root && disclosure && comment.anchor && (
              <button
                type="button"
                className="local-pr-anchor-label"
                aria-labelledby={`comment-head-${comment.id}`}
                aria-expanded={expanded}
                title={expanded ? "Collapse Thread" : "Expand Thread"}
                onClick={disclosure.toggle}
              >
                <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>{" "}
                {formatAnchor(comment.anchor, false)}
              </button>
            )}
            <Participant
              author={comment.author}
              participant={comment.draft ? undefined : comment.participant}
              savedTitle={comment.senderTitle}
              busy={busy}
              open={() =>
                run("open_participant_session", {
                  prId,
                  commentId: comment.id,
                })
              }
            />
            {recipient && (
              <>
                <span>→</span>
                {"target" in recipient ? (
                  <ActionButton
                    className="local-pr-session-link"
                    title="Open Session Window"
                    disabled={busy}
                    onAction={() =>
                      run("open_comment_session", {
                        prId,
                        commentId: comment.id,
                      })
                    }
                  >
                    {recipient.title || recipient.target.sessionId}
                  </ActionButton>
                ) : (
                  <span>You</span>
                )}
              </>
            )}
          </div>
          <span>
            v{comment.version}
            {comment.draft ? " · Draft" : ""}
          </span>
        </div>
        {root && comment.replyTo && comment.replyTo !== root.id && (
          <small>
            <a href={`#local-pr-comment-${comment.replyTo}`}>
              View Parent Comment
            </a>
          </small>
        )}
        {comment.anchor && openAnchor && (
          <button
            className="local-pr-anchor"
            title={comparisonLabels[comment.anchor.mode]}
            onClick={() => openAnchor(comment)}
          >
            {formatAnchor(comment.anchor)}
          </button>
        )}
        {expanded && commentContent(comment)}
      </article>
    );
  }

  /** 折りたたんだスレッドでは画像も操作欄もマウントしない。 */
  function commentContent(comment: LocalPrComment) {
    return (
      <>
        <Suspense fallback={<LoadingIndicator inline label="Loading" />}>
          <LocalPrCommentBody
            api={api}
            revision={revision}
            prId={prId}
            commentId={comment.id}
            text={comment.body}
          />
        </Suspense>
        <div className="local-pr-comment-actions">
          {!comment.draft && (
            <button
              type="button"
              className="local-pr-icon-control"
              aria-label="Reply"
              title="Reply"
              disabled={busy}
              onClick={() =>
                void run("open_comment_editor", {
                  prId,
                  version: comment.version,
                  replyTo: comment.id,
                })
              }
            >
              <LocalPrIcon name="reply" />
            </button>
          )}
          {comment.draft && (
            <details className="local-pr-draft-menu">
              <summary
                className="local-pr-icon-control"
                aria-label="Draft Actions"
                title="Draft Actions"
              >
                <LocalPrIcon name="more" />
              </summary>
              <div className="local-pr-actions">
                <button
                  disabled={busy}
                  onClick={() =>
                    void run("open_comment_editor", {
                      prId,
                      version: comment.version,
                      draftId: comment.id,
                    })
                  }
                >
                  Edit
                </button>
                <ActionButton
                  disabled={busy}
                  onAction={() =>
                    run("publish_drafts", {
                      prId,
                      commentIds: [comment.id],
                    })
                  }
                >
                  Publish
                </ActionButton>
                <ActionButton
                  disabled={busy}
                  onAction={() =>
                    run("discard_draft", { prId, commentId: comment.id })
                  }
                >
                  Discard
                </ActionButton>
              </div>
            </details>
          )}
        </div>
      </>
    );
  }

  const { comment, replies } = thread;
  return (
    <div className="local-pr-thread">
      {commentBody(comment)}
      {expanded && replies.length > 0 && (
        <div className="local-pr-replies">
          {replies.map((reply) => commentBody(reply, comment))}
        </div>
      )}
    </div>
  );
}
