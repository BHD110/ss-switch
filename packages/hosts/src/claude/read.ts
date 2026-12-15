import { type Dirent, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  HostStatus,
  SessionDetail,
  StoredPart,
  StoredSession,
  StoredTurn,
} from "@bridge/contracts";
import { claudeProjectsDir } from "../paths";
import { emptyCapabilities, type HostAdapter, type HostPaths } from "../types";
import {
  asArray,
  asRecord,
  cleanUserText,
  fileMeta,
  firstString,
  readJsonl,
  sha256,
  sha256File,
  stableId,
  str,
  titleFromText,
  toMs,
} from "../util";

export class ClaudeCodeReader implements HostAdapter {
  readonly id = "claude" as const;
  readonly displayName = "Claude Code";
  readonly capabilities = emptyCapabilities({
    writable: true,
    losses: ["Subagent transcripts and attachment binaries are not included"],
  });

  constructor(readonly paths: HostPaths) {}

  async status(known?: StoredSession[]): Promise<HostStatus> {
    const installed = existsSync(claudeProjectsDir(this.paths));
    return {
      id: this.id,
      displayName: this.displayName,
      installed,
      detected: installed,
      root: this.paths.claudeHome,
      sessionCount: (known ?? (installed ? await this.scan() : [])).length,
      writeReady: false,
      capabilities: this.capabilities,
      lastScanAt: Date.now(),
    };
  }

  private async files(nativeId?: string): Promise<string[]> {
    const root = claudeProjectsDir(this.paths);
    const projects = (await entries(root)).filter((entry) => entry.isDirectory());
    const files: string[] = [];
    for (const project of projects) {
      const dir = join(root, project.name);
      // Nested transcripts are subagents of the top-level session.
      for (const file of await entries(dir)) {
        if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
        if (nativeId === undefined || file.name === `${nativeId}.jsonl`)
          files.push(join(dir, file.name));
      }
    }
    return files;
  }

  private async list(nativeId?: string): Promise<StoredSession[]> {
    const latest = new Map<string, StoredSession>();
    for (const path of await this.files(nativeId)) {
      const meta = await fileMeta(path);
      if (!meta.size) continue;
      let cwd: string | undefined;
      let createdAt = 0;
      let title: string | undefined;
      let aiTitle: string | undefined;
      let firstPrompt: string | undefined;
      let model: string | undefined;
      let seen = 0;
      for await (const record of readJsonl(path)) {
        if (record.type === "custom-title") title = str(record.customTitle) ?? title;
        if (record.type === "ai-title") aiTitle = str(record.aiTitle) ?? aiTitle;
        const role = messageRole(record);
        if (role) {
          cwd ??= str(record.cwd);
          createdAt ||= toMs(record.timestamp);
          const blocks = messageBlocks(record);
          if (role === "user") {
            firstPrompt ??= blocks
              .filter((block) => block.type === "text")
              .map((block) => cleanUserText(str(block.text) ?? ""))
              .find(Boolean);
          } else {
            model ??= firstString(asRecord(record.message)?.model, record.requestedModel);
          }
        }
        if (++seen >= 160) break;
      }
      if (!cwd && !createdAt && !firstPrompt && !title && !aiTitle) continue;
      const id = basename(path, ".jsonl");
      if ((latest.get(id)?.updatedAt ?? 0) > meta.mtimeMs) continue;
      latest.set(id, {
        id: stableId(this.id, id),
        host: this.id,
        nativeId: id,
        cwd: cwd ?? "",
        title: title ?? aiTitle ?? titleFromText(firstPrompt),
        model,
        createdAt: createdAt || meta.mtimeMs,
        updatedAt: meta.mtimeMs,
        rawRef: path,
        fingerprint: `m:${meta.mtimeMs}:${meta.size}`,
        desktopVisible: true,
        counts: { turns: 0, parts: 0 },
      });
    }
    return [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async scan(): Promise<StoredSession[]> {
    return this.list();
  }

  async read(nativeId: string): Promise<SessionDetail> {
    const [session] = await this.list(nativeId);
    if (!session) throw new Error(`Claude Code session not found: ${nativeId}`);
    const sessionId = session.id;
    const turns: StoredTurn[] = [];
    const parts: StoredPart[] = [];
    const warnings = new Set<string>();
    const calls = new Map<string, StoredPart>();
    let current: StoredTurn | undefined;

    function startTurn(startedAt: number): StoredTurn {
      const turn = {
        id: `${sessionId}:turn:${turns.length}`,
        sessionId,
        ord: turns.length,
        startedAt,
      };
      turns.push(turn);
      return turn;
    }

    for await (const record of readJsonl(session.rawRef)) {
      const role = messageRole(record);
      if (!role) continue;
      const blocks = messageBlocks(record);
      const at = toMs(record.timestamp) || session.createdAt;
      let startsTurn =
        role === "user" && blocks.some((block) => block.type === "text" || block.type === "image");
      for (const block of blocks) {
        const part = normalizeBlock(block, role);
        if (!part) continue;
        if (startsTurn || !current) current = startTurn(at);
        startsTurn = false;
        current.endedAt = at;
        const ord = parts.length;
        const stored: StoredPart = {
          id: `${session.id}:part:${ord}`,
          sessionId: session.id,
          turnId: current.id,
          ord,
          nativePartId: str(record.uuid),
          ...part,
          hash: sha256(JSON.stringify(part.payload ?? part.text ?? "")),
        };
        if (stored.kind === "tool_call" && stored.toolCallId) {
          calls.set(stored.toolCallId, stored);
          current.outcome ??= "tool-calls";
        } else if (stored.kind === "tool_result" && stored.toolCallId) {
          const call = calls.get(stored.toolCallId);
          if (call) {
            call.toolState = stored.toolState;
            call.payload = { ...asRecord(call.payload), result: stored.text };
            stored.mergedInto = call.id;
          }
          if (stored.toolState === "error") current.outcome = "failed";
        } else if (stored.kind === "image") {
          warnings.add("Claude Code image binaries were omitted");
        }
        parts.push(stored);
      }
    }
    for (const turn of turns) turn.outcome ??= "completed";
    session.counts = { turns: turns.length, parts: parts.length };
    return { session, turns, parts, warnings: [...warnings] };
  }

  async deepFingerprint(nativeId: string): Promise<string | undefined> {
    const [session] = await this.list(nativeId);
    return session ? sha256File(session.rawRef) : undefined;
  }

  async isBusy(): Promise<boolean> {
    return false;
  }
}

async function entries(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function messageRole(record: Record<string, unknown>): "user" | "assistant" | undefined {
  if (record.isSidechain || record.isMeta) return undefined;
  if (record.type === "user" || record.type === "assistant") return record.type;
  return undefined;
}

function messageBlocks(record: Record<string, unknown>): Record<string, unknown>[] {
  const content = asRecord(record.message)?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return asArray(content)
    .map(asRecord)
    .filter((block) => block !== undefined);
}

function normalizeBlock(
  block: Record<string, unknown>,
  role: "user" | "assistant",
):
  | Pick<StoredPart, "kind" | "role" | "text" | "toolName" | "toolCallId" | "toolState" | "payload">
  | undefined {
  switch (block.type) {
    case "text": {
      const text = str(block.text);
      const clean = role === "user" && text ? cleanUserText(text) : text;
      return clean ? { kind: "text", role, text: clean, payload: null } : undefined;
    }
    case "thinking":
      return { kind: "reasoning", role, text: str(block.thinking), payload: null };
    case "tool_use":
      return {
        kind: "tool_call",
        role,
        toolName: str(block.name),
        toolCallId: str(block.id),
        toolState: "pending",
        payload: { input: block.input },
      };
    case "tool_result": {
      const text =
        typeof block.content === "string"
          ? block.content
          : asArray(block.content)
              .flatMap((item) => str(asRecord(item)?.text) ?? [])
              .join("\n");
      return {
        kind: "tool_result",
        role: "tool",
        toolCallId: str(block.tool_use_id),
        toolState: block.is_error ? "error" : "ok",
        text,
        payload: null,
      };
    }
    case "image":
      return { kind: "image", role, text: str(asRecord(block.source)?.media_type), payload: null };
    default:
      return undefined;
  }
}
