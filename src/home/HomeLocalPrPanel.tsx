import { useId, useState, type ReactNode } from "react";
import type { LocalPrWindowTarget } from "../../src-shared/local-pr/local-pr-contract.js";
import type {
  HomeLocalPrApi,
  LocalPrOverviewItem,
} from "../../src-shared/local-pr/local-pr-overview.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { ButtonContent } from "../ui/button-content.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { useHomeLocalPr } from "./use-home-local-pr.js";

const states = ["open", "merged", "closed"] as const;
const stateLabels = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
} as const;

/** 保存済みの PR の状態別件数と、各 PR を開く操作をリポジトリ単位で描画する。 */
export function HomeLocalPrPanel({
  api = getWithMateApi(),
}: {
  api?: HomeLocalPrApi | null;
}) {
  const { data, pending, error, retry } = useHomeLocalPr(api);
  const [filter, setFilter] = useState("open");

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
          <HomeLocalPrOpen api={api} className="launch-toggle">
            Open Pull Requests
          </HomeLocalPrOpen>
          <label className="home-local-pr-filter">
            Status
            <select
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            >
              {states.map((state) => (
                <option key={state} value={state}>
                  {stateLabels[state]}
                </option>
              ))}
              <option value="all">All</option>
            </select>
          </label>
        </div>
      )}
      {pending && !data && <LoadingIndicator label="Loading Pull Requests" />}
      {error && (
        <LoadError
          message={
            data
              ? "Could not refresh local pull requests."
              : "Could not load local pull requests."
          }
          onRetry={retry}
        />
      )}
      <div className="home-local-pr-results">
        {api &&
          data?.map((repo) => (
            <section
              className="home-local-pr-repo"
              key={repo.repositoryId}
              aria-label={repo.repositoryId}
            >
              <header>
                <h2>{repo.label}</h2>
                <div className="home-local-pr-path">{repo.repositoryId}</div>
              </header>
              <ul
                className="home-local-pr-counts"
                aria-label="Pull Request Counts"
              >
                {states.map((state) => (
                  <li key={state}>
                    {stateLabels[state]}{" "}
                    <strong>
                      {repo.counts[state].toLocaleString("en-US")}
                    </strong>
                  </li>
                ))}
              </ul>
              <ul className="home-local-pr-items">
                {repo.items
                  .filter((item) => filter === "all" || item.state === filter)
                  .map((item) => (
                    <HomeLocalPrRow key={item.id} api={api} item={item} />
                  ))}
              </ul>
            </section>
          ))}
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
        {stateLabels[item.state]} · Submission{" "}
        {item.latestVersion.toLocaleString("en-US")} ·{" "}
        {item.targetBranch.replace(/^refs\/heads\//u, "")}
      </span>
    </li>
  );
}

/** 一覧と行で同じ起動処理を使い、開始した操作ごとに待機と失敗を扱う。 */
function HomeLocalPrOpen({
  api,
  target,
  children,
  className,
  label,
  describedBy,
}: {
  api: HomeLocalPrApi;
  target?: LocalPrWindowTarget;
  children: ReactNode;
  className: string;
  label?: string;
  describedBy?: string;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);

  /** repo を条件にせず、共通画面を一覧または指定 PR で開く。 */
  async function open() {
    setOpening(true);
    setError(false);
    try {
      await api.openHomeLocalPr(target);
    } catch {
      // クリックの失敗を一覧の取得失敗と混同しない。
      setError(true);
    } finally {
      setOpening(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={className}
        disabled={opening}
        aria-busy={opening}
        aria-describedby={describedBy}
        aria-label={label}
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
        />
      )}
    </>
  );
}
