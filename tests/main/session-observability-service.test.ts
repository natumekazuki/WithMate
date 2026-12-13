import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SessionObservabilityService } from "../../src-electron/session/session-observability-service.js";
import type { ProviderQuotaObservationResult } from "../../src-electron/provider-usage/provider-quota-observation.js";
import { CREATE_PROVIDER_QUOTA_HISTORY_SCHEMA_SQL } from "../../src-electron/provider-usage/provider-quota-history-schema.js";
import { ProviderQuotaHistoryStorage } from "../../src-electron/provider-usage/provider-quota-history-store.js";
import {
  projectCopilotRpcQuotaObservation,
  projectCopilotSessionQuotaObservation,
} from "../../src-electron/providers/copilot/copilot-quota-telemetry.js";
import type {
  LiveSessionRunState,
  ProviderQuotaTelemetry,
  SessionContextTelemetry,
} from "../../src-shared/session/runtime-state.js";

/** 予約からquota取得までに連なるPromiseの処理を、実時間を進めずに消化する。 */
async function flushQuotaTasks(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/** 週次の使用率を指定できる成功応答を作り、既定ではCodexの使用率をゼロとする。 */
function quota(provider = "codex", usedPercentage = 0): ProviderQuotaTelemetry {
  return {
    provider,
    updatedAt: new Date().toISOString(),
    snapshots: [],
    rateLimits: [
      { quotaKey: "weekly", usedPercentage, windowDurationMinutes: 10080 },
    ],
    status: "ready",
  };
}

/** テスト用の公開テレメトリーを単一の成功観測結果へ包む。 */
function quotaResult(
  telemetry: ProviderQuotaTelemetry,
): ProviderQuotaObservationResult {
  return { telemetry, observation: null };
}

// @test-value v2
// kind = "contract"
// claim = "clear後の旧account応答は再通知されず、新しい取得の重複抑止を解除しない"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "古いPromiseがclear後にcacheを復活させるか新しい取得の管理を消す"
// observable = "clear通知後のgetter、abort signal、新世代の取得回数と結果"
// observation_boundary = "public-boundary"
// scope = "provider quota account invalidation"
// lifecycle = "permanent"
// impact = "別accountの残量を誤表示し、重複するprovider processを起動する"
// distinction = "型検査では非同期完了順序を検証できず、制御した2つのPromiseで低コストに検出する"
// @end-test-value
/** clearで進行中の取得を中断し、遅れて届く旧応答が通知や新世代の重複排除を乱さないことを確認する。 */
test("quota clearは旧応答を破棄し新世代のdedupeを守る", async () => {
  const { service, events } = createService();
  let finishOld!: (value: ProviderQuotaObservationResult) => void;
  let finishNew!: (value: ProviderQuotaObservationResult) => void;
  let oldSignal: AbortSignal | undefined;
  const old = service.refreshProviderQuotaTelemetry("codex", (signal) => {
    oldSignal = signal;
    return new Promise((resolve) => {
      finishOld = resolve;
    });
  });
  await flushQuotaTasks();
  service.clearProviderQuotaTelemetry("codex");
  assert.equal(oldSignal?.aborted, true);
  assert.equal(service.getProviderQuotaTelemetry("codex"), null);
  const next = service.refreshProviderQuotaTelemetry(
    "codex",
    () =>
      new Promise((resolve) => {
        finishNew = resolve;
      }),
  );
  await flushQuotaTasks();
  const newLoading = service.getProviderQuotaTelemetry("codex");
  const eventCount = events.length;
  finishOld(quotaResult(quota("codex", 90)));
  assert.equal(await old, null);
  assert.equal(events.length, eventCount);
  assert.equal(service.getProviderQuotaTelemetry("codex"), newLoading);
  let extraCalls = 0;
  const duplicate = service.refreshProviderQuotaTelemetry("codex", async () => {
    extraCalls++;
    return quotaResult(quota());
  });
  const expected = quota("codex", 10);
  finishNew(quotaResult(expected));
  assert.deepEqual(await Promise.all([next, duplicate]), [expected, expected]);
  assert.equal(extraCalls, 0);
  assert.deepEqual(service.getProviderQuotaTelemetry("codex"), expected);
  service.dispose();
});

// @test-value v2
// kind = "contract"
// claim = "未取得・loading・実測0・失敗・非対応を区別し、失敗時は最終成功値と時刻を保持して次周期まで再取得しない"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "取得失敗を使用率0に変換するか、前回値を消すか、短時間に再試行する"
// observable = "getterのstatusとupdatedAtと実測値、失敗後のcallback回数"
// observation_boundary = "public-boundary"
// scope = "provider quota freshness and failure"
// lifecycle = "permanent"
// impact = "残量を誤認させ、認証失敗中にもリクエストが集中する"
// distinction = "値の型では実測0と未観測を区別できず、mock clockで5分を実時間待機せず検査する"
// @end-test-value
/** 取得失敗でも前回の使用量を残し、抑制期間後だけ再試行し、応答がnullなら未対応と区別する。 */
test("quotaは失敗時も最終成功値を保持し再取得を抑制する", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { service } = createService();
  assert.equal(service.getProviderQuotaTelemetry("codex"), null);
  const expected = quota();
  const ready = service.refreshProviderQuotaTelemetry("codex", async () =>
    quotaResult(expected),
  );
  assert.equal(service.getProviderQuotaTelemetry("codex")?.status, "loading");
  await ready;
  assert.equal(
    service.getProviderQuotaTelemetry("codex")?.rateLimits?.[0]?.usedPercentage,
    0,
  );
  t.mock.timers.tick(60000);
  await assert.rejects(
    service.refreshProviderQuotaTelemetry("codex", async () => {
      throw new Error("auth error");
    }),
  );
  assert.deepEqual(service.getProviderQuotaTelemetry("codex"), {
    ...expected,
    status: "error",
  });
  let retries = 0;
  /** 抑制期間を越えたときだけ増える取得回数と、新しい使用率を用意する。 */
  const retry = async () => {
    retries++;
    return quotaResult(quota("codex", 12));
  };
  await service.refreshProviderQuotaTelemetry("codex", retry);
  assert.equal(retries, 0);
  t.mock.timers.tick(300000);
  await service.refreshProviderQuotaTelemetry("codex", retry);
  assert.equal(retries, 1);
  assert.equal(service.getProviderQuotaTelemetry("codex")?.status, "ready");
  await service.refreshProviderQuotaTelemetry("claude", async () => null);
  assert.deepEqual(service.getProviderQuotaTelemetry("claude"), {
    provider: "claude",
    updatedAt: null,
    snapshots: [],
    status: "unsupported",
  });
  service.dispose();
});

// @test-value v2
// kind = "contract"
// claim = "起動直後と5分ごとにsession非依存で取得し、抑制中のturn後更新を60秒期限へ集約し、clearAll/disposeで予約と進行中取得を止める"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "初回/周期更新が欠ける、短時間終端を集約しない、clear後にもtimerが発火する"
// observable = "mock clock経過ごとのprovider別取得回数、dispose後のabortとcache"
// observation_boundary = "public-boundary"
// scope = "provider quota polling lifecycle"
// lifecycle = "permanent"
// impact = "無操作中に残量が更新されないか、reset/終了後の取得processが残る"
// distinction = "SDK mockだけではMainの定期更新を通らず、fake timerによる少数の発火で確認する"
// @end-test-value
/** 定期取得とturn後の予約を動かし、clearAllやdispose後には遅延した取得も通知も再開しないことを確認する。 */
test("quota pollingとturn後の予約はclearAllとdisposeで停止する", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: 1000,
  });
  const { service, events } = createService();
  let calls = 0;
  /** タイマーから実際に取得が起きた回数を記録する。 */
  const refresh = async () => {
    calls++;
    return quotaResult(quota());
  };
  service.startProviderQuotaPolling("codex", 300000, refresh);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await flushQuotaTasks();
  assert.equal(calls, 1);
  service.scheduleProviderQuotaTelemetryRefresh("codex", [3000], refresh);
  t.mock.timers.tick(1000);
  service.scheduleProviderQuotaTelemetryRefresh("codex", [3000], refresh);
  t.mock.timers.tick(2999);
  await flushQuotaTasks();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await flushQuotaTasks();
  assert.equal(calls, 1);
  t.mock.timers.tick(56000);
  await flushQuotaTasks();
  assert.equal(calls, 2);
  t.mock.timers.tick(300000);
  await flushQuotaTasks();
  assert.equal(calls, 3);
  service.scheduleProviderQuotaTelemetryRefresh("codex", [3000], refresh);
  service.scheduleProviderQuotaTelemetryRefresh("claude", [3000], refresh);
  service.clearAllProviderQuotaTelemetry();
  t.mock.timers.tick(600000);
  await flushQuotaTasks();
  assert.equal(calls, 3);
  let signal: AbortSignal | undefined;
  let finish!: (value: ProviderQuotaObservationResult) => void;
  const pending = service.refreshProviderQuotaTelemetry("codex", (input) => {
    signal = input;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  await flushQuotaTasks();
  await service.refreshProviderQuotaTelemetry("claude", refresh);
  service.scheduleProviderQuotaTelemetryRefresh("claude", [3000], refresh);
  service.dispose();
  assert.equal(signal?.aborted, true);
  const count = events.length;
  finish(quotaResult(quota()));
  assert.equal(await pending, null);
  await service.waitForProviderQuotaRefreshes();
  t.mock.timers.tick(600000);
  await flushQuotaTasks();
  assert.equal(calls, 4);
  assert.equal(events.length, count);
  assert.equal(service.getProviderQuotaTelemetry("codex"), null);
});

// @test-value v2
// kind = "contract"
// claim = "Codex・Claude・OpenCodeの成功後60秒は取得をprovider別に集約し、連続turnでも期限を延期せず、Copilotの0/3/10秒取得は維持する"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "短いturnごとに取得する、後続turnで期限を延期する、別providerやCopilotへ抑制を波及させる"
// observable = "fake clock上のprovider別取得時刻と抑制中に返るcache"
// observation_boundary = "public-boundary"
// scope = "provider quota refresh frequency"
// lifecycle = "permanent"
// impact = "短命processの起動が集中するか、連続作業中の残量更新が停止する"
// distinction = "時刻とprovider分離は型検査で保証できず、SDK起動なしのfake timerで低コストに検査する"
// @end-test-value
/** 成功直後の要求をproviderごとの固定期限まで集約し、未対応応答や個別の遅延設定も混同しないことを確かめる。 */
test("quota成功後の取得はprovider別の固定期限に集約する", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: 1000,
  });
  const { service } = createService();
  /** 仮想タイマーを使ったケースの終了時に、サービスの予約を解放する。 */
  t.after(() => service.dispose());
  const calls: Array<[string, number]> = [];
  /** 実際に取得したproviderと相対時刻を記録し、Claudeだけは未対応応答を返す。 */
  const refresh = (provider: string) => async () => {
    calls.push([provider, Date.now() - 1000]);
    return provider === "claude" ? null : quotaResult(quota(provider));
  };
  const codexRefresh = refresh("codex");
  const claudeRefresh = refresh("claude");
  const opencodeRefresh = refresh("opencode");
  const copilotRefresh = refresh("copilot");
  await service.refreshProviderQuotaTelemetry("codex", codexRefresh);
  const cached = service.getProviderQuotaTelemetry("codex");
  t.mock.timers.tick(1000);
  await service.refreshProviderQuotaTelemetry("claude", claudeRefresh);
  await service.refreshProviderQuotaTelemetry("opencode", opencodeRefresh);
  assert.equal(
    service.getProviderQuotaTelemetry("claude")?.status,
    "unsupported",
  );
  service.scheduleProviderQuotaTelemetryRefresh(
    "copilot",
    [0, 3000, 10000],
    copilotRefresh,
  );
  t.mock.timers.tick(0);
  await flushQuotaTasks();
  for (let elapsed = 1000; elapsed <= 59000; elapsed += 1000) {
    service.scheduleProviderQuotaTelemetryRefresh(
      "codex",
      [3000],
      codexRefresh,
    );
    service.scheduleProviderQuotaTelemetryRefresh(
      "claude",
      [3000],
      claudeRefresh,
    );
    service.scheduleProviderQuotaTelemetryRefresh(
      "opencode",
      [3000],
      opencodeRefresh,
    );
    assert.equal(
      await service.refreshProviderQuotaTelemetry("codex", codexRefresh),
      cached,
    );
    t.mock.timers.tick(1000);
    await flushQuotaTasks();
  }
  assert.deepEqual(
    calls.filter(([id]) => id === "codex"),
    [
      ["codex", 0],
      ["codex", 60000],
    ],
  );
  assert.deepEqual(
    calls.filter(([id]) => id === "claude"),
    [["claude", 1000]],
  );
  assert.deepEqual(
    calls.filter(([id]) => id === "copilot"),
    [
      ["copilot", 1000],
      ["copilot", 4000],
      ["copilot", 11000],
    ],
  );
  t.mock.timers.tick(1000);
  await flushQuotaTasks();
  assert.deepEqual(
    calls.filter(([id]) => id === "claude"),
    [
      ["claude", 1000],
      ["claude", 61000],
    ],
  );
  assert.deepEqual(
    calls.filter(([id]) => id === "opencode"),
    [
      ["opencode", 1000],
      ["opencode", 61000],
    ],
  );
  t.mock.timers.tick(60000);
  await flushQuotaTasks();
  assert.equal(calls.length, 9);
});

// @test-value v2
// kind = "contract"
// claim = "clearは成功後の取得抑制とtrailing予約を破棄し、新accountを即時取得できる"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "旧accountの抑制が新account初回取得を遅らせるか、破棄した予約が再取得する"
// observable = "clear前後と旧予約期限経過後の取得回数、getterの残量"
// observation_boundary = "public-boundary"
// scope = "provider quota successful account invalidation"
// lifecycle = "permanent"
// impact = "認証変更後に古い残量が残るか不要な取得processが起動する"
// distinction = "既存の進行中Promise破棄testと異なり成功済み状態と予約の破棄をfake timerで検査する"
// @end-test-value
/** 成功後のclearで即座に再取得でき、clear前に予約した追加取得は発火しないことを確認する。 */
test("quota clearは成功後の抑制と予約を破棄する", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { service } = createService();
  /** 予約破棄の検証後にサービスを閉じる。 */
  t.after(() => service.dispose());
  let calls = 0;
  /** 呼び出し回数の変化を取得結果の使用率からも読み取れるようにする。 */
  const refresh = async () => {
    calls++;
    return quotaResult(quota("codex", calls));
  };
  await service.refreshProviderQuotaTelemetry("codex", refresh);
  service.scheduleProviderQuotaTelemetryRefresh("codex", [3000], refresh);
  t.mock.timers.tick(1000);
  service.clearProviderQuotaTelemetry("codex");
  await service.refreshProviderQuotaTelemetry("codex", refresh);
  assert.equal(calls, 2);
  assert.equal(
    service.getProviderQuotaTelemetry("codex")?.rateLimits?.[0]?.usedPercentage,
    2,
  );
  t.mock.timers.tick(120000);
  await flushQuotaTasks();
  assert.equal(calls, 2);
});

/** 通知の種別・対象ID・値を発生順に捕捉できるサービスを組み立てる。 */
function createService() {
  const events: Array<{ type: string; payload: unknown }> = [];
  const service = new SessionObservabilityService({
    /** provider別の使用量通知を捕捉する。 */
    onProviderQuotaTelemetryChanged: (providerId, telemetry) => {
      events.push({ type: "quota", payload: { providerId, telemetry } });
    },
    /** Session別のコンテキスト使用量通知を捕捉する。 */
    onSessionContextTelemetryChanged: (sessionId, telemetry) => {
      events.push({ type: "context", payload: { sessionId, telemetry } });
    },

    /** Session別の実行状態通知を捕捉する。 */
    onLiveSessionRunChanged: (sessionId, state) => {
      events.push({ type: "live", payload: { sessionId, state } });
    },
  });

  return { service, events };
}

// @test-value v2
// kind = "invariant"
// claim = "live run、provider quota、context telemetryをsession/provider単位で保持し、6更新を各キーの通知へ反映する"
// oracle = { type = "contract", ref = "src-electron/session/session-observability-service.ts#public-state-accessors" }
// fault = "状態を別session/providerへ混線させるか、更新通知または取得結果へ反映しない"
// observable = "2つのsession/providerキーごとのgetter状態と6通知のtype・sessionId/providerId列"
// observation_boundary = "public-boundary"
// scope = "session-observability-state-notification"
// lifecycle = "permanent"
// @end-test-value
/** 別々のSessionとproviderの観測値が上書きされず、通知も設定した順序と対象を保つことを確認する。 */
test("SessionObservabilityService は live run / telemetry を保持して通知する", () => {
  const { service, events } = createService();

  const liveRun: LiveSessionRunState = {
    sessionId: "s-1",
    threadId: "thread-1",
    assistantText: "running",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  };
  const quota: ProviderQuotaTelemetry = {
    provider: "copilot",
    updatedAt: new Date().toISOString(),
    snapshots: [],
  };
  const context: SessionContextTelemetry = {
    provider: "copilot",
    sessionId: "s-1",
    updatedAt: new Date().toISOString(),
    tokenLimit: 1000,
    currentTokens: 120,
    messagesLength: 4,
  };

  service.setLiveSessionRun("s-1", liveRun);
  service.setProviderQuotaTelemetry("copilot", quotaResult(quota));
  service.setSessionContextTelemetry("s-1", context);

  const otherLiveRun = { ...liveRun, sessionId: "s-2", threadId: "thread-2" };
  const otherQuota = { ...quota, provider: "codex" };
  const otherContext = {
    ...context,
    provider: "codex",
    sessionId: "s-2",
    currentTokens: 240,
  };
  service.setLiveSessionRun("s-2", otherLiveRun);
  service.setProviderQuotaTelemetry("codex", quotaResult(otherQuota));
  service.setSessionContextTelemetry("s-2", otherContext);

  assert.equal(service.getLiveSessionRun("s-1")?.threadId, "thread-1");
  assert.equal(
    service.getProviderQuotaTelemetry("copilot")?.provider,
    "copilot",
  );
  assert.equal(service.getSessionContextTelemetry("s-1")?.currentTokens, 120);
  assert.equal(service.getLiveSessionRun("s-2")?.threadId, "thread-2");
  assert.equal(service.getProviderQuotaTelemetry("codex")?.provider, "codex");
  assert.equal(service.getSessionContextTelemetry("s-2")?.currentTokens, 240);
  assert.deepEqual(
    events.map((event) => event.type),
    ["live", "quota", "context", "live", "quota", "context"],
  );
  assert.deepEqual(
    events.map(
      (event) =>
        (event.payload as { sessionId?: string; providerId?: string })
          .sessionId ?? (event.payload as { providerId: string }).providerId,
    ),
    ["s-1", "copilot", "s-1", "s-2", "codex", "s-2"],
  );
});

/** 同じproviderへの並行取得が一回にまとまり、clearがキャッシュと通知の双方に反映されることを確認する。 */
test("SessionObservabilityService は provider quota refresh を dedupe して clear できる", async () => {
  const { service, events } = createService();
  let refreshCount = 0;

  /** 並行要求が合流できる非同期の取得を用意し、実行回数を記録する。 */
  const refresh = async (): Promise<ProviderQuotaObservationResult> => {
    refreshCount += 1;
    await Promise.resolve();
    return quotaResult({
      provider: "copilot",
      updatedAt: new Date().toISOString(),
      snapshots: [],
    });
  };

  const [first, second] = await Promise.all([
    service.refreshProviderQuotaTelemetry("copilot", refresh),
    service.refreshProviderQuotaTelemetry("copilot", refresh),
  ]);

  assert.equal(refreshCount, 1);
  assert.equal(first?.provider, "copilot");
  assert.equal(second?.provider, "copilot");

  service.clearProviderQuotaTelemetry("copilot");
  assert.equal(service.getProviderQuotaTelemetry("copilot"), null);
  assert.deepEqual(events.at(-1), {
    type: "quota",
    payload: { providerId: "copilot", telemetry: null },
  });
});

// @test-value v2
// kind = "contract"
// claim = "Copilotの単発枠pushは公開キャッシュの該当キーだけを更新して別枠を消さず、TTLの完全pull判定も進めない一方、履歴には当該1枠だけを記録し後続の完全pullで消滅枠を除去できる"
// oracle = { type = "contract", ref = "src-electron/session/session-observability-service.ts" }
// fault = "1枠pushで公開キャッシュ全体を置換してchat枠を消す、他枠の過去値を履歴へ再書込する、または単発pushで完全pull済みと誤認する"
// observable = "各段階のgetProviderQuotaTelemetryのsnapshots・isProviderQuotaTelemetryStale・隔離SQLiteのprovider_quota_history行"
// observation_boundary = "public-boundary"
// scope = "Copilot RPC全枠pullとsession.quota_observation単発pushの公開キャッシュ・TTL・履歴粒度分離"
// lifecycle = "permanent"
// impact = "GUIやget_provider_quotaから他枠が消える、履歴に重複過去値が混ざる、未取得枠の完全pullが抑止される"
// distinction = "単体投影テストではキャッシュマージ・TTL判定・履歴書込粒度の相互作用を検証できない"
// @end-test-value
/** 前→単発 push（互換あり／投影不可）→次の完全 pull で公開キャッシュ・TTL・履歴の粒度差を検証する。 */
test("Copilot の単発枠 push は他枠と完全 pull TTL を保ち、履歴は実測1枠のみ記録して次の pull で消滅枠を除去する", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-09T00:00:00.000Z"),
  });
  const dir = mkdtempSync(join(tmpdir(), "withmate-obs-copilot-merge-"));
  const dbPath = join(dir, "quota-merge.db");
  const initDb = new DatabaseSync(dbPath);
  initDb.exec(CREATE_PROVIDER_QUOTA_HISTORY_SCHEMA_SQL);
  initDb.close();
  const historyStore = new ProviderQuotaHistoryStorage(dbPath);
  /** テスト終了時に DB 接続と一時ディレクトリを片付ける。 */
  t.after(() => {
    historyStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const service = new SessionObservabilityService({
    /** Window 配信はこのテストでは行わない。 */
    onProviderQuotaTelemetryChanged() {},
    /** 隔離 SQLite へ実測観測を書き込む。 */
    onProviderQuotaObserved: (observation) =>
      historyStore.recordObservation(observation),
    /** コンテキスト通知は対象外。 */
    onSessionContextTelemetryChanged() {},
    /** ライブ状態通知は対象外。 */
    onLiveSessionRunChanged() {},
  });
  /** テスト終了時に観測サービスを破棄する。 */
  t.after(() => service.dispose());

  /** 固定 SDK の authoritative_budget push 観測を組み立てる。 */
  const buildPush = (input: {
    quotaId: string;
    compatibilityKey?: string;
    unit: "requests" | "tokens";
    observedAt: string;
    entitlement: number;
    consumed: number;
    remainingPercentage: number;
  }) => {
    const result = projectCopilotSessionQuotaObservation(
      {
        id: `evt-${input.quotaId}`,
        parentId: null,
        ephemeral: true,
        timestamp: input.observedAt,
        type: "session.quota_observation",
        data: {
          observation: {
            provider: { id: "copilot", kind: "copilot", label: "Copilot" },
            quotaId: input.quotaId,
            ...(input.compatibilityKey
              ? { compatibilityKey: input.compatibilityKey }
              : {}),
            accessState: "allowed",
            capacityState: "available",
            acquisitionStatus: "succeeded",
            quantityKind: "authoritative_budget",
            observedAt: input.observedAt,
            unit: input.unit,
            budgetMetadata: {
              entitlement: input.entitlement,
              consumed: input.consumed,
              overage: 0,
              overageAllowedWhenExhausted: false,
              remainingPercentage: input.remainingPercentage,
              unlimited: false,
              usageAllowedWhenExhausted: false,
            },
          },
        },
      },
      "copilot",
    );
    assert.ok(result);
    return result;
  };
  /** 公開キャッシュの [quotaKey, remainingPercentage] 一覧を取り出す。 */
  const readPublicSnapshots = () =>
    service
      .getProviderQuotaTelemetry("copilot")
      ?.snapshots.map((s) => [s.quotaKey, s.remainingPercentage]);

  // 0) 完全 pull 前の単発 push だけでは完全 pull 済みとみなさない。
  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_premium_requests",
      compatibilityKey: "premium_interactions",
      unit: "requests",
      observedAt: "2026-12-09T00:00:00.000Z",
      entitlement: 300,
      consumed: 297,
      remainingPercentage: 1,
    }),
  );
  assert.equal(service.isProviderQuotaTelemetryStale("copilot", 60_000), true);

  // 1) 完全 pull 1回目: [chat, premium_interactions] の2枠を取得（TTL 内で fresh になる）。
  let pullCalls = 0;
  /** 1回目は 2枠、2回目は chat 消滅後の 1枠、3回目は全枠消滅後の 0枠を返す。 */
  const pull = async () => {
    pullCalls += 1;
    const now = new Date().toISOString();
    return projectCopilotRpcQuotaObservation(
      "copilot",
      pullCalls === 1
        ? {
            chat: {
              entitlementRequests: -1,
              usedRequests: 10,
              remainingPercentage: 100,
              overage: 0,
              overageAllowedWithExhaustedQuota: false,
            },
            premium_interactions: {
              entitlementRequests: 300,
              usedRequests: 297,
              remainingPercentage: 1,
              overage: 0,
              overageAllowedWithExhaustedQuota: false,
              resetDate: "2027-01-01T00:00:00.000Z",
            },
          }
        : pullCalls === 2
          ? {
              premium_interactions: {
                entitlementRequests: 300,
                usedRequests: 299,
                remainingPercentage: 0.3,
                overage: 0,
                overageAllowedWithExhaustedQuota: false,
                resetDate: "2027-01-01T00:00:00.000Z",
              },
            }
          : {},
      now,
    );
  };
  await service.getOrRefreshProviderQuotaTelemetry("copilot", 60_000, pull);
  assert.equal(pullCalls, 1);
  assert.equal(service.isProviderQuotaTelemetryStale("copilot", 60_000), false);
  assert.deepEqual(readPublicSnapshots(), [
    ["chat", 100],
    ["premium_interactions", 1],
  ]);

  // 2) 30秒後に互換キー付き単発 push（0.5%）: chat を消さず premium_interactions だけ更新し、重複させない。
  t.mock.timers.tick(30_000);
  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_premium_requests",
      compatibilityKey: "premium_interactions",
      unit: "requests",
      observedAt: "2026-12-09T00:00:30.000Z",
      entitlement: 300,
      consumed: 298.5,
      remainingPercentage: 0.5,
    }),
  );
  assert.deepEqual(readPublicSnapshots(), [
    ["chat", 100],
    ["premium_interactions", 0.5],
  ]);
  assert.equal(
    service.getProviderQuotaTelemetry("copilot")?.updatedAt,
    "2026-12-09T00:00:30.000Z",
  );

  // 2b) 同じ枠の遅着 push（00:00:15, 5%）は現在値と updatedAt を巻き戻さず、履歴のみ元時刻で記録する。
  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_premium_requests",
      compatibilityKey: "premium_interactions",
      unit: "requests",
      observedAt: "2026-12-09T00:00:15.000Z",
      entitlement: 300,
      consumed: 285,
      remainingPercentage: 5,
    }),
  );
  assert.deepEqual(readPublicSnapshots(), [
    ["chat", 100],
    ["premium_interactions", 0.5],
  ]);
  assert.equal(
    service.getProviderQuotaTelemetry("copilot")?.updatedAt,
    "2026-12-09T00:00:30.000Z",
  );

  // 2c) 別枠 chat の正当な更新（00:00:20 >= 完全 pull 00:00:00）は反映しつつ、全体の updatedAt（00:00:30）は巻き戻さない。
  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_chat_requests",
      compatibilityKey: "chat",
      unit: "requests",
      observedAt: "2026-12-09T00:00:20.000Z",
      entitlement: -1,
      consumed: 15,
      remainingPercentage: 90,
    }),
  );
  assert.deepEqual(readPublicSnapshots(), [
    ["chat", 90],
    ["premium_interactions", 0.5],
  ]);
  assert.equal(
    service.getProviderQuotaTelemetry("copilot")?.updatedAt,
    "2026-12-09T00:00:30.000Z",
  );

  // 3) 45秒後に公開投影不可の単発 push（tokens / compatibilityKey なし）: 公開キャッシュ不変、履歴のみ +1行。
  t.mock.timers.tick(15_000);
  const historyOnlyPush = buildPush({
    quotaId: "copilot_tokens_budget",
    unit: "tokens",
    observedAt: "2026-12-09T00:00:45.000Z",
    entitlement: 100_000,
    consumed: 25_000,
    remainingPercentage: 75,
  });
  assert.equal(historyOnlyPush.telemetry, null);
  service.setProviderQuotaTelemetry("copilot", historyOnlyPush);
  assert.deepEqual(readPublicSnapshots(), [
    ["chat", 90],
    ["premium_interactions", 0.5],
  ]);

  // 4) 初回完全 pull から 60秒経過（直近 push からは 15秒）でも完全 pull が走り、消滅した chat を除去する。
  t.mock.timers.tick(15_000);
  assert.equal(service.isProviderQuotaTelemetryStale("copilot", 60_000), true);
  await service.getOrRefreshProviderQuotaTelemetry("copilot", 60_000, pull);
  assert.equal(pullCalls, 2);
  assert.deepEqual(readPublicSnapshots(), [["premium_interactions", 0.3]]);

  // 4b) 直近完全 pull（00:01:00）より古い消滅枠 chat の遅着 push（00:00:50）は公開キャッシュへ復活させず、履歴のみ残す。
  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_chat_requests",
      compatibilityKey: "chat",
      unit: "requests",
      observedAt: "2026-12-09T00:00:50.000Z",
      entitlement: -1,
      consumed: 20,
      remainingPercentage: 80,
    }),
  );
  assert.deepEqual(readPublicSnapshots(), [["premium_interactions", 0.3]]);
  assert.equal(
    service.getProviderQuotaTelemetry("copilot")?.updatedAt,
    "2026-12-09T00:01:00.000Z",
  );

  // 5) 完全 pull 3回目（00:02:00）で 0 枠になった後、より古い遅着 push（00:01:30）は現在値へ復活させず履歴のみ残し、
  //    より新しい push（00:02:30）だけを正当に現在値へ反映する。
  t.mock.timers.tick(60_000);
  await service.getOrRefreshProviderQuotaTelemetry("copilot", 60_000, pull);
  assert.equal(pullCalls, 3);
  assert.equal(service.getProviderQuotaTelemetry("copilot"), null);

  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_chat_requests",
      compatibilityKey: "chat",
      unit: "requests",
      observedAt: "2026-12-09T00:01:30.000Z",
      entitlement: -1,
      consumed: 25,
      remainingPercentage: 1,
    }),
  );
  assert.equal(service.getProviderQuotaTelemetry("copilot"), null);

  service.setProviderQuotaTelemetry(
    "copilot",
    buildPush({
      quotaId: "copilot_chat_requests",
      compatibilityKey: "chat",
      unit: "requests",
      observedAt: "2026-12-09T00:02:30.000Z",
      entitlement: -1,
      consumed: 30,
      remainingPercentage: 85,
    }),
  );
  assert.deepEqual(readPublicSnapshots(), [["chat", 85]]);
  assert.equal(
    service.getProviderQuotaTelemetry("copilot")?.updatedAt,
    "2026-12-09T00:02:30.000Z",
  );

  await service.waitForProviderQuotaRefreshes();

  // 履歴には各実測（遅着含む）が元時刻で記録され、互換キーあり push は共通 quota_key＋元 source_quota_id で並ぶ。
  // push のたびに他枠の過去値を再書込していないことも合わせて確認する。
  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = (
      readDb
        .prepare(
          "SELECT observed_at, quota_key, source_quota_id, unit, remaining_percentage FROM provider_quota_history ORDER BY id",
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      {
        observed_at: "2026-12-09T00:00:00.000Z",
        quota_key: "premium_interactions",
        source_quota_id: "copilot_premium_requests",
        unit: "requests",
        remaining_percentage: 1,
      },
      {
        observed_at: "2026-12-09T00:00:00.000Z",
        quota_key: "chat",
        source_quota_id: null,
        unit: null,
        remaining_percentage: 100,
      },
      {
        observed_at: "2026-12-09T00:00:00.000Z",
        quota_key: "premium_interactions",
        source_quota_id: null,
        unit: null,
        remaining_percentage: 1,
      },
      {
        observed_at: "2026-12-09T00:00:30.000Z",
        quota_key: "premium_interactions",
        source_quota_id: "copilot_premium_requests",
        unit: "requests",
        remaining_percentage: 0.5,
      },
      {
        observed_at: "2026-12-09T00:00:15.000Z",
        quota_key: "premium_interactions",
        source_quota_id: "copilot_premium_requests",
        unit: "requests",
        remaining_percentage: 5,
      },
      {
        observed_at: "2026-12-09T00:00:20.000Z",
        quota_key: "chat",
        source_quota_id: "copilot_chat_requests",
        unit: "requests",
        remaining_percentage: 90,
      },
      {
        observed_at: "2026-12-09T00:00:45.000Z",
        quota_key: "copilot_tokens_budget",
        source_quota_id: "copilot_tokens_budget",
        unit: "tokens",
        remaining_percentage: 75,
      },
      {
        observed_at: "2026-12-09T00:01:00.000Z",
        quota_key: "premium_interactions",
        source_quota_id: null,
        unit: null,
        remaining_percentage: 0.3,
      },
      {
        observed_at: "2026-12-09T00:00:50.000Z",
        quota_key: "chat",
        source_quota_id: "copilot_chat_requests",
        unit: "requests",
        remaining_percentage: 80,
      },
      {
        observed_at: "2026-12-09T00:01:30.000Z",
        quota_key: "chat",
        source_quota_id: "copilot_chat_requests",
        unit: "requests",
        remaining_percentage: 1,
      },
      {
        observed_at: "2026-12-09T00:02:30.000Z",
        quota_key: "chat",
        source_quota_id: "copilot_chat_requests",
        unit: "requests",
        remaining_percentage: 85,
      },
    ]);
  } finally {
    readDb.close();
  }
});
