import assert from "node:assert/strict";
import { it } from "node:test";
import {
  intersectSessionScheduleWindows,
  isValidSessionScheduleWindow,
  latestDueSessionScheduleOccurrence,
  nextSessionScheduleOccurrence,
  validateSessionScheduleCron,
  type SessionScheduleTrigger,
  type SessionScheduleWindow,
} from "../../src-shared/session/session-schedule-trigger.js";

/** ISO表記のUTC時刻を比較用のDateへ変換する。 */
const at = (iso: string) => new Date(iso);

// @test-value v2
// kind = "contract"
// claim = "Cronの復帰は前回評価より後かつ現在以前の最新一回だけを返し、次回は元の周期を保つ"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "境界ちょうどの発火を落とす・二重に返す、長期休止で古い回を返す、次回が復帰時刻基準にずれる"
// observable = "最新の発火時刻と次回発火時刻"
// observation_boundary = "public-boundary"
// scope = "Cron予約の取り逃し回収"
// lifecycle = "permanent"
// @end-test-value
/** 発火時刻ちょうどの復帰は含め、評価済みの時刻ちょうどは含めない。長期休止後も最新の一回だけを返す。 */
it("Cronの取り逃しを境界ちょうどで最新一回へまとめる", () => {
  const trigger: SessionScheduleTrigger = {
    kind: "cron",
    expression: "*/15 * * * *",
  };
  const fired = at("2026-12-09T10:00:00.000Z");

  assert.deepEqual(
    latestDueSessionScheduleOccurrence(
      trigger,
      fired,
      at("2026-12-09T10:15:00.000Z"),
    ),
    at("2026-12-09T10:15:00.000Z"),
  );
  assert.equal(
    latestDueSessionScheduleOccurrence(
      trigger,
      fired,
      at("2026-12-09T10:14:59.999Z"),
    ),
    null,
  );
  assert.equal(
    latestDueSessionScheduleOccurrence(
      trigger,
      at("2026-12-09T10:15:00.000Z"),
      at("2026-12-09T10:15:00.000Z"),
    ),
    null,
  );

  const resumed = at("2027-03-04T10:07:30.000Z");
  assert.deepEqual(
    latestDueSessionScheduleOccurrence(trigger, fired, resumed),
    at("2027-03-04T10:00:00.000Z"),
  );
  assert.deepEqual(
    nextSessionScheduleOccurrence(trigger, resumed),
    at("2027-03-04T10:15:00.000Z"),
  );
});

// @test-value v2
// kind = "contract"
// claim = "単発予約は指定時刻ちょうどから一回だけ期限到来し、遅れて復帰しても同じ時刻を返す"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "指定時刻ちょうどで発火しない、評価済みの単発を再び返す、復帰後に投入しない"
// observable = "期限到来した発火時刻と次回発火時刻"
// observation_boundary = "public-boundary"
// scope = "単発予約の期限判定"
// lifecycle = "permanent"
// @end-test-value
/** 作成時点より後の指定時刻だけを一回返し、評価済みの時刻以降は次回も期限到来もない。 */
it("単発予約を指定時刻ちょうどと遅れた復帰で一回だけ返す", () => {
  const trigger: SessionScheduleTrigger = {
    kind: "once",
    at: "2026-12-10T00:00:00.000Z",
  };
  const fireAt = at(trigger.at);
  const created = at("2026-12-09T12:00:00.000Z");

  assert.deepEqual(nextSessionScheduleOccurrence(trigger, created), fireAt);
  assert.equal(
    latestDueSessionScheduleOccurrence(
      trigger,
      created,
      at("2026-12-09T23:59:59.999Z"),
    ),
    null,
  );
  assert.deepEqual(
    latestDueSessionScheduleOccurrence(trigger, created, fireAt),
    fireAt,
  );
  assert.deepEqual(
    latestDueSessionScheduleOccurrence(
      trigger,
      created,
      at("2026-12-13T08:00:00.000Z"),
    ),
    fireAt,
  );
  assert.equal(nextSessionScheduleOccurrence(trigger, fireAt), null);
  assert.equal(
    latestDueSessionScheduleOccurrence(
      trigger,
      fireAt,
      at("2026-12-13T08:00:00.000Z"),
    ),
    null,
  );
});

// @test-value v2
// kind = "contract"
// claim = "Cronは実行環境のtime zoneとDSTに関係なくUTCで評価する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "実行環境のローカル時刻で評価し、時差やDST切替で発火時刻がずれる"
// observable = "異なるTZで計算した発火時刻"
// observation_boundary = "public-boundary"
// scope = "Cron予約のtime zone"
// lifecycle = "permanent"
// @end-test-value
/** 米国東部のDST開始日と半時間offsetの地域でも、毎日07:30 UTCを24時間間隔で返す。 */
it("Cronを実行環境のtime zoneに関係なくUTCで評価する", () => {
  const trigger: SessionScheduleTrigger = {
    kind: "cron",
    expression: "30 7 * * *",
  };
  const originalTimeZone = process.env.TZ;
  try {
    for (const timeZone of ["America/New_York", "Asia/Kolkata"]) {
      process.env.TZ = timeZone;
      assert.deepEqual(
        nextSessionScheduleOccurrence(trigger, at("2026-03-08T00:00:00.000Z")),
        at("2026-03-08T07:30:00.000Z"),
      );
      assert.deepEqual(
        nextSessionScheduleOccurrence(trigger, at("2026-03-08T07:30:00.000Z")),
        at("2026-03-09T07:30:00.000Z"),
      );
      assert.deepEqual(
        latestDueSessionScheduleOccurrence(
          trigger,
          at("2026-03-07T07:30:00.000Z"),
          at("2026-03-08T12:00:00.000Z"),
        ),
        at("2026-03-08T07:30:00.000Z"),
      );
    }
  } finally {
    if (originalTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimeZone;
  }
});

// @test-value v2
// kind = "contract"
// claim = "Cronは5-fieldの決定的な式だけを受け付け、日と曜日の両方を限定した場合はORで評価する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "秒付き・別名・不足した式や乱数のHを受け付ける、曜日名を誤って拒否する、日と曜日をANDで評価する"
// observable = "検証の成否と連続する発火時刻"
// observation_boundary = "public-boundary"
// scope = "5-field Cronの構文と意味"
// lifecycle = "permanent"
// @end-test-value
/** 5-field以外、Hを含む式、存在しない日付を拒否し、曜日名を含む式を受け付ける。日と曜日の限定は13日か金曜日のどちらでも発火する。 */
it("5-field Cronを検証しvixie cronと同じ日付条件で評価する", () => {
  for (const expression of [
    "",
    "0 0 * *",
    "0 0 0 * * *",
    "@daily",
    "H 9 * * *",
    "0 0 30 2 *",
    "60 * * * *",
  ]) {
    assert.throws(() => validateSessionScheduleCron(expression), expression);
  }
  validateSessionScheduleCron("0 9 * JAN THU");

  const trigger: SessionScheduleTrigger = {
    kind: "cron",
    expression: "0 9 13 * 5",
  };
  const occurrences: string[] = [];
  let cursor = at("2026-11-01T00:00:00.000Z");
  for (let index = 0; index < 8; index += 1) {
    cursor = nextSessionScheduleOccurrence(trigger, cursor)!;
    occurrences.push(cursor.toISOString().slice(0, 10));
  }
  assert.deepEqual(occurrences, [
    "2026-11-06",
    "2026-11-13",
    "2026-11-20",
    "2026-11-27",
    "2026-12-04",
    "2026-12-11",
    "2026-12-13",
    "2026-12-18",
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "有効期間は両端任意・片側のみ・開始＝終了に対応し、境界時刻ちょうどの元の発火を含めて期間外の次回と取り逃しを除外する"
// oracle = { type = "contract", ref = "ISSUE-627" }
// fault = "境界時刻の発火を落とす、開始前や終了後の回を次回やcatchupに含める、開始＝終了や片側指定を誤って拒否・除外する"
// observable = "有効期間の妥当性判定、次回発火時刻、最新の期限到来時刻"
// observation_boundary = "public-boundary"
// scope = "予約有効期間の評価"
// lifecycle = "permanent"
// @end-test-value
/** 両端任意・片側指定・開始＝終了・逆転範囲について、Cron と単発の next / latestDue の境界挙動を検証する。 */
it("有効期間の境界時刻を含め、片側指定・開始＝終了・期間外をCronと単発で一貫評価する", () => {
  assert.equal(isValidSessionScheduleWindow(undefined), true);
  assert.equal(
    isValidSessionScheduleWindow({ startsAt: null, endsAt: null }),
    true,
  );
  assert.equal(
    isValidSessionScheduleWindow({
      startsAt: "2026-12-12T10:00:00.000Z",
      endsAt: null,
    }),
    true,
  );
  assert.equal(
    isValidSessionScheduleWindow({
      startsAt: null,
      endsAt: "2026-12-12T10:00:00.000Z",
    }),
    true,
  );
  assert.equal(
    isValidSessionScheduleWindow({
      startsAt: "2026-12-12T10:00:00.000Z",
      endsAt: "2026-12-12T10:00:00.000Z",
    }),
    true,
  );
  assert.equal(
    isValidSessionScheduleWindow({
      startsAt: "2026-12-12T10:00:00.001Z",
      endsAt: "2026-12-12T10:00:00.000Z",
    }),
    false,
  );

  const hourly: SessionScheduleTrigger = {
    kind: "cron",
    expression: "0 * * * *",
  };

  // 開始のみ: 開始時刻ちょうどを含み、開始前は次回も catchup も返さない。
  const startOnly: SessionScheduleWindow = {
    startsAt: "2026-12-12T10:00:00.000Z",
    endsAt: null,
  };
  assert.deepEqual(
    nextSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T08:00:00.000Z"),
      startOnly,
    ),
    at("2026-12-12T10:00:00.000Z"),
  );
  assert.equal(
    latestDueSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T08:00:00.000Z"),
      at("2026-12-12T09:59:59.999Z"),
      startOnly,
    ),
    null,
  );
  assert.deepEqual(
    latestDueSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T08:00:00.000Z"),
      at("2026-12-12T10:00:00.000Z"),
      startOnly,
    ),
    at("2026-12-12T10:00:00.000Z"),
  );
  // 開始が発火の1ms後ならその発火は含めない。
  assert.deepEqual(
    nextSessionScheduleOccurrence(hourly, at("2026-12-12T08:00:00.000Z"), {
      startsAt: "2026-12-12T10:00:00.001Z",
      endsAt: null,
    }),
    at("2026-12-12T11:00:00.000Z"),
  );

  // 終了のみ: 終了時刻ちょうどを含み、終了後は次回 null、catchup も終了時刻以前だけ。
  const endOnly: SessionScheduleWindow = {
    startsAt: null,
    endsAt: "2026-12-12T12:00:00.000Z",
  };
  assert.deepEqual(
    nextSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T11:00:00.000Z"),
      endOnly,
    ),
    at("2026-12-12T12:00:00.000Z"),
  );
  assert.equal(
    nextSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T12:00:00.000Z"),
      endOnly,
    ),
    null,
  );
  assert.deepEqual(
    latestDueSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T11:00:00.000Z"),
      at("2026-12-12T14:30:00.000Z"),
      endOnly,
    ),
    at("2026-12-12T12:00:00.000Z"),
  );
  assert.equal(
    latestDueSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T12:00:00.000Z"),
      at("2026-12-12T14:30:00.000Z"),
      endOnly,
    ),
    null,
  );
  // 終了が発火の1ms前ならその発火は含めない。
  assert.equal(
    nextSessionScheduleOccurrence(hourly, at("2026-12-12T11:00:00.000Z"), {
      startsAt: null,
      endsAt: "2026-12-12T11:59:59.999Z",
    }),
    null,
  );

  // 開始＝終了: 元の発火と一致すれば 1 回だけ、一致しなければ 0 回。
  const exactPoint: SessionScheduleWindow = {
    startsAt: "2026-12-12T10:00:00.000Z",
    endsAt: "2026-12-12T10:00:00.000Z",
  };
  assert.deepEqual(
    nextSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T09:00:00.000Z"),
      exactPoint,
    ),
    at("2026-12-12T10:00:00.000Z"),
  );
  assert.equal(
    nextSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T10:00:00.000Z"),
      exactPoint,
    ),
    null,
  );
  assert.deepEqual(
    latestDueSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T09:00:00.000Z"),
      at("2026-12-12T10:00:00.020Z"),
      exactPoint,
    ),
    at("2026-12-12T10:00:00.000Z"),
  );
  assert.equal(
    nextSessionScheduleOccurrence(hourly, at("2026-12-12T09:00:00.000Z"), {
      startsAt: "2026-12-12T10:15:00.000Z",
      endsAt: "2026-12-12T10:15:00.000Z",
    }),
    null,
  );

  // 単発予約: 境界ちょうどは含み、期間外は次回・期限到来とも null。
  const once: SessionScheduleTrigger = {
    kind: "once",
    at: "2026-12-12T10:00:00.000Z",
  };
  assert.deepEqual(
    nextSessionScheduleOccurrence(
      once,
      at("2026-12-12T09:00:00.000Z"),
      exactPoint,
    ),
    at("2026-12-12T10:00:00.000Z"),
  );
  assert.equal(
    nextSessionScheduleOccurrence(once, at("2026-12-12T09:00:00.000Z"), {
      startsAt: "2026-12-12T10:00:00.001Z",
      endsAt: null,
    }),
    null,
  );
  assert.equal(
    nextSessionScheduleOccurrence(once, at("2026-12-12T09:00:00.000Z"), {
      startsAt: null,
      endsAt: "2026-12-12T09:59:59.999Z",
    }),
    null,
  );
  assert.equal(
    latestDueSessionScheduleOccurrence(
      once,
      at("2026-12-12T09:00:00.000Z"),
      at("2026-12-12T12:00:00.000Z"),
      { startsAt: null, endsAt: "2026-12-12T09:59:59.999Z" },
    ),
    null,
  );
  assert.equal(
    nextSessionScheduleOccurrence(hourly, at("2026-12-12T09:00:00.000Z"), {
      startsAt: "2026-12-12T11:00:00.000Z",
      endsAt: "2026-12-12T10:00:00.000Z",
    }),
    null,
  );

  // 4桁年の UTC ISO 表現上限(9999-12-31T23:59:59.999Z)を超える次回は次回なし(null)として扱う。
  const yearly: SessionScheduleTrigger = {
    kind: "cron",
    expression: "0 0 1 1 *",
  };
  assert.equal(
    nextSessionScheduleOccurrence(yearly, at("2030-08-01T00:00:00.000Z"), {
      startsAt: "9999-12-01T00:00:00.000Z",
      endsAt: null,
    }),
    null,
  );
  assert.deepEqual(
    nextSessionScheduleOccurrence(yearly, at("9998-01-01T00:00:00.000Z"), {
      startsAt: "9998-12-01T00:00:00.000Z",
      endsAt: null,
    }),
    at("9999-01-01T00:00:00.000Z"),
  );

  // 有効期間の積集合: 重なりがあれば狭い境界を返し、重なりがなければ空範囲(開始＞終了)として無効判定になる。
  assert.deepEqual(
    intersectSessionScheduleWindows(
      {
        startsAt: "2026-12-12T08:07:00.000Z",
        endsAt: "2026-12-12T08:10:00.000Z",
      },
      {
        startsAt: null,
        endsAt: "2026-12-12T08:07:00.000Z",
      },
    ),
    {
      startsAt: "2026-12-12T08:07:00.000Z",
      endsAt: "2026-12-12T08:07:00.000Z",
    },
  );
  const disjointIntersection = intersectSessionScheduleWindows(
    {
      startsAt: "2026-12-12T08:07:00.000Z",
      endsAt: "2026-12-12T08:10:00.000Z",
    },
    {
      startsAt: "2026-12-12T09:00:00.000Z",
      endsAt: "2026-12-12T10:00:00.000Z",
    },
  );
  assert.equal(isValidSessionScheduleWindow(disjointIntersection), false);
  assert.equal(
    latestDueSessionScheduleOccurrence(
      hourly,
      at("2026-12-12T08:00:00.000Z"),
      at("2026-12-12T10:00:00.000Z"),
      disjointIntersection,
    ),
    null,
  );
});
