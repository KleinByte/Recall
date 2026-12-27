import Database from "better-sqlite3"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
} from "node:fs"
import path from "node:path"
import { removeGeneration, replaceFailedGeneration } from "./sqlite-generation.js"

interface SnapshotOptions {
  DatabaseClass?: typeof Database
  now?: () => number
}

function checkpoint(db: Database.Database) {
  const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[]
  if (result?.busy) {
    throw Object.assign(new Error("Database checkpoint is busy"), {
      code: "SQLITE_BUSY",
    })
  }
}

function isHealthySnapshot(filePath: string, DatabaseClass: typeof Database) {
  let db: Database.Database | undefined
  try {
    // SQLite accepts a zero-byte file as a healthy, empty database.
    if (statSync(filePath).size === 0) return false
    db = new DatabaseClass(filePath, { readonly: true, fileMustExist: true })
    return db.pragma("quick_check", { simple: true }) === "ok" &&
      Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get())
  } catch {
    return false
  } finally {
    if (db?.open) db.close()
  }
}

/** Creates a self-contained database snapshot outside Electron's userData. */
export function createUpdateSnapshot(
  db: Database.Database,
  databasePath: string,
  backupDir: string,
  options: SnapshotOptions = {},
) {
  const DatabaseClass = options.DatabaseClass ?? Database
  const now = options.now ?? Date.now
  checkpoint(db)
  mkdirSync(backupDir, { recursive: true })

  const destination = path.join(backupDir, `stats-${now()}.db`)
  const staging = `${destination}.tmp`
  removeGeneration(staging)

  try {
    copyFileSync(databasePath, staging)
    if (!isHealthySnapshot(staging, DatabaseClass)) {
      throw new Error("Update snapshot failed SQLite integrity verification")
    }
    renameSync(staging, destination)
    return destination
  } finally {
    removeGeneration(staging)
  }
}

/**
 * Restores only when the active database is absent or a zero-byte setup
 * placeholder. An existing database with any content is never overwritten.
 */
export function restoreLatestUpdateSnapshot(
  databasePath: string,
  backupDir: string,
  options: SnapshotOptions = {},
) {
  const activeSize = existsSync(databasePath) ? statSync(databasePath).size : 0
  if (activeSize > 0 || !existsSync(backupDir)) return undefined

  const DatabaseClass = options.DatabaseClass ?? Database
  const now = options.now ?? Date.now
  const candidates = readdirSync(backupDir)
    .filter((name) => /^stats-\d+\.db$/.test(name))
    .map((name) => path.join(backupDir, name))
    .filter((candidate) => statSync(candidate).isFile())
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)

  for (const candidate of candidates) {
    // A snapshot with pending writes isn't a self-contained backup.
    if (existsSync(`${candidate}-wal`) && statSync(`${candidate}-wal`).size > 0) continue

    mkdirSync(path.dirname(databasePath), { recursive: true })
    const staging = `${databasePath}.restore-${process.pid}-${now()}`
    removeGeneration(staging)
    try {
      copyFileSync(candidate, staging)
      if (!isHealthySnapshot(staging, DatabaseClass)) continue
      replaceFailedGeneration(databasePath, staging, now())
      return candidate
    } finally {
      removeGeneration(staging)
    }
  }

  return undefined
}
