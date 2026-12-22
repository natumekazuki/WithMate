import assert from "node:assert/strict";
import { it } from "node:test";
import {
  TerminalActivityParser,
  TerminalActivityTracker,
} from "../../src-electron/terminal/terminal-activity.js";
import type { TerminalActivity } from "../../src-electron/terminal/terminal-worker-protocol.js";

const marker = "\x1b]633;P;WithMateActivity=test-terminal;";

/** 単独のフォーカス通知や空入力は直前の状態を変えず、空 Enter で不明になった状態もシェルの busy、idle 通知を経て入力待ちに戻る。 */
it("preserves shell activity across focus reports and returns to idle after empty Enter", () => {
  const tracker = new TerminalActivityTracker();
  for (const activity of ["unknown", "busy", "idle"] as const) {
    tracker.onActivity(activity);
    for (const report of ["\x1b[I", "\x1b[O", ""]) {
      tracker.onInput(report);
      assert.equal(tracker.getActivity(), activity);
    }
  }
  tracker.onInput("\r");
  assert.equal(tracker.getActivity(), "unknown");
  tracker.onActivity("busy");
  tracker.onActivity("idle");
  tracker.onInput("\x1b[O");
  assert.equal(tracker.getActivity(), "idle");
});

/**
 * 実入力やフォーカス通知との混在入力は古い idle 通知を無効にし、新しい busy の後に届く idle だけで入力待ちに戻る。
 * 遅れて届いた idle を受け入れると、編集中やコマンド開始直前の端末を確認なしで閉じてしまう。
 */
it("invalidates idle for keyboard or mixed input until the shell returns from read-line", () => {
  for (const input of [
    "a",
    "\r",
    "\x03",
    "\x1b[1;5R",
    "\x1b[Oecho work\r",
    "echo work\r\x1b[I",
  ]) {
    const tracker = new TerminalActivityTracker();
    tracker.onActivity("idle");
    tracker.onInput(input);
    assert.equal(tracker.getActivity(), "unknown");
    tracker.onInput("\x1b[O");
    tracker.onActivity("idle");
    assert.equal(tracker.getActivity(), "unknown");
    tracker.onActivity("busy");
    tracker.onInput("\x1b[I");
    assert.equal(tracker.getActivity(), "busy");
    tracker.onActivity("idle");
    assert.equal(tracker.getActivity(), "idle");
  }
});

/** 文字列をどこで分割しても、自端末の完全なマーカーだけを状態通知に変換し、通常出力・他端末・不正値の文字列は保持する。 */
it("preserves output and recognizes only complete terminal-scoped activity records across chunks", () => {
  const foreign = "\x1b]633;P;WithMateActivity=another-terminal;idle\x07";
  const malformed = `${marker}unexpected\x07`;
  const source = `before${marker}idle\x07middle${marker}busy\x07${foreign}${malformed}${marker}unknown\x07after`;
  for (let split = 0; split <= source.length; split++) {
    const activities: TerminalActivity[] = [];
    const parser = new TerminalActivityParser(marker, (activity) =>
      activities.push(activity),
    );
    const output =
      parser.push(source.slice(0, split)) +
      parser.push(source.slice(split)) +
      parser.flush();
    assert.equal(output, `beforemiddle${foreign}${malformed}after`);
    assert.deepEqual(activities, ["idle", "busy", "unknown"]);
  }
});

/** 終端のない idle マーカーから状態を通知せず、停止時の最初の flush だけで保留文字列をそのまま返す。 */
it("keeps incomplete activity records unknown and flushes their text on exit", () => {
  const activities: TerminalActivity[] = [];
  const parser = new TerminalActivityParser(marker, (activity) =>
    activities.push(activity),
  );
  assert.equal(parser.push(`output${marker}idle`), "output");
  assert.deepEqual(activities, []);
  assert.equal(parser.flush(), `${marker}idle`);
  assert.equal(parser.flush(), "");
});
