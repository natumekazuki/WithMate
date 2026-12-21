import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type {
  SessionMonitorContextMenuPoint,
  SessionMonitorEntryKind,
  ManagedSubagentWindowSelection,
} from "../../src-shared/window/withmate-window-types.js";
import type {
  HomeMonitorAuxiliaryDataState,
  HomeMonitorEntry,
} from "./home-session-projection.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { ButtonContent } from "../ui/button-content.js";
import { SessionRoleIcon } from "../ui/session-role-icon.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import type { CharacterVisual } from "../../src-shared/character/character-state.js";
import { ChatDockSplitter } from "../chat/chat-window.js";
import { HomeSessionCard } from "./HomeSessionCard.js";
import { useCoordinationMonitor } from "../coordination/use-coordination-monitor.js";
import { canClearStoppedSession } from "../../src-shared/window/withmate-window-types.js";
import type { MonitorControls } from "./use-home-session-monitor.js";

/** 候補が監視一覧から消えても選択中の全体統括を識別できるようにする。 */
type CrewChoice = {
  value: string;
  label: string;
  character?: CharacterVisual;
};

const allCrews = { value: "", label: "All Crews" };

/** 選択欄と候補には、配下の担当ではなく全体統括の顔を表示する。 */
function CrewLabel({ choice }: { choice: CrewChoice }) {
  return (
    <>
      {choice.character ? (
        <CharacterAvatar
          key={choice.character.iconPath}
          character={choice.character}
          size="tiny"
          className="home-monitor-avatar"
        />
      ) : null}
      <span className="home-monitor-crew-title">{choice.label}</span>
    </>
  );
}

/** 監視対象の分類と取得状態、利用枠や再試行、各 Session とメニューを開く操作。 */
export type HomeMonitorContentProps = {
  approvalEntries: HomeMonitorEntry[];
  providerQuota?: ReactNode;
  controls?: MonitorControls;
  runningEntries: HomeMonitorEntry[];
  nonRunningEntries: HomeMonitorEntry[];
  unreadMentionSessionIds?: ReadonlySet<string>;
  auxiliaryDataState?: HomeMonitorAuxiliaryDataState;
  auxiliaryRefreshing?: boolean;
  sessionWindowsDataState?: "loading" | "loaded" | "error";
  runningEmptyMessage?: string;
  nonRunningEmptyMessage?: string;
  feedback?: string;
  onRetry?: () => void;
  onOpenSession: (
    sessionId: string,
    auxiliarySessionId?: string,
    managedSubagent?: ManagedSubagentWindowSelection,
  ) => void;
  onShowContextMenu: (
    kind: SessionMonitorEntryKind,
    sessionId: string,
    point: SessionMonitorContextMenuPoint,
    incarnationId?: string,
  ) => void;
};

/** 開いている行に使える高さを重みで分配し、小さすぎる行は下限を先に確保する。 */
function fitSectionWeights(
  weights: number[],
  closed: boolean[],
  height: number,
): number[] {
  if (height <= 0) return weights;
  const active = weights
    .map((_, index) => index)
    .filter((index) => !closed[index]);
  const minimum = Math.min(48, height / active.length);
  const next = [...weights];
  let remaining = height;
  let pending = active;
  while (pending.length) {
    const total = pending.reduce((sum, index) => sum + weights[index]!, 0);
    const small = pending.filter(
      (index) => (remaining * weights[index]!) / total < minimum,
    );
    if (!small.length) {
      for (const index of pending)
        next[index] = (remaining * weights[index]!) / total;
      break;
    }
    for (const index of small) {
      next[index] = minimum;
      remaining -= minimum;
    }
    pending = pending.filter((index) => !small.includes(index));
  }
  return next;
}

/** 監視項目の種類と Session ID から、分類が変わっても使える展開キーを作る。 */
function getEntryKey(entry: HomeMonitorEntry): string {
  return `${entry.kind}:${entry.session.id}`;
}

/** カードの実寸を測り、列ごとに縦方向へ詰めて一覧全体の高さを更新する。 */
function layoutMonitorCards(list: HTMLElement) {
  const cards = [
    ...list.querySelectorAll<HTMLElement>(":scope > .home-monitor-card"),
  ];
  const styles = list.ownerDocument.defaultView!.getComputedStyle(list);
  const columns =
    Number(styles.getPropertyValue("--home-monitor-columns")) || 1;
  const gap = parseFloat(styles.rowGap) || 0;
  const midpoint = Math.ceil(cards.length / columns);
  const cardHeights = cards.map((card) => card.getBoundingClientRect().height);
  const heights = [0, 0];
  cards.forEach((card, index) => {
    const column = index < midpoint ? 0 : 1;
    const left =
      column === 0
        ? "0px"
        : "calc((100% + var(--home-monitor-column-gap)) / 2)";
    const top = `${heights[column]}px`;
    if (card.style.left !== left) card.style.left = left;
    if (card.style.top !== top) card.style.top = top;
    heights[column]! += cardHeights[index]! + gap;
  });
  const height = `${Math.max(0, ...heights) - (cards.length ? gap : 0)}px`;
  if (list.style.height !== height) list.style.height = height;
}

/** 応答要求と相談は別々の操作先を持つため、同じ Session でも両方の欄に表示する。 */
export function HomeMonitorContent({
  approvalEntries,
  providerQuota,
  controls,
  runningEntries,
  nonRunningEntries,
  unreadMentionSessionIds,
  auxiliaryDataState = "ready",
  auxiliaryRefreshing = false,
  sessionWindowsDataState = "loaded",
  runningEmptyMessage = "",
  nonRunningEmptyMessage = "",
  feedback = "",
  onRetry,
  onOpenSession,
  onShowContextMenu,
}: HomeMonitorContentProps) {
  const [expandedEntryKeys, setExpandedEntryKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const coordination = useCoordinationMonitor();
  const [crew, setCrew] = useState<CrewChoice>(allCrews);
  const crews = new Map<string, CrewChoice>([
    ["", allCrews],
    ["standalone", { value: "standalone", label: "Standalone" }],
  ]);
  for (const session of controls?.entries ?? []) {
    if (session.rootSessionId && session.sessionRole !== "standalone") {
      const title =
        session.rootSessionTitle ||
        (session.id === session.rootSessionId ? session.taskTitle : "");
      const value = `crew:${session.rootSessionId}`;
      if (title && !crews.has(value))
        crews.set(value, {
          value,
          label: title,
          character: session.rootSessionCharacter,
        });
    }
  }
  // 空になった選択を勝手に All Crews に戻すと、次の Clear が別 Crew に及ぶ。
  if (!crews.has(crew.value)) crews.set(crew.value, crew);
  const selectedCrew = crews.get(crew.value)!;
  /** 相談は Attention とだけ重複して表示し、Stopped の解除対象からは除く。 */
  const { entriesBySection, coordinationBySession } = useMemo(() => {
    const pending = new Map(
      coordination.groups.map((group) => [group.mainSessionId, group]),
    );
    /** 検索済みの Main ごとに配下を含めて絞る。 */
    const matches = ({ session }: HomeMonitorEntry) =>
      !crew.value ||
      (crew.value === "standalone"
        ? !session.sessionRole || session.sessionRole === "standalone"
        : `crew:${session.rootSessionId}` === crew.value);
    const approval = approvalEntries.filter(matches);
    const running = runningEntries.filter(matches);
    const stopped = nonRunningEntries.filter(matches);
    const sections = [
      approval,
      [...approval, ...running, ...stopped].filter((entry) =>
        pending.has(entry.session.id),
      ),
      running.filter((entry) => !pending.has(entry.session.id)),
      stopped.filter((entry) => !pending.has(entry.session.id)),
    ] as const;
    return { entriesBySection: sections, coordinationBySession: pending };
  }, [
    approvalEntries,
    runningEntries,
    nonRunningEntries,
    coordination.groups,
    crew.value,
  ]);
  const clearableEntries = entriesBySection[3].filter(
    ({ session, auxiliarySessions, managedSubagents }) =>
      Boolean(session.incarnationId) &&
      canClearStoppedSession(session, auxiliarySessions, managedSubagents),
  );
  /** 監視解除の対象となる Main Session の識別子と世代を取り出す。 */
  const toClearTarget = ({ session }: HomeMonitorEntry) => ({
    kind: "main" as const,
    sessionId: session.id,
    incarnationId: session.incarnationId!,
  });
  const clearAllTargets = clearableEntries.map(toClearTarget);
  const clearExceptTargets = clearableEntries
    .filter(({ session }) => session.sessionRole !== "overall-coordinator")
    .map(toClearTarget);
  const [closedRows, setClosedRows] = useState([false, false, false]);
  const closedSections = [
    closedRows[0]!,
    closedRows[0]!,
    closedRows[1]!,
    closedRows[2]!,
  ];
  const [smallSections, setSmallSections] = useState([
    false,
    false,
    false,
    false,
  ]);
  const [sectionWeights, setSectionWeights] = useState([1, 1, 1]);
  const [availableHeight, setAvailableHeight] = useState(0);
  const [isQuotaExpanded, setIsQuotaExpanded] = useState(true);
  const sectionsRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<number[] | null>(null);
  const id = useId();
  const sectionCounts = entriesBySection.map((entries) => entries.length);
  const rowLabels = ["Attention and Coordination", "Running", "Stopped"];
  const rowCounts = [
    sectionCounts[0]! + sectionCounts[1]!,
    sectionCounts[2]!,
    sectionCounts[3]!,
  ];
  const rowContentIds = [
    `${id}-content-0 ${id}-content-1`,
    `${id}-content-2`,
    `${id}-content-3`,
  ];

  /** スプリッターと閉じた行の高さを引き、開いている行に分けられる高さを得る。 */
  const getAvailableHeight = () => {
    const container = sectionsRef.current;
    if (!container) return 0;
    return (
      container.getBoundingClientRect().height -
      [
        ...container.querySelectorAll<HTMLElement>(
          ":scope > .home-monitor-splitter",
        ),
      ].reduce((sum, item) => sum + item.getBoundingClientRect().height, 0) -
      [
        ...container.querySelectorAll<HTMLElement>(
          ":scope > .home-monitor-row",
        ),
      ].reduce(
        (sum, item, index) =>
          sum + (closedRows[index] ? item.getBoundingClientRect().height : 0),
        0,
      )
    );
  };

  useLayoutEffect(() => {
    const container = sectionsRef.current;
    if (!container) return;
    const sections = [
      ...container.querySelectorAll<HTMLElement>(".home-monitor-section"),
    ];
    /** 全カードと各領域を再計測し、隠れる領域にフォーカスがあればスプリッターへ移す。 */
    const update = () => {
      for (const list of container.querySelectorAll<HTMLElement>(
        ".home-monitor-list-items",
      ))
        layoutMonitorCards(list);
      setAvailableHeight(getAvailableHeight());
      const small = sections.map((section, index) => {
        if (closedSections[index]) return false;
        const content = section.querySelector<HTMLElement>(
          ".home-monitor-section-content",
        );
        const card = content?.querySelector<HTMLElement>(
          ".home-monitor-parent-row",
        );
        return Boolean(
          content &&
          card &&
          content.getBoundingClientRect().height <
            card.getBoundingClientRect().height,
        );
      });
      sections.forEach((section, index) => {
        if (
          (closedSections[index] || small[index]) &&
          section
            .querySelector(".home-monitor-section-content")
            ?.contains(container.ownerDocument.activeElement)
        ) {
          container
            .querySelectorAll<HTMLButtonElement>(
              ":scope > .home-monitor-splitter",
            )
            [index < 2 ? 0 : 1]?.focus({ preventScroll: true });
        }
      });
      setSmallSections((current) =>
        current.every((value, index) => value === small[index])
          ? current
          : small,
      );
    };
    update();
    const Observer = container.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(update);
    observer.observe(container);
    for (const row of container.querySelectorAll(":scope > .home-monitor-row"))
      observer.observe(row);
    for (const section of sections) {
      observer.observe(section);
      for (const item of section.querySelectorAll(
        ".home-monitor-section-head, .home-monitor-parent-row, .home-monitor-card, .home-monitor-list-items",
      ))
        observer.observe(item);
    }
    return () => observer.disconnect();
  }, [
    closedRows,
    crew.value,
    approvalEntries,
    coordination.groups,
    runningEntries,
    nonRunningEntries,
    expandedEntryKeys,
  ]);

  /** 開いた隣接二行だけの高さを取り分け、下限を守った配分を重みへ反映する。 */
  const resizePair = (index: number, start: number[], delta: number) => {
    if (closedRows[index] || closedRows[index + 1]) return;
    const total = start[index]! + start[index + 1]!;
    const minimum = Math.min(48, total / 2);
    const first = Math.max(
      minimum,
      Math.min(total - minimum, start[index]! + delta),
    );
    setAvailableHeight(getAvailableHeight());
    setSectionWeights((weights) => {
      const activeWeight = weights.reduce(
        (sum, value, i) => sum + (closedRows[i] ? 0 : value),
        0,
      );
      const activeHeight = start.reduce(
        (sum, value, i) => sum + (closedRows[i] ? 0 : value),
        0,
      );
      if (activeHeight <= 0) return weights;
      const next = start.map((value, i) =>
        closedRows[i] ? weights[i]! : (value * activeWeight) / activeHeight,
      );
      next[index] = (first * activeWeight) / activeHeight;
      next[index + 1] = ((total - first) * activeWeight) / activeHeight;
      return next;
    });
  };

  /** 隣接行の調整を描画し、閉じた行の復元を優先する。両方開いていれば件数で折りたたむ側を選ぶ。 */
  const renderSplitter = (index: number) => {
    const nextIndex = index + 1;
    const restore = closedRows[index] || closedRows[nextIndex];
    const target = closedRows[index]
      ? index
      : closedRows[nextIndex]
        ? nextIndex
        : rowCounts[index]! < rowCounts[nextIndex]!
          ? index
          : nextIndex;
    const action = `${restore ? "Expand" : "Collapse"} ${rowLabels[target]}`;
    const weights = fitSectionWeights(
      sectionWeights,
      closedRows,
      getAvailableHeight(),
    );
    const sectionElements = sectionsRef.current?.querySelectorAll<HTMLElement>(
      ":scope > .home-monitor-row",
    );
    const heights = weights.map((value, i) =>
      closedRows[i]
        ? (sectionElements?.[i]?.getBoundingClientRect().height ?? 0)
        : value,
    );
    const total = heights.reduce((sum, value) => sum + value, 0);
    return (
      <ChatDockSplitter
        edge={target === index ? "top" : "bottom"}
        className="home-monitor-splitter"
        ariaLabel={`${action}; resize ${rowLabels[index]} and ${rowLabels[nextIndex]}`}
        ariaControls={rowContentIds[target]}
        ariaOrientation="horizontal"
        ariaValueNow={Math.round(
          (heights.slice(0, nextIndex).reduce((sum, value) => sum + value, 0) /
            total) *
            100,
        )}
        isPanelExpanded={!restore}
        title={`${action}; drag or use Up/Down arrows to resize`}
        onTogglePanel={() =>
          setClosedRows((current) =>
            current.map((value, i) => (i === target ? !restore : value)),
          )
        }
        onPointerDown={(event) => {
          event.preventDefault();
          dragStartRef.current = fitSectionWeights(
            sectionWeights,
            closedRows,
            getAvailableHeight(),
          );
        }}
        onDrag={(_event, delta) => {
          if (dragStartRef.current)
            resizePair(index, dragStartRef.current, delta.y);
        }}
        onPointerEnd={() => {
          dragStartRef.current = null;
        }}
        onKeyDown={(event) => {
          if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          const start = fitSectionWeights(
            sectionWeights,
            closedRows,
            getAvailableHeight(),
          );
          resizePair(
            index,
            start,
            event.key === "Home"
              ? -Infinity
              : event.key === "End"
                ? Infinity
                : event.key === "ArrowDown"
                  ? 24
                  : -24,
          );
        }}
      />
    );
  };

  /** 指定した項目の Auxiliary だけを展開または折りたたむ。 */
  const toggleEntry = (key: string) => {
    setExpandedEntryKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  /** 分類内の各 Session を、Main と Auxiliary の独立した移動先を持つカードにする。 */
  const renderMonitorEntries = (section: 0 | 1 | 2 | 3) =>
    entriesBySection[section].map((entry) => {
      const pending =
        section === 1 ? coordinationBySession.get(entry.session.id) : undefined;
      const entryKey =
        pending && entry.state.kind === "approval"
          ? `coordination:${getEntryKey(entry)}`
          : getEntryKey(entry);
      /** Coordination 欄だけは親カードから相談を開く。 */
      const openParent = () => {
        if (pending) void coordination.open(pending);
        else onOpenSession(entry.session.id);
      };

      return (
        <HomeSessionCard
          key={entryKey}
          monitor
          session={entry.session}
          mainState={entry.mainState}
          auxiliarySessions={entry.auxiliarySessions}
          auxiliaryExpanded={expandedEntryKeys.has(entryKey)}
          managedSubagents={entry.managedSubagents}
          managedExpanded={expandedEntryKeys.has(`${entryKey}:managed`)}
          onToggleManaged={() => toggleEntry(`${entryKey}:managed`)}
          onOpenManaged={({ summary, caller }) =>
            onOpenSession(entry.session.id, summary.id, {
              caller,
              childIncarnationId: summary.createdAt,
            })
          }
          coordinationPrimary={Boolean(pending)}
          hasUnreadMention={unreadMentionSessionIds?.has(entry.session.id)}
          unreadMentionAuxiliaryIds={unreadMentionSessionIds}
          onToggleAuxiliary={() => toggleEntry(entryKey)}
          onOpenMain={openParent}
          onOpenAuxiliary={(auxiliarySessionId) =>
            onOpenSession(entry.session.id, auxiliarySessionId)
          }
          onShowContextMenu={(point) =>
            onShowContextMenu(
              entry.kind,
              entry.session.id,
              point,
              entry.session.incarnationId,
            )
          }
        />
      );
    });

  const isLoading =
    sessionWindowsDataState === "loading" || auxiliaryDataState === "loading";
  const isBusy = isLoading || auxiliaryRefreshing;
  const loadingMessage =
    sessionWindowsDataState === "loading"
      ? "Loading open sessions…"
      : "Loading Auxiliary sessions…";
  const statusFeedback =
    feedback ||
    (sessionWindowsDataState === "error"
      ? "Could not load open sessions."
      : auxiliaryDataState === "error"
        ? "Could not load Auxiliary sessions."
        : "");
  const hasReadError =
    sessionWindowsDataState === "error" || auxiliaryDataState === "error";
  const showEmptyState =
    sessionWindowsDataState !== "loading" &&
    sessionWindowsDataState !== "error";
  /** 一覧が空のときの案内は、取得中・取得失敗と区別して表示できる場合だけ出す。 */
  const renderMonitorList = (section: 0 | 1 | 2 | 3, emptyMessage = "") => {
    return (
      <div className="home-monitor-list">
        {entriesBySection[section].length > 0 ? (
          <div className="home-monitor-list-items">
            {renderMonitorEntries(section)}
          </div>
        ) : showEmptyState && emptyMessage ? (
          <p className="home-monitor-empty">{emptyMessage}</p>
        ) : null}
      </div>
    );
  };
  const fittedWeights = fitSectionWeights(
    sectionWeights,
    closedRows,
    availableHeight,
  );
  const clearBlocked = Boolean(
    controls?.clearing ||
    controls?.searchPending ||
    isBusy ||
    hasReadError ||
    !coordination.hasSnapshot ||
    coordination.refreshing ||
    coordination.error,
  );
  const clearingExcept = Boolean(
    controls?.clearing && controls.clearingAction === "except",
  );
  const clearingAll = Boolean(
    controls?.clearing && controls.clearingAction !== "except",
  );
  const exceptCount = clearExceptTargets.length.toLocaleString("en-US");
  const allCount = clearAllTargets.length.toLocaleString("en-US");
  const clearExceptLabel = `Clear Except Overall Coordinator (${exceptCount})`;

  return (
    <div
      className="home-monitor-body"
      aria-busy={isBusy || coordination.loading || coordination.refreshing}
    >
      {providerQuota || controls ? (
        <div className="home-monitor-quota">
          <div className="home-monitor-toolbar">
            <div id={`${id}-quota`} hidden={!isQuotaExpanded}>
              {providerQuota}
            </div>
            {controls ? (
              <select
                aria-label="Filter by Crew"
                title={selectedCrew.label}
                value={crew.value}
                onChange={({ currentTarget }) =>
                  setCrew(crews.get(currentTarget.value)!)
                }
              >
                <button type="button">
                  <CrewLabel choice={selectedCrew} />
                </button>
                {[...crews.values()].map((choice) => (
                  <option
                    key={choice.value}
                    value={choice.value}
                    aria-label={choice.label}
                  >
                    <CrewLabel choice={choice} />
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          <ChatDockSplitter
            edge="top"
            className="home-monitor-quota-splitter"
            isPanelExpanded={isQuotaExpanded}
            ariaControls={`${id}-quota`}
            ariaLabel={
              isQuotaExpanded
                ? "Collapse Provider Quotas"
                : "Expand Provider Quotas"
            }
            onTogglePanel={() => setIsQuotaExpanded((current) => !current)}
          />
        </div>
      ) : null}
      {statusFeedback ? (
        hasReadError ? (
          <LoadError
            message={statusFeedback}
            onRetry={onRetry}
            retryBusy={isBusy}
            className="home-session-list-feedback"
          />
        ) : (
          <div className="home-session-list-feedback">
            <p className="settings-feedback" role="status" aria-live="polite">
              {statusFeedback}
            </p>
            {onRetry ? (
              <button
                className="launch-toggle home-session-retry-button"
                type="button"
                disabled={isBusy}
                aria-busy={isBusy || undefined}
                onClick={onRetry}
              >
                <ButtonContent busy={isBusy} busyLabel="Retrying">
                  Retry
                </ButtonContent>
              </button>
            ) : null}
          </div>
        )
      ) : null}
      {!feedback &&
      isLoading &&
      (auxiliaryDataState === "loading" ||
        (approvalEntries.length === 0 &&
          runningEntries.length === 0 &&
          nonRunningEntries.length === 0)) ? (
        <LoadingIndicator
          label={loadingMessage.replace(/…$/, "")}
          className="home-session-list-load-status"
        />
      ) : null}
      <div
        ref={sectionsRef}
        className="home-monitor-sections"
        style={{
          gridTemplateRows: fittedWeights
            .map((weight, index) =>
              closedRows[index] ? "max-content" : `minmax(48px, ${weight}fr)`,
            )
            .join(" var(--session-dock-splitter-size) "),
        }}
      >
        <div
          className={`home-monitor-row home-monitor-top-row${closedRows[0] ? " is-closed" : ""}`}
        >
          <section
            className={`home-monitor-section${closedSections[0] ? " is-closed" : ""}`}
            aria-labelledby="home-monitor-approval"
          >
            <div className="home-monitor-section-head">
              <h3 id="home-monitor-approval">Attention</h3>
              <span className="home-monitor-count">{sectionCounts[0]}</span>
            </div>
            <div
              id={`${id}-content-0`}
              className={`home-monitor-section-content${closedSections[0] || smallSections[0] ? " is-hidden" : ""}`}
              inert={closedSections[0] || smallSections[0]}
              aria-hidden={closedSections[0] || smallSections[0]}
            >
              {renderMonitorList(0)}
            </div>
          </section>

          <ChatDockSplitter edge="left" className="home-monitor-top-divider" />

          <section
            className={`home-monitor-section${closedSections[1] ? " is-closed" : ""}`}
            aria-labelledby="home-monitor-coordination"
          >
            <div className="home-monitor-section-head">
              <h3 id="home-monitor-coordination">Coordination</h3>
              <span
                className="home-monitor-count"
                aria-hidden={!coordination.hasSnapshot || undefined}
                aria-label={
                  coordination.hasSnapshot
                    ? `${sectionCounts[1]} Main session groups`
                    : undefined
                }
              >
                {coordination.hasSnapshot ? sectionCounts[1] : null}
              </span>
            </div>
            <div
              id={`${id}-content-1`}
              className={`home-monitor-section-content${closedSections[1] || smallSections[1] ? " is-hidden" : ""}`}
              inert={closedSections[1] || smallSections[1]}
              aria-hidden={closedSections[1] || smallSections[1]}
            >
              {coordination.loading ? (
                <LoadingIndicator label="Loading Coordination" />
              ) : null}
              {coordination.error ? (
                <LoadError
                  message={coordination.error}
                  onRetry={coordination.retry}
                />
              ) : null}
              {renderMonitorList(1)}
            </div>
          </section>
        </div>

        {renderSplitter(0)}

        <section
          className={`home-monitor-row home-monitor-section${closedSections[2] ? " is-closed" : ""}`}
          aria-labelledby="home-monitor-running"
        >
          <div className="home-monitor-section-head">
            <h3 id="home-monitor-running">Running</h3>
            <span className="home-monitor-count">{sectionCounts[2]}</span>
          </div>
          <div
            id={`${id}-content-2`}
            className={`home-monitor-section-content${closedSections[2] || smallSections[2] ? " is-hidden" : ""}`}
            inert={closedSections[2] || smallSections[2]}
            aria-hidden={closedSections[2] || smallSections[2]}
          >
            {renderMonitorList(2, runningEmptyMessage)}
          </div>
        </section>

        {renderSplitter(1)}

        <section
          className={`home-monitor-row home-monitor-section${closedSections[3] ? " is-closed" : ""}`}
          aria-labelledby="home-monitor-inactive"
        >
          <div className="home-monitor-section-head">
            <h3 id="home-monitor-inactive">Stopped</h3>
            {controls ? (
              <div className="home-monitor-clear">
                {controls.clearError ? (
                  <span role="status">{controls.clearError}</span>
                ) : null}
                <button
                  type="button"
                  className="launch-toggle compact"
                  disabled={!clearExceptTargets.length || clearBlocked}
                  aria-busy={clearingExcept || undefined}
                  aria-label={
                    clearingExcept
                      ? "Clearing Stopped Sessions Except Overall Coordinator"
                      : clearExceptLabel
                  }
                  title={clearExceptLabel}
                  onClick={() =>
                    void controls.clear(clearExceptTargets, "except")
                  }
                >
                  <ButtonContent
                    busy={clearingExcept}
                    busyLabel="Clearing Stopped Sessions Except Overall Coordinator"
                  >
                    <span>Clear Except</span>
                    <span
                      className="home-monitor-clear-icon"
                      aria-hidden="true"
                    >
                      <SessionRoleIcon role="overall-coordinator" />
                    </span>
                    <span>({exceptCount})</span>
                  </ButtonContent>
                </button>
                <button
                  type="button"
                  className="launch-toggle compact"
                  disabled={!clearAllTargets.length || clearBlocked}
                  aria-busy={clearingAll || undefined}
                  onClick={() => void controls.clear(clearAllTargets, "all")}
                >
                  <ButtonContent
                    busy={clearingAll}
                    busyLabel="Clearing Stopped Sessions"
                  >
                    Clear All ({allCount})
                  </ButtonContent>
                </button>
              </div>
            ) : null}
            <span className="home-monitor-count">{sectionCounts[3]}</span>
          </div>
          <div
            id={`${id}-content-3`}
            className={`home-monitor-section-content${closedSections[3] || smallSections[3] ? " is-hidden" : ""}`}
            inert={closedSections[3] || smallSections[3]}
            aria-hidden={closedSections[3] || smallSections[3]}
          >
            {renderMonitorList(3, nonRunningEmptyMessage)}
          </div>
        </section>
      </div>
    </div>
  );
}
