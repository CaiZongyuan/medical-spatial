import { DatabaseSync } from "node:sqlite"
import type { HealthData } from "@medical-spatial/contracts"

export type SqliteHealth = HealthData["sqlite"]

export function probeSqlite(dbPath = ":memory:"): SqliteHealth {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath)
    const versionRow = db
      .prepare("SELECT sqlite_version() AS version")
      .get() as { version?: string } | undefined

    db.exec("PRAGMA foreign_keys = ON;")
    if (dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;")
    }

    const journalRow = db.prepare("PRAGMA journal_mode").get() as
      | { journal_mode?: string }
      | undefined
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as
      | { foreign_keys?: number }
      | undefined

    return {
      driver: "node:sqlite",
      status: "ok",
      sqliteVersion: versionRow?.version ?? "unknown",
      journalMode: journalRow?.journal_mode ?? (dbPath === ":memory:" ? "memory" : "unknown"),
      foreignKeysEnabled: fkRow?.foreign_keys === 1,
    }
  } catch {
    return {
      driver: "node:sqlite",
      status: "degraded",
      degradedReason: {
        code: "SQLITE_UNAVAILABLE",
        message: "Built-in node:sqlite driver failed health verification.",
      },
    }
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close failures during health probe
    }
  }
}
