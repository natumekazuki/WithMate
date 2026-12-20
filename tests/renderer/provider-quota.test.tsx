import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ProviderQuotaTelemetry } from "../../src-shared/session/runtime-state.js";
import {
  ProviderQuota,
  ProviderQuotaOverview,
} from "../../src/provider-usage/provider-quota.js";
import { HomeMonitorContent } from "../../src/home/HomeMonitorContent.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { projectQuotaRemaining } from "../../src/provider-usage/provider-quota-projection.js";
import type { ProviderQuotaApi } from "../../src/provider-usage/use-provider-quota.js";

/** 利用枠 UI の DOM と描画 root を作り、変更したグローバルを復元できるようにする。 */
function createQuotaView() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://withmate.local",
  });
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const previous = keys.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  [dom.window, dom.window.document, dom.window.HTMLElement, true].forEach(
    (value, index) =>
      Object.defineProperty(globalThis, keys[index], {
        configurable: true,
        value,
      }),
  );
  const element = dom.window.document.getElementById("root")!;
  const root = createRoot(element);
  return {
    dom,
    element,
    root,
    /** DOM を閉じ、テスト前のグローバル定義に戻す。 */
    close() {
      dom.window.close();
      keys.forEach((key, index) => {
        const descriptor = previous[index];
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      });
    },
  };
}

/** Provider ごとの代表的な利用枠を、使用率を変更できる取得済みデータとして作る。 */
function quota(provider = "codex", used = 20): ProviderQuotaTelemetry {
  return {
    provider,
    updatedAt: "2026-10-17T05:00:00Z",
    snapshots: [],
    status: "ready",
    rateLimits: [
      {
        quotaKey:
          provider === "claude"
            ? "five_hour"
            : provider === "opencode"
              ? "rolling"
              : "codex:primary",
        usedPercentage: used,
        windowDurationMinutes: 300,
      },
    ],
  };
}

/** 初回読込を通知より遅らせるため、成功と失敗を外から確定できる Promise を用意する。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// @test-value v2
// kind = "contract"
// claim = "残率は使用率だけを反転し、非有限・範囲外値を不明として扱い、標準窓と追加窓を分離し未返却窓を補わない"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md#共通の残量表示" }
// fault = "不正値を0/100にする、追加枠をsummaryへ混ぜるか架空の期間を追加する"
// observable = "projectionの期間label・残率・summary区分・resetと返却件数"
// observation_boundary = "public-boundary"
// scope = "共通quota残率projection"
// lifecycle = "permanent"
// impact = "残量や適用期間を誤認してprovider選択を誤る"
// distinction = "型検査では使用率と残率の方向・欠損値・有限範囲を検出できない"
// @end-test-value
/** 使用率だけを残率へ変換し、無効な割合は不明とする。取得済みの標準枠と追加枠は分類し、未取得の枠を追加しない。 */
test("quotaは残率に統一し未知値と追加枠を分離する", () => {
  for (const [used, expected] of [
    [0, "100%"],
    [100, "0%"],
    [99.9, "0.1%"],
    [99.91, "<0.1%"],
    [25.5, "74.5%"],
    [NaN, "—"],
    [Infinity, "—"],
    [-1, "—"],
    [101, "—"],
  ] as const) {
    assert.deepEqual(projectQuotaRemaining(quota("codex", used)), [
      {
        key: "codex:primary",
        label: "5h",
        remaining: expected,
        resetDate: undefined,
        summary: true,
      },
    ]);
  }
  const claude = quota("claude");
  claude.rateLimits!.push(
    {
      quotaKey: "seven_day",
      usedPercentage: 75,
      windowDurationMinutes: 10080,
      resetDate: "2026-10-20T00:00:00Z",
    },
    {
      quotaKey: "model_scoped:Opus",
      label: "Opus · 7 days",
      usedPercentage: 10,
      windowDurationMinutes: 10080,
    },
  );
  assert.deepEqual(
    projectQuotaRemaining(claude).map(
      ({ label, remaining, summary, resetDate }) => ({
        label,
        remaining,
        summary,
        resetDate,
      }),
    ),
    [
      { label: "5h", remaining: "80%", summary: true, resetDate: undefined },
      {
        label: "7d",
        remaining: "25%",
        summary: true,
        resetDate: "2026-10-20T00:00:00Z",
      },
      {
        label: "Opus · 7 days",
        remaining: "90%",
        summary: false,
        resetDate: undefined,
      },
    ],
  );
  assert.equal(
    projectQuotaRemaining({
      ...quota(),
      rateLimits: [{ quotaKey: "extra:primary", usedPercentage: 1 }],
    })[0]?.summary,
    false,
  );
  assert.deepEqual(projectQuotaRemaining(null), []);
  assert.deepEqual(
    projectQuotaRemaining({
      provider: "opencode",
      updatedAt: null,
      snapshots: [],
      status: "unsupported",
    }),
    [],
  );
  const go = quota("opencode", 100);
  go.rateLimits!.push(
    { quotaKey: "weekly", usedPercentage: 25, windowDurationMinutes: 10080 },
    {
      quotaKey: "monthly",
      label: "Monthly",
      usedPercentage: 0,
      resetDate: "2026-11-01T00:00:00Z",
    },
  );
  assert.deepEqual(
    projectQuotaRemaining(go).map(({ label, remaining, summary }) => [
      label,
      remaining,
      summary,
    ]),
    [
      ["5h", "0%", true],
      ["7d", "75%", true],
      ["Monthly", "100%", true],
    ],
  );
});

/** 月間を固定日数に換算せず、未取得や丸め誤差を使い切った枠と混同しない。 */
test("Monitor は最長の実残量ゼロ、次に取得済み最短の枠を選ぶ", () => {
  const go = quota("opencode");
  const monthly = {
    quotaKey: "monthly",
    label: "Monthly",
    usedPercentage: 100,
  };
  const weekly = {
    quotaKey: "weekly",
    windowDurationMinutes: 10080,
    usedPercentage: 100,
  };
  const rolling = {
    quotaKey: "rolling",
    windowDurationMinutes: 300,
    usedPercentage: 100,
  };
  go.rateLimits = [weekly, monthly, rolling];
  /** 詳細は受信順を維持し、代表枠だけを選び出す。 */
  const summary = () =>
    projectQuotaRemaining(go, "monitor")
      .filter((row) => row.summary)
      .map((row) => [row.key, row.remaining]);
  assert.deepEqual(summary(), [["monthly", "0%"]]);
  monthly.usedPercentage = 99.99;
  assert.deepEqual(summary(), [["weekly", "0%"]]);
  weekly.usedPercentage = 0;
  rolling.usedPercentage = 42;
  assert.deepEqual(summary(), [["rolling", "58%"]]);
  rolling.usedPercentage = NaN;
  assert.deepEqual(summary(), [["weekly", "100%"]]);
  go.rateLimits = [monthly];
  assert.deepEqual(summary(), [["monthly", "<0.1%"]]);
  go.rateLimits = [rolling];
  assert.deepEqual(summary(), []);
});

/** Monitor で代表候補をモデル群で限定するのは Antigravity だけ。 */
test("Monitor は Antigravity の Gemini 枠と他社の追加枠を代表候補に含める", () => {
  const data = quota("antigravity");
  const thirdParty = {
    quotaKey: "3p-weekly",
    usedPercentage: 100,
    windowDurationMinutes: 10080,
  };
  data.rateLimits = [
    thirdParty,
    { ...thirdParty, quotaKey: "gemini-weekly", usedPercentage: 25 },
  ];
  assert.deepEqual(
    projectQuotaRemaining(data, "monitor").map((row) => [
      row.remaining,
      row.summary,
    ]),
    [
      ["0%", false],
      ["75%", true],
    ],
  );
  data.rateLimits = [thirdParty];
  assert.equal(projectQuotaRemaining(data, "monitor")[0].summary, false);
  const claude = quota("claude");
  const opus = { ...thirdParty, quotaKey: "model_scoped:Opus" };
  claude.rateLimits!.push(opus);
  assert.deepEqual(
    projectQuotaRemaining(claude, "monitor").map((row) => row.summary),
    [false, true],
  );
  assert.deepEqual(
    projectQuotaRemaining(claude).map((row) => row.summary),
    [true, false],
  );
  opus.usedPercentage = 99.9;
  assert.deepEqual(
    projectQuotaRemaining(claude, "monitor").map((row) => row.summary),
    [true, false],
  );
  const codex = quota("codex");
  codex.rateLimits = [{ quotaKey: "extra:primary", usedPercentage: 99.9 }];
  const [extra] = projectQuotaRemaining(codex, "monitor");
  assert.equal(extra.summary, true);
  assert.equal(extra.remaining, "0.1%");
});

// @test-value v2
// kind = "contract"
// claim = "quota UIは通知優先とprovider切替の失効を守り、OpenCode Goを明示して正常な枠なしだけを非表示にし、未取得・loading・失敗・前回値を区別する"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md#共通の残量表示" }
// fault = "旧通知が現在値を巻き戻す、Window表示でremote取得する、Go失敗を枠なしとして隠す、Go枠が返った後も再表示しない、Goのlabelを省く"
// observable = "表示残率・popupのreset/前回値/時刻・Go名と枠なし時のDOM不在・loading/error indicator・cacheOnly引数・購読解除"
// observation_boundary = "component-behavior"
// scope = "ProviderQuotaのsnapshot/通知/切替/unmount lifecycle"
// lifecycle = "permanent"
// impact = "別providerや古いaccountの値を現在の残量として表示する"
// distinction = "実componentのeffectとDOMを通し、projection単体では観測できない非同期競合を検出する"
// @end-test-value
/** 初回取得より更新通知を優先し、Provider 切替後に古い値を出さない。未取得・待機・失敗を区別し、OpenCode Go の非対応だけを非表示にする。 */
test("quota UIは通知と送信先を優先し、失敗時も値と状態を区別する", async () => {
  const { dom, element, root, close } = createQuotaView();
  const first = deferred<ProviderQuotaTelemetry | null>();
  const second = deferred<ProviderQuotaTelemetry | null>();
  const listeners = new Set<
    Parameters<ProviderQuotaApi["subscribeProviderQuotaTelemetry"]>[0]
  >();
  const reads: Parameters<ProviderQuotaApi["getProviderQuotaTelemetry"]>[] = [];
  const api: ProviderQuotaApi = {
    /** 読込先とキャッシュ限定指定を記録し、初回と後続の読込に別の保留応答を返す。 */
    getProviderQuotaTelemetry: async (...args) => {
      reads.push(args);
      return reads.length === 1 ? first.promise : second.promise;
    },
    /** 購読中に限り、テストから利用枠の更新を配信できるようにする。 */
    subscribeProviderQuotaTelemetry: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  /** 指定 Provider の利用枠通知を配信し、React の描画更新を確定する。 */
  const emit = async (id: string, value: ProviderQuotaTelemetry | null) =>
    act(async () => {
      listeners.forEach((listener) => listener(id, value));
    });
  try {
    await act(async () =>
      root.render(<ProviderQuota api={api} providerId="codex" />),
    );
    assert.ok(element.querySelector('[aria-label="Codex quota loading"]'));
    assert.deepEqual(reads, [["codex", { cacheOnly: true }]]);
    const oldListener = [...listeners][0]!;
    await emit("codex", quota("codex", 30));
    await act(async () => first.resolve(quota("codex", 10)));
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "5h 70%",
    );
    await emit("codex", { ...quota("codex", 30), status: "error" });
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "5h 70%",
    );
    assert.ok(
      element.querySelector('[aria-label="Codex quota update failed"]'),
    );
    const detail = dom.window.document.querySelector("[popover]")!;
    assert.match(detail.textContent ?? "", /Update Failed · Previous Values/);
    assert.match(detail.textContent ?? "", /Updated Oct 17, 2026/);
    const button = element.querySelector("button")!;
    assert.equal(button.getAttribute("popovertarget"), detail.id);
    assert.equal(element.firstElementChild?.firstElementChild, button);
    await act(async () =>
      dom.window.dispatchEvent(new dom.window.Event("focus")),
    );
    assert.equal(reads.length, 1);

    await act(async () =>
      root.render(<ProviderQuota api={api} providerId="claude" />),
    );
    assert.ok(element.querySelector('[aria-label="Claude quota loading"]'));
    assert.doesNotMatch(element.textContent ?? "", /70%/);
    await emit("claude", {
      provider: "claude",
      status: "unsupported",
      updatedAt: null,
      snapshots: [],
    });
    await act(async () => second.reject(new Error("late read")));
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "—",
    );
    assert.equal(
      element
        .querySelector(".provider-quota-values span")
        ?.getAttribute("title"),
      "Not Supported",
    );
    assert.match(
      dom.window.document.querySelector("[popover]")?.textContent ?? "",
      /Not Supported/,
    );
    assert.deepEqual(reads, [
      ["codex", { cacheOnly: true }],
      ["claude", { cacheOnly: true }],
    ]);
    await emit("claude", quota("claude", 0));
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "5h 100%",
    );
    assert.equal(
      element.querySelector('[aria-label="Claude quota loading"]'),
      null,
    );
    await act(async () => oldListener("codex", quota("codex", 99)));
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "5h 100%",
    );
    assert.equal(
      element.querySelector('[aria-label="Claude quota loading"]'),
      null,
    );
    const withReset = quota("claude", 0);
    withReset.rateLimits!.push({
      quotaKey: "seven_day",
      usedPercentage: 25,
      windowDurationMinutes: 10080,
      resetDate: "2026-10-20T05:00:00Z",
    });
    await emit("claude", withReset);
    const rows = Array.from(
      element.querySelectorAll(".provider-quota-detail-list > div"),
    );
    assert.deepEqual(
      rows.map((row) => [
        row.querySelector("dt")?.textContent,
        row.querySelector("dd")?.textContent,
      ]),
      [
        ["5h", "100%"],
        ["7d", "75%"],
      ],
    );
    assert.match(rows[1]?.textContent ?? "", /ResetsOct 20, 2026/);
    assert.equal(
      element.querySelector(".provider-quota-values")?.getAttribute("tabindex"),
      "0",
    );
    await emit("claude", null);
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "—",
    );

    await act(async () =>
      root.render(<ProviderQuota api={api} providerId="opencode" />),
    );
    assert.ok(
      element.querySelector('[aria-label="OpenCode Go quota update failed"]'),
    );
    await emit("opencode", {
      provider: "opencode",
      updatedAt: null,
      snapshots: [],
      status: "unsupported",
    });
    assert.equal(element.childElementCount, 0);
    assert.equal(listeners.size, 1);
    await emit("opencode", {
      provider: "opencode",
      updatedAt: null,
      snapshots: [],
      status: "loading",
    });
    assert.ok(
      element.querySelector('[aria-label="OpenCode Go quota loading"]'),
    );
    await emit("opencode", null);
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "—",
    );
    assert.match(
      element.querySelector("[popover]")?.textContent ?? "",
      /Not Yet Available/,
    );
    await emit("opencode", quota("opencode", 100));
    assert.equal(
      element.querySelector(".provider-quota-name")?.textContent,
      "OpenCode Go",
    );
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "5h 0%",
    );
    assert.equal(
      element.querySelector(
        '[aria-label="OpenCode Go quota details"][popover] h3',
      )?.textContent,
      "OpenCode Go",
    );
    await emit("opencode", { ...quota("opencode", 100), status: "error" });
    assert.equal(
      element.querySelector(".provider-quota-values")?.textContent,
      "5h 0%",
    );
    assert.ok(
      element.querySelector('[aria-label="OpenCode Go quota update failed"]'),
    );
    assert.match(
      element.querySelector("[popover]")?.textContent ?? "",
      /Update Failed · Previous Values/,
    );
    await emit("opencode", {
      provider: "opencode",
      updatedAt: null,
      snapshots: [],
      status: "unsupported",
    });
    assert.equal(element.childElementCount, 0);
    assert.deepEqual(reads.at(-1), ["opencode", { cacheOnly: true }]);
  } finally {
    await act(async () => root.unmount());
    assert.equal(listeners.size, 0);
    close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "全体残量一覧は設定通知の有効providerだけを購読し、無効化で表示と購読を解除する"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md#共通の残量表示" }
// fault = "無効providerを残量一覧に残すか、遅い初期設定で新しい有効provider集合を巻き戻す"
// observable = "provider名付き行・snapshot read ID・quota/settings購読解除"
// observation_boundary = "component-behavior"
// scope = "ProviderQuotaOverview設定購読"
// lifecycle = "permanent"
// distinction = "Homeの固定fixtureでは有効化変更と初期設定競合を観測できない"
// @end-test-value
/** 有効な Provider の利用枠だけを読み込んで表示し、遅い初期設定は新しい通知を上書きせず、無効化後は不要な購読を解除する。 */
test("quota一覧は有効provider集合へ追従する", async () => {
  const { element, root, close } = createQuotaView();
  const initial = deferred<ReturnType<typeof createDefaultAppSettings>>();
  const settingsListeners = new Set<
    Parameters<WithMateWindowApi["subscribeAppSettings"]>[0]
  >();
  const quotaListeners = new Set<
    Parameters<ProviderQuotaApi["subscribeProviderQuotaTelemetry"]>[0]
  >();
  const reads: string[] = [];
  const api = {
    /** 初回の設定読込を保留し、先行する設定通知との競合を再現する。 */
    getAppSettings: () => initial.promise,
    /** 設定の変更を任意に通知できるようリスナーを記録し、解除時に配信先から外す。 */
    subscribeAppSettings: (
      listener: Parameters<WithMateWindowApi["subscribeAppSettings"]>[0],
    ) => {
      settingsListeners.add(listener);
      return () => {
        settingsListeners.delete(listener);
      };
    },
    /** 購読一覧が取りに行った Provider を記録し、対応する利用枠を返す。 */
    getProviderQuotaTelemetry: async (id: string) => {
      reads.push(id);
      return quota(id);
    },
    /** Provider ごとの利用枠購読の生存数を検査できるように、登録と解除を記録する。 */
    subscribeProviderQuotaTelemetry: (
      listener: Parameters<
        ProviderQuotaApi["subscribeProviderQuotaTelemetry"]
      >[0],
    ) => {
      quotaListeners.add(listener);
      return () => {
        quotaListeners.delete(listener);
      };
    },
  };
  try {
    await act(async () => root.render(<ProviderQuotaOverview api={api} />));
    assert.ok(
      element.querySelector('[aria-label="Provider settings loading"]'),
    );
    const settings = createDefaultAppSettings();
    settings.codingProviderSettings.copilot = {
      ...settings.codingProviderSettings.codex,
      enabled: true,
    };
    settings.codingProviderSettings.claude = {
      ...settings.codingProviderSettings.codex,
      enabled: true,
    };
    await act(async () =>
      settingsListeners.forEach((listener) => listener(settings)),
    );
    assert.deepEqual(reads, ["codex", "claude"]);
    assert.deepEqual(
      Array.from(
        element.querySelectorAll(".provider-quota-name"),
        (node) => node.textContent,
      ),
      ["Codex", "Claude"],
    );
    await act(async () => initial.resolve(createDefaultAppSettings()));
    assert.equal(element.querySelectorAll(".provider-quota-name").length, 2);
    settings.codingProviderSettings.codex.enabled = false;
    await act(async () =>
      settingsListeners.forEach((listener) => listener(settings)),
    );
    assert.deepEqual(
      Array.from(
        element.querySelectorAll(".provider-quota-name"),
        (node) => node.textContent,
      ),
      ["Claude"],
    );
    assert.equal(quotaListeners.size, 1);
  } finally {
    await act(async () => root.unmount());
    assert.equal(settingsListeners.size, 0);
    assert.equal(quotaListeners.size, 0);
    close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Monitorの残量要約は閉じても購読とDOMを保持し、再展開で最新の残率と取得失敗を表示する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "閉じた要約をunmountして購読を失う、再展開で古い値を表示する、残量更新で一覧を再mountする、またはremote取得する"
// observable = "要約の残率と失敗indicator、一覧DOM同一性とscrollTop、cacheOnly引数"
// observation_boundary = "component-behavior"
// scope = "共通HomeMonitorContentとProviderQuotaOverviewの表示・購読"
// lifecycle = "permanent"
// impact = "複数Sessionを監視する一覧の場所を失わず、残量を必要時に再確認できる"
// distinction = "ProviderQuota単体testではMonitorの状態更新とSession一覧のDOM保持を同時に確認できない"
// @end-test-value
/** Monitor の利用枠要約を閉じても更新通知を受け、再表示時に新しい残量と失敗を示す。Session 一覧とスクロール位置は保持する。 */
test("Monitorの残量要約は開閉中も購読と一覧を維持する", async () => {
  const { element, root, close } = createQuotaView();
  const listeners = new Set<
    Parameters<ProviderQuotaApi["subscribeProviderQuotaTelemetry"]>[0]
  >();
  const reads: Parameters<ProviderQuotaApi["getProviderQuotaTelemetry"]>[] = [];
  const api = {
    /** 利用枠要約の初期表示に既定の Provider 設定を返す。 */
    getAppSettings: async () => createDefaultAppSettings(),
    /** 設定は固定のため更新を送らず、解除時の処理も不要とする。 */
    subscribeAppSettings: () => () => {},
    /** 利用枠の取得条件を保存し、要約を開くための初回残量を返す。 */
    getProviderQuotaTelemetry: async (
      ...args: Parameters<ProviderQuotaApi["getProviderQuotaTelemetry"]>
    ) => {
      reads.push(args);
      return quota("codex", 20);
    },
    /** 要約が非表示でも残量更新を受けるか確かめるため、購読と解除を追跡する。 */
    subscribeProviderQuotaTelemetry: (
      listener: Parameters<
        ProviderQuotaApi["subscribeProviderQuotaTelemetry"]
      >[0],
    ) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  /** 同じ利用枠要約を持つ Monitor を描画し、フィードバックだけ更新しても一覧が再作成されないか確かめる。 */
  const render = (feedback = "") =>
    root.render(
      <HomeMonitorContent
        providerQuota={<ProviderQuotaOverview api={api} />}
        approvalEntries={[]}
        runningEntries={[]}
        nonRunningEntries={[]}
        feedback={feedback}
        onOpenSession={() => {}}
        onShowContextMenu={() => {}}
      />,
    );
  try {
    await act(async () => render());
    const region = element.querySelector<HTMLElement>(
      '[aria-label="Provider Quotas"]',
    )!;
    assert.ok(region);
    assert.equal(
      region.querySelector(".provider-quota-values")?.textContent,
      "80%",
    );
    const list = element.querySelector<HTMLDivElement>(".home-monitor-list")!;
    list.scrollTop = 42;
    const quotaPanel = region.parentElement!;
    const toggle = element.querySelector<HTMLButtonElement>(
      ".home-monitor-quota-splitter",
    )!;
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(quotaPanel.hidden, true);
    assert.equal(listeners.size, 1);
    await act(async () => render("Updated status"));
    await act(async () => {
      for (const listener of listeners) listener("codex", quota("codex", 45));
    });
    assert.equal(
      region.querySelector(".provider-quota-values")?.textContent,
      "55%",
    );
    await act(async () => {
      for (const listener of listeners)
        listener("codex", { ...quota("codex", 45), status: "error" });
    });
    assert.ok(region.querySelector('[aria-label="Codex quota update failed"]'));
    assert.equal(
      region.querySelector(".provider-quota-values")?.textContent,
      "55%",
    );
    await act(async () => toggle.click());
    assert.equal(quotaPanel.hidden, false);
    assert.equal(
      element.querySelector('[aria-label="Provider Quotas"]'),
      region,
    );
    assert.equal(
      region.querySelector(".provider-quota-values")?.textContent,
      "55%",
    );
    assert.ok(region.querySelector('[aria-label="Codex quota update failed"]'));
    assert.equal(element.querySelector(".home-monitor-list"), list);
    assert.equal(list.scrollTop, 42);
    assert.deepEqual(reads, [["codex", { cacheOnly: true }]]);
  } finally {
    await act(async () => root.unmount());
    close();
  }
});
