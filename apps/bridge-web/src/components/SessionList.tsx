import type { DivergenceInfo, HostId, StoredSession } from "@bridge/contracts";
import { ChevronRight, Folder, FolderOpen } from "lucide-react";
import { useMemo, useState } from "react";

import { HOST_LABEL, shortPath, timeAgo } from "../format";
import { useI18n } from "../i18n";

interface Props {
  sessions: StoredSession[];
  selected?: { host: HostId; nativeId: string };
  text: string;
  showProjectHost: boolean;
  onText(value: string): void;
  onSelect(session: StoredSession): void;
  divergence: DivergenceInfo[];
}

function projectKey({ host, cwd }: StoredSession): string {
  const path = cwd.replaceAll("\\", "/").replace(/\/+$/, "") || cwd;
  const normalized = /^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path;
  return `${host}:${normalized}`;
}

export function SessionList({
  sessions,
  selected,
  text,
  showProjectHost,
  onText,
  onSelect,
  divergence,
}: Props) {
  const { t } = useI18n();
  const [expandedProjects, setExpandedProjects] = useState(() => new Set<string>());
  const groups = useMemo(() => {
    const result = new Map<string, { cwd: string; host: HostId; items: StoredSession[] }>();
    for (const session of sessions) {
      const key = projectKey(session);
      const group = result.get(key);
      if (group) group.items.push(session);
      else result.set(key, { cwd: session.cwd, host: session.host, items: [session] });
    }
    return [...result.entries()];
  }, [sessions]);

  function toggleProject(key: string) {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  const branched = new Set(divergence.map((item) => item.lineageId));
  return (
    <section className="list-pane">
      <div className="list-head">
        <input
          className="search"
          type="search"
          aria-label={t("filterAria")}
          value={text}
          onChange={(event) => onText(event.target.value)}
          placeholder={t("filterPlaceholder")}
          spellCheck={false}
        />
        <span className="list-count">{t("sessionCount", { n: sessions.length })}</span>
      </div>
      <div className="session-scroll">
        {sessions.length === 0 && (
          <div className="empty">
            <div className="empty-title">{t("noMatches")}</div>
            <p>{t("noMatchesHint")}</p>
          </div>
        )}
        {groups.map(([key, { cwd, host, items }]) => {
          const expanded = expandedProjects.has(key);
          return (
            <div key={key} className="session-group">
              <button
                type="button"
                className="project-toggle"
                aria-expanded={expanded}
                title={cwd || t("noCwd")}
                onClick={() => toggleProject(key)}
              >
                <ChevronRight className="project-chevron" aria-hidden="true" />
                {expanded ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />}
                <span className="project-path">{shortPath(cwd, 3, t)}</span>
                {showProjectHost && (
                  <span className="host-chip" data-host={host}>
                    {HOST_LABEL[host]}
                  </span>
                )}
                <span className="project-count" title={t("sessionCount", { n: items.length })}>
                  {items.length}
                </span>
              </button>
              {expanded &&
                items.map((session) => {
                  const isSelected =
                    selected?.host === session.host && selected.nativeId === session.nativeId;
                  return (
                    <button
                      type="button"
                      key={session.id}
                      className={`session-card ${isSelected ? "selected" : ""}`}
                      aria-pressed={isSelected}
                      onClick={() => onSelect(session)}
                    >
                      <div className="card-top">
                        <span className="card-title">{session.title || t("untitled")}</span>
                      </div>
                      <div className="card-meta">
                        <span className="host-chip" data-host={session.host}>
                          {HOST_LABEL[session.host]}
                        </span>
                        <span>{timeAgo(session.updatedAt, t)}</span>
                        {session.archived && <span className="badge">{t("archived")}</span>}
                        {!session.desktopVisible && (
                          <span className="badge cli">
                            {t(session.host === "qoder" ? "agentConversation" : "cliOnly")}
                          </span>
                        )}
                        {session.lineageId && branched.has(session.lineageId) && (
                          <span className="badge branch">{t("branched")}</span>
                        )}
                      </div>
                    </button>
                  );
                })}
            </div>
          );
        })}
      </div>
    </section>
  );
}
