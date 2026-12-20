import { useId, useState, type ReactNode } from "react";
import type { LocalPrWindowTarget } from "../../src-shared/local-pr/local-pr-contract.js";
import { repositoryDisplayLabels } from "../../src-shared/local-pr/repository-labels.js";
import type {
  HomeLocalPrApi,
  HomeLocalPrRowsInput,
  LocalPrOverviewItem,
} from "../../src-shared/local-pr/local-pr-overview.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { ButtonContent } from "../ui/button-content.js";
import { BackNavigationButton } from "../ui/back-navigation-button.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { renderHomeLocalPrWindowIcon } from "./home-icons.js";
import {
  useHomeLocalPr,
  useHomeLocalPrOpen,
  useHomeLocalPrRows,
  type HomeLocalPrOpenState,
} from "./use-home-local-pr.js";
import { localPrOpenRowStatusLabel } from "../local-pr/local-pr-review.js";

const states = ["open", "merged", "closed"] as const;
const stateLabels = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
} as const;

/** 保存済みの PR の状態別件数と、各 PR を開く操作をリポジトリ単位で描画する。 */
export function HomeLocalPrPanel({
  api = getWithMateApi(),
  searchText,
  windowOpen,
}: {
  api?: HomeLocalPrApi | null;
  searchText: string;
  windowOpen: HomeLocalPrOpenState;
}) {
  const [filter, setFilter] = useState<HomeLocalPrRowsInput["state"]>("open");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const groups = useHomeLocalPr(api);
  const rows = useHomeLocalPrRows(api, selectedId, filter);
  const { pending, error, retry } = selectedId ? rows : groups;
  const { data } = groups;
  const visibleData = selectedId ? rows.data : data;
  const labels = repositoryDisplayLabels(data ?? []);
  const query = searchText.trim().toLocaleLowerCase();
  const visibleRepositories = data?.filter((repo) =>
    labels.get(repo.repositoryId)?.toLocaleLowerCase().includes(query),
  );

  return (
    <section
      id="home-panel-localPr"
      className="home-local-pr-panel"
      role="tabpanel"
      aria-label="Pull Requests"
      aria-busy={pending}
    >
      {api && (
        <div className="home-local-pr-toolbar">
          {selectedId && (
            <>
              <BackNavigationButton
                label="Back To Repositories"
                onBack={() => setSelectedId(null)}
              />
              <h2>{labels.get(selectedId)}</h2>
            </>
          )}
          <button
            type="button"
            className="launch-toggle home-local-pr-window"
            disabled={windowOpen.opening}
            aria-busy={windowOpen.opening}
            aria-label="Open Pull Requests"
            title="Open Pull Requests"
            onClick={() => void windowOpen.open()}
          >
            <ButtonContent busy={windowOpen.opening}>
              {renderHomeLocalPrWindowIcon()}
            </ButtonContent>
          </button>
          {selectedId && (
            <select
              className="home-local-pr-filter"
              aria-label="Pull Request Status"
              value={filter}
              onChange={(event) =>
                setFilter(event.target.value as HomeLocalPrRowsInput["state"])
              }
            >
              {states.map((state) => (
                <option key={state} value={state}>
                  {stateLabels[state]}
                </option>
              ))}
              <option value="all">All</option>
            </select>
          )}
        </div>
      )}
      {pending && !visibleData && (
        <LoadingIndicator label="Loading Pull Requests" />
      )}
      {error && (
        <LoadError
          message={
            visibleData
              ? "Could not refresh local pull requests."
              : "Could not load local pull requests."
          }
          onRetry={retry}
        />
      )}
      <div className="home-local-pr-results">
        {api &&
          !selectedId &&
          visibleRepositories?.map((repo) => (
            <button
              type="button"
              className="home-local-pr-repo"
              key={repo.repositoryId}
              onClick={() => {
                setFilter("open");
                setSelectedId(repo.repositoryId);
              }}
            >
              <strong>{labels.get(repo.repositoryId)}</strong>
              <span className="home-local-pr-counts">
                {states.map((state) => (
                  <span key={state}>
                    {stateLabels[state]}{" "}
                    {repo.counts[state].toLocaleString("en-US")}
                  </span>
                ))}
              </span>
            </button>
          ))}
        {api && selectedId && rows.data && (
          <ul className="home-local-pr-items">
            {rows.data.map((item) => (
              <HomeLocalPrRow
                key={item.id}
                api={api}
                item={item}
                query={query}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/** クリックとその失敗を対象の PR に結び付け、他の行の表示や操作を保つ。 */
function HomeLocalPrRow({
  api,
  item,
  query,
}: {
  api: HomeLocalPrApi;
  item: LocalPrOverviewItem;
  query: string;
}) {
  const detailsId = useId();
  const targetBranch = item.targetBranch.replace(/^refs\/heads\//u, "");
  const matches = [item.title, targetBranch].some((label) =>
    label.toLocaleLowerCase().includes(query),
  );
  // 絞り込みで非表示の間も、開始済みの Open と失敗時の Retry を保持する。
  return (
    <li className="home-local-pr-row" hidden={!matches}>
      <HomeLocalPrOpen
        api={api}
        target={{ prId: item.id }}
        className="home-local-pr-open"
        label={`Open ${item.title}`}
        describedBy={detailsId}
      >
        {item.title}
      </HomeLocalPrOpen>
      <span className="home-local-pr-meta" id={detailsId}>
        {localPrOpenRowStatusLabel(item) ?? stateLabels[item.state]} ·
        Submission {item.latestVersion.toLocaleString("en-US")} · {targetBranch}
      </span>
    </li>
  );
}

/** 指定した PR を開き、操作ごとの待機と失敗を扱う。 */
function HomeLocalPrOpen({
  api,
  target,
  children,
  className,
  label,
  describedBy,
}: {
  api: HomeLocalPrApi;
  target: LocalPrWindowTarget;
  children: ReactNode;
  className: string;
  label?: string;
  describedBy?: string;
}) {
  const { opening, error, open } = useHomeLocalPrOpen(() =>
    api.openHomeLocalPr(target),
  );

  return (
    <>
      <button
        type="button"
        className={className}
        disabled={opening}
        aria-busy={opening}
        aria-describedby={describedBy}
        aria-label={label}
        title={label}
        onClick={() => void open()}
      >
        <ButtonContent busy={opening}>{children}</ButtonContent>
      </button>
      {error && (
        <LoadError
          message="Could not open this pull request."
          onRetry={() => void open()}
          retryDisabled={opening}
          retryBusy={opening}
        />
      )}
    </>
  );
}
