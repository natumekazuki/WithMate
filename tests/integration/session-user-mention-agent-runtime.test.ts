import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import type { RelatedSession } from "../../src-electron/session/session-relationship-resolver.js";
import { sessionOperationFailureSchema } from "../../src-shared/session/session-management-contract.js";
import { fixtureSessionManagementScope } from "../main/fixtures/session-management-scope.js";
import { startSessionAgentRuntimeFixture } from "./session-agent-runtime-fixture.js";

/** 配布CLIと管理HTTP MCPで、実際のbindingから自分のTurnだけを変更できることを確認する。 */
test("bundled CLI and managed HTTP MCP address only the exact bound normal Turn", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-mention-runtime-"));
  const main = {
    kind: "main",
    sessionId: "main",
    incarnationId: "main-v1",
  } as const;
  const aux = {
    kind: "auxiliary",
    sessionId: "aux",
    incarnationId: "aux-v1",
    mainSessionId: main.sessionId,
    mainIncarnationId: main.incarnationId,
  } as const;
  const managed = { ...aux, sessionId: "managed", incarnationId: "managed-v1" };
  const authoring = {
    ...main,
    sessionId: "authoring",
    incarnationId: "authoring-v1",
  };
  const common = {
    mainSessionId: main.sessionId,
    mainIncarnationId: main.incarnationId,
    rootSessionId: main.sessionId,
    sessionRole: "standalone",
    parentSessionId: null,
    createdBySessionId: null,
    description: "",
    runState: "running",
    provider: "codex",
    workspacePath: directory,
  } as const;
  const entries: RelatedSession[] = [
    {
      ...common,
      ...main,
      id: main.sessionId,
      title: "Main",
      role: "standalone",
    },
    {
      ...common,
      ...aux,
      id: aux.sessionId,
      title: "Auxiliary",
      role: "auxiliary",
    },
    {
      ...common,
      ...managed,
      id: managed.sessionId,
      title: "Managed",
      role: "subagent",
      managedCaller: main,
    },
    {
      ...common,
      ...authoring,
      id: authoring.sessionId,
      mainSessionId: authoring.sessionId,
      mainIncarnationId: authoring.incarnationId,
      rootSessionId: authoring.sessionId,
      title: "Character Authoring",
      role: "standalone",
    },
  ];
  const addresses: Array<[string, string, boolean]> = [];
  /** この fixture は宛先以外の操作を扱わない。 */
  const unused = () => {
    throw new Error("Unexpected operation");
  };
  const application = new SessionManagementApplication({
    readSessionScope: fixtureSessionManagementScope(() => entries),
    /** 公開操作が実際に何を変更できたかを、認証された主体と Turn の組で記録する。 */
    setUserMention: (actor, turnId, enabled) => {
      addresses.push([actor.id, turnId, enabled]);
      return true;
    },
    operatingPolicy: unused,
    getInstructions: unused,
    setInstructions: unused,
    currentTurn: unused,
    crewFolder: unused,
    directories: unused,
    updateMetadata: unused,
    enqueue: unused,
    getReceipt: unused,
    cancelReceipt: unused,
    stopTurn: unused,
    steer: unused,
    readExecution: unused,
    coordinate: unused,
    createChild: unused,
    catalog: unused,
  });
  const f = await startSessionAgentRuntimeFixture(directory, application);
  /** HTTPを閉じてから検証専用データを片付ける。 */
  t.after(async () => {
    await f.runtime.stop();
    // 作成した検証専用ディレクトリだけを片付ける。
    await rm(directory, { recursive: true, force: true });
  });
  const mainAgent = await f.bind(main, "1");
  const auxAgent = await f.bind(aux, "2");
  const managedAgent = await f.bind(managed, "3");
  const authoringAgent = await f.bind(authoring, "5", {
    sessionKind: "character-authoring",
  });
  try {
    /** CLIへの入力は、MCPと同じJSONを別プロセスに渡す。 */
    const cliArgs = (body: object) => [
      "set-user-mention",
      "--json",
      JSON.stringify(body),
    ];
    /** SDKを通じて操作結果を取得する。 */
    const mention = (agent: typeof mainAgent, body: Record<string, unknown>) =>
      agent.client.callTool({
        name: "session.set_user_mention",
        arguments: body,
      });
    const setMain = await mainAgent.cli(cliArgs({ enabled: true }));
    assert.equal(setMain.exit, 0, setMain.stdout);
    assert.deepEqual(JSON.parse(setMain.stdout), {
      ok: true,
      turnId: "1",
      enabled: true,
    });
    assert.deepEqual(
      (await mention(auxAgent, { enabled: false })).structuredContent,
      { ok: true, turnId: "2", enabled: false },
    );

    for (const [agent, input, code] of [
      [auxAgent, { enabled: true, target: main }, "SESSION_INVALID_REQUEST"],
      [mainAgent, { enabled: "true" }, "SESSION_INVALID_REQUEST"],
      [managedAgent, { enabled: true }, "SESSION_FORBIDDEN"],
      [authoringAgent, { enabled: true }, "SESSION_FORBIDDEN"],
    ] as const) {
      const command = await agent.cli(cliArgs(input));
      const tool = await mention(agent, input);
      assert.notEqual(command.exit, 0);
      assert.equal(tool.isError, true);
      assert.deepEqual(JSON.parse(command.stdout), tool.structuredContent);
      const failure = sessionOperationFailureSchema.parse(
        tool.structuredContent,
      );
      assert.equal(failure.code, code);
      assert.equal(failure.effect, "none");
    }

    f.turns.end(auxAgent.turn);
    const ended = await auxAgent.cli(cliArgs({ enabled: true }));
    assert.notEqual(ended.exit, 0);
    assert.equal(JSON.parse(ended.stdout).code, "SESSION_BINDING_INVALID");
    const stale = await f.bind(
      { ...aux, incarnationId: "old-incarnation" },
      "4",
    );
    try {
      const staleMcp = await mention(stale, { enabled: true });
      assert.equal(
        sessionOperationFailureSchema.parse(staleMcp.structuredContent).code,
        "SESSION_ACTOR_UNAVAILABLE",
      );
    } finally {
      await stale.client.close();
    }
    assert.deepEqual(addresses, [
      ["main", "1", true],
      ["aux", "2", false],
    ]);
  } finally {
    await Promise.all(
      [mainAgent, auxAgent, managedAgent, authoringAgent].map(({ client }) =>
        client.close(),
      ),
    );
  }
});
