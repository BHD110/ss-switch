import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type {
  DivergenceInfo,
  Fidelity,
  HostId,
  HostStatus,
  ImportPlan,
  ImportPlanRequest,
  ImportResult,
  SessionDetail,
  SessionRef,
  StoredPart,
  UiLocale,
  UndoResult,
} from "@bridge/contracts";
import { HOST_IDS } from "@bridge/contracts";
import type { HostAdapter, HostPaths, HostWriter } from "@bridge/hosts";
import { CLAUDE_UNSUPPORTED_PARTS } from "@bridge/hosts";
import type { BridgeStore } from "@bridge/store";
import { verifyHost } from "@bridge/verify";

import { backupTargets, createBackup, restoreBackup } from "./backup";
import { planMessages } from "./messages";

export interface ImportContext {
  paths: HostPaths;
  adapters: Record<HostId, HostAdapter>;
  writers: Partial<Record<HostId, HostWriter>>;
  store: BridgeStore;
  backupRoot: string;
  hostStatuses?: () => Promise<HostStatus[]>;
}

export async function planImport(
  ctx: ImportContext,
  request: ImportPlanRequest,
): Promise<ImportPlan> {
  const blockers: string[] = [];
  const targetHost = request.targetHost;
  const targetName = ctx.adapters[targetHost].displayName;
  const copy = planMessages(request.locale);
  const writer = ctx.writers[targetHost];
  const sourceAdapter = ctx.adapters[request.source.host];
  const detail = await readSource(sourceAdapter, request.source);
  const claudeAdaptsContent =
    targetHost === "claude" && detail.parts.some((part) => part.kind !== "text");
  const fidelity = claudeAdaptsContent ? "adapted" : fidelityFor(detail);
  const dropped = droppedParts(detail, targetHost);
  const toolCalls = detail.parts.filter(
    (part) => part.kind === "tool_call" && Boolean(part.toolCallId),
  ).length;

  if (!writer) blockers.push(copy.cannotCopy(targetName));
  if (request.source.host === targetHost) blockers.push(copy.chooseOtherApp);

  let overwriteAllowed = request.mode === "new_copy";
  let overwriteReason: string | undefined;
  if (request.mode === "overwrite") {
    if (!request.targetNativeId) {
      overwriteAllowed = false;
      overwriteReason = copy.chooseOverwrite;
    } else if (!writer) {
      overwriteAllowed = false;
      overwriteReason = copy.cannotOverwrite(targetName);
    } else {
      const touching = ctx.store.lineageTouching(targetHost, request.targetNativeId);
      if (!touching) {
        overwriteAllowed = false;
        overwriteReason = copy.notCopiedBefore;
      } else {
        const expected =
          touching.side === "dst" ? touching.lineage.dstFpAtImport : touching.lineage.srcFpAtImport;
        // Lineage fingerprints are content hashes from the host adapter, so
        // both sides can be compared the same way after any write.
        const current = await ctx.adapters[targetHost].deepFingerprint(request.targetNativeId);
        if (!current) {
          overwriteAllowed = false;
          overwriteReason = copy.overwriteGone;
        } else if (current !== expected) {
          overwriteAllowed = false;
          overwriteReason = copy.overwriteChanged;
        } else {
          overwriteAllowed = true;
        }
      }
    }
  }

  const warnings = [...detail.warnings];
  if (
    claudeAdaptsContent &&
    detail.parts.some((part) => ["reasoning", "tool_call", "tool_result"].includes(part.kind))
  ) {
    warnings.push(
      request.locale === "en"
        ? "Historical tool and reasoning records will be converted to text in Claude Code."
        : "历史工具调用和思考记录会以文本写入 Claude Code。",
    );
  }
  let requiresRestart = false;
  let targetRunning = false;
  if (writer) {
    try {
      await writer.assertSchema();
    } catch (error) {
      blockers.push(error instanceof Error ? error.message : String(error));
    }
    if (await writer.isBusy(request.mode === "overwrite" ? request.targetNativeId : undefined)) {
      targetRunning = true;
      if (request.allowRunningWrite === true && request.mode === "new_copy") {
        requiresRestart = true;
        warnings.push(copy.runningRestart(targetName));
      } else {
        blockers.push(copy.runningBlocked(targetName));
      }
    }
  }

  return {
    source: request.source,
    targetHost,
    mode: request.mode,
    fidelity,
    turns: detail.turns.length,
    parts: detail.parts.length,
    toolCalls,
    dropped,
    warnings,
    blockers,
    overwriteAllowed,
    overwriteReason,
    requiresRestart,
    targetRunning,
    backupNote: copy.backupNote,
    writeBlockedReason: blockers[0],
  };
}

export async function runImport(
  ctx: ImportContext,
  request: ImportPlanRequest,
): Promise<ImportResult> {
  const txId = `tx_${randomUUID()}`;
  const plan = await planImport(ctx, request);
  if (plan.blockers.length || (request.mode === "overwrite" && !plan.overwriteAllowed)) {
    return {
      ok: false,
      targetHost: request.targetHost,
      txId,
      fidelity: plan.fidelity,
      turns: plan.turns,
      parts: plan.parts,
      warnings: plan.warnings,
      error: [...plan.blockers, plan.overwriteReason].filter(Boolean).join(" "),
    };
  }
  const writer = ctx.writers[request.targetHost]!;
  const sourceAdapter = ctx.adapters[request.source.host];
  const detail = await readSource(sourceAdapter, request.source);
  const sourceFingerprint = (await sourceAdapter.deepFingerprint(request.source.nativeId)) ?? "";

  const targetNativeId =
    request.mode === "overwrite" && request.targetNativeId
      ? request.targetNativeId
      : newNativeId(request.targetHost);

  const existingFile =
    request.mode === "overwrite"
      ? (await ctx.adapters[request.targetHost].scan()).find(
          (session) => session.nativeId === targetNativeId,
        )?.rawRef
      : undefined;

  const backupFiles = backupTargets(
    request.targetHost,
    ctx.paths,
    existingFile ? [existingFile] : [],
  );
  const backup = await createBackup(ctx.backupRoot, txId, backupFiles);
  const copyTitle = request.title || detail.session.title;
  ctx.store.createTx({
    id: txId,
    kind: request.mode === "overwrite" ? "overwrite" : "import",
    src: `${request.source.host}:${request.source.nativeId}`,
    dst: `${request.targetHost}:${targetNativeId}`,
    srcTitle: detail.session.title,
    dstTitle: request.mode === "overwrite" ? detail.session.title : copyTitle,
    backupDir: backup.dir,
  });

  const touching = ctx.store.lineageTouching(request.targetHost, targetNativeId);
  let lineageId = touching?.lineage.id;
  const lineageSide = touching?.side;
  const overwriteFingerprint =
    touching &&
    (lineageSide === "src" ? touching.lineage.srcFpAtImport : touching.lineage.dstFpAtImport);
  if (!lineageId) {
    lineageId = ctx.store.addLineage({
      srcSessionId: request.source.nativeId,
      srcHost: request.source.host,
      dstSessionId: targetNativeId,
      dstHost: request.targetHost,
      mode: request.mode === "overwrite" ? "overwrite_same" : "copy",
      fidelity: plan.fidelity,
      srcFpAtImport: sourceFingerprint,
      dstFpAtImport: "",
      createdAt: Date.now(),
    });
  }

  ctx.store.updateTx(txId, "writing");
  let overwriteCompleted = false;
  try {
    if (
      request.mode === "overwrite" &&
      writer.atomicOverwrite &&
      !backup.files.some(
        (file) =>
          file.original === existingFile && file.sha256 && file.sha256 === overwriteFingerprint,
      )
    )
      throw new Error(planMessages(request.locale).overwriteChanged);
    const outcome =
      request.mode === "overwrite"
        ? await writer.overwrite(detail, targetNativeId, overwriteFingerprint)
        : await writer.insert(detail, {
            nativeId: targetNativeId,
            title: copyTitle,
            cwd: request.cwd || detail.session.cwd,
            lineageId,
            sourceHost: request.source.host,
            sourceSessionId: request.source.nativeId,
            sourceModel: detail.session.model,
          });
    overwriteCompleted = request.mode === "overwrite";

    ctx.store.updateTx(txId, "verifying", { steps: outcome.steps });
    const verification = verifyHost(request.targetHost, ctx.paths, targetNativeId, {
      messages: outcome.nativeMessages,
      parts: outcome.parts,
      turns: outcome.turns,
      file: outcome.nativeFile ?? existingFile,
    });
    if (!verification.ok) {
      throw new Error(
        `Post-write verification failed: ${verification.checks
          .filter((check) => !check.ok)
          .map((check) => `${check.name} (${check.detail})`)
          .join(", ")}`,
      );
    }

    const writtenFingerprint =
      (await ctx.adapters[request.targetHost].deepFingerprint(targetNativeId)) ?? "";
    if (writer.atomicOverwrite && !writtenFingerprint)
      throw new Error("Post-write fingerprint is missing");
    if (lineageId) {
      // A write on the original side updates the source fingerprint; a write on
      // the imported side updates the destination fingerprint.
      if (lineageSide === "src")
        ctx.store.updateLineageSrcFingerprint(lineageId, writtenFingerprint);
      else ctx.store.updateLineageDstFingerprint(lineageId, writtenFingerprint);
    }
    ctx.store.updateTx(txId, "committed", {
      steps: [...outcome.steps, { step: "written-fingerprint", detail: writtenFingerprint }],
    });
    await refreshIndex(ctx, request.targetHost);

    return {
      ok: true,
      targetHost: request.targetHost,
      targetNativeId,
      lineageId,
      txId,
      fidelity: outcome.fidelity,
      turns: outcome.turns,
      parts: outcome.parts,
      backupDir: backup.dir,
      openCommand: outcome.openCommand ?? writer.openCommand(targetNativeId),
      warnings: [...plan.warnings, ...outcome.warnings],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.store.updateTx(txId, "failed", { error: message });
    try {
      if (request.mode === "new_copy") writer.remove(targetNativeId);
      else if (!writer.atomicOverwrite || overwriteCompleted) await restoreBackup(backup);
    } catch {
      // A failed rollback is visible through the tx row; never hide the original error.
    }
    return {
      ok: false,
      targetHost: request.targetHost,
      txId,
      fidelity: plan.fidelity,
      turns: plan.turns,
      parts: plan.parts,
      backupDir: backup.dir,
      warnings: plan.warnings,
      error: message,
    };
  }
}

export async function undoImport(ctx: ImportContext, txId: string): Promise<UndoResult> {
  const tx = ctx.store.getTx(txId);
  if (!tx) return { ok: false, txId, removedTargets: [], error: "Unknown transaction" };
  if (tx.state !== "committed") {
    return {
      ok: false,
      txId,
      removedTargets: [],
      error: `Only committed imports can be undone (state: ${tx.state})`,
    };
  }
  const [hostRaw, ...rest] = (tx.dst ?? "").split(":");
  const nativeId = rest.join(":");
  const host = hostRaw as HostId;
  const writer = ctx.writers[host];
  if (!writer || !nativeId) {
    return { ok: false, txId, removedTargets: [], error: "Target is not writable" };
  }
  if (await writer.isBusy(nativeId)) {
    return {
      ok: false,
      txId,
      removedTargets: [],
      error: "Target host is running; close it before undoing",
    };
  }
  try {
    if (writer.atomicOverwrite) {
      await writer.assertSchema();
      const expected = ctx.store.getTxWrittenFingerprint(txId);
      if (!expected || (await writer.fingerprint(nativeId)) !== expected) {
        return {
          ok: false,
          txId,
          removedTargets: [],
          error: "Target changed after import; undo would remove newer history",
        };
      }
    }
    if (tx.kind === "overwrite" && tx.backupDir) {
      const { readManifest } = await import("./backup");
      const manifest = await readManifest(tx.backupDir);
      if (!manifest) throw new Error("Backup manifest is missing");
      await restoreBackup(manifest);
      // Undo cancels the import, so the lineage baseline returns to the
      // restored content instead of reporting a permanent fork.
      const touching = ctx.store.lineageTouching(host, nativeId);
      if (touching) {
        const current = await ctx.adapters[host].deepFingerprint(nativeId);
        if (current) {
          if (touching.side === "src")
            ctx.store.updateLineageSrcFingerprint(touching.lineage.id, current);
          else ctx.store.updateLineageDstFingerprint(touching.lineage.id, current);
        }
      }
    } else {
      writer.remove(nativeId);
    }
    ctx.store.updateTx(txId, "rolled_back");
    await refreshIndex(ctx, host);
    return { ok: true, txId, removedTargets: [`${host}:${nativeId}`] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.store.updateTx(txId, "failed", { error: message });
    return { ok: false, txId, removedTargets: [], error: message };
  }
}

export async function detectDivergence(ctx: ImportContext): Promise<DivergenceInfo[]> {
  const found: DivergenceInfo[] = [];
  for (const lineage of ctx.store.listLineage()) {
    const [srcHost, srcId] = splitRef(lineage.srcSessionId, lineage.srcHost);
    const [dstHost, dstId] = splitRef(lineage.dstSessionId, lineage.dstHost);
    const srcAdapter = ctx.adapters[srcHost];
    const dstAdapter = ctx.adapters[dstHost];
    if (!srcAdapter || !dstAdapter) continue;
    const srcNow = (await srcAdapter.deepFingerprint(srcId)) ?? "";
    const dstNow = (await dstAdapter.deepFingerprint(dstId)) ?? "";
    const srcChanged = Boolean(srcNow) && srcNow !== lineage.srcFpAtImport;
    const dstChanged = Boolean(dstNow) && dstNow !== lineage.dstFpAtImport;
    if (srcChanged && !ctx.store.hasDivergence(lineage.id, "src", srcNow, dstNow)) {
      ctx.store.recordDivergence(lineage.id, "src", srcNow, dstNow);
    }
    if (dstChanged && !ctx.store.hasDivergence(lineage.id, "dst", srcNow, dstNow)) {
      ctx.store.recordDivergence(lineage.id, "dst", srcNow, dstNow);
    }
    if (srcChanged || dstChanged) {
      found.push({
        lineageId: lineage.id,
        srcHost: lineage.srcHost,
        dstHost: lineage.dstHost,
        srcChanged,
        dstChanged,
        detectedAt: Date.now(),
      });
    }
  }
  return found;
}

async function readSource(adapter: HostAdapter, ref: SessionRef): Promise<SessionDetail> {
  return adapter.read(ref.nativeId);
}

function splitRef(value: string, fallbackHost: HostId): [HostId, string] {
  const [maybeHost, ...rest] = value.split(":");
  const host = HOST_IDS.find((id) => id === maybeHost);
  if (host && rest.length) return [host, rest.join(":")];
  return [fallbackHost, value];
}

function fidelityFor(detail: SessionDetail): Fidelity {
  const risky = detail.parts.some(
    (part) => part.kind !== "text" && part.kind !== "reasoning" && part.kind !== "tool_call",
  );
  if (risky || detail.warnings.length) return "adapted";
  const hasTools = detail.parts.some((part) => part.kind === "tool_call");
  return hasTools ? "adapted" : "high";
}

const DROPPABLE: Partial<Record<HostId, Set<StoredPart["kind"]>>> = {
  qoder: new Set(["image", "file", "timeline", "step", "system"]),
  zcode: new Set(["image", "system"]),
  codex: new Set(["image", "attachment", "file", "timeline", "step", "system"]),
  workbuddy: new Set(["image", "attachment", "file", "timeline", "step", "system"]),
  claude: new Set(CLAUDE_UNSUPPORTED_PARTS),
};

const DROP_REASON: Partial<Record<HostId, string>> = {
  qoder: "Qoder has no equivalent part",
  zcode: "ZCode has no equivalent part",
  codex: "Codex rollout has no equivalent record",
  workbuddy: "WorkBuddy transcript has no equivalent record",
  claude: "No resumable Claude Code representation",
};

function newNativeId(host: HostId): string {
  if (host === "zcode") return `sess_${randomUUID()}`;
  return randomUUID();
}

function droppedParts(
  detail: SessionDetail,
  targetHost: HostId,
): { kind: string; count: number; reason: string }[] {
  const droppable = DROPPABLE[targetHost] ?? new Set();
  const counts = new Map<string, number>();
  for (const part of detail.parts) {
    if (droppable.has(part.kind)) {
      counts.set(part.kind, (counts.get(part.kind) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([kind, count]) => ({
    kind,
    count,
    reason: DROP_REASON[targetHost] ?? "Target has no equivalent part",
  }));
}

async function refreshIndex(ctx: ImportContext, host: HostId): Promise<void> {
  try {
    const adapter = ctx.adapters[host];
    if (!adapter) return;
    const sessions = await adapter.scan();
    ctx.store.replaceSessionIndex(
      host,
      sessions,
      sessions.map((session) => session.nativeId),
    );
  } catch {
    // The next explicit scan repairs the index; a failed refresh is not a failed import.
  }
}

/** Status for both writers, used by the UI to disable confirm buttons. */
export async function writerReadiness(
  ctx: ImportContext,
  locale?: UiLocale,
): Promise<Partial<Record<HostId, { ready: boolean; reason?: string }>>> {
  const copy = planMessages(locale);
  const result: Partial<Record<HostId, { ready: boolean; reason?: string }>> = {};
  for (const [host, writer] of Object.entries(ctx.writers) as [HostId, HostWriter][]) {
    try {
      await writer.assertSchema();
      if (await writer.isBusy()) {
        result[host] = {
          ready: false,
          reason: copy.runningStatus(ctx.adapters[host].displayName),
        };
      } else {
        result[host] = { ready: true };
      }
    } catch (error) {
      result[host] = {
        ready: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return result;
}

export function backupExists(path: string | undefined): boolean {
  return Boolean(path && existsSync(path));
}
