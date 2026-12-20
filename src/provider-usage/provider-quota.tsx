import { useEffect, useId, useState, type CSSProperties } from "react";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { CloseButton } from "../ui/close-button.js";
import { startAppSettingsSubscription } from "../settings/app-settings-subscription.js";
import {
  formatQuotaTimestamp,
  projectQuotaRemaining,
  providerQuotaName,
} from "./provider-quota-projection.js";
import {
  useProviderQuota,
  type ProviderQuotaApi,
} from "./use-provider-quota.js";

/** 一つの Provider の主要枠を表示し、ポップオーバーで追加枠や取得失敗前の値も確認できるようにする。 */
export function ProviderQuota({
  api,
  providerId,
  showProviderName = false,
}: {
  api: ProviderQuotaApi | null;
  providerId: string;
  showProviderName?: boolean;
}) {
  const { telemetry, readStatus, retry } = useProviderQuota(api, providerId);
  const id = useId();
  const [position, setPosition] = useState<CSSProperties>({});
  const name = providerQuotaName(providerId);
  const windows = projectQuotaRemaining(
    telemetry,
    showProviderName ? "monitor" : "session",
  );
  const summary = windows.filter((window) => window.summary);
  const loading = readStatus === "loading" || telemetry?.status === "loading";
  const failed = readStatus === "error" || telemetry?.status === "error";
  if (
    providerId === "opencode" &&
    telemetry?.status === "unsupported" &&
    !loading &&
    !failed
  )
    return null;
  const named = showProviderName || providerId === "opencode";
  const status = failed
    ? "Update Failed"
    : telemetry?.status === "unsupported"
      ? "Not Supported"
      : windows.length
        ? ""
        : "Not Yet Available";
  return (
    <div className={`provider-quota${named ? " provider-quota-named" : ""}`}>
      <button
        type="button"
        className="provider-quota-details-button"
        popoverTarget={id}
        aria-label={`${name} quota details`}
        title={`${name} Quota Details`}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          const width = Math.min(300, window.innerWidth - 24);
          setPosition({
            width,
            left: Math.max(
              12,
              Math.min(rect.left, window.innerWidth - width - 12),
            ),
            ...(rect.top > window.innerHeight / 2
              ? { bottom: window.innerHeight - rect.top + 8, top: "auto" }
              : { top: rect.bottom + 8, bottom: "auto" }),
          });
        }}
      >
        <span aria-hidden="true">i</span>
      </button>
      {named ? <span className="provider-quota-name">{name}</span> : null}
      <span
        className="provider-quota-values"
        aria-label={`${name} remaining quota`}
        tabIndex={showProviderName ? undefined : 0}
      >
        {summary.length ? (
          summary.map((window, index) => (
            <span key={window.key}>
              {index ? <span aria-hidden="true"> · </span> : null}
              {showProviderName
                ? window.remaining
                : `${window.label} ${window.remaining}`}
            </span>
          ))
        ) : (
          <span title={status || "See Details"}>
            {loading
              ? null
              : !showProviderName && windows.length
                ? "See Details"
                : "—"}
          </span>
        )}
      </span>
      {loading ? (
        <LoadingIndicator label={`${name} quota loading`} inline />
      ) : null}
      {failed ? (
        <span
          className="provider-quota-error"
          role="img"
          aria-label={`${name} quota update failed`}
          title="Update Failed"
        >
          !
        </span>
      ) : null}
      <section
        id={id}
        popover="auto"
        className="provider-quota-popover"
        style={position}
        aria-label={`${name} quota details`}
      >
        <div className="provider-quota-detail-head">
          <h3>{name}</h3>
          <CloseButton
            ariaLabel="Close Quota Details"
            onClose={() => document.getElementById(id)?.hidePopover()}
          />
        </div>
        {failed ? (
          <p role="status">
            {windows.length
              ? "Update Failed · Previous Values"
              : "Update Failed"}
          </p>
        ) : null}
        {readStatus === "error" ? (
          <button
            type="button"
            className="drawer-toggle compact secondary"
            onClick={retry}
          >
            Retry
          </button>
        ) : null}
        {loading ? (
          <LoadingIndicator label={`${name} quota loading`} inline />
        ) : null}
        {!loading && !failed && status ? <p>{status}</p> : null}
        <dl
          className="provider-quota-detail-list"
          aria-label={`${name} remaining quota details`}
        >
          {windows.map((window) => (
            <div key={window.key}>
              <dt>{window.label}</dt>
              <dd>{window.remaining}</dd>
              {window.resetDate &&
              Number.isFinite(Date.parse(window.resetDate)) ? (
                <>
                  <dt>Resets</dt>
                  <dd>{formatQuotaTimestamp(window.resetDate)}</dd>
                </>
              ) : null}
            </div>
          ))}
        </dl>
        {failed && windows.length && telemetry?.updatedAt ? (
          <p className="provider-quota-note">
            Updated {formatQuotaTimestamp(telemetry.updatedAt)}
          </p>
        ) : null}
      </section>
    </div>
  );
}

/** 利用枠の取得・購読と、有効な Provider を判定するための設定 API。 */
type OverviewApi = ProviderQuotaApi &
  Pick<WithMateWindowApi, "getAppSettings" | "subscribeAppSettings">;

/** 設定で有効になっている Provider の利用枠を一覧表示し、設定が変われば対象を更新する。 */
export function ProviderQuotaOverview({ api }: { api: OverviewApi | null }) {
  const [providers, setProviders] = useState<string[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setStatus("loading");
    if (!api) {
      setStatus("error");
      return;
    }
    return startAppSettingsSubscription({
      api,
      loadInitial: true,
      /** 有効な Provider の一覧に置き換え、設定を取得済みとする。 */
      applyAppSettings(settings) {
        setProviders(
          Object.entries(settings.codingProviderSettings)
            .filter(([id, value]) => id !== "copilot" && value.enabled)
            .map(([id]) => id),
        );
        setStatus("ready");
      },
      /** 初回取得の失敗を表示し、設定の読み直しを選べるようにする。 */
      onInitialLoadError() {
        setStatus("error");
      },
    });
  }, [api, retry]);
  return (
    <section className="provider-quota-overview" aria-label="Provider Quotas">
      {status === "loading" ? (
        <LoadingIndicator label="Provider settings loading" inline />
      ) : null}
      {status === "error" ? (
        <LoadError
          message="Could not load provider settings."
          onRetry={() => setRetry((value) => value + 1)}
        />
      ) : null}
      {providers.map((id) => (
        <ProviderQuota key={id} api={api} providerId={id} showProviderName />
      ))}
    </section>
  );
}
