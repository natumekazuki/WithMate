import type { ReactNode } from "react";

import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionMonitorContextMenuPoint,
  SessionMonitorEntryKind,
} from "../../src-shared/window/withmate-window-types.js";
import type {
  HomeMonitorAuxiliaryDataState,
  HomeMonitorEntry,
} from "./home-session-projection.js";
import type { HomeCharacterLoadStatus } from "./home-launch-state.js";
import { HomeCharactersPanel } from "./HomeCharactersPanel.js";
import { HomeCrewPanel } from "./HomeCrewPanel.js";
import type { HomeRightPaneView } from "./HomeHeader.js";
import { HomeMonitorContent } from "./HomeMonitorContent.js";
import { HomeMentionsPanel } from "./HomeMentionsPanel.js";
import { HomePreviewsPanel } from "./HomePreviewsPanel.js";
import { HomeLocalPrPanel } from "./HomeLocalPrPanel.js";
import type { HomeLocalPrOpenState } from "./use-home-local-pr.js";
import type { HomeUserMentionsState } from "./use-home-user-mentions.js";
import {
  HomeSchedulesPanel,
  type HomeSchedulesPanelProps,
} from "./HomeSchedulesPanel.js";

/** 現在の右ペインに表示する検索・監視・Character の状態と、各操作の実行先。 */
export type HomeRightPaneProps = {
  searchText: string;
  providerQuota?: ReactNode;
  monitorControls?: import("./use-home-session-monitor.js").MonitorControls;
  rightPaneView: HomeRightPaneView;
  recentSessionsPanel?: ReactNode;
  approvalMonitorEntries: HomeMonitorEntry[];
  runningMonitorEntries: HomeMonitorEntry[];
  nonRunningMonitorEntries: HomeMonitorEntry[];
  auxiliaryDataState: HomeMonitorAuxiliaryDataState;
  auxiliaryRefreshing?: boolean;
  sessionWindowsDataState?: "loading" | "loaded" | "error";
  monitorRunningEmptyMessage?: string;
  monitorNonRunningEmptyMessage?: string;
  sessionMonitorFeedback?: string;
  onRetrySessionSummaries?: () => void;
  characterEntries: CharacterCatalogEntry[];
  characterLoadStatus?: HomeCharacterLoadStatus;
  characterListFeedback?: string;
  onRetryCharacters?: () => void;
  onCreateCharacter: () => void;
  onEditCharacter: (characterId: string) => void;
  onOpenSession: (sessionId: string, auxiliarySessionId?: string) => void;
  scheduleTargetFilter?: SessionTarget | null;
  scheduleExecutionId?: string;
  scheduleNavigationToken?: number;
  scheduleLink?: HomeSchedulesPanelProps["scheduleLink"];
  onScheduleViewInteraction?: () => void;
  onChangeScheduleTargetFilter?: (target: SessionTarget | null) => void;
  onShowSessionMonitorContextMenu: (
    kind: SessionMonitorEntryKind,
    sessionId: string,
    point: SessionMonitorContextMenuPoint,
    incarnationId?: string,
  ) => void;
  localPrWindowOpen: HomeLocalPrOpenState;
  userMentions?: HomeUserMentionsState;
};

/** Crew パネルを保持し、選択タブに応じて監視、プレビュー、または Character 一覧を表示する。 */
export function HomeRightPane({
  searchText,
  providerQuota,
  monitorControls,
  rightPaneView,
  recentSessionsPanel,
  approvalMonitorEntries,
  runningMonitorEntries,
  nonRunningMonitorEntries,
  auxiliaryDataState,
  auxiliaryRefreshing,
  sessionWindowsDataState = "loaded",
  monitorRunningEmptyMessage = "",
  monitorNonRunningEmptyMessage = "",
  sessionMonitorFeedback = "",
  onRetrySessionSummaries,
  characterEntries,
  characterLoadStatus = "loaded",
  characterListFeedback = "",
  onRetryCharacters,
  onCreateCharacter,
  onEditCharacter,
  onOpenSession,
  scheduleTargetFilter = null,
  scheduleExecutionId,
  scheduleNavigationToken = 0,
  scheduleLink,
  onScheduleViewInteraction,
  onChangeScheduleTargetFilter,
  onShowSessionMonitorContextMenu,
  localPrWindowOpen,
  userMentions,
}: HomeRightPaneProps) {
  return (
    <section
      className={`panel home-right-pane rise-3${rightPaneView === "recentSessions" ? " home-right-pane-recent" : ""}`}
    >
      <HomeCrewPanel
        active={rightPaneView === "crew"}
        searchText={searchText}
      />
      {rightPaneView === "recentSessions" ? (
        recentSessionsPanel
      ) : rightPaneView === "monitor" ? (
        <section
          id="home-panel-monitor"
          className="home-monitor-panel"
          role="tabpanel"
          aria-label="Session monitor"
        >
          <HomeMonitorContent
            approvalEntries={approvalMonitorEntries}
            providerQuota={providerQuota}
            controls={monitorControls}
            runningEntries={runningMonitorEntries}
            nonRunningEntries={nonRunningMonitorEntries}
            unreadMentionSessionIds={userMentions?.unreadSessionIds}
            auxiliaryDataState={auxiliaryDataState}
            auxiliaryRefreshing={auxiliaryRefreshing}
            sessionWindowsDataState={sessionWindowsDataState}
            runningEmptyMessage={monitorRunningEmptyMessage}
            nonRunningEmptyMessage={monitorNonRunningEmptyMessage}
            feedback={sessionMonitorFeedback}
            onRetry={onRetrySessionSummaries}
            onOpenSession={onOpenSession}
            onShowContextMenu={onShowSessionMonitorContextMenu}
          />
        </section>
      ) : rightPaneView === "mentions" && userMentions ? (
        <HomeMentionsPanel searchText={searchText} mentions={userMentions} />
      ) : rightPaneView === "previews" ? (
        <section
          id="home-panel-previews"
          className="home-monitor-panel"
          role="tabpanel"
          aria-label="Previews"
        >
          <HomePreviewsPanel searchText={searchText} />
        </section>
      ) : rightPaneView === "schedules" ? (
        <HomeSchedulesPanel
          searchText={searchText}
          selectedTarget={scheduleTargetFilter}
          executionId={scheduleExecutionId}
          navigationToken={scheduleNavigationToken}
          scheduleLink={scheduleLink}
          onViewInteraction={onScheduleViewInteraction}
          onChangeSelectedTarget={onChangeScheduleTargetFilter ?? (() => {})}
        />
      ) : rightPaneView === "localPr" ? (
        <HomeLocalPrPanel
          searchText={searchText}
          windowOpen={localPrWindowOpen}
        />
      ) : rightPaneView === "characters" ? (
        <section
          id="home-panel-characters"
          className="home-monitor-panel home-characters-panel"
          role="tabpanel"
          aria-label="Characters"
        >
          <HomeCharactersPanel
            characters={characterEntries}
            searchText={searchText}
            characterLoadStatus={characterLoadStatus}
            feedback={characterListFeedback}
            onRetry={onRetryCharacters}
            onCreateCharacter={onCreateCharacter}
            onEditCharacter={onEditCharacter}
          />
        </section>
      ) : null}
    </section>
  );
}
