import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  OpenArtifactPendingWakeSchema,
  StudioAgentSessionDetailSchema,
  StudioAgentSessionSummarySchema,
  type OpenArtifactPendingWake,
  type StudioAgentPersistedTurn,
  type StudioAgentSessionDetail,
  type StudioAgentSessionSearchMatch,
  type StudioAgentSessionSummary,
  type StudioAgentSessionUpsertRequest,
} from "@medical-spatial/contracts"
import { CoreStoreError } from "@medical-spatial/core"

const MAX_INLINE_IMAGE_CHARS = 350_000
const MAX_PERSISTED_IMAGES_PER_SESSION = 24
const MAX_MODEL_CALLS_STORED = 40
const MAX_CONTEXT_EVENTS_STORED = 80

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function derivePreview(turns: readonly StudioAgentPersistedTurn[]): string {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i]
    const cleaned = (t?.text ?? "").replace(/\s+/g, " ").trim()
    if (cleaned.length > 0) {
      return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned
    }
  }
  return ""
}

function sanitizeTurnsForStorage(
  turns: readonly StudioAgentPersistedTurn[],
): StudioAgentPersistedTurn[] {
  let remainingImages = MAX_PERSISTED_IMAGES_PER_SESSION
  return turns.map((turn) => {
    const next: Record<string, unknown> = { ...turn }
    // Drop transient streaming flag on persistence
    delete next.streaming

    if (Array.isArray(next.images)) {
      const kept: unknown[] = []
      for (const img of next.images) {
        if (
          img &&
          typeof img === "object" &&
          typeof (img as { dataUrl?: unknown }).dataUrl === "string"
        ) {
          const dataUrl = (img as { dataUrl: string }).dataUrl
          if (
            remainingImages > 0 &&
            dataUrl.length <= MAX_INLINE_IMAGE_CHARS
          ) {
            kept.push(img)
            remainingImages -= 1
          } else {
            kept.push({
              label:
                typeof (img as { label?: unknown }).label === "string"
                  ? (img as { label: string }).label
                  : "CT 切片图像",
              omittedFromHistory: true,
            })
          }
        }
      }
      next.images = kept.filter(
        (item) => typeof (item as { dataUrl?: unknown }).dataUrl === "string",
      )
    }

    if (Array.isArray(next.workSteps)) {
      next.workSteps = next.workSteps.map((step) => {
        if (!step || typeof step !== "object") return step
        const rec = { ...(step as Record<string, unknown>) }
        if (Array.isArray(rec.thumbnails)) {
          rec.thumbnails = rec.thumbnails.filter((thumb) => {
            if (
              thumb &&
              typeof thumb === "object" &&
              typeof (thumb as { dataUrl?: unknown }).dataUrl === "string"
            ) {
              if (
                remainingImages > 0 &&
                (thumb as { dataUrl: string }).dataUrl.length <=
                  MAX_INLINE_IMAGE_CHARS
              ) {
                remainingImages -= 1
                return true
              }
            }
            return false
          })
        }
        return rec
      })
    }

    return next as StudioAgentPersistedTurn
  })
}

function buildSearchText(
  title: string,
  turns: readonly StudioAgentPersistedTurn[],
  compactedSummary: string | null,
): string {
  const parts: string[] = [title]
  if (compactedSummary) parts.push(compactedSummary)
  for (const turn of turns) {
    if (turn.text) parts.push(turn.text)
    if (turn.thinkingText) parts.push(turn.thinkingText)
    if (Array.isArray(turn.openArtifacts)) {
      for (const oa of turn.openArtifacts) {
        parts.push(`${oa.title} ${oa.artifactType}`)
      }
    }
  }
  return parts.join("\n")
}

function extractSnippet(text: string, queryLower: string): string {
  const compact = text.replace(/\s+/g, " ").trim()
  const idx = compact.toLowerCase().indexOf(queryLower)
  if (idx < 0) {
    return compact.slice(0, 140)
  }
  const start = Math.max(0, idx - 42)
  const end = Math.min(compact.length, idx + queryLower.length + 78)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < compact.length ? "…" : ""
  return `${prefix}${compact.slice(start, end)}${suffix}`
}

interface SessionRow {
  workspace_id: string
  session_id: string
  scope_key: string
  project_id: string | null
  study_id: string | null
  title: string
  forked_from_session_id: string | null
  turn_count: number
  last_message_preview: string
  model_id: string | null
  turns_json: string
  compacted_summary: string | null
  model_calls_json: string
  context_events_json: string
  search_text: string
  created_at: string
  updated_at: string
  pending_wake_count?: number
}

interface WakeRow {
  workspace_id: string
  session_id: string
  wake_id: string
  artifact_id: string | null
  artifact_url: string | null
  artifact_title: string | null
  text: string
  from_kind: string
  created_at: string
}

export class StudioAgentSessionStore {
  readonly #dbPath: string
  #db: DatabaseSync | null = null
  #closed = false

  constructor(stateDir: string) {
    this.#dbPath = join(stateDir, "agent-sessions.sqlite")
  }

  #ensureDb(): DatabaseSync {
    if (this.#closed) {
      throw new CoreStoreError("INTERNAL_ERROR", "Agent session store is closed.")
    }
    if (this.#db) return this.#db
    mkdirSync(dirname(this.#dbPath), { recursive: true })
    const db = new DatabaseSync(this.#dbPath)
    db.exec("PRAGMA journal_mode = WAL;")
    db.exec("PRAGMA foreign_keys = ON;")
    db.exec("PRAGMA busy_timeout = 5000;")
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_agent_sessions (
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        project_id TEXT,
        study_id TEXT,
        title TEXT NOT NULL,
        forked_from_session_id TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT NOT NULL DEFAULT '',
        model_id TEXT,
        turns_json TEXT NOT NULL DEFAULT '[]',
        compacted_summary TEXT,
        model_calls_json TEXT NOT NULL DEFAULT '[]',
        context_events_json TEXT NOT NULL DEFAULT '[]',
        search_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, session_id)
      );

      CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_scope
        ON studio_agent_sessions (workspace_id, scope_key, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_studio_agent_sessions_updated
        ON studio_agent_sessions (workspace_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS studio_agent_pending_wakes (
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        wake_id TEXT NOT NULL,
        artifact_id TEXT,
        artifact_url TEXT,
        artifact_title TEXT,
        text TEXT NOT NULL,
        from_kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, session_id, wake_id),
        FOREIGN KEY (workspace_id, session_id)
          REFERENCES studio_agent_sessions (workspace_id, session_id)
          ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_studio_agent_pending_wakes_session
        ON studio_agent_pending_wakes (workspace_id, session_id, created_at ASC);
    `)
    this.#db = db
    return db
  }

  #rowToSummary(row: SessionRow, pendingWakeCount?: number): StudioAgentSessionSummary {
    return StudioAgentSessionSummarySchema.parse({
      sessionId: row.session_id,
      scopeKey: row.scope_key,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      studyId: row.study_id,
      title: row.title,
      forkedFromSessionId: row.forked_from_session_id,
      turnCount: row.turn_count,
      lastMessagePreview: row.last_message_preview,
      modelId: row.model_id,
      pendingWakeCount: pendingWakeCount ?? row.pending_wake_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  #loadWakes(db: DatabaseSync, workspaceId: string, sessionId: string): OpenArtifactPendingWake[] {
    const rows = db
      .prepare(
        `SELECT workspace_id, session_id, wake_id, artifact_id, artifact_url, artifact_title, text, from_kind, created_at
         FROM studio_agent_pending_wakes
         WHERE workspace_id = ? AND session_id = ?
         ORDER BY created_at ASC`,
      )
      .all(workspaceId, sessionId) as unknown as WakeRow[]
    return rows.map((r) =>
      OpenArtifactPendingWakeSchema.parse({
        wakeId: r.wake_id,
        sessionId: r.session_id,
        artifactId: r.artifact_id,
        artifactUrl: r.artifact_url,
        artifactTitle: r.artifact_title,
        text: r.text,
        fromKind: r.from_kind,
        createdAt: r.created_at,
      }),
    )
  }

  #rowToDetail(db: DatabaseSync, row: SessionRow): StudioAgentSessionDetail {
    const wakes = this.#loadWakes(db, row.workspace_id, row.session_id)
    const turns = safeJsonParse<StudioAgentPersistedTurn[]>(row.turns_json, [])
    const modelCalls = safeJsonParse<Array<Record<string, unknown>>>(
      row.model_calls_json,
      [],
    )
    const contextEvents = safeJsonParse<Array<Record<string, unknown>>>(
      row.context_events_json,
      [],
    )
    return StudioAgentSessionDetailSchema.parse({
      session: this.#rowToSummary(row, wakes.length),
      turns,
      compactedSummary: row.compacted_summary,
      modelCalls,
      contextEvents,
      pendingOpenArtifactWakes: wakes,
    })
  }

  listSessions(
    workspaceId: string,
    options: { readonly scopeKey?: string; readonly limit?: number } = {},
  ): StudioAgentSessionSummary[] {
    const db = this.#ensureDb()
    const limit = Math.max(1, Math.min(200, options.limit ?? 80))
    const rows = options.scopeKey
      ? (db
          .prepare(
            `SELECT s.*,
               (SELECT COUNT(*) FROM studio_agent_pending_wakes w
                WHERE w.workspace_id = s.workspace_id AND w.session_id = s.session_id) AS pending_wake_count
             FROM studio_agent_sessions s
             WHERE s.workspace_id = ? AND s.scope_key = ?
             ORDER BY s.updated_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, options.scopeKey, limit) as unknown as SessionRow[])
      : (db
          .prepare(
            `SELECT s.*,
               (SELECT COUNT(*) FROM studio_agent_pending_wakes w
                WHERE w.workspace_id = s.workspace_id AND w.session_id = s.session_id) AS pending_wake_count
             FROM studio_agent_sessions s
             WHERE s.workspace_id = ?
             ORDER BY s.updated_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, limit) as unknown as SessionRow[])

    return rows.map((row) => this.#rowToSummary(row))
  }

  searchSessions(
    workspaceId: string,
    query: string,
    options: { readonly scopeKey?: string; readonly limit?: number } = {},
  ): StudioAgentSessionSearchMatch[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const db = this.#ensureDb()
    const limit = Math.max(1, Math.min(50, options.limit ?? 25))
    const lower = trimmed.toLowerCase()
    const likePattern = `%${trimmed.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`

    const rows = options.scopeKey
      ? (db
          .prepare(
            `SELECT s.*,
               (SELECT COUNT(*) FROM studio_agent_pending_wakes w
                WHERE w.workspace_id = s.workspace_id AND w.session_id = s.session_id) AS pending_wake_count
             FROM studio_agent_sessions s
             WHERE s.workspace_id = ? AND s.scope_key = ?
               AND (LOWER(s.title) LIKE LOWER(?) ESCAPE '\\' OR LOWER(s.search_text) LIKE LOWER(?) ESCAPE '\\')
             ORDER BY s.updated_at DESC
             LIMIT ?`,
          )
          .all(
            workspaceId,
            options.scopeKey,
            likePattern,
            likePattern,
            limit,
          ) as unknown as SessionRow[])
      : (db
          .prepare(
            `SELECT s.*,
               (SELECT COUNT(*) FROM studio_agent_pending_wakes w
                WHERE w.workspace_id = s.workspace_id AND w.session_id = s.session_id) AS pending_wake_count
             FROM studio_agent_sessions s
             WHERE s.workspace_id = ?
               AND (LOWER(s.title) LIKE LOWER(?) ESCAPE '\\' OR LOWER(s.search_text) LIKE LOWER(?) ESCAPE '\\')
             ORDER BY s.updated_at DESC
             LIMIT ?`,
          )
          .all(
            workspaceId,
            likePattern,
            likePattern,
            limit,
          ) as unknown as SessionRow[])

    const matches: StudioAgentSessionSearchMatch[] = []
    for (const row of rows) {
      const summary = this.#rowToSummary(row)
      if (row.title.toLowerCase().includes(lower)) {
        matches.push({
          session: summary,
          matchedIn: "title",
          snippet: row.last_message_preview || row.title,
        })
        continue
      }
      const turns = safeJsonParse<StudioAgentPersistedTurn[]>(row.turns_json, [])
      let hitText = row.search_text
      for (const t of turns) {
        if (t.text.toLowerCase().includes(lower)) {
          hitText = t.text
          break
        }
        if ((t.thinkingText ?? "").toLowerCase().includes(lower)) {
          hitText = t.thinkingText ?? ""
          break
        }
      }
      matches.push({
        session: summary,
        matchedIn: "content",
        snippet: extractSnippet(hitText, lower),
      })
    }
    return matches
  }

  getSession(
    workspaceId: string,
    sessionId: string,
  ): StudioAgentSessionDetail | null {
    const db = this.#ensureDb()
    const row = db
      .prepare(
        `SELECT * FROM studio_agent_sessions WHERE workspace_id = ? AND session_id = ?`,
      )
      .get(workspaceId, sessionId) as unknown as SessionRow | undefined
    if (!row) return null
    return this.#rowToDetail(db, row)
  }

  findSessionWorkspace(sessionId: string): {
    readonly workspaceId: string
    readonly sessionId: string
  } | null {
    const db = this.#ensureDb()
    const row = db
      .prepare(
        `SELECT workspace_id, session_id FROM studio_agent_sessions WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId) as unknown as
      | { workspace_id: string; session_id: string }
      | undefined
    if (!row) return null
    return { workspaceId: row.workspace_id, sessionId: row.session_id }
  }

  upsertSession(
    workspaceId: string,
    sessionId: string,
    input: StudioAgentSessionUpsertRequest,
  ): StudioAgentSessionDetail {
    const db = this.#ensureDb()
    const now = new Date().toISOString()
    const cleanTurns = sanitizeTurnsForStorage(input.turns)
    const cleanModelCalls = (input.modelCalls ?? []).slice(-MAX_MODEL_CALLS_STORED)
    const cleanContextEvents = (input.contextEvents ?? []).slice(
      -MAX_CONTEXT_EVENTS_STORED,
    )
    const preview = derivePreview(cleanTurns)
    const compactedSummary = input.compactedSummary ?? null
    const searchText = buildSearchText(input.title, cleanTurns, compactedSummary)

    const existing = db
      .prepare(
        `SELECT created_at FROM studio_agent_sessions WHERE workspace_id = ? AND session_id = ?`,
      )
      .get(workspaceId, sessionId) as unknown as { created_at: string } | undefined

    const createdAt = existing?.created_at ?? now

    db.prepare(
      `INSERT INTO studio_agent_sessions (
        workspace_id, session_id, scope_key, project_id, study_id, title,
        forked_from_session_id, turn_count, last_message_preview, model_id,
        turns_json, compacted_summary, model_calls_json, context_events_json,
        search_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, session_id) DO UPDATE SET
        scope_key = excluded.scope_key,
        project_id = excluded.project_id,
        study_id = excluded.study_id,
        title = excluded.title,
        forked_from_session_id = COALESCE(excluded.forked_from_session_id, studio_agent_sessions.forked_from_session_id),
        turn_count = excluded.turn_count,
        last_message_preview = excluded.last_message_preview,
        model_id = excluded.model_id,
        turns_json = excluded.turns_json,
        compacted_summary = excluded.compacted_summary,
        model_calls_json = excluded.model_calls_json,
        context_events_json = excluded.context_events_json,
        search_text = excluded.search_text,
        updated_at = excluded.updated_at`,
    ).run(
      workspaceId,
      sessionId,
      input.scopeKey,
      input.projectId ?? null,
      input.studyId ?? null,
      input.title.trim().slice(0, 160),
      input.forkedFromSessionId ?? null,
      cleanTurns.length,
      preview,
      input.modelId ?? null,
      JSON.stringify(cleanTurns),
      compactedSummary,
      JSON.stringify(cleanModelCalls),
      JSON.stringify(cleanContextEvents),
      searchText,
      createdAt,
      now,
    )

    const saved = this.getSession(workspaceId, sessionId)
    if (!saved) {
      throw new CoreStoreError("INTERNAL_ERROR", "Failed to read back persisted agent session.")
    }
    return saved
  }

  renameSession(
    workspaceId: string,
    sessionId: string,
    title: string,
  ): StudioAgentSessionDetail {
    const db = this.#ensureDb()
    const existing = this.getSession(workspaceId, sessionId)
    if (!existing) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Agent session "${sessionId}" was not found.`)
    }
    const cleanTitle = title.trim().slice(0, 160)
    if (!cleanTitle) {
      throw new CoreStoreError("INVALID_ARGUMENT", "Session title must not be empty.")
    }
    const now = new Date().toISOString()
    const searchText = buildSearchText(
      cleanTitle,
      existing.turns,
      existing.compactedSummary,
    )
    db.prepare(
      `UPDATE studio_agent_sessions
       SET title = ?, search_text = ?, updated_at = ?
       WHERE workspace_id = ? AND session_id = ?`,
    ).run(cleanTitle, searchText, now, workspaceId, sessionId)

    const updated = this.getSession(workspaceId, sessionId)
    if (!updated) {
      throw new CoreStoreError("INTERNAL_ERROR", "Failed to read back renamed session.")
    }
    return updated
  }

  forkSession(
    workspaceId: string,
    sourceSessionId: string,
    customTitle?: string,
  ): StudioAgentSessionDetail {
    const source = this.getSession(workspaceId, sourceSessionId)
    if (!source) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Agent session "${sourceSessionId}" was not found.`)
    }
    const newId = `sess-fork-${randomUUID().slice(0, 12)}`
    const title = (customTitle?.trim() || `${source.session.title} · 分支`).slice(0, 160)
    return this.upsertSession(workspaceId, newId, {
      scopeKey: source.session.scopeKey,
      projectId: source.session.projectId,
      studyId: source.session.studyId,
      title,
      forkedFromSessionId: source.session.sessionId,
      modelId: source.session.modelId,
      turns: source.turns,
      compactedSummary: source.compactedSummary,
      modelCalls: source.modelCalls,
      contextEvents: source.contextEvents,
    })
  }

  deleteSession(workspaceId: string, sessionId: string): boolean {
    const db = this.#ensureDb()
    const res = db
      .prepare(
        `DELETE FROM studio_agent_sessions WHERE workspace_id = ? AND session_id = ?`,
      )
      .run(workspaceId, sessionId)
    return Number(res.changes ?? 0) > 0
  }

  exportSessionMarkdown(workspaceId: string, sessionId: string): {
    readonly filename: string
    readonly markdown: string
  } {
    const detail = this.getSession(workspaceId, sessionId)
    if (!detail) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Agent session "${sessionId}" was not found.`)
    }
    const lines: string[] = [
      `# ${detail.session.title}`,
      "",
      `- Session ID: \`${detail.session.sessionId}\``,
      `- Scope: \`${detail.session.scopeKey}\``,
      `- Updated: ${detail.session.updatedAt}`,
      ...(detail.session.modelId ? [`- Model: \`${detail.session.modelId}\``] : []),
      "",
    ]
    if (detail.compactedSummary) {
      lines.push("## 早期对话摘要", "", detail.compactedSummary, "")
    }
    for (const turn of detail.turns) {
      const heading = turn.role === "user" ? "## 用户" : "## 助手"
      lines.push(`${heading} (${turn.timestamp})`, "")
      if (turn.thinkingText && turn.thinkingText.trim()) {
        lines.push("<details><summary>推理过程</summary>", "", turn.thinkingText.trim(), "", "</details>", "")
      }
      lines.push(turn.text || "(无文本内容)", "")
      if (Array.isArray(turn.openArtifacts) && turn.openArtifacts.length > 0) {
        lines.push("**Open Artifacts 产物：**")
        for (const oa of turn.openArtifacts) {
          lines.push(`- ${oa.title} (\`${oa.artifactType}\`, \`${oa.url}\`)`)
        }
        lines.push("")
      }
    }
    const safeSlug = detail.session.title
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || detail.session.sessionId
    return {
      filename: `${safeSlug}.md`,
      markdown: lines.join("\n"),
    }
  }

  addPendingWake(
    workspaceId: string,
    wake: Omit<OpenArtifactPendingWake, "wakeId" | "createdAt"> & {
      readonly wakeId?: string
      readonly createdAt?: string
    },
  ): OpenArtifactPendingWake | null {
    const db = this.#ensureDb()
    const exists = db
      .prepare(
        `SELECT 1 FROM studio_agent_sessions WHERE workspace_id = ? AND session_id = ?`,
      )
      .get(workspaceId, wake.sessionId)
    if (!exists) return null

    const wakeId = wake.wakeId ?? `wake-${randomUUID().slice(0, 12)}`
    const createdAt = wake.createdAt ?? new Date().toISOString()
    const record = OpenArtifactPendingWakeSchema.parse({
      wakeId,
      sessionId: wake.sessionId,
      artifactId: wake.artifactId ?? null,
      artifactUrl: wake.artifactUrl ?? null,
      artifactTitle: wake.artifactTitle ?? null,
      text: wake.text,
      fromKind: wake.fromKind,
      createdAt,
    })

    db.prepare(
      `INSERT OR REPLACE INTO studio_agent_pending_wakes (
        workspace_id, session_id, wake_id, artifact_id, artifact_url, artifact_title, text, from_kind, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      workspaceId,
      record.sessionId,
      record.wakeId,
      record.artifactId,
      record.artifactUrl,
      record.artifactTitle,
      record.text,
      record.fromKind,
      record.createdAt,
    )
    return record
  }

  dismissPendingWake(
    workspaceId: string,
    sessionId: string,
    wakeId: string,
  ): StudioAgentSessionDetail {
    const db = this.#ensureDb()
    const existing = this.getSession(workspaceId, sessionId)
    if (!existing) {
      throw new CoreStoreError("RESOURCE_NOT_FOUND", `Agent session "${sessionId}" was not found.`)
    }
    db.prepare(
      `DELETE FROM studio_agent_pending_wakes WHERE workspace_id = ? AND session_id = ? AND wake_id = ?`,
    ).run(workspaceId, sessionId, wakeId)
    const updated = this.getSession(workspaceId, sessionId)
    if (!updated) {
      throw new CoreStoreError("INTERNAL_ERROR", "Failed to reload session after dismissing wake.")
    }
    return updated
  }

  close(): void {
    this.#closed = true
    if (this.#db) {
      try {
        this.#db.close()
      } catch {
        // Ignore close errors during shutdown
      }
      this.#db = null
    }
  }
}
