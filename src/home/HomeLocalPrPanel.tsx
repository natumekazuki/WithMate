import { useId, useState, type ReactNode } from "react";
import type { LocalPrWindowTarget } from "../../src-shared/local-pr/local-pr-contract.js";
import type {
  HomeLocalPrApi,
  LocalPrOverviewItem,
} from "../../src-shared/local-pr/local-pr-overview.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { ButtonContent } from "../ui/button-content.js";
import { BackNavigationButton } from "../ui/back-navigation-button.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { renderHomeMonitorWindowIcon } from "./home-icons.js";
import { useHomeLocalPr } from "./use-home-local-pr.js";

const states = ["open", "merged", "closed"] as const;
const stateLabels = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
} as const;

/** 同名リポジトリだけを親フォルダーで識別し、必要な分だけ上位へたどる。 */
function repositoryLabels(
  groups: NonNullable<ReturnType<typeof useHomeLocalPr>["data"]>,
) {
  const result = new Map<string, string>();
  for (const repo of groups) {
    const matches = groups.filter((other) => other.label === repo.label);
    if (matches.length === 1) {
      result.set(repo.repositoryId, repo.label);
      continue;
    }
    /** 表示名から除いた上位パスを返す。 */
    const parents = (id: string) => {
      const segments = id.split(/[\\/]+/u).filter(Boolean);
      if (segments.at(-1)?.toLowerCase() === ".git") segments.pop();
      segments.pop();
      return segments;
    };
    const parts = parents(repo.repositoryPath);
    let depth = 1;
    while (
      depth < parts.length &&
      matches.some(
        (other) =>
          other.repositoryId !== repo.repositoryId &&
          parents(other.repositoryPath).slice(-depth).join("/") ===
            parts.slice(-depth).join("/"),
      )
    )
      depth++;
    result.set(
      repo.repositoryId,
      `${repo.label} · ${parts.slice(-depth).join("/")}`,
    );
  }
  return result;
}

/** 保存済みの PR の状態別件数と、各 PR を開く操作をリポジトリ単位で描画する。 */
export function HomeLocalPrPanel({
  api = getWithMateApi(),
}: {
  api?: HomeLocalPrApi | null;
}) {
  const { data, pending, error, retry } = useHomeLocalPr(api);
  const [filter, setFilter] = useState("open");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = data?.find((repo) => repo.repositoryId === selectedId);
  const labels = repositoryLabels(data ?? []);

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
              onChange={(event) => setFilter(event.target.value)}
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
        {api && selected && (
          <ul className="home-local-pr-items">
            {selected.items
              .filter((item) => filter === "all" || item.state === filter)
              .map((item) => (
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
        />
      )}
    </>
  );
}
