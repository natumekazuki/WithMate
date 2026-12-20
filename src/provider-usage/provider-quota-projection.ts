import type {
  ProviderQuotaTelemetry,
  ProviderRateLimitWindow,
} from "../../src-shared/session/runtime-state.js";

/** 利用枠の残量・リセット時刻と、要約に含めるかを表す表示行。 */
export type QuotaRemainingWindow = {
  key: string;
  label: string;
  remaining: string;
  resetDate?: string;
  summary: boolean;
};

/** 既知の Provider は表示名に置き換え、それ以外は ID をそのまま使う。 */
export function providerQuotaName(providerId: string): string {
  return (
    (
      {
        codex: "Codex",
        claude: "Claude",
        opencode: "OpenCode Go",
        antigravity: "Antigravity",
      } as Record<string, string>
    )[providerId] ?? providerId
  );
}

/** 0〜100 の有限値を小数1桁に丸め、範囲外や不明な値はダッシュで示す。 */
function percentage(value: number): string {
  if (value > 0 && value < 0.1) return "<0.1%";
  return Number.isFinite(value) && value >= 0 && value <= 100
    ? `${Number(value.toFixed(1))}%`
    : "—";
}

/** 正の期間を割り切れる最大単位（日・時・分）で表し、不明な期間は省く。 */
function periodLabel(minutes: number | undefined): string | null {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0)
    return null;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** Session の常時表示では追加枠・モデル別枠を詳細に分ける。 */
function isPrimaryWindow(
  provider: string,
  window: ProviderRateLimitWindow,
): boolean {
  switch (provider) {
    case "claude":
      return window.quotaKey === "five_hour" || window.quotaKey === "seven_day";
    case "opencode":
      return ["rolling", "weekly", "monthly"].includes(window.quotaKey);
    case "antigravity":
      return window.windowDurationMinutes === 300;
    case "codex":
      return /^codex:(primary|secondary)$/.test(window.quotaKey);
    default:
      return false;
  }
}

/** Monitor は実残量ゼロの最長枠、なければ取得済みの最短枠を選ぶ。月間は固定日数に換算しない。 */
function selectMonitorWindow(
  telemetry: ProviderQuotaTelemetry,
): ProviderRateLimitWindow | undefined {
  const candidates = (telemetry.rateLimits ?? []).filter(
    (window) =>
      Number.isFinite(window.usedPercentage) &&
      window.usedPercentage >= 0 &&
      window.usedPercentage <= 100 &&
      (telemetry.provider === "antigravity"
        ? /^gemini(?:-|$)/i.test(window.quotaKey)
        : isPrimaryWindow(telemetry.provider, window)),
  );
  const exhausted = candidates.filter(
    (window) => window.usedPercentage === 100,
  );
  /** 期間不明の枠は、同じ残量区分に既知の期間がないときだけ使う。 */
  const rank = (window: ProviderRateLimitWindow) => {
    if (telemetry.provider === "opencode" && window.quotaKey === "monthly")
      return exhausted.length ? -Infinity : Number.MAX_VALUE;
    const minutes = window.windowDurationMinutes;
    if (!minutes || !Number.isFinite(minutes) || minutes < 0) return Infinity;
    return exhausted.length ? -minutes : minutes;
  };
  return (exhausted.length ? exhausted : candidates).sort(
    (a, b) => rank(a) - rank(b),
  )[0];
}

/** 取得した全枠を詳細用に整え、表示先ごとに常時表示する枠を指定する。 */
export function projectQuotaRemaining(
  telemetry: ProviderQuotaTelemetry | null,
  surface: "session" | "monitor" = "session",
): QuotaRemainingWindow[] {
  if (!telemetry) return [];
  const representative =
    surface === "monitor" ? selectMonitorWindow(telemetry) : undefined;
  return (telemetry.rateLimits ?? []).map((window) => {
    const period = periodLabel(window.windowDurationMinutes);
    const primary = isPrimaryWindow(telemetry.provider, window);
    return {
      key: window.quotaKey,
      label:
        telemetry.provider === "antigravity"
          ? (window.label ?? window.quotaKey)
          : primary
            ? (period ?? window.label ?? window.quotaKey)
            : telemetry.provider === "codex"
              ? [
                  window.label ?? window.quotaKey,
                  period ?? (window.label ? window.quotaKey : null),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : (window.label ??
                [window.quotaKey, period].filter(Boolean).join(" · ")),
      remaining: percentage(100 - window.usedPercentage),
      resetDate: window.resetDate,
      summary: surface === "monitor" ? window === representative : primary,
    };
  });
}

/** 有効な日時を利用環境のタイムゾーンで表示し、空または無効な日時は利用不可とする。 */
export function formatQuotaTimestamp(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "Not Available";
  return new Date(value).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
