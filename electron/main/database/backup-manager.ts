import Database from "better-sqlite3"
import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import {
  mkdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import path from "node:path"
import { Worker } from "node:worker_threads"
import {
  assertStandaloneBackup,
  RECALL_HISTORY_QUERY,
  removeGeneration,
  replaceFailedGeneration,
} from "./sqlite-generation.js"
import type {
  BackupCleanupItem,
  BackupCleanupPreview,
} from "../../../src/types/recovery.js"
import {
  BACKUP_RELEASE_SEQUENCE,
  proposeBackupRetention,
  protectionForReason,
  type ManagedBackupManifestLegacy,
  type ManagedBackupReason,
} from "./retention-service.js"

export type BackupReason = ManagedBackupReason

export type BackupManifest = Omit<ManagedBackupManifestLegacy, "integrity"> & {
  integrity: "ok" | "failed" | "unknown"
}

export interface BackupDetails {
  schemaVersion: number
  matchCount: number
  recognizedHistory?: boolean
}

interface RestoreIntent {
  sourcePath: string
  databasePath: string
  expectedHash: string
}

const MANIFEST_SUFFIX = ".manifest.json"
const MANAGED_NAME = /^stats-(daily|manual|pre-update|pre-migration|pre-repair|pre-restore|pre-clear|pre-cleanup)-(\d+)\.db$/
const RESTORE_INTENT = "restore-intent.json"
const STALE_ARTIFACT_AGE_MS = 24 * 60 * 60 * 1_000
const OLD_RECOVERY_ORIGINAL_AGE_MS = 30 * 24 * 60 * 60 * 1_000

export interface RecoveryBackupCandidate {
  fileName: string
  filePath: string
  createdAt: number
  schemaVersion?: number
  managed: boolean
}

export interface RecoveryBackupRejection {
  filePath: string
  reason: string
}

export interface RecoveryBackupCatalog {
  candidates: RecoveryBackupCandidate[]
  rejected: RecoveryBackupRejection[]
}

function sha256(filePath: string) {
  // A sizeable history can exceed Node's single-buffer file read limit.
  const hash = createHash("sha256")
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const file = openSync(filePath, "r")
  try {
    let length: number
    while ((length = readSync(file, buffer)) > 0) hash.update(buffer.subarray(0, length))
    return hash.digest("hex")
  } finally {
    closeSync(file)
  }
}

export function parseBackupManifest(content: string): BackupManifest | undefined {
  try {
    const raw = JSON.parse(content) as Record<string, unknown>
    if (raw.format !== "recall-managed-backup" || raw.manifestVersion !== 2 ||
        typeof raw.fileName !== "string" || typeof raw.createdAt !== "number" ||
        !Number.isSafeInteger(raw.createdAt) || !Number.isFinite(new Date(raw.createdAt).valueOf()) ||
        typeof raw.reason !== "string" || MANAGED_NAME.exec(raw.fileName)?.[1] !== raw.reason ||
        typeof raw.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.sha256) ||
        typeof raw.schemaVersion !== "number" || !Number.isInteger(raw.schemaVersion) ||
        raw.schemaVersion < 0 || typeof raw.sizeBytes !== "number" ||
        !Number.isInteger(raw.sizeBytes) || raw.sizeBytes < 0 ||
        typeof raw.matchCount !== "number" || !Number.isInteger(raw.matchCount) ||
        raw.matchCount < 0 || raw.integrity !== "ok") {
      return undefined
    }
    return raw as unknown as BackupManifest
  } catch {
    return undefined
  }
}

function parseManagedManifest(filePath: string) {
  try {
    return parseBackupManifest(readFileSync(filePath, "utf8"))
  } catch {
    return undefined
  }
}

function timestampFromBackupName(fileName: string): number {
  const match = /-(\d+)\.db$/.exec(fileName)
  return match ? Number(match[1]) : 0
}

/** Re-check the bytes actually copied for restoration, even if the file was
 * already inspected while the user was choosing from the recovery catalog. */
export function verifyBackupCopy(sourcePath: string, stagingPath: string, expectedHash?: string) {
  const manifestPath = sourcePath + MANIFEST_SUFFIX
  if (existsSync(manifestPath)) {
    const manifest = parseManagedManifest(manifestPath)
    if (!manifest || manifest.fileName !== path.basename(sourcePath) ||
        manifest.sizeBytes !== statSync(stagingPath).size ||
        (expectedHash && expectedHash !== manifest.sha256)) {
      throw new Error("Backup manifest validation failed")
    }
    expectedHash = manifest.sha256
  }
  if (expectedHash && sha256(stagingPath) !== expectedHash) throw new Error("Backup hash mismatch")
}

/**
 * Builds the startup recovery catalog. Managed backups must match their
 * immutable manifest and SHA-256; legacy update snapshots remain eligible for
 * the same full SQLite and migration rehearsal performed by recovery.
 */
export function catalogRecoveryBackups(backupDir: string): RecoveryBackupCatalog {
  const candidates: RecoveryBackupCandidate[] = []
  const rejected: RecoveryBackupRejection[] = []
  if (!existsSync(backupDir)) return { candidates, rejected }

  let names: string[]
  try {
    names = readdirSync(backupDir)
  } catch (error) {
    rejected.push({
      filePath: backupDir,
      reason: `backup_catalog_unreadable:${error instanceof Error ? error.message : String(error)}`,
    })
    return { candidates, rejected }
  }

  for (const fileName of names.filter((name) =>
    /^stats-(?:\d+|[a-z-]+-\d+)\.db$/.test(name))) {
    const filePath = resolvedChild(backupDir, fileName)
    try {
      const fileStats = statSync(filePath)
      if (!fileStats.isFile()) {
        rejected.push({ filePath, reason: "backup_not_regular_file" })
        continue
      }

      const manifestPath = `${filePath}${MANIFEST_SUFFIX}`
      if (!existsSync(manifestPath)) {
        candidates.push({
          fileName,
          filePath,
          createdAt: timestampFromBackupName(fileName) || fileStats.mtimeMs,
          managed: false,
        })
        continue
      }

      const manifest = parseManagedManifest(manifestPath)
      if (!manifest || manifest.fileName !== fileName) {
        rejected.push({ filePath, reason: "backup_manifest_invalid" })
        continue
      }
      if (manifest.sizeBytes !== fileStats.size) {
        rejected.push({ filePath, reason: "backup_size_mismatch" })
        continue
      }
      if (sha256(filePath) !== manifest.sha256) {
        rejected.push({ filePath, reason: "backup_hash_mismatch" })
        continue
      }
      candidates.push({
        fileName,
        filePath,
        createdAt: manifest.createdAt,
        schemaVersion: manifest.schemaVersion,
        managed: true,
      })
    } catch (error) {
      rejected.push({
        filePath,
        reason: `backup_inspection_failed:${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  candidates.sort((left, right) => right.createdAt - left.createdAt ||
    right.fileName.localeCompare(left.fileName))
  return { candidates, rejected }
}

function sha256Async(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const input = createReadStream(filePath)
    input.on("data", (chunk) => hash.update(chunk))
    input.once("error", reject)
    input.once("end", () => resolve(hash.digest("hex")))
  })
}

function inspect(filePath: string, DatabaseClass: typeof Database): BackupDetails {
  const db = new DatabaseClass(filePath, { readonly: true, fileMustExist: true })
  try {
    const integrity = db.pragma("quick_check", { simple: true })
    if (integrity !== "ok") throw new Error("Backup failed SQLite integrity verification")
    return {
      schemaVersion: db.pragma("user_version", { simple: true }) as number,
      matchCount: (
        db.prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='matches'",
        ).get() as { count: number }
      ).count
        ? (db.prepare("SELECT COUNT(*) AS count FROM matches").get() as { count: number }).count
        : 0,
    }
  } finally {
    db.close()
  }
}

const inspectWorkerSource = String.raw`
  const { parentPort, workerData } = require("node:worker_threads")
  {
    const Database = require(workerData.databaseModulePath)
    const db = new Database(workerData.filePath, { readonly: true, fileMustExist: true })
    let details
    try {
      const integrity = db.pragma("quick_check", { simple: true })
      if (integrity !== "ok") throw new Error("Backup failed SQLite integrity verification")
      const hasMatches = db.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='matches'",
      ).get().count
      details = {
        recognizedHistory: Boolean(db.prepare(workerData.historyQuery).get()),
        schemaVersion: db.pragma("user_version", { simple: true }),
        matchCount: hasMatches
          ? db.prepare("SELECT COUNT(*) AS count FROM matches").get().count
          : 0,
      }
    } finally {
      db.close()
    }
    parentPort.postMessage(details)
  }
`

function inspectAsync(filePath: string): Promise<BackupDetails> {
  const databaseModulePath = createRequire(import.meta.url).resolve("better-sqlite3")
  return new Promise((resolve, reject) => {
    const worker = new Worker(inspectWorkerSource, {
      eval: true,
      workerData: { databaseModulePath, filePath, historyQuery: RECALL_HISTORY_QUERY },
    })
    worker.once("message", (details: BackupDetails) => resolve(details))
    worker.once("error", reject)
    worker.once("exit", (code) => {
      // A message resolves this promise first on a successful inspection.
      reject(new Error(`Backup verification worker exited without a result (code ${code})`))
    })
  })
}

export const inspectRecoveryBackupAsync = inspectAsync

function resolvedChild(root: string, fileName: string) {
  if (fileName.includes("/") || fileName.includes("\\") || path.basename(fileName) !== fileName) {
    throw new Error("Invalid backup path")
  }
  const resolvedRoot = path.resolve(root)
  const candidate = path.resolve(root, fileName)
  if (path.dirname(candidate) !== resolvedRoot) throw new Error("Invalid backup path")
  return candidate
}

export class BackupManager {
  constructor(
    private readonly databasePath: string,
    private readonly backupDir: string,
    private readonly options: {
      DatabaseClass?: typeof Database
      now?: () => number
      appVersion?: string
      releaseSequence?: number
      hashFile?: (filePath: string) => string
      hashFileAsync?: (filePath: string) => Promise<string>
      inspectAsync?: (filePath: string) => Promise<BackupDetails>
    } = {},
  ) {}

  private asyncQueue: Promise<void> = Promise.resolve()

  private get DatabaseClass() {
    return this.options.DatabaseClass ?? Database
  }

  private get now() {
    return this.options.now ?? Date.now
  }

  private get hashFile() {
    return this.options.hashFile ?? sha256
  }

  private get hashFileAsync() {
    return this.options.hashFileAsync ?? sha256Async
  }

  private get inspectAsync() {
    return this.options.inspectAsync ?? inspectAsync
  }

  get intentPath() {
    return path.join(this.backupDir, RESTORE_INTENT)
  }

  private availableTimestamp(reason: BackupReason) {
    let timestamp = this.now()
    while (true) {
      const destination = resolvedChild(this.backupDir, `stats-${reason}-${timestamp}.db`)
      if (!existsSync(destination) && !existsSync(destination + MANIFEST_SUFFIX)) return timestamp
      timestamp += 1
    }
  }

  create(db: Database.Database, reason: BackupReason): BackupManifest {
    const createdAt = this.availableTimestamp(reason)
    mkdirSync(this.backupDir, { recursive: true })
    const checkpoint = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[]
    if (checkpoint[0]?.busy) throw new Error("Database is busy; backup was not created")
    const fileName = `stats-${reason}-${createdAt}.db`
    const destination = resolvedChild(this.backupDir, fileName)
    const staging = `${destination}.tmp-${process.pid}`
    const manifestPath = `${destination}${MANIFEST_SUFFIX}`
    const manifestStaging = `${manifestPath}.tmp-${process.pid}`
    try {
      removeGeneration(staging)
      copyFileSync(this.databasePath, staging)
      const details = inspect(staging, this.DatabaseClass)
      const manifest: BackupManifest = {
        format: "recall-managed-backup",
        manifestVersion: 2,
        fileName,
        createdAt,
        reason,
        protection: protectionForReason(reason,
          this.options.releaseSequence ?? BACKUP_RELEASE_SEQUENCE),
        appVersion: this.options.appVersion ?? "development",
        releaseSequence: this.options.releaseSequence ?? BACKUP_RELEASE_SEQUENCE,
        sha256: this.hashFile(staging),
        schemaVersion: details.schemaVersion,
        sizeBytes: statSync(staging).size,
        matchCount: details.matchCount,
        integrity: "ok",
      }
      writeFileSync(manifestStaging, JSON.stringify(manifest, null, 2), "utf8")
      renameSync(staging, destination)
      renameSync(manifestStaging, manifestPath)
      return manifest
    } finally {
      removeGeneration(staging)
      rmSync(manifestStaging, { force: true })
    }
  }

  createAsync(db: Database.Database, reason: BackupReason): Promise<BackupManifest> {
    const task = this.asyncQueue.then(() => this.createAsyncNow(db, reason))
    this.asyncQueue = task.then(() => undefined, () => undefined)
    return task
  }

  private async createAsyncNow(
    db: Database.Database,
    reason: BackupReason,
  ): Promise<BackupManifest> {
    const createdAt = this.availableTimestamp(reason)
    await mkdir(this.backupDir, { recursive: true })
    const fileName = `stats-${reason}-${createdAt}.db`
    const destination = resolvedChild(this.backupDir, fileName)
    const staging = `${destination}.tmp-${process.pid}`
    const manifestPath = `${destination}${MANIFEST_SUFFIX}`
    const manifestStaging = `${manifestPath}.tmp-${process.pid}`
    try {
      await db.backup(staging)
      const [details, digest, fileStats] = await Promise.all([
        this.inspectAsync(staging),
        this.hashFileAsync(staging),
        stat(staging),
      ])
      const manifest: BackupManifest = {
        format: "recall-managed-backup",
        manifestVersion: 2,
        fileName,
        createdAt,
        reason,
        protection: protectionForReason(reason,
          this.options.releaseSequence ?? BACKUP_RELEASE_SEQUENCE),
        appVersion: this.options.appVersion ?? "development",
        releaseSequence: this.options.releaseSequence ?? BACKUP_RELEASE_SEQUENCE,
        sha256: digest,
        schemaVersion: details.schemaVersion,
        sizeBytes: fileStats.size,
        matchCount: details.matchCount,
        integrity: "ok",
      }
      await writeFile(manifestStaging, JSON.stringify(manifest, null, 2), "utf8")
      await rename(staging, destination)
      await rename(manifestStaging, manifestPath)
      return manifest
    } finally {
      await rm(staging, { force: true })
      await rm(`${staging}-wal`, { force: true })
      await rm(`${staging}-shm`, { force: true })
      await rm(manifestStaging, { force: true })
    }
  }

  list(): BackupManifest[] {
    if (!existsSync(this.backupDir)) return []
    return readdirSync(this.backupDir)
      .filter((name) => name.endsWith(MANIFEST_SUFFIX))
      .flatMap((name) => {
        try {
          const raw = parseManagedManifest(path.join(this.backupDir, name))
          if (!raw || name !== raw.fileName + MANIFEST_SUFFIX) return []
          const database = resolvedChild(this.backupDir, raw.fileName)
          if (!existsSync(database)) return []
          const sizeMatches = statSync(database).size === raw.sizeBytes
          const entry: BackupManifest = {
            ...raw,
            // Creation verifies both SQLite and SHA-256. Routine listings use
            // immutable manifest metadata plus a cheap size check; restore
            // re-hashes and re-inspects the selected file before it is trusted.
            integrity: sizeMatches && raw.integrity === "ok" ? "ok" : "failed",
          }
          return [entry]
        } catch {
          return []
        }
      })
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  delete(fileName: string): boolean {
    const filePath = resolvedChild(this.backupDir, fileName)
    if (!MANAGED_NAME.test(fileName)) throw new Error("Invalid backup path")
    if (!existsSync(filePath)) return false
    if (parseManagedManifest(filePath + MANIFEST_SUFFIX)?.fileName !== fileName) {
      throw new Error("Backup manifest is missing or invalid")
    }
    rmSync(filePath)
    rmSync(`${filePath}${MANIFEST_SUFFIX}`, { force: true })
    return true
  }

  async prepareRestoreAsync(db: Database.Database, fileName: string): Promise<void> {
    const sourcePath = resolvedChild(this.backupDir, fileName)
    const manifest = this.list().find((entry) => entry.fileName === fileName)
    if (!manifest || !existsSync(sourcePath)) throw new Error("Backup not found")
    if (manifest.integrity !== "ok") throw new Error("Backup integrity check failed")
    assertStandaloneBackup(sourcePath)
    const [digest] = await Promise.all([
      this.hashFileAsync(sourcePath),
      this.inspectAsync(sourcePath),
    ])
    if (digest !== manifest.sha256) throw new Error("Backup hash mismatch")
    await this.createAsync(db, "pre-restore")
    const intent: RestoreIntent = {
      sourcePath,
      databasePath: path.resolve(this.databasePath),
      expectedHash: manifest.sha256,
    }
    await writeFile(this.intentPath, JSON.stringify(intent), "utf8")
  }

  applyRestoreIntent(latestSupportedSchema: number, prepareStaging?: (filePath: string) => void): boolean {
    if (!existsSync(this.intentPath)) return false
    const raw = JSON.parse(readFileSync(this.intentPath, "utf8")) as RestoreIntent
    const sourcePath = resolvedChild(this.backupDir, path.basename(raw.sourcePath))
    assertStandaloneBackup(sourcePath)
    if (
      sourcePath !== path.resolve(raw.sourcePath) ||
      path.resolve(raw.databasePath) !== path.resolve(this.databasePath) ||
      !MANAGED_NAME.test(path.basename(sourcePath)) || !/^[a-f0-9]{64}$/.test(raw.expectedHash)
    ) throw new Error("Restore intent validation failed")
    const staging = `${this.databasePath}.restore-${process.pid}`
    try {
      removeGeneration(staging)
      copyFileSync(sourcePath, staging)
      verifyBackupCopy(sourcePath, staging, raw.expectedHash)
      const details = inspect(staging, this.DatabaseClass)
      if (details.schemaVersion > latestSupportedSchema) {
        throw new Error("This backup was created by a newer version of Recall")
      }
      prepareStaging?.(staging)
      const replacement = replaceFailedGeneration(this.databasePath, staging, this.now())
      try {
        rmSync(this.intentPath, { force: true })
      } catch (error) {
        replacement.rollback()
        throw error
      }
      return true
    } finally {
      removeGeneration(staging)
    }
  }

  /** Returns only allowlisted, path-confined files; nothing is deleted here. */
  previewCleanup(): BackupCleanupPreview {
    const now = this.now()
    const items: BackupCleanupItem[] = this.retentionProposal(now).delete.map((entry) => ({
      id: `backup:${entry.fileName}`,
      fileName: entry.fileName,
      sizeBytes: entry.sizeBytes,
      reason: "automatic_budget",
    }))

    if (existsSync(this.backupDir)) {
      for (const fileName of readdirSync(this.backupDir)) {
        const filePath = resolvedChild(this.backupDir, fileName)
        let details
        try {
          details = statSync(filePath)
        } catch {
          continue
        }
        if (!details.isFile() || now - details.mtimeMs < STALE_ARTIFACT_AGE_MS) continue

        const temporaryBase = fileName.replace(/(?:\.manifest\.json)?\.tmp-\d+(?:-(?:wal|shm|journal))?$/, "")
        const temporary = temporaryBase !== fileName && MANAGED_NAME.test(temporaryBase)
        const sidecarBase = fileName.replace(/-(?:wal|shm)$/, "")
        const orphanSidecar = sidecarBase !== fileName && MANAGED_NAME.test(sidecarBase) &&
          !existsSync(path.join(this.backupDir, sidecarBase))
        const orphanManifest = fileName.endsWith(MANIFEST_SUFFIX) &&
          MANAGED_NAME.test(fileName.slice(0, -MANIFEST_SUFFIX.length)) &&
          !existsSync(filePath.slice(0, -MANIFEST_SUFFIX.length))
        const reason = temporary ? "stale_temporary" as const
          : orphanSidecar ? "orphan_sidecar" as const
            : orphanManifest ? "orphan_manifest" as const
              : undefined
        if (reason) items.push({
          id: `backup-artifact:${fileName}`,
          fileName,
          sizeBytes: details.size,
          reason,
        })
      }
    }

    const databaseDir = path.dirname(this.databasePath)
    const databaseName = path.basename(this.databasePath)
    const generations = new Map<string, { createdAt: number; sizeBytes: number }>()
    if (existsSync(databaseDir)) {
      for (const fileName of readdirSync(databaseDir)) {
        const match = new RegExp(
          `^${databaseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.recovery-original-(\\d+)(?:-\\d+)?(?:-(?:wal|shm|journal))?$`,
        ).exec(fileName)
        if (!match) continue
        const generation = fileName.replace(/-(?:wal|shm|journal)$/, "")
        const filePath = resolvedChild(databaseDir, fileName)
        const details = statSync(filePath)
        const current = generations.get(generation) ?? {
          createdAt: Number(match[1]) || details.mtimeMs,
          sizeBytes: 0,
        }
        current.sizeBytes += details.size
        generations.set(generation, current)
      }
    }
    const orderedGenerations = [...generations.entries()]
      .sort((left, right) => right[1].createdAt - left[1].createdAt)
    for (const [fileName, details] of orderedGenerations.slice(1)) {
      if (now - details.createdAt < OLD_RECOVERY_ORIGINAL_AGE_MS) continue
      items.push({
        id: `database-artifact:${fileName}`,
        fileName,
        sizeBytes: details.sizeBytes,
        reason: "old_recovery_original",
      })
    }

    const unique = [...new Map(items.map((item) => [item.id, item])).values()]
    return {
      items: unique,
      reclaimableBytes: unique.reduce((sum, item) => sum + item.sizeBytes, 0),
    }
  }

  /** Creates a protected anchor, then applies the freshly recomputed preview. */
  async applyCleanupAsync(
    db: Database.Database,
    approvedIds?: readonly string[],
  ): Promise<{
    deleted: number
    reclaimedBytes: number
  }> {
    const requested = new Set(approvedIds ?? this.previewCleanup().items.map((item) => item.id))
    const approved = this.previewCleanup().items.filter((item) => requested.has(item.id))
    await this.createAsync(db, "pre-cleanup")
    const stillAllowed = new Set(this.previewCleanup().items.map((item) => item.id))
    let deleted = 0
    let reclaimedBytes = 0
    for (const item of approved.filter((entry) => stillAllowed.has(entry.id))) {
      if (item.id.startsWith("backup:")) {
        if (this.delete(item.id.slice("backup:".length))) {
          deleted += 1
          reclaimedBytes += item.sizeBytes
        }
        continue
      }
      if (item.id.startsWith("backup-artifact:")) {
        const target = resolvedChild(this.backupDir, item.id.slice("backup-artifact:".length))
        rmSync(target, { force: true })
        deleted += 1
        reclaimedBytes += item.sizeBytes
        continue
      }
      if (item.id.startsWith("database-artifact:")) {
        const base = resolvedChild(
          path.dirname(this.databasePath),
          item.id.slice("database-artifact:".length),
        )
        removeGeneration(base)
        deleted += 1
        reclaimedBytes += item.sizeBytes
      }
    }
    return { deleted, reclaimedBytes }
  }

  private retentionProposal(now = this.now()) {
    const all = this.list()
    const currentDatabaseBytes = existsSync(this.databasePath)
      ? statSync(this.databasePath).size
      : 0
    return proposeBackupRetention(
      all,
      currentDatabaseBytes,
      this.options.releaseSequence ?? BACKUP_RELEASE_SEQUENCE,
      now,
    )
  }
}
