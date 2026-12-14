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
import { renderHomeMonitorWindowIcon } from "./home-icons.js";
import {
  useHomeLocalPr,
  useHomeLocalPrOpen,
  useHomeLocalPrRows,
  type HomeLocalPrOpenState,
} from "./use-home-local-pr.js";
import { localPrReviewLabel } from "../local-pr/local-pr-review.js";

const states = ["open", "merged", "closed"] as const;
const stateLabels = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
} as const;

/** 保存済みの PR の状態別件数と、各 PR を開く操作をリポジトリ単位で描画する。 */
export function HomeLocalPrPanel({
  api = getWithMateApi(),
  windowOpen,
}: {
  api?: HomeLocalPrApi | null;
  windowOpen?: HomeLocalPrOpenState;
}) {
  const [filter, setFilter] = useState<HomeLocalPrRowsInput["state"]>("open");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const groups = useHomeLocalPr(api);
  const rows = useHomeLocalPrRows(api, selectedId, filter);
  const { pending, error, retry } = selectedId ? rows : groups;
  const { data } = groups;
  const visibleData = selectedId ? rows.data : data;
  const labels = repositoryDisplayLabels(data ?? []);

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
          <HomeLocalPrOpen
            api={api}
            sharedOpen={windowOpen}
            className="launch-toggle home-local-pr-window"
            label="Open Pull Requests"
          >
            {renderHomeMonitorWindowIcon()}
          </HomeLocalPrOpen>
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
          data?.map((repo) => (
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
              <HomeLocalPrRow key={item.id} api={api} item={item} />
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
}: {
  api: HomeLocalPrApi;
  item: LocalPrOverviewItem;
}) {
  const detailsId = useId();
  return (
    <li className="home-local-pr-row">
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
        {item.review
          ? localPrReviewLabel(item.review)
          : stateLabels[item.state]}{" "}
        · Submission {item.latestVersion.toLocaleString("en-US")} ·{" "}
        {item.targetBranch.replace(/^refs\/heads\//u, "")}
      </span>
    </li>
  );
}

/** 一覧と行で同じ起動処理を使い、開始した操作ごとに待機と失敗を扱う。 */
function HomeLocalPrOpen({
  api,
  target,
  sharedOpen,
  children,
  className,
  label,
  describedBy,
}: {
  api: HomeLocalPrApi;
  target?: LocalPrWindowTarget;
  sharedOpen?: HomeLocalPrOpenState;
  children: ReactNode;
  className: string;
  label?: string;
  describedBy?: string;
}) {
  const ownOpen = useHomeLocalPrOpen(() => api.openHomeLocalPr(target));
  const { opening, open } = sharedOpen ?? ownOpen;
  // 親ヘッダーと起動状態を共有する一覧入口では、エラー表示と Retry をヘッダー側の1か所へまとめる。
  const error = sharedOpen ? false : ownOpen.error;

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
          message={
            target
              ? "Could not open this pull request."
              : "Could not open Pull Requests."
          }
          onRetry={() => void open()}
          retryDisabled={opening}
          retryBusy={opening}
        />
      )}
    </>
  );
}
