import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChildProcess,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import {
  CodexAppServerTransport,
  CodexAppServerRpcError,
  type CodexProtocolEvent,
} from "../../src-electron/providers/codex/app-server-transport.js";
import { spawnOwnedProviderProcess as spawnOwnedCodexProcess } from "../../src-electron/providers/owned-process.js";

const fixture = `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
let initialized = false;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (!message.params.capabilities.experimentalApi || message.jsonrpc) process.exit(2);
    send({ id:message.id, result:{userAgent:'fixture', codexHome:process.cwd(), platformFamily:'fixture', platformOs:'fixture'} });
  } else if (message.method === 'initialized') initialized = true;
  else if (message.method === 'echo') {
    if (!initialized) process.exit(3);
    send({method:'early',params:{text:'日本語'}});
    setTimeout(() => send({id:message.id,result:message.params}), message.params.delay);
  } else if (message.method === 'approval') {
    send({id:77, method:'item/commandExecution/requestApproval',params:{}});
    send({id:message.id,result:null});
  } else if (message.id === 77) send({method:'answered',params:message.result ?? message.error});
  else if (message.method === 'rpcError') send({id:message.id,error:{code:-32001,message:'denied',data:{reason:'policy'}}});
  else if (message.method === 'descendant' || message.method === 'descendantExit') {
    const child = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {stdio:'ignore'});
    send({id:message.id,result:{pid:child.pid}});
    if (message.method === 'descendantExit') setTimeout(() => process.exit(0), 30);
  }
  else if (message.method === 'malformed') process.stdout.write('not-json\\n');
  else if (message.method === 'partial') process.stdout.write('{"id":', () => process.exit(0));
});
setInterval(() => {}, 1000);
`;
/** Node実行ファイル上で合成app-serverを起動するstdioトランスポートを作る。 */
function transport(): CodexAppServerTransport {
  return new CodexAppServerTransport({
    executable: process.execPath,
    arguments: ["--input-type=module", "-e", fixture],
    clientInfo: { name: "withmate-test", version: "1" },
  });
}

/** 初期化後に通知が先着し応答順も逆転しても、RPCは要求IDで照合され、日本語通知はイベントとして届く。 */
test("stdio initializes and correlates concurrent requests with early notifications", async () => {
  const sut = transport();
  try {
    await sut.start();
    const slow = sut.request("echo", { delay: 40, label: "slow" });
    const fast = sut.request("echo", { delay: 0, label: "fast" });
    assert.deepEqual(await fast, { delay: 0, label: "fast" });
    assert.deepEqual(await slow, { delay: 40, label: "slow" });
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      method: "early",
      params: { text: "日本語" },
    });
  } finally {
    await sut.close();
  }
  assert.equal(sut.state, "closed");
});

/** サーバー要求へ二重応答できず、別のRPCの失敗はエラーコードとデータ付きで呼び出し元へ届く。 */
test("server responses are one-shot and RPC errors preserve details", async () => {
  const sut = transport();
  try {
    await sut.start();
    await sut.request("approval");
    const event = await sut.nextEvent();
    assert.equal(event.kind, "serverRequest");
    if (event.kind !== "serverRequest") throw new Error("Expected request");
    await event.respond({ decision: "accept" });
    await assert.rejects(
      event.respond({ decision: "accept" }),
      /already resolved/,
    );
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      method: "answered",
      params: { decision: "accept" },
    });
    await assert.rejects(
      sut.request("rpcError"),
      (error) =>
        error instanceof CodexAppServerRpcError &&
        error.code === -32001 &&
        error.message === "denied" &&
        JSON.stringify(error.data) === '{"reason":"policy"}',
    );
  } finally {
    await sut.close();
  }
});

/** 中止と期限切れで待機を終了し、それらの遅延応答を次のecho要求へ誤対応させない。 */
test("abort and timeout settle callers without miscorrelating late responses", async () => {
  const sut = transport();
  try {
    await sut.start();
    const abort = new AbortController();
    const request = sut.request(
      "echo",
      { delay: 20 },
      { signal: abort.signal },
    );
    abort.abort();
    await assert.rejects(request, { name: "AbortError" });
    await assert.rejects(
      sut.request("echo", { delay: 20 }, { timeoutMs: 1 }),
      /timed out/,
    );
    assert.deepEqual(await sut.request("echo", { delay: 40, label: "next" }), {
      delay: 40,
      label: "next",
    });
  } finally {
    await sut.close();
  }
});

/** stdoutが不正JSONまたは途中で切れたフレームを含む場合、待機中の要求とイベント消費をどちらも失敗させる。 */
test("malformed and truncated stdout fail requests and event consumers", async () => {
  for (const method of ["malformed", "partial"]) {
    const sut = transport();
    try {
      await sut.start();
      const event = sut.nextEvent();
      await Promise.all([
        assert.rejects(sut.request(method), /stdout|process exited/),
        assert.rejects(event, /stdout|process exited/),
      ]);
    } finally {
      await sut.close();
    }
  }
});

/** closeで子孫プロセスも終了させ、保留中の要求とイベント待ちを拒否する。 */
test("close terminates owned descendants and settles pending consumers", async () => {
  const sut = transport();
  try {
    await sut.start();
    const { pid } = await sut.request<{ pid: number }>("descendant");
    const pending = assert.rejects(sut.request("never"), /closed/);
    const event = assert.rejects(sut.nextEvent(), /closed/);
    await sut.close();
    await Promise.all([pending, event]);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await sut.close();
  }
});

/** ルートが先に自然終了しても、イベント待ちに切断を返し、明示closeに頼らず子プロセスを終了させる。 */
test("unexpected root exit cleans descendants without relying on a live root PID", async () => {
  const sut = transport();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await sut.start();
    const { pid } = await sut.request<{ pid: number }>("descendantExit");
    await assert.rejects(sut.nextEvent(), /stdout|process exited/);
    await Promise.race([
      sut.whenClosed(),
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(
          () =>
            reject(new Error("Automatic descendant cleanup did not finish")),
          5_000,
        );
      }),
    ]);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    clearTimeout(watchdog);
    await sut.close();
  }
});

/** WindowsのJob取得に失敗したら、所有権なしのプロセスを起動せずエラーにする。 */
test("Windows ownership acquisition failure does not launch an unowned process", () => {
  let launched = false;
  const forbiddenSpawn = (() => {
    launched = true;
    throw new Error("Unexpected spawn");
  }) as typeof spawn;
  assert.throws(
    () =>
      spawnOwnedCodexProcess(
        { executable: process.execPath, arguments: [] },
        {
          platform: "win32",
          spawnProcess: forbiddenSpawn,
          /** 所有権の取得そのものが失敗するWindows Jobの動作を再現する。 */
          createJobObject: () => {
            throw new Error("Job unavailable");
          },
        },
      ),
    /Job unavailable/,
  );
  assert.equal(launched, false);
});

/** 合成stdioと所有プロセスを使い、終了・exit待ち・解放それぞれの失敗を独立して注入できるようにする。 */
function cleanupFaultTransport(
  fault: "terminate" | "exit" | "release" | "none",
) {
  const child = new ChildProcess();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new Writable({
    /** stdioに書かれた要求を読み取り、初期化と試験用のRPCへの応答を合成する。 */
    write(chunk, _encoding, callback) {
      const request = JSON.parse(String(chunk)) as {
        id?: number;
        method: string;
      };
      if (request.method === "initialize")
        stdout.write(
          `${JSON.stringify({
            id: request.id,
            result: {
              userAgent: "fixture",
              codexHome: process.cwd(),
              platformFamily: "fixture",
              platformOs: "fixture",
            },
          })}\n`,
        );
      callback();
    },
  });
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  const calls = { terminate: 0, release: 0 };
  const sut = new CodexAppServerTransport(
    {
      executable: "owned-fixture",
      clientInfo: { name: "test", version: "1" },
      closeTimeoutMs: fault === "none" ? 1000 : 10,
    },
    {
      /** 実プロセスを使わずに終了・所有権解放を観測できる所有プロセスを返す。 */
      spawnOwnedProcess: () => ({
        child: child as ChildProcessWithoutNullStreams,
        ready: Promise.resolve(),
        /** 終了要求を数え、指定した失敗を投げるか、ケースに応じてcloseをエミュレートする。 */
        terminate() {
          calls.terminate++;
          if (fault === "terminate")
            throw new Error("Injected terminate failure");
          if (fault === "release")
            setImmediate(() => child.emit("close", 0, null));
        },
        /** 解放要求を数え、解放失敗シナリオでは初回だけ例外を返す。 */
        release() {
          calls.release++;
          if (fault === "release" && calls.release === 1)
            throw new Error("Injected release failure");
          if (fault !== "exit")
            setImmediate(() => child.emit("close", 0, null));
        },
      }),
    },
  );
  return { sut, calls, child, stdout, streams: [stdin, stdout, stderr] };
}

/** 8,192件の小さな通知が未消費でもRPCを完了し、通知の順序と後続の承認・質問・完了を保つ。 */
test("notification bursts preserve order, control events and RPC responses", async () => {
  const { sut, stdout } = cleanupFaultTransport("none");
  const count = 8192;
  /** 受信時に各通知の順序とマルチバイト本文を照合できる連番付きデータを作る。 */
  const params = (index: number) => ({
    itemId: "answer",
    delta: `${index}:${"日本語".repeat(12)}`,
  });
  const controls = [
    {
      id: 77,
      method: "item/commandExecution/requestApproval",
      params: { command: "echo" },
    },
    {
      id: "question",
      method: "item/tool/requestUserInput",
      params: { questions: [] },
    },
  ];
  const terminal = {
    method: "turn/completed",
    params: { turn: { id: "turn", status: "completed" } },
  };
  try {
    await sut.start();
    const response = sut.request("never");
    const frames = Array.from({ length: count }, (_, index) => ({
      method: "item/agentMessage/delta",
      params: params(index),
    }));
    stdout.write(
      [...frames, ...controls, terminal, { id: 2, result: "ack" }]
        .map((frame) => JSON.stringify(frame) + "\n")
        .join(""),
    );
    assert.equal(await response, "ack");
    assert.equal(sut.state, "ready");
    for (let index = 0; index < count; index++) {
      assert.deepEqual(await sut.nextEvent(), {
        kind: "notification",
        method: "item/agentMessage/delta",
        params: params(index),
      });
    }
    for (const control of controls) {
      const event = await sut.nextEvent();
      assert.equal(event.kind, "serverRequest");
      if (event.kind !== "serverRequest")
        throw new Error("Expected server request");
      assert.deepEqual(
        { id: event.id, method: event.method, params: event.params },
        control,
      );
      await event.respond({ accepted: true });
      await assert.rejects(
        event.respond({ accepted: true }),
        /already resolved/,
      );
    }
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      ...terminal,
    });
  } finally {
    await sut.close();
  }
});

/** 大きな正常フレームが複数滞留してもRPCは待たされず、通知と終端を到着順に取得できる。 */
test("large valid frames drain in order without blocking RPC or terminal", async () => {
  const { sut, stdout } = cleanupFaultTransport("none");
  const delta = "日".repeat(6 * 1024 * 1024);
  const frame = JSON.stringify({
    method: "item/agentMessage/delta",
    params: { delta },
  });
  try {
    await sut.start();
    const response = sut.request("never", { delta });
    for (let index = 0; index < 2; index++) stdout.write(frame + "\n");
    stdout.write(JSON.stringify({ id: 2, result: "ack" }) + "\n");
    assert.equal(await response, "ack");
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { delta },
    });
    stdout.write(
      JSON.stringify({ method: "extra", params: { index: 2 } }) + "\n",
    );
    stdout.write(
      JSON.stringify({
        method: "turn/completed",
        params: { turn: { id: "turn", status: "completed" } },
      }) + "\n",
    );
    assert.equal(sut.state, "ready");
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { delta },
    });
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      method: "extra",
      params: { index: 2 },
    });
    assert.deepEqual(await sut.nextEvent(), {
      kind: "notification",
      method: "turn/completed",
      params: { turn: { id: "turn", status: "completed" } },
    });
  } finally {
    await sut.close();
  }
});

/** EOFやプロセス終了でRPCを失敗させても、先に受信したイベントは破棄せず順に取り出せる。 */
test("received events drain in order before EOF or exit rejects event consumers", async () => {
  for (const disconnect of ["eof", "exit"]) {
    for (const completed of [false, true]) {
      const { sut, child, stdout } = cleanupFaultTransport("exit");
      await sut.start();
      const pending = assert.rejects(
        sut.request("never"),
        /stdout disconnected|process exited/,
      );
      const events: CodexProtocolEvent[] = [
        {
          kind: "notification",
          method: "item/completed",
          params: { item: { id: "final-item" } },
        },
      ];
      if (completed)
        events.push({
          kind: "notification",
          method: "turn/completed",
          params: { turn: { id: "turn", status: "completed" } },
        });
      for (const event of events)
        stdout.write(
          `${JSON.stringify({ method: event.method, params: event.params })}\n`,
        );
      if (disconnect === "eof") stdout.end();
      else child.emit("exit", 0, null);
      await pending;
      child.emit("close", 0, null);
      for (const event of events)
        assert.deepEqual(await sut.nextEvent(), event);
      await assert.rejects(
        sut.nextEvent(),
        /stdout disconnected|process exited/,
      );
      await sut.close();
      await sut.whenClosed();
    }
  }
});

/** 終了処理の例外後も所有権とストリームの解放を試み、closeや終了確認を成功扱いにしない。 */
test("terminate failure still releases ownership and streams while reporting failure", async () => {
  const { sut, calls, streams } = cleanupFaultTransport("terminate");
  await sut.start();
  let confirmedClosed = false;
  void sut.whenClosed().then(() => {
    confirmedClosed = true;
  });
  await assert.rejects(
    sut.close(),
    (error) =>
      error instanceof AggregateError &&
      error.errors.some(
        (cause: Error) => cause.message === "Injected terminate failure",
      ),
  );
  assert.deepEqual(calls, { terminate: 1, release: 1 });
  assert.ok(streams.every((stream) => stream.destroyed));
  assert.equal(sut.state, "failed");
  await assert.rejects(sut.close(), /cleanup failed/);
  assert.deepEqual(calls, { terminate: 1, release: 1 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(confirmedClosed, false);
});

/** exit待ちが期限切れでも解放を済ませてエラーを返し、遅れてcloseが来るまで終了確認は保留する。 */
test("exit timeout releases ownership and streams and remains a cleanup failure", async () => {
  const { sut, calls, child, streams } = cleanupFaultTransport("exit");
  await sut.start();
  let confirmedClosed = false;
  void sut.whenClosed().then(() => {
    confirmedClosed = true;
  });
  await assert.rejects(
    sut.close(),
    (error) =>
      error instanceof AggregateError &&
      error.errors.some((cause: Error) => /timed out/.test(cause.message)),
  );
  assert.deepEqual(calls, { terminate: 1, release: 1 });
  assert.ok(streams.every((stream) => stream.destroyed));
  assert.equal(sut.state, "failed");
  assert.equal(confirmedClosed, false);
  child.emit("close", 0, null);
  await sut.whenClosed();
  assert.equal(confirmedClosed, true);
  await assert.rejects(sut.close(), /cleanup failed/);
});

/** 所有権を解放できなければエラーにし、明示的にcloseをやり直して解放できた時点で終了を確認する。 */
test("release failure is reported and an explicitly repeated close releases the retained owner", async () => {
  const { sut, calls, streams } = cleanupFaultTransport("release");
  await sut.start();
  let confirmedClosed = false;
  void sut.whenClosed().then(() => {
    confirmedClosed = true;
  });
  await assert.rejects(
    sut.close(),
    (error) =>
      error instanceof AggregateError &&
      error.errors.length === 1 &&
      error.errors[0].message === "Injected release failure",
  );
  assert.ok(streams.every((stream) => stream.destroyed));
  assert.equal(sut.state, "failed");
  assert.equal(confirmedClosed, false);
  await sut.close();
  await sut.whenClosed();
  assert.deepEqual(calls, { terminate: 2, release: 2 });
  assert.equal(sut.state, "closed");
  assert.equal(confirmedClosed, true);
});
