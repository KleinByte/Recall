import Database from "better-sqlite3"
import {
  copyFileSync,
  renameSync,
} from "node:fs"
import {
  assertStandaloneBackup,
  RECALL_HISTORY_QUERY,
  removeGeneration,
  replaceFailedGeneration,
} from "./sqlite-generation.js"
import {
  catalogRecoveryBackups,
  verifyBackupCopy,
  type RecoveryBackupRejection,
} from "./backup-manager.js"
import {
  DatabaseStartupError,
  isRecoverableDatabaseStartupError,
  openDatabase,
  type DatabaseStartupPhase,
  type OpenDatabaseOptions,
} from "./connection.js"
import { latestSchemaVersion } from "./migrations.js"

export { isDatabaseCorruptionError } from "./connection.js"

export interface DatabaseRecoveryAttempt {
  sourcePath: string
  phase: "catalog" | "validation" | DatabaseStartupPhase
  message: string
}

export interface DatabaseRecovery {
  sourcePath: string
  quarantinedPath: string
  recoveredAt: number
  sourceSchemaVersion: number
  targetSchemaVersion: number
  triggerPhase?: DatabaseStartupPhase
  rejectedCandidates: DatabaseRecoveryAttempt[]
}

export interface RecoveredDatabase {
  database: Database.Database
  recovery?: DatabaseRecovery
}

export interface DatabaseRecoveryOptions extends OpenDatabaseOptions {
  backupDir: string
  /** Test seam for validating promotion rollback without changing production I/O. */
  renameFile?: (source: string, destination: string) => void
  onAttempt?: (attempt: DatabaseRecoveryAttempt) => void
}

export interface SelectedBackupRestoreOptions extends OpenDatabaseOptions {
  /** Test seam for validating promotion rollback without changing production I/O. */
  renameFile?: (source: string, destination: string) => void
}

export class DatabaseRecoveryExhaustedError extends Error {
  readonly code: string | undefined
  readonly phase: DatabaseStartupPhase | undefined

  constructor(
    readonly startupError: unknown,
    readonly attempts: readonly DatabaseRecoveryAttempt[],
  ) {
    super(startupError instanceof Error ? startupError.message : String(startupError), {
      cause: startupError,
    })
    this.name = "DatabaseRecoveryExhaustedError"
    this.code = startupError instanceof DatabaseStartupError
      ? startupError.code
      : undefined
    this.phase = startupError instanceof DatabaseStartupError
      ? startupError.phase
      : undefined
  }
}

interface PublishedRecovery {
  recovery: DatabaseRecovery
  rollback(): void
}

interface RecoverySearch {
  publication?: PublishedRecovery
  attempts: DatabaseRecoveryAttempt[]
}

class DatabaseRecoveryPromotionError extends Error {
  constructor(cause: unknown) {
    super(
      `A verified backup could not replace the active database: ${errorMessage(cause)}`,
      { cause },
    )
    this.name = "DatabaseRecoveryPromotionError"
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readSchemaVersion(filePath: string, DatabaseClass: typeof Database) {
  const db = new DatabaseClass(filePath, { fileMustExist: true })
  try {
    const version = Number(db.pragma("user_version", { simple: true }))
    if (version <= latestSchemaVersion && !db.prepare(RECALL_HISTORY_QUERY).get()) {
      throw new Error("Backup does not contain a Recall match history")
    }
    return version
  } finally {
    db.close()
  }
}

/** Rehearse on a disposable copy before replacing any active history. */
export function prepareRecoveryCandidate(filePath: string, options: OpenDatabaseOptions = {}) {
  const DatabaseClass = options.DatabaseClass ?? Database
  const sourceSchemaVersion = readSchemaVersion(filePath, DatabaseClass)
  const staged = openDatabase(filePath, {
    DatabaseClass,
    now: options.now,
    backupBeforeMigration: false,
    journalMode: "DELETE",
  })
  staged.close()
  verifyMigratedCandidate(filePath, DatabaseClass)
  return sourceSchemaVersion
}

function verifyMigratedCandidate(filePath: string, DatabaseClass: typeof Database) {
  const db = new DatabaseClass(filePath, { readonly: true, fileMustExist: true })
  try {
    const version = Number(db.pragma("user_version", { simple: true }))
    if (version !== latestSchemaVersion) {
      throw new Error(
        `Recovered database stopped at schema v${version}; expected v${latestSchemaVersion}`,
      )
    }
    const quickCheck = db.pragma("quick_check", { simple: true })
    if (quickCheck !== "ok") {
      throw new Error(`Recovered database quick_check failed: ${String(quickCheck)}`)
    }
    const foreignKeyViolations = (db.pragma("foreign_key_check") as unknown[]).length
    if (foreignKeyViolations > 0) {
      throw new Error(
        `Recovered database has ${foreignKeyViolations} foreign-key violation(s)`,
      )
    }
  } finally {
    db.close()
  }
}

function reportAttempt(
  options: DatabaseRecoveryOptions,
  attempts: DatabaseRecoveryAttempt[],
  attempt: DatabaseRecoveryAttempt,
) {
  attempts.push(attempt)
  if (options.onAttempt) options.onAttempt(attempt)
  else console.warn(
    `[database-recovery] skipped ${attempt.sourcePath} during ${attempt.phase}: ` +
      attempt.message,
  )
}

function catalogRejectionAttempt(
  rejection: RecoveryBackupRejection,
): DatabaseRecoveryAttempt {
  return {
    sourcePath: rejection.filePath,
    phase: "catalog",
    message: rejection.reason,
  }
}

/**
 * Finds the newest independently verified backup that this build can open.
 * Each candidate is migrated in a disposable, self-contained copy before the
 * failed active generation is preserved and atomically replaced.
 */
function recoverDatabase(
  databasePath: string,
  options: DatabaseRecoveryOptions,
  triggerError?: unknown,
): RecoverySearch {
  const DatabaseClass = options.DatabaseClass ?? Database
  const now = options.now ?? Date.now
  const renameFile = options.renameFile ?? renameSync
  const attempts: DatabaseRecoveryAttempt[] = []
  const catalog = catalogRecoveryBackups(options.backupDir)

  for (const rejection of catalog.rejected) {
    reportAttempt(options, attempts, catalogRejectionAttempt(rejection))
  }

  for (const candidate of catalog.candidates) {
    const stagingPath = `${databasePath}.recovery-${process.pid}-${now()}`
    removeGeneration(stagingPath)
    let sourceSchemaVersion = candidate.schemaVersion
    try {
      assertStandaloneBackup(candidate.filePath)
      copyFileSync(candidate.filePath, stagingPath)
      verifyBackupCopy(candidate.filePath, stagingPath)
      sourceSchemaVersion = prepareRecoveryCandidate(stagingPath, { DatabaseClass, now })

      const recoveredAt = now()
      let replacement: { quarantinedPath: string; rollback(): void }
      try {
        replacement = replaceFailedGeneration(
          databasePath,
          stagingPath,
          recoveredAt,
          renameFile,
        )
      } catch (error) {
        throw new DatabaseRecoveryPromotionError(error)
      }

      return {
        publication: {
          recovery: {
            sourcePath: candidate.filePath,
            quarantinedPath: replacement.quarantinedPath,
            recoveredAt,
            sourceSchemaVersion: sourceSchemaVersion ?? latestSchemaVersion,
            targetSchemaVersion: latestSchemaVersion,
            triggerPhase: triggerError instanceof DatabaseStartupError
              ? triggerError.phase
              : undefined,
            rejectedCandidates: [...attempts],
          },
          rollback: replacement.rollback,
        },
        attempts,
      }
    } catch (error) {
      // Promotion failures are environmental and affect every candidate. The
      // original generation has already been rolled back, so stop immediately.
      if (error instanceof DatabaseRecoveryPromotionError) throw error
      if (error instanceof DatabaseStartupError && !error.recoverable &&
          error.phase !== "compatibility") {
        throw new Error(
          `Backup recovery could not continue during ${error.phase}: ${error.message}`,
          { cause: error },
        )
      }
      reportAttempt(options, attempts, {
        sourcePath: candidate.filePath,
        phase: error instanceof DatabaseStartupError ? error.phase : "validation",
        message: errorMessage(error),
      })
    } finally {
      removeGeneration(stagingPath)
    }
  }
  return { attempts }
}

/** Retained for callers that explicitly request a recovery attempt. */
export function recoverCorruptDatabase(
  databasePath: string,
  backupDir: string,
  options: OpenDatabaseOptions & Pick<
    DatabaseRecoveryOptions,
    "renameFile" | "onAttempt"
  > = {},
): DatabaseRecovery | undefined {
  return recoverDatabase(databasePath, { ...options, backupDir }).publication?.recovery
}

/**
 * Validates and migrates one user-selected backup in a disposable copy before
 * replacing a newer, incompatible active generation. The selected backup is
 * never modified, and the original active database remains recoverable until
 * the migrated replacement has been reopened successfully.
 */
export function restoreDatabaseFromSelectedBackup(
  databasePath: string,
  sourcePath: string,
  options: SelectedBackupRestoreOptions = {},
): RecoveredDatabase & { recovery: DatabaseRecovery } {
  const DatabaseClass = options.DatabaseClass ?? Database
  const now = options.now ?? Date.now
  const renameFile = options.renameFile ?? renameSync
  const restoredAt = now()
  const stagingPath = `${databasePath}.selected-recovery-${process.pid}-${restoredAt}`
  removeGeneration(stagingPath)

  let sourceSchemaVersion = 0
  let replacement: { quarantinedPath: string; rollback(): void } | undefined
  try {
    assertStandaloneBackup(sourcePath)
    copyFileSync(sourcePath, stagingPath)
    verifyBackupCopy(sourcePath, stagingPath)
    sourceSchemaVersion = prepareRecoveryCandidate(stagingPath, { DatabaseClass, now })

    try {
      replacement = replaceFailedGeneration(
        databasePath,
        stagingPath,
        restoredAt,
        renameFile,
      )
    } catch (error) {
      throw new DatabaseRecoveryPromotionError(error)
    }

    try {
      const database = openDatabase(databasePath, {
        DatabaseClass,
        now,
        backupDir: options.backupDir,
      })
      return {
        database,
        recovery: {
          sourcePath,
          quarantinedPath: replacement.quarantinedPath,
          recoveredAt: restoredAt,
          sourceSchemaVersion,
          targetSchemaVersion: latestSchemaVersion,
          triggerPhase: "compatibility",
          rejectedCandidates: [],
        },
      }
    } catch (reopenError) {
      try {
        replacement.rollback()
      } catch (rollbackError) {
        throw new AggregateError(
          [reopenError, rollbackError],
          "The selected backup could not be opened and the original could not be restored",
        )
      }
      throw new Error(
        `The selected backup could not be reopened; the original was restored: ` +
          errorMessage(reopenError),
        { cause: reopenError },
      )
    }
  } finally {
    removeGeneration(stagingPath)
  }
}

export function openDatabaseWithRecovery(
  databasePath: string,
  options: DatabaseRecoveryOptions,
): RecoveredDatabase {
  try {
    return { database: openDatabase(databasePath, options) }
  } catch (error) {
    if (!isRecoverableDatabaseStartupError(error)) throw error
    const search = recoverDatabase(databasePath, options, error)
    if (!search.publication) {
      throw new DatabaseRecoveryExhaustedError(error, search.attempts)
    }

    try {
      return {
        database: openDatabase(databasePath, options),
        recovery: search.publication.recovery,
      }
    } catch (reopenError) {
      try {
        search.publication.rollback()
      } catch (rollbackError) {
        throw new AggregateError(
          [reopenError, rollbackError],
          "The recovered database could not be opened and the original could not be restored",
        )
      }
      throw new Error(
        `The recovered database could not be reopened; the original was restored: ` +
          errorMessage(reopenError),
        { cause: reopenError },
      )
    }
  }
}
