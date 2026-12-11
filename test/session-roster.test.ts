import assert from "node:assert/strict";
import test from "node:test";
import {
  collectHostSessions,
  executionForAgent,
  normalizeSessions,
  readRosterPages,
  SESSION_HOST_LIMIT,
  SESSION_PAGE_SIZE,
  SessionRosterCache,
  type RosterAgentEntry,
  type RosterPageRequest,
} from "../client/session-roster.ts";

const firstObservation = "2026-11-12T00:00:00.000Z";
const secondObservation = "2026-11-12T00:01:00.000Z";
const host = { hostId: "pc-a", label: "PC A" };
const entry = (id: string, fields: Partial<RosterAgentEntry["agent"]> = {}): RosterAgentEntry => ({
  agent: { id, title: `Task ${id}`, provider: "codex", cwd: "/work", status: "idle", ...fields },
});
const snapshot = (hostId = host.hostId, observedAt = firstObservation) => normalizeSessions(
  { hostId, label: hostId }, [entry("same-agent-id")], observedAt,
);

test("runtime states do not claim that a task is complete", () => {
  assert.equal(executionForAgent(entry("a", { status: "idle" }).agent), "idle");
  assert.equal(executionForAgent(entry("a", { status: "closed" }).agent), "closed");
  assert.equal(executionForAgent(entry("a", { status: "running", pendingPermissions: [{}] }).agent), "waiting");
  assert.equal(executionForAgent(entry("a", { status: "initializing" }).agent), "working");
  assert.equal(executionForAgent(entry("a", { status: "error", pendingPermissions: [{}] }).agent), "error");
  assert.equal(executionForAgent(entry("a", { status: "future-state" }).agent), "unknown");
});

test("excludes children and known archives but keeps closed primary sessions", () => {
  const sessions = normalizeSessions(host, [
    entry("primary", { status: "closed" }),
    entry("child", { labels: { "paseo.parent-agent-id": "primary" } }),
    entry("archived", { archivedAt: firstObservation }),
    entry("workspace-archive", { workspaceId: "w-archiving" }),
    entry("helper", { internal: true }),
    entry("unknown-workspace", { workspaceId: "not-in-workspace-page" }),
  ], firstObservation, [{ id: "w-archiving", archivingAt: firstObservation }]);
  assert.deepEqual(sessions.map((session) => session.agentId), ["primary", "unknown-workspace"]);
  assert.equal(sessions[0].execution, "closed");
});

test("pagination duplicates keep the newest snapshot and host IDs keep identities separate", () => {
  const sessions = normalizeSessions(host, [
    entry("duplicate", { status: "running", updatedAt: secondObservation }),
    entry("duplicate", { status: "idle", updatedAt: firstObservation }),
  ], secondObservation);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].execution, "working");
  const cache = new SessionRosterCache();
  cache.syncHosts([{ serverId: "pc-a", label: "A", status: "online" }, { serverId: "pc-b", label: "B", status: "online" }]);
  cache.succeed(cache.begin("pc-a", 1)!, snapshot("pc-a"), false);
  cache.succeed(cache.begin("pc-b", 2)!, snapshot("pc-b"), false);
  assert.equal(cache.snapshot().sessions.length, 2);
});

test("offline and failed refreshes retain timestamped last-known sessions", () => {
  const cache = new SessionRosterCache();
  cache.syncHosts([{ serverId: "pc-a", label: "A", status: "online" }]);
  cache.succeed(cache.begin("pc-a", 1)!, snapshot(), false);
  cache.fail(cache.begin("pc-a", 2)!, "timeout");
  assert.equal(cache.snapshot().hosts[0].status, "error");
  assert.equal(cache.snapshot().sessions[0].observedAt, firstObservation);
  cache.syncHosts([{ serverId: "pc-a", label: "Renamed", status: "offline" }]);
  assert.equal(cache.snapshot().hosts[0].status, "offline");
  assert.equal(cache.snapshot().sessions[0].hostLabel, "Renamed");
  assert.equal(cache.snapshot().sessions[0].observedAt, firstObservation);
  assert.equal(cache.begin("pc-a", 3), null);
});

test("out-of-order responses and responses from an old connection cannot replace current state", () => {
  const cache = new SessionRosterCache();
  cache.syncHosts([{ serverId: "pc-a", label: "A", status: "online" }]);
  const older = cache.begin("pc-a", 1)!;
  const newer = cache.begin("pc-a", 2)!;
  assert.equal(cache.succeed(newer, snapshot("pc-a", secondObservation), false), true);
  assert.equal(cache.succeed(older, snapshot(), true), false);
  assert.equal(cache.fail(older, "late error"), false);
  const previousConnection = cache.begin("pc-a", 3)!;
  cache.syncHosts([{ serverId: "pc-a", label: "A", status: "offline" }]);
  cache.syncHosts([{ serverId: "pc-a", label: "A", status: "online" }]);
  assert.equal(cache.succeed(previousConnection, snapshot(), false), false);
  assert.equal(cache.snapshot().sessions[0].observedAt, secondObservation);
});

test("a successful empty directory removes only that host's obsolete sessions", () => {
  const cache = new SessionRosterCache();
  cache.syncHosts([{ serverId: "pc-a", label: "A", status: "online" }, { serverId: "pc-b", label: "B", status: "online" }]);
  cache.succeed(cache.begin("pc-a", 1)!, snapshot("pc-a"), false);
  cache.succeed(cache.begin("pc-b", 1)!, snapshot("pc-b"), false);
  cache.succeed(cache.begin("pc-a", 2)!, [], false);
  assert.deepEqual(cache.snapshot().sessions.map((session) => session.hostId), ["pc-b"]);
});

test("reads all pages up to the per-host cap and explicitly marks truncation", async () => {
  const calls: number[] = [];
  const result = await readRosterPages(async ({ limit, cursor }) => {
    const offset = Number(cursor ?? 0);
    calls.push(offset);
    return {
      entries: Array.from({ length: limit }, (_, index) => offset + index),
      pageInfo: { hasMore: true, nextCursor: String(offset + limit) },
    };
  });
  assert.equal(result.entries.length, 2000);
  assert.equal(result.entries.at(-1), 1999);
  assert.equal(calls.length, 10);
  assert.equal(result.truncated, true);
});

test("follows productive short pages in order and reduces the request limit near the cap", async () => {
  const entries = Array.from({ length: 14 }, (_, index) => `entry-${index}`);
  const cap = SESSION_PAGE_SIZE + 5;
  const calls: RosterPageRequest[] = [];
  const result = await readRosterPages(async (request) => {
    calls.push(request);
    const offset = Number(request.cursor ?? 0);
    const hasMore = offset + 1 < entries.length;
    return {
      entries: [entries[offset]],
      pageInfo: { hasMore, nextCursor: hasMore ? String(offset + 1) : null },
    };
  }, cap);

  assert.deepEqual(result, { entries, truncated: false });
  assert.deepEqual(calls, entries.map((_, offset) => ({
    limit: Math.min(SESSION_PAGE_SIZE, cap - offset),
    ...(offset > 0 ? { cursor: String(offset) } : {}),
  })));
});

for (const hasMore of [false, true]) {
  test(`an exact-cap short-page result is ${hasMore ? "truncated when more entries remain" : "complete on the final page"}`, async () => {
    const calls: RosterPageRequest[] = [];
    const result = await readRosterPages(async (request) => {
      calls.push(request);
      return request.cursor === undefined
        ? { entries: ["first"], pageInfo: { hasMore: true, nextCursor: "next" } }
        : { entries: ["second", "third"], pageInfo: { hasMore, nextCursor: hasMore ? "remaining" : null } };
    }, 3);

    assert.deepEqual(result, { entries: ["first", "second", "third"], truncated: hasMore });
    assert.deepEqual(calls, [{ limit: 3 }, { limit: 2, cursor: "next" }]);
  });
}

test("a terminal page that exceeds the remaining limit returns only the prefix", async () => {
  const result = await readRosterPages(async ({ cursor }) => cursor === undefined
    ? { entries: ["first"], pageInfo: { hasMore: true, nextCursor: "next" } }
    : { entries: ["second", "third"], pageInfo: { hasMore: false, nextCursor: null } }, 2);

  assert.deepEqual(result, { entries: ["first", "second"], truncated: true });
});

test("a zero limit does not read the directory", async () => {
  const result = await readRosterPages(async () => assert.fail("unexpected directory read"), 0);
  assert.deepEqual(result, { entries: [], truncated: true });
});

test("productive pages reset the limit on consecutive empty pages", async () => {
  const calls: (string | undefined)[] = [];
  const result = await readRosterPages(async ({ cursor }) => {
    calls.push(cursor);
    const offset = Number(cursor ?? 0);
    return {
      entries: offset === 9 ? ["first"] : offset === 19 ? ["second"] : [],
      pageInfo: { hasMore: offset < 20, nextCursor: offset < 20 ? String(offset + 1) : null },
    };
  });

  assert.deepEqual(result, { entries: ["first", "second"], truncated: false });
  assert.deepEqual(calls, [undefined, ...Array.from({ length: 20 }, (_, index) => String(index + 1))]);
});

test("an advancing all-empty stream stops after ten pages", async () => {
  let calls = 0;
  const result = await readRosterPages(async () => {
    calls += 1;
    assert.ok(calls <= 10, "read past the empty-page limit");
    return { entries: [], pageInfo: { hasMore: true, nextCursor: String(calls) } };
  });

  assert.deepEqual(result, { entries: [], truncated: true });
  assert.equal(calls, 10);
});

test("a broken cursor fails instead of repeatedly reading or pretending the list is complete", async () => {
  await assert.rejects(readRosterPages(async () => ({
    entries: [entry("a")],
    pageInfo: { hasMore: true, nextCursor: "unchanged" },
  })), /페이지 정보/);
});

for (const invalidCursor of [null, "1"]) {
  test(`empty pages reject ${invalidCursor === null ? "a missing" : "a cyclic"} continuation cursor`, async () => {
    let calls = 0;
    await assert.rejects(readRosterPages(async () => {
      calls += 1;
      return {
        entries: [],
        pageInfo: { hasMore: true, nextCursor: calls === 10 ? invalidCursor : String(calls) },
      };
    }), /페이지 정보/);
    assert.equal(calls, 10);
  });
}

test("host collection follows both directories far enough to filter a late archived workspace", async () => {
  const directorySize = 13;
  async function readShortPage<T>({ cursor }: RosterPageRequest, entries: T[]) {
    const offset = Number(cursor ?? 0);
    const hasMore = offset + 1 < entries.length;
    return {
      entries: [entries[offset]],
      pageInfo: { hasMore, nextCursor: hasMore ? String(offset + 1) : null },
    };
  }
  const agents = Array.from({ length: directorySize }, (_, index) => entry(`agent-${index}`, {
    workspaceId: index === 0 ? "workspace-11" : `workspace-${index}`,
  }));
  const workspaces = Array.from({ length: directorySize }, (_, index) => ({
    id: `workspace-${index}`,
    ...(index === 11 ? { archivedAt: firstObservation } : {}),
  }));
  const result = await collectHostSessions({
    agents: (request) => readShortPage(request, agents),
    workspaces: (request) => readShortPage(request, workspaces),
  }, host, firstObservation);

  assert.deepEqual(result.sessions.map((session) => session.agentId), [
    "agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6",
    "agent-7", "agent-8", "agent-9", "agent-10", "agent-12",
  ]);
  assert.equal(result.truncated, false);
});

for (const directory of ["agents", "workspaces"] as const) {
  test(`host collection reports truncation when the ${directory} directory reaches the cap`, async () => {
    const shortPageSize = 50;
    const offsets: number[] = [];
    const continuingDirectory = async <T>(request: RosterPageRequest, makeEntry: (index: number) => T) => {
      const offset = Number(request.cursor ?? 0);
      offsets.push(offset);
      const count = Math.min(shortPageSize, request.limit);
      return {
        entries: Array.from({ length: count }, (_, index) => makeEntry(offset + index)),
        pageInfo: { hasMore: true, nextCursor: String(offset + count) },
      };
    };
    const result = await collectHostSessions({
      agents: (request) => directory === "agents"
        ? continuingDirectory(request, (index) => entry(`agent-${index}`))
        : Promise.resolve({ entries: [entry("agent-0")], pageInfo: { hasMore: false, nextCursor: null } }),
      workspaces: (request) => directory === "workspaces"
        ? continuingDirectory(request, (index) => ({ id: `workspace-${index}` }))
        : Promise.resolve({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    }, host, firstObservation);

    const count = directory === "agents" ? SESSION_HOST_LIMIT : 1;
    assert.deepEqual(result.sessions.map((session) => session.agentId),
      Array.from({ length: count }, (_, index) => `agent-${index}`));
    assert.deepEqual(offsets, Array.from({ length: Math.ceil(SESSION_HOST_LIMIT / shortPageSize) },
      (_, index) => index * shortPageSize));
    assert.equal(result.truncated, true);
  });
}

test("partial host reads are not returned as a successful replacement", async () => {
  await assert.rejects(collectHostSessions({
    agents: async () => ({ entries: [entry("a")], pageInfo: { hasMore: false, nextCursor: null } }),
    workspaces: async () => { throw new Error("workspace read failed"); },
  }, host, firstObservation), /workspace read failed/);
});

test("records the agent's own last activity time, separate from the observation time", () => {
  const [withActivity, without] = normalizeSessions(host, [
    entry("active", { updatedAt: "2026-11-11T23:30:00Z" }),
    entry("unknown", { updatedAt: "not a date" }),
  ], firstObservation);
  assert.equal(withActivity.activityAt, "2026-11-11T23:30:00.000Z");
  assert.equal(withActivity.observedAt, firstObservation);
  assert.equal(without.activityAt, undefined);
});
