import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { HostId } from "@bridge/contracts";
import type { HostPaths } from "@bridge/hosts";
import {
  asArray,
  asRecord,
  claudeProjectsDir,
  codexDbPath,
  codexIndexPath,
  str,
  workbuddyDbPath,
  workbuddyProjectsDir,
  zcodeDbPath,
  zcodeTasksDbPath,
} from "@bridge/hosts";
import { DatabaseSync } from "./sqlite";

export interface VerificationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerificationResult {
  ok: boolean;
  checks: VerificationCheck[];
}

export function verifyQoder(
  paths: HostPaths,
  nativeId: string,
  expected: { messages: number; turns: number; file: string },
): VerificationResult {
  const checks: VerificationCheck[] = [];
  const dbOk = existsSync(paths.qoderDesktopDb);
  checks.push({
    name: "desktop-db",
    ok: dbOk,
    detail: paths.qoderDesktopDb,
  });
  if (dbOk) {
    const db = new DatabaseSync(paths.qoderDesktopDb, { readOnly: true });
    try {
      const session = db
        .prepare(
          "SELECT session_id, title, message_envelope_version FROM chat_sessions WHERE session_id=?",
        )
        .get(nativeId) as
        | { session_id: string; title: string; message_envelope_version: number }
        | undefined;
      checks.push({
        name: "session-row",
        ok: Boolean(session),
        detail: session ? `envelope v${session.message_envelope_version}` : "missing",
      });
      const messages = db
        .prepare("SELECT COUNT(*) AS c FROM chat_session_messages WHERE session_id=?")
        .get(nativeId) as { c: number };
      checks.push({
        name: "message-count",
        ok: messages.c === expected.messages,
        detail: `${messages.c}/${expected.messages}`,
      });
      const searchable = db
        .prepare("SELECT COUNT(*) AS c FROM chat_session_search_segments WHERE session_id=?")
        .get(nativeId) as { c: number };
      checks.push({
        name: "search-segments",
        ok: searchable.c > 0,
        detail: `${searchable.c} segments`,
      });
      const history = db
        .prepare("SELECT revision FROM chat_session_history_revisions WHERE session_id=?")
        .get(nativeId) as { revision: number } | undefined;
      checks.push({
        name: "history-revision",
        ok: Boolean(history),
        detail: history ? `revision ${history.revision}` : "missing",
      });
    } finally {
      db.close();
    }
  }
  const fileOk = existsSync(expected.file);
  let lines = 0;
  if (fileOk) {
    try {
      lines = readFileSync(expected.file, "utf8").split("\n").filter(Boolean).length;
    } catch {
      lines = 0;
    }
  }
  checks.push({ name: "jsonl", ok: fileOk && lines > 0, detail: `${lines} records` });
  return { ok: checks.every((check) => check.ok), checks };
}

export function verifyZcode(
  paths: HostPaths,
  nativeId: string,
  expected: { messages: number; parts: number },
): VerificationResult {
  const checks: VerificationCheck[] = [];
  const dbPath = zcodeDbPath(paths);
  if (!existsSync(dbPath)) {
    return { ok: false, checks: [{ name: "main-db", ok: false, detail: dbPath }] };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const session = db
      .prepare("SELECT id, title FROM session WHERE id=? AND time_deleted IS NULL")
      .get(nativeId) as { id: string; title: string } | undefined;
    checks.push({ name: "session-row", ok: Boolean(session), detail: session?.title ?? "missing" });
    const messages = db
      .prepare(
        "SELECT COUNT(*) AS c, MIN(sequence) AS lo, MAX(sequence) AS hi FROM message WHERE session_id=?",
      )
      .get(nativeId) as { c: number; lo: number | null; hi: number | null };
    checks.push({
      name: "message-count",
      ok: messages.c === expected.messages,
      detail: `${messages.c}/${expected.messages} sequence ${messages.lo}..${messages.hi}`,
    });
    const contiguous = messages.c === 0 || (messages.lo === 0 && messages.hi === messages.c - 1);
    checks.push({
      name: "message-sequence",
      ok: contiguous,
      detail: contiguous ? "contiguous" : "sequence has gaps",
    });
    const parts = db.prepare("SELECT COUNT(*) AS c FROM part WHERE session_id=?").get(nativeId) as {
      c: number;
    };
    checks.push({
      name: "part-count",
      ok: parts.c === expected.parts,
      detail: `${parts.c}/${expected.parts}`,
    });
    const selection = db
      .prepare(
        "SELECT COUNT(*) AS c FROM session_entry WHERE session_id=? AND type='runtime/model_selection'",
      )
      .get(nativeId) as { c: number };
    checks.push({
      name: "model-selection",
      ok: selection.c === 1,
      detail: `${selection.c} entries`,
    });
  } finally {
    db.close();
  }
  const indexPath = zcodeTasksDbPath(paths);
  if (existsSync(indexPath)) {
    const index = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const task = index
        .prepare("SELECT task_id, project_id FROM tasks WHERE task_id=? AND deleted=0 LIMIT 1")
        .get(nativeId) as { task_id: string; project_id: string | null } | undefined;
      checks.push({
        name: "task-index",
        ok: Boolean(task),
        detail: task ? `project ${task.project_id}` : "missing task row",
      });
    } finally {
      index.close();
    }
  } else {
    checks.push({ name: "task-index", ok: false, detail: indexPath });
  }
  return { ok: checks.every((check) => check.ok), checks };
}

export function verifyCodex(
  paths: HostPaths,
  nativeId: string,
  expected: { messages: number; file?: string },
): VerificationResult {
  const checks: VerificationCheck[] = [];
  const file = expected.file ?? "";
  let records: Record<string, unknown>[] = [];
  if (file && existsSync(file)) {
    try {
      records = readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      records = [];
    }
  }
  checks.push({
    name: "rollout",
    ok: records.length > 0,
    detail: `${records.length} records`,
  });
  const messages = records.filter((record) => {
    const payload = record.payload as { type?: string } | undefined;
    return record.type === "response_item" && payload?.type === "message";
  }).length;
  checks.push({
    name: "message-count",
    ok: messages === expected.messages,
    detail: `${messages}/${expected.messages}`,
  });

  const dbPath = codexDbPath(paths);
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT display_title FROM local_thread_catalog WHERE host_id='local' AND thread_id=?",
        )
        .get(nativeId) as { display_title: string } | undefined;
      checks.push({
        name: "catalog-row",
        ok: Boolean(row),
        detail: row?.display_title ?? "missing",
      });
    } finally {
      db.close();
    }
  } else {
    checks.push({ name: "catalog-row", ok: false, detail: dbPath });
  }

  const indexPath = codexIndexPath(paths);
  let indexed = false;
  if (existsSync(indexPath)) {
    try {
      indexed = readFileSync(indexPath, "utf8")
        .split("\n")
        .some((line) => line.includes(`"${nativeId}"`));
    } catch {
      indexed = false;
    }
  }
  checks.push({ name: "session-index", ok: indexed, detail: indexed ? "entry" : "missing" });
  return { ok: checks.every((check) => check.ok), checks };
}

export function verifyWorkbuddy(
  paths: HostPaths,
  nativeId: string,
  expected: { messages: number; file?: string },
): VerificationResult {
  const checks: VerificationCheck[] = [];
  const dbPath = workbuddyDbPath(paths);
  if (!existsSync(dbPath)) {
    return { ok: false, checks: [{ name: "sessions", ok: false, detail: dbPath }] };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT title, deleted_at FROM sessions WHERE id=?").get(nativeId) as
      | { title: string | null; deleted_at: number | null }
      | undefined;
    checks.push({
      name: "session-row",
      ok: Boolean(row) && !row?.deleted_at,
      detail: row?.title ?? "missing",
    });
  } finally {
    db.close();
  }

  let file = expected.file ?? "";
  if (!file) {
    try {
      const root = workbuddyProjectsDir(paths);
      const projects = readdirSync(root, { withFileTypes: true });
      for (const project of projects) {
        if (!project.isDirectory()) continue;
        const candidate = join(root, project.name, `${nativeId}.jsonl`);
        if (existsSync(candidate)) {
          file = candidate;
          break;
        }
      }
    } catch {
      file = "";
    }
  }
  let messages = 0;
  let exists = false;
  if (file && existsSync(file)) {
    exists = true;
    try {
      messages = readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => {
          const role = record.role;
          return record.type === "message" && (role === "user" || role === "assistant");
        }).length;
    } catch {
      messages = 0;
    }
  }
  checks.push({ name: "transcript", ok: exists, detail: file || "missing" });
  checks.push({
    name: "message-count",
    ok: messages === expected.messages,
    detail: `${messages}/${expected.messages}`,
  });
  return { ok: checks.every((check) => check.ok), checks };
}

export function verifyClaudeCode(
  paths: HostPaths,
  nativeId: string,
  expected: { messages: number; parts?: number; file?: string },
): VerificationResult {
  const file = expected.file ? resolve(expected.file) : "";
  const found =
    basename(file) === `${nativeId}.jsonl` &&
    dirname(dirname(file)) === resolve(claudeProjectsDir(paths)) &&
    existsSync(file);
  const checks: VerificationCheck[] = [
    { name: "transcript", ok: found, detail: file || "missing" },
  ];
  if (!found) return { ok: false, checks };
  let messages = 0;
  let parts = 0;
  let parent: string | null = null;
  let valid = true;
  const ids = new Set<string>();
  try {
    for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
      const row = asRecord(JSON.parse(line));
      if (row?.sessionId === nativeId && row.type === "custom-title") continue;
      const role = row?.type;
      const message = asRecord(row?.message);
      const id = str(row?.uuid);
      const content = asArray(message?.content);
      if (
        !row ||
        row.sessionId !== nativeId ||
        !id ||
        ids.has(id) ||
        row.parentUuid !== parent ||
        (role !== "user" && role !== "assistant") ||
        message?.role !== role ||
        !content.length ||
        content.some((value) => {
          const part = asRecord(value);
          return part?.type !== "text" || !str(part.text);
        })
      ) {
        valid = false;
        break;
      }
      ids.add(id);
      parent = id;
      messages += 1;
      parts += content.length;
    }
  } catch {
    valid = false;
  }
  checks.push({ name: "message-chain", ok: valid, detail: valid ? "valid" : "invalid" });
  checks.push({
    name: "message-count",
    ok: messages > 0 && messages === expected.messages,
    detail: `${messages}/${expected.messages}`,
  });
  if (expected.parts !== undefined) {
    checks.push({
      name: "part-count",
      ok: parts === expected.parts,
      detail: `${parts}/${expected.parts}`,
    });
  }
  return { ok: checks.every((check) => check.ok), checks };
}

export function verifyHost(
  host: HostId,
  paths: HostPaths,
  nativeId: string,
  expected: { messages: number; parts?: number; turns?: number; file?: string },
): VerificationResult {
  if (host === "qoder") {
    return verifyQoder(paths, nativeId, {
      messages: expected.messages,
      turns: expected.turns ?? 0,
      file: expected.file ?? "",
    });
  }
  if (host === "zcode") {
    return verifyZcode(paths, nativeId, {
      messages: expected.messages,
      parts: expected.parts ?? 0,
    });
  }
  if (host === "codex") {
    return verifyCodex(paths, nativeId, {
      messages: expected.messages,
      file: expected.file,
    });
  }
  if (host === "workbuddy") {
    return verifyWorkbuddy(paths, nativeId, {
      messages: expected.messages,
      file: expected.file,
    });
  }
  if (host === "claude") return verifyClaudeCode(paths, nativeId, expected);
  return { ok: false, checks: [{ name: "host", ok: false, detail: `${host} is read-only` }] };
}
