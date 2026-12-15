import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionDetail, StoredSession } from "@bridge/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { BridgeStore } from "./index";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function store(): BridgeStore {
  const root = mkdtempSync(join(tmpdir(), "ss-switch-store-"));
  roots.push(root);
  return new BridgeStore(join(root, "bridge.db"));
}

function session(nativeId: string, host: "qoder" = "qoder"): StoredSession {
  return {
    id: `${host}:${nativeId}`,
    host,
    nativeId,
    cwd: "C:/work",
    title: `title ${nativeId}`,
    createdAt: 1,
    updatedAt: 2,
    rawRef: "raw",
    fingerprint: "fp",
    desktopVisible: true,
    counts: { turns: 0, parts: 0 },
  };
}

function detail(sessionId: string): SessionDetail {
  return {
    session: {
      id: sessionId,
      host: "qoder",
      nativeId: sessionId.split(":")[1]!,
      cwd: "C:/work",
      title: "demo",
      createdAt: 1,
      updatedAt: 2,
      rawRef: "raw",
      fingerprint: "fp",
      desktopVisible: true,
      counts: { turns: 1, parts: 2 },
    },
    turns: [{ id: `${sessionId}:t1`, sessionId, ord: 0, startedAt: 1 }],
    parts: [
      {
        id: `${sessionId}:p1`,
        sessionId,
        turnId: `${sessionId}:t1`,
        ord: 0,
        kind: "tool_call",
        role: "assistant",
        toolName: "Read",
        toolCallId: "call1",
        payload: { input: {} },
        hash: "h1",
      },
      {
        id: `${sessionId}:p2`,
        sessionId,
        turnId: `${sessionId}:t1`,
        ord: 1,
        kind: "tool_result",
        role: "tool",
        toolCallId: "call1",
        text: "ok",
        payload: {},
        hash: "h2",
        mergedInto: `${sessionId}:p1`,
      },
    ],
    warnings: ["w"],
  };
}

describe("BridgeStore", () => {
  it("indexes sessions and preserves cached transcripts", () => {
    const db = store();
    db.replaceSessionIndex("qoder", [session("a"), session("b")], ["a", "b"]);
    expect(db.listSessions().map((item) => item.nativeId)).toEqual(["a", "b"]);
    db.saveDetail(detail("qoder:a"), ["cached warning"]);
    const cached = db.cachedDetail("qoder:a", "fp");
    expect(cached?.parts[1]?.mergedInto).toBe("qoder:a:p1");
    db.replaceSessionIndex("qoder", [session("a")], ["a"]);
    expect(db.listSessions().map((item) => item.nativeId)).toEqual(["a"]);
    db.close();
  });

  it("keeps archive status after caching a transcript and updates it after rescanning", () => {
    const db = store();
    const archived = { ...session("a"), archived: true };
    db.replaceSessionIndex("qoder", [archived, session("b")], ["a", "b"]);
    db.saveDetail(detail(archived.id));
    expect(db.listSessions({ limit: "all" }).filter((item) => item.archived)).toEqual([
      expect.objectContaining({ id: archived.id }),
    ]);
    expect(db.cachedDetail(archived.id, "fp")?.session.archived).toBe(true);
    db.replaceSessionIndex("qoder", [session("a")], ["a"]);
    expect(db.getSession("qoder", "a")?.archived).toBe(false);
    db.close();
  });

  it("reuses details on unchanged scans and rejects stale details after a transcript changes", () => {
    const db = store();
    const indexed = { ...session("a"), lineageId: "lin_a" };
    const initial = detail(indexed.id);
    db.replaceSessionIndex("qoder", [indexed], ["a"]);
    db.saveDetail(initial, ["cached warning"]);
    db.replaceSessionIndex("qoder", [indexed], ["a"]);
    expect(db.cachedDetail(indexed.id, "fp")).toMatchObject({
      session: { lineageId: "lin_a" },
      warnings: ["cached warning"],
    });
    db.replaceSessionIndex("qoder", [{ ...indexed, fingerprint: "new" }], ["a"]);
    db.saveDetail(initial);
    expect(db.cachedDetail(indexed.id, "new")).toBeUndefined();
    db.saveDetail({ ...initial, session: { ...initial.session, fingerprint: "new" } });
    expect(db.cachedDetail(indexed.id, "new")?.session.fingerprint).toBe("new");
    db.close();
  });

  it("tracks lineage on both sides and deduplicates divergence", () => {
    const db = store();
    const id = db.addLineage({
      srcSessionId: "a",
      srcHost: "qoder",
      dstSessionId: "b",
      dstHost: "zcode",
      mode: "copy",
      fidelity: "adapted",
      srcFpAtImport: "src1",
      dstFpAtImport: "dst1",
      createdAt: 1,
    });
    expect(db.lineageTouching("qoder", "a")?.side).toBe("src");
    expect(db.lineageTouching("zcode", "b")?.side).toBe("dst");
    expect(db.hasDivergence(id, "src", "src2", "dst1")).toBe(false);
    db.recordDivergence(id, "src", "src2", "dst1");
    expect(db.hasDivergence(id, "src", "src2", "dst1")).toBe(true);
    expect(db.listDivergence()[0]?.srcChanged).toBe(true);
    db.close();
  });

  it("records transaction state transitions", () => {
    const db = store();
    db.createTx({ id: "tx1", kind: "import", src: "qoder:a", dst: "zcode:b" });
    expect(db.unfinishedTx()).toHaveLength(1);
    db.updateTx("tx1", "writing");
    db.updateTx("tx1", "committed");
    const tx = db.getTx("tx1");
    expect(tx?.state).toBe("committed");
    expect(tx?.finishedAt).toBeGreaterThan(0);
    expect(db.unfinishedTx()).toHaveLength(0);
    db.close();
  });

  it("resolves older transaction titles and keeps new titles after the sessions are gone", () => {
    const db = store();
    const path = db.db.location()!;
    db.db.exec(`
      ALTER TABLE tx DROP COLUMN src_title;
      ALTER TABLE tx DROP COLUMN dst_title;
      ALTER TABLE session DROP COLUMN archived;
      PRAGMA user_version=2;
      INSERT INTO tx(id, kind, src, dst, state, started_at)
      VALUES ('legacy', 'import', 'qoder:legacy:source', 'zcode:legacy:target', 'committed', 1);
      INSERT INTO session(id, host, native_id, title) VALUES
        ('source', 'qoder', 'legacy:source', '旧会话'),
        ('target', 'zcode', 'legacy:target', '旧会话副本');
    `);
    db.close();

    const migrated = new BridgeStore(path);
    expect(migrated.getSession("qoder", "legacy:source")?.archived).toBe(false);
    expect(migrated.listTx()[0]).toMatchObject({ srcTitle: "旧会话", dstTitle: "旧会话副本" });
    migrated.createTx({
      id: "new",
      kind: "import",
      src: "qoder:removed-source",
      dst: "zcode:removed-target",
      srcTitle: "原会话",
      dstTitle: "副本名称",
    });
    migrated.updateTx("new", "rolled_back");
    expect(migrated.listTx()[0]).toMatchObject({
      srcTitle: "原会话",
      dstTitle: "副本名称",
      state: "rolled_back",
    });
    migrated.close();
  });
});
