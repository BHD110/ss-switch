import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SessionDetail, StoredPart } from "@bridge/contracts";
import { claudeProjectsDir } from "../paths";
import type { HostPaths, HostWriter, WriteOptions, WriteOutcome } from "../types";
import { asRecord, firstString, readJsonl, sha256File } from "../util";

const execFileAsync = promisify(execFile);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SUPPORTED_VERSION = /^(2\.1\.\d+)(?:\s+\(Claude Code\))?$/;
export const CLAUDE_UNSUPPORTED_PARTS = [
  "attachment",
  "image",
  "system",
  "step",
  "timeline",
  "file",
] as const;

export class ClaudeCodeWriter implements HostWriter {
  readonly targetHost = "claude" as const;
  readonly atomicOverwrite = true;

  constructor(
    readonly paths: HostPaths,
    private readonly readVersion = installedVersion,
  ) {}

  private async supportedVersion(): Promise<string> {
    if (!existsSync(this.paths.claudeHome)) {
      throw new Error("Claude Code data directory not found. Open Claude Code once and retry.");
    }
    const version = (await this.readVersion()).trim();
    const supported = SUPPORTED_VERSION.exec(version)?.[1];
    if (!supported) throw new Error(`Unsupported Claude Code transcript version: ${version}`);
    return supported;
  }

  async assertSchema(): Promise<void> {
    await this.supportedVersion();
  }

  async isBusy(nativeId?: string): Promise<boolean> {
    // Creating a new transcript does not touch another session or a shared index.
    if (!nativeId) return false;
    const sessions = join(this.paths.claudeHome, "sessions");
    if (!existsSync(sessions)) return false;
    for (const name of readdirSync(sessions)) {
      if (!/^\d+\.json$/.test(name)) continue;
      let record: Record<string, unknown> | undefined;
      try {
        record = asRecord(JSON.parse(await readFile(join(sessions, name), "utf8")));
      } catch {
        // Claude Code may remove a process marker while it is exiting.
        continue;
      }
      if (firstString(record?.sessionId, record?.session_id) !== nativeId) continue;
      const pid = Number(name.slice(0, -5));
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
      }
    }
    return false;
  }

  private findTranscript(nativeId: string): string | undefined {
    if (!UUID.test(nativeId)) return undefined;
    const root = claudeProjectsDir(this.paths);
    if (!existsSync(root)) return undefined;
    let found: string | undefined;
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const file = join(root, project.name, `${nativeId}.jsonl`);
      if (!existsSync(file)) continue;
      if (found) throw new Error("Claude Code session exists in more than one project directory");
      found = file;
    }
    return found;
  }

  async fingerprint(nativeId: string): Promise<string | undefined> {
    const file = this.findTranscript(nativeId);
    return file ? sha256File(file) : undefined;
  }

  async insert(detail: SessionDetail, options: WriteOptions = {}): Promise<WriteOutcome> {
    const version = await this.supportedVersion();
    const nativeId = options.nativeId ?? randomUUID();
    if (!UUID.test(nativeId)) throw new Error("Invalid Claude Code session ID");
    if (this.findTranscript(nativeId)) throw new Error("Claude Code transcript already exists");
    const cwd = await workingDirectory(options.cwd ?? detail.session.cwd, this.paths.home);
    const file = join(claudeProjectsDir(this.paths), projectSlug(cwd), `${nativeId}.jsonl`);
    const title = options.title || detail.session.title || "Imported session";
    const plan = buildTranscript(detail, { nativeId, cwd, title, version, imported: true });
    await publishTranscript(file, plan.content, async (temporary) => link(temporary, file));
    return this.outcome(file, cwd, nativeId, plan);
  }

  async overwrite(
    detail: SessionDetail,
    nativeId: string,
    expectedFingerprint?: string,
  ): Promise<WriteOutcome> {
    const version = await this.supportedVersion();
    const file = this.findTranscript(nativeId);
    if (!file || !expectedFingerprint)
      throw new Error("Claude Code overwrite requires a verified target");
    let cwd: string | undefined;
    let imported = false;
    for await (const record of readJsonl(file)) {
      imported ||= record.type === "custom-title" && record.bridgeImported === true;
      if (
        (record.type === "user" || record.type === "assistant") &&
        record.sessionId === nativeId
      ) {
        cwd = firstString(record.cwd);
        if (
          !SUPPORTED_VERSION.test(firstString(record.version) ?? "") ||
          !cwd ||
          !isAbsolute(cwd)
        ) {
          throw new Error("Unsupported Claude Code target transcript schema");
        }
        break;
      }
    }
    if (!cwd) throw new Error("Claude Code target has no readable transcript metadata");
    const title = detail.session.title || "Imported session";
    const plan = buildTranscript(detail, { nativeId, cwd, title, version, imported });
    await publishTranscript(file, plan.content, async (temporary) => {
      if (await this.isBusy(nativeId))
        throw new Error("Close the target Claude Code session before overwriting it");
      if ((await sha256File(file)) !== expectedFingerprint)
        throw new Error("Claude Code target changed after the backup");
      await rename(temporary, file);
    });
    return this.outcome(file, cwd, nativeId, plan);
  }

  remove(nativeId: string): void {
    const file = this.findTranscript(nativeId);
    if (!file) return;
    if (!ownedTranscript(file, nativeId))
      throw new Error("Refusing to delete a Claude Code session Bridge did not create");
    rmSync(file);
  }

  openCommand(nativeId: string): string {
    return `claude --resume ${nativeId}`;
  }

  private outcome(file: string, cwd: string, nativeId: string, plan: TranscriptPlan): WriteOutcome {
    const escapedCwd = cwd.replaceAll("'", "''");
    return {
      nativeId,
      nativeFile: file,
      fidelity: plan.warnings.length || plan.dropped.length ? "adapted" : "high",
      turns: plan.turns,
      parts: plan.parts,
      nativeMessages: plan.messages,
      dropped: plan.dropped,
      warnings: plan.warnings,
      openCommand: `Set-Location -LiteralPath '${escapedCwd}'; ${this.openCommand(nativeId)}`,
      steps: [{ step: "transcript", detail: file }],
    };
  }
}

async function installedVersion(): Promise<string> {
  try {
    const options = { timeout: 4000, windowsHide: true };
    const result =
      process.platform === "win32"
        ? await execFileAsync("cmd.exe", ["/d", "/c", "claude", "--version"], options)
        : await execFileAsync("claude", ["--version"], options);
    return result.stdout;
  } catch {
    throw new Error("Claude Code version check failed. Make sure the claude command is available.");
  }
}

async function workingDirectory(cwd: string, home: string): Promise<string> {
  if (isAbsolute(cwd) && (await stat(cwd).catch(() => undefined))?.isDirectory())
    return resolve(cwd);
  return resolve(home);
}

function projectSlug(cwd: string): string {
  // Mirrors the CLI project's directory encoding, including the long-path suffix.
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (slug.length <= 200) return slug;
  let hash = 0;
  for (let index = 0; index < cwd.length; index += 1)
    hash = ((hash << 5) - hash + cwd.charCodeAt(index)) | 0;
  return `${slug.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

async function publishTranscript(
  file: string,
  content: string,
  publish: (temporary: string) => Promise<void>,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.bridge-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    await publish(temporary);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function ownedTranscript(file: string, nativeId: string): boolean {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString("utf8", 0, size).split("\n", 1)[0];
    const record = asRecord(JSON.parse(firstLine ?? ""));
    return (
      record?.type === "custom-title" &&
      record.sessionId === nativeId &&
      record.bridgeImported === true
    );
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

interface TranscriptPlan {
  content: string;
  turns: number;
  parts: number;
  messages: number;
  warnings: string[];
  dropped: WriteOutcome["dropped"];
}

function buildTranscript(
  detail: SessionDetail,
  options: { nativeId: string; cwd: string; title: string; version: string; imported: boolean },
): TranscriptPlan {
  const { nativeId, cwd, title, version, imported } = options;
  const rows: Record<string, unknown>[] = [
    {
      type: "custom-title",
      sessionId: nativeId,
      customTitle: title.slice(0, 512),
      bridgeImported: imported,
    },
  ];
  const warnings = new Set<string>();
  const dropped = new Map<StoredPart["kind"], number>();
  const times = new Map(detail.turns.map((turn) => [turn.id, turn]));
  const representedTurns = new Set<string>();
  const separateResults = new Set(
    detail.parts.filter((part) => part.kind === "tool_result").map((part) => part.toolCallId),
  );
  let parentUuid: string | null = null;
  let partCount = 0;
  for (const part of [...detail.parts].sort((a, b) => a.ord - b.ord)) {
    const text = historicalText(part, separateResults);
    if (!text) {
      dropped.set(part.kind, (dropped.get(part.kind) ?? 0) + 1);
      continue;
    }
    const role = part.kind === "text" && part.role === "user" ? "user" : "assistant";
    if (part.kind !== "text")
      warnings.add("Historical tool and reasoning records were converted to text for Claude Code.");
    const turn = times.get(part.turnId);
    const uuid = randomUUID();
    const timestamp = new Date(
      (role === "user" ? turn?.startedAt : (turn?.endedAt ?? turn?.startedAt)) ||
        detail.session.createdAt ||
        Date.now(),
    ).toISOString();
    const content = [{ type: "text", text }];
    const message =
      role === "user"
        ? { role, content }
        : {
            role,
            content,
            id: `msg_${uuid.replaceAll("-", "")}`,
            type: "message",
            model: detail.session.model?.startsWith("claude-")
              ? detail.session.model
              : "claude-sonnet-4-6",
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          };
    rows.push({
      type: role,
      parentUuid,
      uuid,
      isSidechain: false,
      userType: "external",
      entrypoint: "cli",
      cwd,
      sessionId: nativeId,
      version,
      timestamp,
      message,
    });
    parentUuid = uuid;
    partCount += 1;
    representedTurns.add(part.turnId);
  }
  if (!partCount) throw new Error("There is no conversation content to write to Claude Code");
  return {
    content: `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    turns: representedTurns.size,
    parts: partCount,
    messages: rows.length - 1,
    warnings: [...warnings],
    dropped: [...dropped.entries()].map(([kind, count]) => ({
      kind,
      count,
      reason: "No resumable Claude Code representation",
    })),
  };
}

function historicalText(
  part: StoredPart,
  separateResults: Set<string | undefined>,
): string | undefined {
  const payload = asRecord(part.payload);
  switch (part.kind) {
    case "text":
      return part.text;
    case "reasoning":
      return part.text && `[Historical reasoning]\n${part.text}`;
    case "tool_call": {
      const input = payload?.input ?? payload?.arguments;
      const output =
        part.toolCallId && separateResults.has(part.toolCallId)
          ? undefined
          : (payload?.result ?? payload?.output ?? asRecord(payload?.state)?.output);
      return [
        `[Historical tool call: ${part.toolName ?? "tool"}]`,
        input === undefined ? undefined : JSON.stringify(input),
        output === undefined
          ? undefined
          : `Result: ${typeof output === "string" ? output : JSON.stringify(output)}`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "tool_result": {
      const text = firstString(part.text, payload?.output, payload?.result);
      return text && `[Historical tool result]\n${text}`;
    }
    default:
      return undefined;
  }
}
