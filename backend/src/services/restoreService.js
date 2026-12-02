const { RestoreRecoveryJournal, recoveryDataDirectory, syncDirectory, syncFile } = require('./restoreRecoveryJournal');
const { replayRestoreAudit, replayBackupHistory } = require('./restoreAuditHistory');
const workflowBackup = require('./workflowBackup');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const { createReadStream, createWriteStream, constants: fsConstants } = require('fs');
const { spawnAsync, spawnToFile, spawnFromFile, spawnFromStream } = require('../utils/safeExec');
const { db } = require('../database/db');
const knexConfig = require('../../knexfile');
const logger = require('../utils/logger');
const backupManifest = require('./backupManifest');
const S3StorageAdapter = require('./storage/s3Storage');
const { formatBoolean } = require('../utils/dbCompat');
const { nextSessionCutoff, invalidateSessionsIssuedSoFar } = require('../utils/sessionCutoff');

// A manifest is attacker-influenceable (hand-crafted backup). Reject any
// entry path that would resolve OUTSIDE its intended base directory
// (traversal / absolute path) before any fs write. The target may not exist
// yet, so resolve rather than realpath (GHSA-fm58).
function pathEscapes(baseDir, candidate) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return !rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

// GHSA-xfvx: `manifest.database.backup_file` is just as attacker-influenceable
// as the file-manifest entries `pathEscapes` guards above (hand-crafted or
// tampered backup manifest) — an absolute path or a `..`-laden relative one
// must not be allowed to point the SQLite/PG restore at an arbitrary file on
// disk. Resolve the SAME operator-configured backup roots that
// `adminRestore.js`'s `checkRestorePathsAllowed` (GHSA-fw4c) enforces for the
// top-level `source`/`manifestPath` request fields, plus the already-trusted
// `backupPath` this restore run resolved to (always included, so this never
// fails open even when no backup_destination_path/backup_manifest_path is
// configured yet).
async function getConfiguredBackupRoots(trustedRoot) {
  const roots = [];
  if (trustedRoot) roots.push(trustedRoot);
  try {
    const rows = await db('app_settings')
      .whereIn('setting_key', ['backup_destination_path', 'backup_manifest_path', 'database_backup_destination_path'])
      .select('setting_value');
    for (const row of rows) {
      let value;
      try { value = JSON.parse(row.setting_value); } catch (_) { value = row.setting_value; }
      if (value) roots.push(value);
    }
  } catch (_) {
    // best effort — fall through to whatever roots we already have
  }
  for (const extra of (process.env.RESTORE_ALLOWED_ROOTS || '').split(':')) {
    if (extra.trim()) roots.push(extra.trim());
  }
  return roots.map((r) => path.resolve(r));
}

function isContainedInRoots(candidate, resolvedRoots) {
  const resolved = path.resolve(candidate);
  return resolvedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep)
  );
}

async function getRealRoots(roots) {
  const resolved = [];
  for (const root of roots) {
    try {
      resolved.push(await fs.realpath(root));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return resolved;
}

function isContainedInRealRoots(candidate, realRoots) {
  const resolved = path.resolve(candidate);
  return realRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
}

function localDataError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// sqlite3's `.restore`/`.backup` are dot-commands parsed by sqlite3's OWN
// tokenizer, not the shell — spawn()'s argv separation (shell: false) does
// NOT protect against a single quote embedded in the path breaking out of
// the `.restore '<path>'` argument, since the whole `.restore '<path>'`
// string is one argv element that sqlite3 re-parses itself. sqlite3 offers
// no parameterized dot-command form, so constrain the path to a
// conservative safe charset before it is ever interpolated (GHSA-xfvx).
const SAFE_SQLITE_PATH_RE = /^[A-Za-z0-9._/-]+$/;
function assertSafeSqlitePath(p) {
  if (typeof p !== 'string' || !SAFE_SQLITE_PATH_RE.test(p)) {
    throw new Error(`Refusing to run sqlite3 against an unsafe path: ${p}`);
  }
}

// pg_dump 17+ emits this default even when dumping a PostgreSQL 16 server.
// Match only the standard plain-dump header and setting sequence; a literal
// line in COPY data, a function body or user SQL must be replayed verbatim.
const PG_DUMP_TRANSACTION_TIMEOUT = /^(--\r?\n-- PostgreSQL database dump\r?\n--\r?\n(?:\r?\n|\\restrict [A-Za-z0-9]+\r?\n|-- Dumped (?:from database|by pg_dump) version [^\r\n]+\r?\n)*SET statement_timeout = 0;\r?\nSET lock_timeout = 0;\r?\nSET idle_in_transaction_session_timeout = 0;\r?\n)(SET transaction_timeout = 0;\r?\n)(?=SET client_encoding = )/;

async function readPostgresDumpTimeoutRange(sqlFile) {
  const file = await fs.open(sqlFile, 'r');
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const match = PG_DUMP_TRANSACTION_TIMEOUT.exec(buffer.subarray(0, bytesRead).toString('latin1'));
    return match ? { start: match[1].length, end: match[0].length } : null;
  } finally {
    await file.close();
  }
}

function postgresDumpWithoutTimeout(sqlFile, range) {
  return Readable.from((async function* () {
    yield* createReadStream(sqlFile, { end: range.start - 1 });
    yield* createReadStream(sqlFile, { start: range.end });
  })(), { objectMode: false });
}

// The manifest records the SHA-256 of the database dump file it points at
// (database.checksum, taken after compression). Per-file checksums were
// verified on download and restore, but the dump itself never was, so a dump
// swapped or truncated in the backup store was still replayed as SQL. A keyed
// manifest covers this checksum, which makes the check meaningful against a
// tampered store. Manifests written before the checksum existed carry none:
// they restore with a warning, or are refused when the operator requires keyed
// manifests (BACKUP_MANIFEST_REQUIRE_KEYED), since there is nothing to verify.
async function verifyDatabaseDumpChecksum(dumpPath, expectedChecksum, warn = () => {}) {
  const expected = typeof expectedChecksum === 'string' ? expectedChecksum.trim().toLowerCase() : '';
  if (!expected) {
    if (/^(1|true|yes)$/i.test(String(process.env.BACKUP_MANIFEST_REQUIRE_KEYED || ''))) {
      throw new Error(
        'The backup manifest records no checksum for the database dump, so it cannot be verified. ' +
        'Refusing to restore because BACKUP_MANIFEST_REQUIRE_KEYED is set.'
      );
    }
    warn('Backup manifest records no database dump checksum; the dump was restored without verification');
    return { verified: false };
  }
  const actual = await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    createReadStream(dumpPath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
  if (actual !== expected) {
    throw new Error(
      'The database dump does not match the checksum recorded in the backup manifest. ' +
      'The file was changed or damaged after the backup was taken; refusing to restore it.'
    );
  }
  return { verified: true };
}

// `restore_max_file_size_mb` (restore settings, default from migration 032)
// is the per-object ceiling for everything a restore copies or downloads. A
// manifest size is only a first filter: the object actually read is measured
// too, before (stat / HeadObject) and while (byte counter) it is written, so
// a backup object swapped for a larger one cannot fill the staging or live
// volume before its checksum is ever compared.
const DEFAULT_RESTORE_MAX_FILE_MB = 5000;
async function getRestoreMaxFileBytes() {
  let mb = DEFAULT_RESTORE_MAX_FILE_MB;
  try {
    const row = await db('app_settings')
      .where({ setting_key: 'restore_max_file_size_mb', setting_type: 'restore' })
      .first();
    if (row && row.setting_value != null) {
      let raw = row.setting_value;
      try { raw = JSON.parse(raw); } catch (_) { /* plain string */ }
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) mb = n;
    }
  } catch (_) {
    // settings table unavailable (fresh install): keep the default
  }
  return Math.floor(mb * 1024 * 1024);
}

// A manifest is also the only place the restore learns how big an object is
// supposed to be; a backup store can lie about both. The manifest is read
// whole into memory by loadManifest(), so bound it separately and tightly.
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

async function hasGzipHeader(filename) {
  const handle = await fs.open(filename, 'r');
  try {
    const header = Buffer.alloc(2);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return bytesRead === 2 && header[0] === 0x1f && header[1] === 0x8b;
  } finally {
    await handle.close();
  }
}

// Pipe `source` into `targetPath`, failing the moment more than `maxBytes`
// arrive. pipeline() destroys the source on error; the partial output is
// removed so nothing oversized is left behind.
async function writeBounded(source, targetPath, maxBytes, label, onProgress) {
  let seen = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > maxBytes) {
        return cb(new Error(`${label} exceeds the restore size limit of ${maxBytes} bytes`));
      }
      if (onProgress) onProgress(seen);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(source, limiter, createWriteStream(targetPath));
  } catch (err) {
    await fs.unlink(targetPath).catch(() => {});
    throw err;
  }
}

// HeadObject first so an object the store reports as oversized is refused
// before a byte is fetched; the counter in writeBounded covers a body that
// is longer than its declared ContentLength.
async function downloadS3ObjectBounded(s3Client, key, localPath, maxBytes, { label, expectedSize, onProgress } = {}) {
  const what = label || key;
  if (Number.isFinite(Number(expectedSize)) && Number(expectedSize) > maxBytes) {
    throw new Error(`${what} is recorded at ${expectedSize} bytes, above the restore size limit of ${maxBytes} bytes`);
  }
  const head = await s3Client.getMetadata(key);
  const contentLength = Number(head && head.ContentLength);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${what} is ${contentLength} bytes in the backup store, above the restore size limit of ${maxBytes} bytes`);
  }
  await fs.mkdir(path.dirname(localPath), { recursive: true });
  const body = await s3Client.downloadStream(key);
  await writeBounded(body, localPath, maxBytes, what,
    onProgress ? (loaded) => onProgress(loaded, contentLength) : undefined);
}

// Open a manifest entry under the backup root for copying. A hostile backup
// tree can place a symlink at a manifest path, and access()/copyFile() would
// follow it and copy any backend-readable file into managed storage. lstat
// refuses a link or any non-regular leaf, realpath refuses a linked parent
// that leaves the (real) backup root, and the copy reads from a descriptor
// opened O_NOFOLLOW so a swap after the check cannot redirect it.
async function openRestoreSource(realBackupRoot, relPath, maxBytes) {
  const sourcePath = path.join(realBackupRoot, relPath);
  const linkStat = await fs.lstat(sourcePath);
  if (!linkStat.isFile()) {
    throw new Error(linkStat.isSymbolicLink() ? 'source is a symbolic link' : 'source is not a regular file');
  }
  const realSource = await fs.realpath(sourcePath);
  if (pathEscapes(realBackupRoot, realSource)) {
    throw new Error('source resolves outside the backup root');
  }
  if (linkStat.size > maxBytes) {
    throw new Error(`source is ${linkStat.size} bytes, above the restore size limit of ${maxBytes} bytes`);
  }
  const noFollow = fsConstants.O_NOFOLLOW || 0;
  const handle = await fs.open(sourcePath, fsConstants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('source changed while being restored');
    }
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
  return handle;
}

// GHSA-xfvx: the layered candidate resolution for `manifest.database.backup_file`
// (see performDatabaseRestore), factored out so the containment rule can be
// pinned directly in tests without exercising the surrounding DB-swap/spawn
// side effects. `warn` is an optional `(msg, meta) => void` logger hook.
async function resolveContainedDbBackupCandidates(backupPath, dbBackupFile, warn) {
  const allowedRoots = await getConfiguredBackupRoots(backupPath);
  const rawCandidates = [
    // (1) Honour absolute paths recorded by the dumper.
    path.isAbsolute(dbBackupFile) ? dbBackupFile : null,
    // (2) Relative-to-backupPath as-stored (no basename munging).
    path.join(backupPath, dbBackupFile),
    // (3) Legacy reconstruct. Inherently safe: path.basename() strips any
    // directory component, so this candidate can never escape backupPath.
    path.join(backupPath, 'database', path.basename(dbBackupFile)),
    // Some installs keep database snapshots directly in a dedicated database
    // backup root instead of a `database/` subdirectory.
    path.join(backupPath, path.basename(dbBackupFile)),
  ].filter(Boolean);

  return rawCandidates.filter((candidate) => {
    const contained = isContainedInRoots(candidate, allowedRoots);
    if (!contained && warn) {
      warn('Refusing database backup candidate outside configured backup roots', {
        candidate, dbBackupFile,
      });
    }
    return contained;
  });
}

async function resolveExistingContainedDbBackupPath(backupPath, dbBackupFile, warn) {
  const candidates = await resolveContainedDbBackupCandidates(backupPath, dbBackupFile, warn);
  const realAllowedRoots = await getRealRoots(await getConfiguredBackupRoots(backupPath));
  for (const candidate of candidates) {
    try {
      const stats = await fs.lstat(candidate);
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      const realCandidate = await fs.realpath(candidate);
      if (isContainedInRealRoots(realCandidate, realAllowedRoots)) return candidate;
    } catch (_) {
      // Try the next legacy-compatible location; the final error stays path-free.
    }
  }
  return null;
}
const { formatBytes } = require('../utils/formatBytes');
const os = require('os');

/**
 * Restore Service with Extreme Safety Measures
 *
 * This service handles restoration of backups with multiple safety checks,
 * validation, and rollback capabilities. It prioritizes data safety over speed.
 *
 * Features:
 * - Pre-restore validation and integrity checks
 * - Automatic pre-restore backup creation
 * - Atomic operations where possible
 * - Comprehensive rollback capability
 * - Detailed logging of every action
 * - Dry-run mode for testing
 * - Multiple restore options (full, database-only, files-only)
 * - S3 support with resume capability
 * - Post-restore verification
 *
 * @class RestoreService
 */
class RestoreService {
  constructor() {
    this.isRunning = false;
    this.currentProgress = null;
    this.restoreLog = [];
    this.preRestoreBackupPath = null;
    // Snapshot of operator-meta settings (e.g. `restore_allow_force`)
    // captured by performDatabaseRestore BEFORE the DROP DATABASE.
    // Drained by restore() AFTER post-restore verification passes so
    // the replay doesn't inflate the row-count check. Reset per run
    // via beforeRestore() to keep state from leaking across calls.
    this.preservedMetaSnapshot = [];
    this.dbType = knexConfig.client === 'pg' ? 'postgresql' : 'sqlite';
    this.tempDir = path.join(os.tmpdir(), 'picpeak-restore');
    this.createdRestoreFiles = new Map();
    this.createdRestoreDirs = new Map();
    this.overwrittenRestoreFiles = new Set();
    this.recoveryStages = [];
    this.recoveryJournal = new RestoreRecoveryJournal(recoveryDataDirectory(knexConfig));
    this.recoveryState = null;
  }

  databaseRecoveryTarget() {
    const { filename, host, port, database } = knexConfig.connection;
    return this.dbType === 'sqlite'
      ? { type: this.dbType, filename: path.resolve(filename) }
      : { type: this.dbType, host, port: Number(port), database };
  }

  async saveRecoveryState(update) {
    const state = { ...this.recoveryState, ...update };
    await this.recoveryJournal.write(state);
    this.recoveryState = state;
  }

  async recordRestoreMutation(type, target, stats) {
    if (type === 'database' && this.restoreDatabaseTouched) return;
    if (type === 'overwrite' && this.overwrittenRestoreFiles.has(target)) return;
    if (this.recoveryState) {
      const entry = { type, target, dev: stats?.dev, ino: stats?.ino };
      await this.recoveryJournal.append(this.recoveryState, entry);
    }
    if (type === 'database') this.restoreDatabaseTouched = true;
    else this.restoreFilesTouched = true;
    if (type === 'overwrite') this.overwrittenRestoreFiles.add(target);
  }

  async createRestoreStage(parent) {
    if (!this.recoveryState) return fs.mkdtemp(path.join(parent, '.picflow-restore-'));
    const stage = path.join(parent, `.picflow-restore-${this.recoveryState.id}-${crypto.randomUUID()}`);
    await this.recordRestoreMutation('stage', stage);
    await fs.mkdir(stage, { mode: 0o700 });
    return stage;
  }

  async hasUnfinishedRestore() {
    return (await this.recoveryJournal.read())?.phase === 'active';
  }

  async recoverInterruptedRestore() {
    const state = await this.recoveryJournal.read();
    if (!state) return false;
    if (JSON.stringify(state.databaseTarget) !== JSON.stringify(this.databaseRecoveryTarget())) {
      throw new Error('Database target changed since the interrupted restore; leaving the safety backup untouched');
    }
    this.recoveryState = state;
    this.restoreLog = [];
    this.preRestoreBackupPath = state.backupPath;
    this.rollbackStorageRoot = state.storageRoot;
    if (state.phase === 'active') {
      const entries = await this.recoveryJournal.entries(state);
      this.restoreDatabaseTouched = entries.some(entry => entry.type === 'database');
      this.restoreFilesTouched = entries.some(entry => entry.type !== 'database');
      const touched = this.restoreDatabaseTouched || this.restoreFilesTouched;
      if (touched && !state.backupPath) {
        throw new Error('恢复已中断且没有恢复前安全备份，请人工恢复数据后再启动 Picflow');
      }
      // Rebuild the exact create ledger before replaying either backup.
      this.recoveryStages = [];
      this.overwrittenRestoreFiles.clear();
      this.createdRestoreFiles.clear();
      this.createdRestoreDirs.clear();
      for (const entry of entries) {
        if (!['file', 'directory', 'stage', 'overwrite'].includes(entry.type)) continue;
        if (!state.storageRoot || pathEscapes(state.storageRoot, entry.target)) {
          throw new Error('Restore recovery journal contains a path outside storage');
        }
        if (entry.type === 'file') {
          const identities = this.createdRestoreFiles.get(entry.target) || [];
          this.createdRestoreFiles.set(entry.target, [...identities, entry]);
        }
        if (entry.type === 'directory') this.createdRestoreDirs.set(entry.target, entry);
        if (entry.type === 'overwrite') this.overwrittenRestoreFiles.add(entry.target);
        if (entry.type === 'stage') this.recoveryStages.push(entry.target);
      }
      if (touched) {
        await this.attemptRollback(state.backupPath);
        if (state.workflow) await workflowBackup.restore(state.workflow.state, state.workflow);
      }
      // The safety database includes the running restore record. Keep the
      // reason visible after restart, including files-only interruptions.
      await db('restore_runs').where({ id: state.runId, status: 'running' }).update({
        completed_at: new Date(),
        status: 'failed',
        error_message: touched ? '恢复因服务中断而停止，已自动回滚' : '恢复因服务中断而停止，未修改恢复目标',
        was_rollback_attempted: touched,
        pre_restore_backup_path: state.backupPath || null,
        restore_log: JSON.stringify(this.restoreLog),
      });
      await this.saveRecoveryState({ phase: touched ? 'rolled-back' : 'unchanged' });
    }
    if (state.workflow) await workflowBackup.release(state.workflow);
    await this.recoveryJournal.clear(this.recoveryState);
    this.recoveryState = null;
    this.log('info', 'Interrupted restore recovery completed');
    return true;
  }

  /**
   * Main restore method with comprehensive safety checks
   *
   * @param {Object} options - Restore options
   * @param {string} options.source - Backup source (file path or S3 URL)
   * @param {string} options.manifestPath - Path to backup manifest
   * @param {string} options.restoreType - 'full', 'database', or 'files'
   * @param {boolean} options.dryRun - If true, performs validation only
   * @param {boolean} options.skipPreBackup - Skip automatic pre-restore backup (dangerous!)
   * @param {boolean} options.force - Force restore even with warnings (dangerous!)
   * @param {Object} options.s3Config - S3 configuration for S3-based backups
   * @returns {Promise<Object>} - Restore result
   */
  async restore(options) {
    if (this.isRunning) {
      throw new Error('Restore operation already in progress');
    }

    this.isRunning = true;
    try {
      if (await this.recoveryJournal.read()) {
        throw new Error('上一项恢复尚未完成，请先重启 Picflow 以继续恢复');
      }
    } catch (error) {
      this.isRunning = false;
      throw error;
    }
    this.recoveryState = null;
    this.restoreLog = [];
    this.preRestoreBackupPath = null; // Never reuse a safety backup from an earlier run.
    this.preservedMetaSnapshot = [];  // reset per run
    this.restoreDatabaseTouched = false;
    this.restoreFilesTouched = false;
    this.createdRestoreFiles.clear();
    this.createdRestoreDirs.clear();
    this.rollbackStorageRoot = null;
    this.recoveryStages = [];
    this.overwrittenRestoreFiles.clear();
    const startTime = new Date();
    let restoreRun = null;
    let auditBeforeRestore = [];
    let backupsBeforeRestore = [];
    let workflowCheckpoint = null;
    let workflowCompleted = false;
    let completedResponse = null;
    let workflowRecoverySafe = true;
    let rollbackSucceeded = false;

    try {
      // Validate options
      this.validateRestoreOptions(options);
      this.log('info', 'Starting restore operation', { options: this.sanitizeOptions(options) });

      // Create restore run record
      const result = await db('restore_runs').insert({
        started_at: startTime,
        status: 'running',
        restore_type: options.restoreType,
        source: options.source,
        manifest_path: options.manifestPath,
        is_dry_run: options.dryRun || false
      }).returning('id');
      const runId = Array.isArray(result) ? (result[0]?.id || result[0]) : result;

      restoreRun = { id: runId };

      // Step 1: Load and validate manifest
      this.updateProgress('Loading and validating manifest...');
      const manifest = await this.loadAndValidateManifest(options.manifestPath, options.s3Config);
      if (['full', 'database'].includes(options.restoreType) && workflowBackup.isConfigured() && !manifest.metadata?.workflow_state) {
        throw new Error('该旧备份不包含精修状态，不能在已配置 Bridge 的环境中恢复数据库；请使用包含精修状态的完整备份');
      }
      this.log('info', 'Manifest loaded and validated', {
        backupId: manifest.backup.id,
        backupType: manifest.backup.type,
        backupTime: manifest.backup.timestamp
      });

      // Step 2: Pre-restore validation
      this.updateProgress('Performing pre-restore validation...');
      const validation = await this.performPreRestoreValidation(manifest, options);

      if (!validation.isValid && !options.force) {
        const error = new Error(`Pre-restore validation failed: ${validation.errors.join(', ')}`);
        if (validation.errorCode) error.code = validation.errorCode;
        throw error;
      }

      if (validation.warnings.length > 0) {
        this.log('warn', 'Pre-restore validation warnings', { warnings: validation.warnings });
        // Only block actual restores (not dry runs/validations) on warnings
        if (!options.force && !options.dryRun && !validation.warnings.every(warning =>
          Array.isArray(options.acknowledgedWarnings) && options.acknowledgedWarnings.includes(warning))) {
          throw new Error(`Restore blocked due to warnings (use force to override): ${validation.warnings.join(', ')}`);
        }
      }

      // Step 3: Check disk space
      this.updateProgress('Checking available disk space...');
      const spaceCheck = await this.checkDiskSpace(manifest, options);
      if (!spaceCheck.hasEnoughSpace) {
        throw new Error(`Insufficient disk space. Required: ${spaceCheck.requiredFormatted}, Available: ${spaceCheck.availableFormatted}`);
      }

      // Dry run mode - stop here after validation
      if (options.dryRun) {
        this.log('info', 'Dry run completed successfully');

        await db('restore_runs').where('id', runId).update({
          completed_at: new Date(),
          status: 'completed',
          statistics: JSON.stringify({
            dryRun: true,
            validation,
            spaceCheck,
            manifest: {
              backupId: manifest.backup.id,
              fileCount: manifest.files.count,
              totalSize: manifest.files.total_size
            }
          })
        });

        return {
          success: true,
          dryRun: true,
          validation,
          spaceCheck,
          logs: this.restoreLog
        };
      }

      await this.saveRecoveryState({
        version: 1, id: crypto.randomUUID(), phase: 'active', runId,
        databaseTarget: this.databaseRecoveryTarget(),
      });

      if (['full', 'database'].includes(options.restoreType) && manifest.metadata?.workflow_state) {
        workflowCheckpoint = await workflowBackup.checkpoint('restore',
          workflow => this.saveRecoveryState({ workflow }));
        if (!workflowCheckpoint) throw new Error('该备份包含精修状态，请先配置 Bridge 后恢复');
      }
      // Step 4: Create pre-restore backup (unless explicitly skipped)
      if (!options.skipPreBackup) {
        this.updateProgress('Creating pre-restore safety backup...');
        this.preRestoreBackupPath = await this.createPreRestoreBackup(options);
        await this.saveRecoveryState({
          backupPath: this.preRestoreBackupPath, storageRoot: this.rollbackStorageRoot,
        });
        this.log('info', 'Pre-restore backup created', { path: this.preRestoreBackupPath });
      } else {
        this.log('warn', 'Pre-restore backup skipped at user request');
      }

      // Step 5: Download backup if from S3, or resolve the local root.
      //
      // The wizard passes `options.source = 'local'` (the SOURCE TYPE
      // string) — not a path. The old code assigned that string to
      // `localBackupPath` verbatim and every downstream `path.join(...)`
      // ended up with junk like `local/database/<file>.sql.gz`. Caused
      // the disaster-recovery restore flow to fail with
      // `Database backup file not found: local/database/...` even when
      // the manifest recorded the correct absolute path AND the file
      // existed at exactly that path on disk.
      //
      // Resolve a local run to its immutable snapshot directory when the
      // manifest names one. Legacy manifests keep using the configured root.
      let localBackupPath = options.source;
      if (options.source === 'local') {
        try {
          const row = await db('app_settings')
            .where('setting_key', 'backup_destination_path')
            .first();
          if (row?.setting_value) {
            let parsed;
            try { parsed = JSON.parse(row.setting_value); } catch (_) { parsed = row.setting_value; }
            if (parsed) localBackupPath = parsed;
          }
        } catch (err) {
          this.log('warn', `Could not resolve backup_destination_path: ${err.message}`);
        }
        if (localBackupPath === 'local') {
          localBackupPath = path.join(process.env.STORAGE_PATH || path.join(__dirname, '../../../storage'), 'backups');
        }
        const manifestPath = manifest?.backup?.path;
        if (typeof manifestPath === 'string' && manifestPath.trim() && !manifestPath.startsWith('s3://')) {
          const configuredRoot = path.resolve(localBackupPath);
          let candidate;
          if (path.isAbsolute(manifestPath)) {
            candidate = path.resolve(manifestPath);
            const allowedRoots = await getConfiguredBackupRoots(configuredRoot);
            if (!isContainedInRoots(candidate, allowedRoots)) candidate = configuredRoot;
          } else {
            if (path.posix.isAbsolute(manifestPath) || manifestPath.split(/[\\/]/).some((part) => part === '..')) {
              throw new Error('Backup manifest contains an unsafe snapshot path');
            }
            candidate = path.resolve(configuredRoot, manifestPath || '.');
          }
          const allowedRoots = await getConfiguredBackupRoots(configuredRoot);
          if (!isContainedInRoots(candidate, allowedRoots)) {
            throw new Error('Backup snapshot path is outside configured backup locations');
          }
          localBackupPath = candidate;
        }
      } else if (options.source.startsWith('s3://')) {
        this.updateProgress('Downloading backup from S3...');
        localBackupPath = await this.downloadFromS3(options.source, manifest, options);
      }

      // Once database replacement begins, resuming Bridge requires either
      // a complete joint restore or a complete joint rollback.
      if (workflowCheckpoint) workflowRecoverySafe = false;
      auditBeforeRestore = await db('restore_runs').select('*');
      backupsBeforeRestore = await db('backup_runs').select('*');
      // Step 6: Perform the actual restore based on type
      let restoreResult;
      switch (options.restoreType) {
      case 'full':
        restoreResult = await this.performFullRestore(localBackupPath, manifest, options);
        break;
      case 'database':
        restoreResult = await this.performDatabaseRestore(localBackupPath, manifest, options);
        break;
      case 'files':
        restoreResult = await this.performFilesRestore(localBackupPath, manifest);
        break;
      default:
        throw new Error(`Unknown restore type: ${options.restoreType}`);
      }

      // Step 7: Post-restore verification
      this.updateProgress('Performing post-restore verification...');
      const verification = await this.performPostRestoreVerification(manifest, options);

      if (!verification.isValid) {
        this.log('error', 'Post-restore verification failed', { errors: verification.errors });
        // The catch below performs the joint rollback once.
        throw new Error(`Post-restore verification failed: ${verification.errors.join(', ')}`);
      }

      // Step 7a: every admin, customer and gallery JWT issued before the
      // identity tables were replaced must stop authenticating — a numeric
      // id in an old token may now name a different or re-enabled principal.
      // Same cutoff the portable import stamps (sessionCutoff.js). Written
      // AFTER verification, like the meta replay below: on a backup that
      // predates the setting the upsert inserts an app_settings row, which
      // would put the table one over the manifest's row count and fail a
      // valid restore. A failed verification rolls back, and attemptRollback
      // stamps the cutoff itself.
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        await invalidateSessionsIssuedSoFar();
        this.log('info', 'Sessions issued before the restore invalidated');
      }

      // Step 7b: Replay operator-meta settings AFTER verification.
      //
      // `performDatabaseRestore` stashed the pre-DROP snapshot of
      // operator-meta keys on `this.preservedMetaSnapshot`. We drain
      // it here, AFTER verification has already confirmed the
      // restored DB matches the backup's row counts. Running this
      // upsert sequence here instead of inside performDatabaseRestore
      // (where it used to live) prevents the replay from inflating
      // the post-restore row count and tripping the verification
      // check — see the round-3 PR #596 notes for the full story.
      //
      // UPSERT by setting_key: if the backup had the same key with a
      // different value, we overwrite; if the row doesn't exist in
      // the backup, we insert. Either way the operator's pre-restore
      // policy survives. SQLite branch leaves the snapshot empty so
      // this block is a no-op there.
      if (this.preservedMetaSnapshot && this.preservedMetaSnapshot.length > 0) {
        try {
          for (const row of this.preservedMetaSnapshot) {
            await db('app_settings')
              .insert({
                setting_key: row.setting_key,
                setting_value: row.setting_value,
                setting_type: row.setting_type || 'restore',
                updated_at: new Date(),
              })
              .onConflict('setting_key')
              .merge({
                setting_value: row.setting_value,
                updated_at: new Date(),
              });
          }
          this.log('info', `Replayed ${this.preservedMetaSnapshot.length} restore-meta setting(s) post-verification`);
        } catch (err) {
          this.log('warn', `Could not replay restore-meta settings (admin may need to re-set them): ${err.message}`);
        }
      }

      // Step 7c: Apply any post-backup migrations to the restored DB.
      //
      // The backup carries the schema state of whatever migrations had
      // been applied at backup time. If the running image is NEWER —
      // because the admin upgraded picpeak between when the backup
      // was taken and when they restored — the restored DB ends up
      // mismatched against the running code: queries fail, new
      // columns are missing, new tables don't exist.
      //
      // Previously the comment said "deferred to next container
      // restart" — but that left the running process serving a
      // mismatched schema until the operator manually restarted.
      // Not acceptable per the "backup must restore completely even
      // when new features have been added in the meantime" contract.
      //
      // Implementation: shell out to `npm run migrate:safe`, which is
      // the EXACT script wait-for-db.sh runs on boot. Running it as a
      // subprocess means no risk to our reinit'd pool (subprocess gets
      // its own knex instance, destroys it on exit; our parent pool
      // is untouched). Idempotent — migrations already applied are
      // tracked in the restored `migrations` table and get skipped.
      //
      // Failure is non-fatal: the restore data itself is in place,
      // and the next container restart's wait-for-db.sh will retry.
      // Surfacing the error gives the operator a chance to investigate
      // proactively rather than discovering it on the next 500 from
      // a missing column.
      try {
        this.log('info', 'Applying post-restore migrations to restored database...');
        this.updateProgress('Applying any post-backup migrations...');
        const backendRoot = path.join(__dirname, '..', '..');
        // Invoked via node directly — the runtime image ships no npm
        // (see Dockerfile), and an ENOENT here would be swallowed by the
        // non-fatal catch below, silently skipping post-restore migrations.
        const { stderr } = await spawnAsync('node', ['migrations/run-migrations-safe.js'], {
          cwd: backendRoot,
          env: { ...process.env },
        });
        if (stderr && stderr.trim()) {
          this.log('info', `Post-restore migrate:safe stderr: ${stderr.slice(0, 500)}`);
        }
        this.log('info', 'Post-restore migrations applied');
      } catch (migErr) {
        this.log('warn',
          'Post-restore migrate:safe failed — restore data is in place but the schema may lag the running image. ' +
          `A container restart will retry via wait-for-db.sh. Error: ${migErr.message}`);
      }

      // Documents the source read from its legacy root (<cwd>/storage) were
      // backed up under a storage-relative path; point their rows at it once
      // both the rows and the files are back (legacyStoredFiles.js).
      // After the migrations, which leave these outside-root values alone.
      // Every restore type: a database restore followed by a separate files
      // restore only has both halves in place after the second one.
      if (manifest.metadata && manifest.metadata.stored_path_map) {
        try {
          const { applyStoredPathMap, holdsBytes } = require('../utils/legacyStoredFiles');
          const { getStoragePath } = require('../config/storage');
          const root = getStoragePath();
          const sums = manifest.metadata.stored_path_sha256 || {};
          // Only where the backed-up bytes are actually there: after a partial
          // restore a different file may sit at the mapped path.
          // A files-only restore leaves the live rows: those are
          // moved only when the document they name is gone.
          const updated = await applyStoredPathMap(db, manifest.metadata.stored_path_map,
            (rel) => holdsBytes(path.join(root, ...rel.split('/')), sums[rel]),
            { onlyUnreadable: !['full', 'database'].includes(options.restoreType) });
          if (updated) this.log('info', `Pointed ${updated} restored document path(s) at their backed-up location`);
        } catch (err) {
          this.log('warn', `Updating restored document paths failed: ${err.message}`);
        }
      }

      if (workflowCheckpoint) {
        await workflowBackup.restore(manifest.metadata.workflow_state, workflowCheckpoint);
      }
      // Step 8: Clean up temporary files
      if (options.source.startsWith('s3://') && localBackupPath !== options.source) {
        await fs.rm(localBackupPath, { recursive: true, force: true }).catch(err =>
          this.log('warn', 'Failed to clean up downloaded backup staging directory', { error: err.message })
        );
      }

      // Calculate duration
      const endTime = new Date();
      const durationSeconds = Math.round((endTime - startTime) / 1000);

      // Database replacement can remove this operation or reuse its old ID.
      await replayBackupHistory(db, backupsBeforeRestore);
      restoreRun.id = await replayRestoreAudit(db, auditBeforeRestore, restoreRun.id);
      // Update restore run record
      await db('restore_runs').where('id', restoreRun.id).update({
        completed_at: endTime,
        status: 'completed',
        // Default for the column is `false`. Without this line, every
        // SUCCESSFUL restore ends up with `status='completed',
        // was_successful=false` — which the BackupDashboard "last
        // successful restore" widget then filters out, and any future
        // audit query that gates on was_successful misses the row
        // entirely. Cosmetic but enough to mislead an operator
        // scanning restore history. Catches Ralf 2026-06-01 + maintainer
        // PR #596 review note about the cosmetic.
        was_successful: true,
        duration_seconds: durationSeconds,
        restore_log: JSON.stringify(this.restoreLog),
        pre_restore_backup_path: this.preRestoreBackupPath,
        statistics: JSON.stringify({
          ...restoreResult,
          verification,
          durationSeconds
        })
      });

      this.log('info', 'Restore completed successfully', {
        duration: `${durationSeconds}s`,
        result: restoreResult
      });

      await this.saveRecoveryState({ phase: 'committed' });
      workflowCompleted = true;
      completedResponse = {
        success: true,
        workflow_sync_paused: false,
        warnings: [],
        duration: durationSeconds,
        result: restoreResult,
        verification,
        preRestoreBackup: this.preRestoreBackupPath,
        logs: this.restoreLog
      };
      return completedResponse;

    } catch (error) {
      this.log('error', 'Restore failed', { error: error.message, stack: error.stack });

      // Always attempt rollback when a pre-restore backup exists.
      // Historically rollback was only triggered when post-restore
      // verification failed (inside the try block) — anything that
      // threw earlier (path-resolution bugs, pg_restore failure, file
      // copy errors) left the destination half-clobbered and forced
      // the admin to do another reset-from-volume cycle before the
      // next attempt could be honest. Fixing the rollback here closes
      // the "every failed restore makes the next one worse" footgun.
      let rollbackAttempted = false;
      let rollbackError = null;
      let databaseRollbackSucceeded = false;
      let workflowRollbackError = null;
      if (this.preRestoreBackupPath && (this.restoreDatabaseTouched || this.restoreFilesTouched)) {
        rollbackAttempted = true;
        try {
          this.log('info', 'Attempting rollback from pre-restore safety backup', {
            path: this.preRestoreBackupPath,
          });
          await this.attemptRollback(this.preRestoreBackupPath);
          rollbackSucceeded = true;
          this.log('info', 'Rollback completed');
        } catch (rbErr) {
          rollbackError = rbErr.message;
          databaseRollbackSucceeded = rbErr.rollbackResults?.database === 'succeeded';
          this.log('error', 'Rollback FAILED — install may be in a partial state',
            { error: rbErr.message, stack: rbErr.stack });
        }
      } else if (this.restoreDatabaseTouched || this.restoreFilesTouched) {
        this.log('warn', 'No pre-restore backup available — cannot auto-rollback. ' +
          'Destination may be in a partial state. Verify restored files and the database before retrying.');
      }

      if (this.restoreDatabaseTouched && !rollbackSucceeded && !databaseRollbackSucceeded) {
        await require('../database/db').reinitPool().catch(poolError => {
          this.log('error', 'Could not reopen database after failed restore', { error: poolError.message });
        });
      }

      if (!(this.restoreDatabaseTouched || this.restoreFilesTouched)) workflowRecoverySafe = true;
      if (workflowCheckpoint && rollbackSucceeded) {
        try {
          await workflowBackup.restore(workflowCheckpoint.state, workflowCheckpoint);
          workflowRecoverySafe = true;
        } catch (workflowError) {
          workflowRollbackError = workflowError.message;
          this.log('error', `精修状态回滚失败，同步将保持暂停：${workflowError.message}`);
        }
      }

      // Update restore run record. We persist BOTH the original
      // restore failure AND the rollback status so the admin can tell
      // from a single SQL query which scenario they're in:
      //   - rollback succeeded → destination is back to pre-restore state, safe to retry
      //   - rollback failed   → partial state, admin must inspect before next attempt
      //   - rollback skipped  → user opted out via skipPreBackup; same as above
      if (restoreRun) try {
        if (auditBeforeRestore.length) {
          await replayBackupHistory(db, backupsBeforeRestore);
          restoreRun.id = await replayRestoreAudit(db, auditBeforeRestore, restoreRun.id);
        }
        let failureMessage = rollbackAttempted
          ? (rollbackSucceeded
            ? `${error.message} (rolled back successfully to pre-restore state)`
            : `${error.message} | ROLLBACK ALSO FAILED: ${rollbackError} — destination is in a partial state, inspect before retrying`)
          : (this.restoreDatabaseTouched || this.restoreFilesTouched)
            ? `${error.message} (no pre-restore backup available — destination may be partial)`
            : error.message;
        if (workflowRollbackError) failureMessage += ` | 精修状态回滚失败：${workflowRollbackError}；同步保持暂停`;
        await db('restore_runs').where('id', restoreRun.id).update({
          completed_at: new Date(),
          status: 'failed',
          error_message: failureMessage,
          was_rollback_attempted: rollbackAttempted,
          pre_restore_backup_path: this.preRestoreBackupPath,
          restore_log: JSON.stringify(this.restoreLog)
        });
      } catch (auditError) {
        this.log('error', 'Could not record restore failure', { error: auditError.message });
      }

      throw error;

    } finally {
      const recoverySafe = workflowCompleted || workflowRecoverySafe && (
        rollbackSucceeded || !(this.restoreDatabaseTouched || this.restoreFilesTouched)
      );
      const pendingCheckpoint = workflowCheckpoint || this.recoveryState?.workflow;
      try {
        if (recoverySafe) {
          if (this.recoveryState && !workflowCompleted) {
            await this.saveRecoveryState({ phase: rollbackSucceeded ? 'rolled-back' : 'unchanged' });
          }
          if (pendingCheckpoint) await workflowBackup.release(pendingCheckpoint);
          if (this.recoveryState) {
            await this.recoveryJournal.clear(this.recoveryState);
            this.recoveryState = null;
          }
        } else if (pendingCheckpoint) {
          await workflowBackup.hold(pendingCheckpoint, '恢复或回滚不完整，重启后将尝试继续回滚');
        }
      } catch (error) {
        this.log('error', 'Could not finalize restore recovery', { error: error.message });
        if (completedResponse) {
          completedResponse.workflow_sync_paused = Boolean(pendingCheckpoint);
          completedResponse.warnings.push(error.message);
          await db('restore_runs').where('id', restoreRun.id).update({ error_message: error.message })
            .catch(recordError => this.log('error', `无法记录恢复收尾警告：${recordError.message}`));
        }
      }
      this.isRunning = false;
      this.currentProgress = null;

      // Clean up temp directory
      try {
        await fs.rm(this.tempDir, { recursive: true, force: true });
      } catch (err) {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Validate restore options
   */
  validateRestoreOptions(options) {
    if (!options.source) {
      throw new Error('Backup source is required');
    }

    if (!options.manifestPath) {
      throw new Error('Manifest path is required');
    }

    if (!options.restoreType) {
      throw new Error('Restore type is required');
    }

    const validTypes = ['full', 'database', 'files'];
    if (!validTypes.includes(options.restoreType)) {
      throw new Error(`Invalid restore type. Must be one of: ${validTypes.join(', ')}`);
    }

    if (options.source.startsWith('s3://') && !options.s3Config) {
      throw new Error('S3 configuration is required for S3-based backups');
    }
  }

  /**
   * Load and validate manifest
   */
  async loadAndValidateManifest(manifestPath, s3Config) {
    let manifest;
    try {
      if (manifestPath.startsWith('s3://')) {
        // Download manifest from S3
        const tempManifestPath = path.join(this.tempDir, 'manifest.json');
        await fs.mkdir(this.tempDir, { recursive: true });
        await this.downloadFileFromS3(manifestPath, tempManifestPath, s3Config);
        manifest = await backupManifest.loadManifest(tempManifestPath);
      } else {
        manifest = await backupManifest.loadManifest(manifestPath);
      }

      // Validate manifest
      backupManifest.validateManifest(manifest);
      return manifest;
    } catch (error) {
      this.log('error', 'Could not load the selected backup manifest', { error: error.message });
      if (error.code === 'ENOENT' || /ENOENT|no such file or directory/i.test(error.message || '')) {
        const missing = new Error('The selected backup manifest is missing. Choose another restore point or create a new backup.');
        missing.code = 'BACKUP_MANIFEST_MISSING';
        throw missing;
      }
      throw error;
    }
  }

  /**
   * Perform pre-restore validation
   */
  async performPreRestoreValidation(manifest, options) {
    const validation = {
      isValid: true,
      errors: [],
      warnings: []
    };

    try {
      if (['full', 'database'].includes(options.restoreType) && !manifest?.database?.backup_file) {
        validation.errors.push('The selected restore point does not contain a database backup.');
        validation.isValid = false;
        validation.errorCode = 'BACKUP_DATA_MISSING';
      }

      const localPayloadError = await this.validateLocalRestorePayloads(manifest, options);
      if (localPayloadError) {
        validation.errors.push(localPayloadError.message);
        validation.isValid = false;
        validation.errorCode = localPayloadError.code;
      }

      // Check backup integrity. MUST delegate to verifyManifestChecksum rather
      // than recomputing here — that helper owns the legacy-serialization and
      // keyed/unkeyed fallbacks (GHSA-hgp8). Recomputing with the default
      // canonical+keyed settings rejected every backup written before those
      // changes, i.e. every existing one.
      //
      // Called UNCONDITIONALLY: the old `if (…total_checksum)` guard meant an
      // attacker who could rewrite the backup store simply deleted the field
      // to skip verification altogether. The helper owns that case now and
      // rejects it.
      const checksumResult = backupManifest.verifyManifestChecksum(manifest);
      checksumResult.warnings.forEach((w) => this.log('warn', w));
      if (!checksumResult.valid) {
        validation.errors.push(checksumResult.error || 'Manifest checksum verification failed');
        validation.isValid = false;
      }

      // Check backup age
      const backupAge = Date.now() - new Date(manifest.backup.timestamp).getTime();
      const ageInDays = backupAge / (1000 * 60 * 60 * 24);
      if (ageInDays > 30) {
        validation.warnings.push(`Backup is ${Math.round(ageInDays)} days old`);
      }

      // Check version compatibility
      const currentVersion = require('../../package.json').version;
      if (manifest.application.version !== currentVersion) {
        validation.warnings.push(
          `Version mismatch: backup from v${manifest.application.version}, current v${currentVersion}`
        );
      }

      // Check database compatibility
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        const currentDbType = this.dbType;
        if (manifest.database.type !== currentDbType) {
          validation.errors.push(
            `Database type mismatch: backup is ${manifest.database.type}, current is ${currentDbType}`
          );
          validation.isValid = false;
        }
      }

      // Check if restoring would overwrite existing data.
      //
      // NOTE: pg-driver returns `count('* as count')` as a STRING (it
      // serialises `bigint` to string to avoid JS precision loss for
      // huge counts) — see PR #596 review for the `bigint`-as-string
      // discussion. Both blocks below coerce to `Number` before
      // comparing AND before interpolating into the warning text, so
      // the count renders as `5` not `"5"` regardless of DB driver.
      // Don't drop the `Number()` calls without also re-auditing the
      // strict-equality call sites flagged in the same review.
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        const eventCount = await db('events').count('* as count').first();
        const eventCountN = Number(eventCount?.count || 0);
        if (eventCountN > 0) {
          validation.warnings.push(`Database contains ${eventCountN} existing events that will be overwritten`);
        }
      }

      // File-only restores do not replace administrator identities.
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        const activeUsers = await db('admin_users')
          .where('is_active', formatBoolean(true))
          .count('* as count')
          .first();
        const activeUsersN = Number(activeUsers?.count || 0);
        if (activeUsersN > 0) {
          validation.warnings.push(`There are ${activeUsersN} active admin users`);
        }
      }

    } catch (error) {
      validation.errors.push(`Validation error: ${error.message}`);
      validation.isValid = false;
    }

    return validation;
  }

  async validateLocalRestorePayloads(manifest, options) {
    if (options.source !== 'local' || String(options.manifestPath || '').startsWith('s3://')) return null;
    const storageRoot = require('../config/storage').getStoragePath();
    let configuredRoot = path.join(storageRoot, 'backups');
    try {
      const row = await db('app_settings').where('setting_key', 'backup_destination_path').first();
      if (row?.setting_value) {
        try { configuredRoot = JSON.parse(row.setting_value); } catch (_) { configuredRoot = row.setting_value; }
      }
    } catch (_) { /* fresh DB: use the normal default backup root */ }
    configuredRoot = path.resolve(configuredRoot);

    let backupRoot = configuredRoot;
    const manifestRoot = manifest?.backup?.path;
    if (typeof manifestRoot === 'string' && manifestRoot.trim() && !manifestRoot.startsWith('s3://')) {
      if (path.isAbsolute(manifestRoot)) {
        const allowed = await getConfiguredBackupRoots(configuredRoot);
        if (!isContainedInRoots(manifestRoot, allowed)) {
          const error = new Error('The backup snapshot path is outside configured backup locations.');
          error.code = 'BACKUP_UNSAFE_PATH';
          return error;
        }
        backupRoot = path.resolve(manifestRoot);
      } else {
        if (path.posix.isAbsolute(manifestRoot) || manifestRoot.split(/[\\/]/).some((part) => part === '..')) {
          const error = new Error('The backup manifest contains an unsafe snapshot path.');
          error.code = 'BACKUP_UNSAFE_PATH';
          return error;
        }
        backupRoot = path.resolve(configuredRoot, manifestRoot);
      }
    }

    const allowedRoots = await getConfiguredBackupRoots(backupRoot);
    if (!isContainedInRoots(backupRoot, allowedRoots)) {
      const error = new Error('The backup snapshot path is outside configured backup locations.');
      error.code = 'BACKUP_UNSAFE_PATH';
      return error;
    }
    let rootStat;
    let realBackupRoot;
    try {
      rootStat = await fs.stat(backupRoot);
      realBackupRoot = await fs.realpath(backupRoot);
    } catch (error) {
      if (error.code === 'ENOENT') {
        const missing = new Error('The files required by this backup are missing. Create a new backup or choose another restore point.');
        missing.code = 'BACKUP_DATA_MISSING';
        return missing;
      }
      const unavailable = new Error('Picflow cannot read the selected backup location. Check the NAS mount and folder permissions.');
      unavailable.code = 'BACKUP_DATA_UNAVAILABLE';
      return unavailable;
    }
    if (!rootStat.isDirectory()) {
      const missing = new Error('The files required by this backup are missing. Create a new backup or choose another restore point.');
      missing.code = 'BACKUP_DATA_MISSING';
      return missing;
    }

    // Lexical containment alone is insufficient: a directory inside the
    // configured backup root may be a symlink to an arbitrary NAS path.
    // Compare resolved locations before accepting any payload beneath it.
    let realAllowedRoots;
    try {
      realAllowedRoots = await getRealRoots(allowedRoots);
    } catch (_) {
      return localDataError('BACKUP_DATA_UNAVAILABLE', 'Picflow cannot read the selected backup location. Check the NAS mount and folder permissions.');
    }
    if (!isContainedInRealRoots(realBackupRoot, realAllowedRoots)) {
      return localDataError('BACKUP_UNSAFE_PATH', 'The selected backup location resolves outside configured backup locations.');
    }
    if (manifest?.metadata?.local_snapshot === true) {
      let snapshotStat;
      try { snapshotStat = await fs.lstat(backupRoot); } catch (_) {
        return localDataError('BACKUP_DATA_UNAVAILABLE', 'Picflow cannot read the selected backup location. Check the NAS mount and folder permissions.');
      }
      if (snapshotStat?.isSymbolicLink()) {
        return localDataError('BACKUP_UNSAFE_PATH', 'The selected backup snapshot is a symbolic link and cannot be restored.');
      }
    }

    if (['full', 'database'].includes(options.restoreType) && manifest?.database?.backup_file) {
      const candidates = await resolveContainedDbBackupCandidates(backupRoot, manifest.database.backup_file);
      let foundDatabase = false;
      let unsafeDatabaseCandidate = false;
      let databaseSizeMismatch = false;
      for (const candidate of candidates) {
        try {
          const stats = await fs.lstat(candidate);
          if (!stats.isFile() || stats.isSymbolicLink()) {
            unsafeDatabaseCandidate = true;
            continue;
          }
          if (manifest.database.size !== undefined && manifest.database.size !== null
            && Number.isFinite(Number(manifest.database.size))
            && Number(manifest.database.size) >= 0
            && stats.size !== Number(manifest.database.size)) {
            databaseSizeMismatch = true;
            continue;
          }
          const realCandidate = await fs.realpath(candidate);
          if (isContainedInRealRoots(realCandidate, realAllowedRoots)) {
            foundDatabase = true;
            break;
          }
          unsafeDatabaseCandidate = true;
        } catch (error) {
          if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EIO') {
            return localDataError('BACKUP_DATA_UNAVAILABLE', 'Picflow cannot read the selected backup location. Check the NAS mount and folder permissions.');
          }
        }
      }
      if (!foundDatabase) {
        return databaseSizeMismatch
          ? localDataError('BACKUP_DATA_CORRUPT', 'The database backup file does not match the size recorded in its manifest.')
          : unsafeDatabaseCandidate
            ? localDataError('BACKUP_UNSAFE_PATH', 'The database backup file resolves outside configured backup locations.')
            : localDataError('BACKUP_DATA_MISSING', 'The database backup file is missing. Choose another restore point or create a new backup.');
      }
    }

    if (['full', 'files'].includes(options.restoreType)) {
      const entries = Array.isArray(manifest?.files?.manifest) ? manifest.files.manifest : [];
      for (const entry of entries) {
        const rel = String(entry?.path || '').replace(/\\/g, '/');
        if (!rel || path.posix.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.split('/').some((part) => part === '..' || part === '')) {
          const unsafe = new Error('The backup manifest contains an unsafe file path.');
          unsafe.code = 'BACKUP_UNSAFE_PATH';
          return unsafe;
        }
        const candidate = path.resolve(backupRoot, ...rel.split('/'));
        if (pathEscapes(backupRoot, candidate)) {
          const unsafe = new Error('The backup manifest contains an unsafe file path.');
          unsafe.code = 'BACKUP_UNSAFE_PATH';
          return unsafe;
        }
        let stats;
        try { stats = await fs.lstat(candidate); } catch (error) {
          if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EIO') {
            return localDataError('BACKUP_DATA_UNAVAILABLE', 'Picflow cannot read the selected backup location. Check the NAS mount and folder permissions.');
          }
          return localDataError('BACKUP_DATA_MISSING', 'One or more files required by this backup are missing. Create a new backup or choose another restore point.');
        }
        if (!stats.isFile() || stats.isSymbolicLink()) {
          return localDataError('BACKUP_UNSAFE_PATH', 'A backup file is not a regular file inside the selected backup location.');
        }
        if (entry.size !== undefined && entry.size !== null
          && Number.isFinite(Number(entry.size)) && Number(entry.size) >= 0
          && stats.size !== Number(entry.size)) {
          return localDataError('BACKUP_DATA_CORRUPT', 'A backup file does not match the size recorded in its manifest. Choose another restore point or create a new backup.');
        }
        let realCandidate;
        try { realCandidate = await fs.realpath(candidate); } catch (error) {
          if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EIO') {
            return localDataError('BACKUP_DATA_UNAVAILABLE', 'Picflow cannot read the selected backup location. Check the NAS mount and folder permissions.');
          }
          return localDataError('BACKUP_DATA_MISSING', 'One or more files required by this backup are missing. Create a new backup or choose another restore point.');
        }
        if (!isContainedInRealRoots(realCandidate, [realBackupRoot])) {
          return localDataError('BACKUP_UNSAFE_PATH', 'A backup file resolves outside the selected backup location.');
        }
      }
    }
    return null;
  }

  /**
   * Check available disk space
   */
  async checkDiskSpace(manifest, options) {
    try {
      const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

      // Calculate required space (with 20% buffer)
      let requiredBytes = 0;
      if (options.restoreType === 'full' || options.restoreType === 'files') {
        requiredBytes = (manifest.files?.total_size || 0) * 1.2;
      }
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        requiredBytes += (manifest.database?.size || 0) * 1.2;
      }

      // Try to get disk space using df command (works on Linux and macOS)
      let availableBytes = 0;
      let diskCheckSucceeded = false;
      try {
        // Use root path as fallback if storage path doesn't exist yet
        const checkPath = await fs.access(storagePath).then(() => storagePath).catch(() => '/');
        const { stdout } = await spawnAsync('df', ['-k', checkPath]);
        // Parse df output: last line, 4th column is available KB
        const lines = stdout.trim().split('\n');
        const lastLine = lines[lines.length - 1];
        const columns = lastLine.trim().split(/\s+/);
        const parsed = parseInt(columns[3]);
        if (!isNaN(parsed) && parsed > 0) {
          availableBytes = parsed * 1024; // Convert from KB to bytes
          diskCheckSucceeded = true;
        }
      } catch (dfError) {
        this.log('warn', 'Could not determine available disk space', { error: dfError.message });
      }

      // If disk check failed, return optimistic result
      if (!diskCheckSucceeded) {
        return {
          hasEnoughSpace: true,
          availableBytes: null, // null indicates unknown
          requiredBytes,
          availableFormatted: 'Unknown',
          requiredFormatted: this.formatBytes(requiredBytes)
        };
      }

      // Add space for pre-restore backup
      if (!options.skipPreBackup) {
        try {
          const currentUsage = await this.calculateCurrentStorageUsage();
          requiredBytes += currentUsage * 1.1; // 10% buffer for backup
        } catch (e) {
          // Ignore errors calculating current usage
        }
      }

      return {
        hasEnoughSpace: availableBytes > requiredBytes,
        availableBytes,
        requiredBytes,
        availableFormatted: this.formatBytes(availableBytes),
        requiredFormatted: this.formatBytes(requiredBytes)
      };

    } catch (error) {
      // Fallback for any errors
      this.log('warn', 'Could not check disk space', { error: error.message });
      return {
        hasEnoughSpace: true, // Assume we have space if we can't check
        availableBytes: null,
        requiredBytes: 0,
        availableFormatted: 'Unknown',
        requiredFormatted: 'Unknown'
      };
    }
  }

  /**
   * Create pre-restore backup
   */
  async createPreRestoreBackup(options) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupName = `pre-restore-${timestamp}-${crypto.randomUUID()}`;
    const { getStoragePath } = require('../config/storage');
    const backupRoot = process.env.BACKUP_DIR || path.join(getStoragePath(), '..', 'backup');
    const backupPath = path.resolve(backupRoot, 'restore-safety', backupName);
    const tempRoot = path.resolve(this.tempDir);
    const backsUpFiles = options.restoreType === 'full' || options.restoreType === 'files';
    const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
    const storageRoot = backsUpFiles ? await fs.realpath(storagePath) : null;
    if (backupPath === tempRoot || backupPath.startsWith(tempRoot + path.sep) ||
        (backsUpFiles && (backupPath === storageRoot || backupPath.startsWith(storageRoot + path.sep)))) {
      throw new Error('安全备份目录不能位于临时目录或正在备份的照片存储目录中');
    }

    await fs.mkdir(backupPath, { recursive: true });

    try {
      if (backsUpFiles && this.recoveryState && isContainedInRealRoots(
        await fs.realpath(this.recoveryJournal.directory), [storageRoot],
      )) {
        throw new Error('恢复日志必须位于照片存储之外');
      }
      if (backsUpFiles && isContainedInRealRoots(await fs.realpath(backupPath), [storageRoot])) {
        throw new Error('安全备份目录不能位于正在备份的照片存储目录中');
      }
      // Backup database
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        this.log('info', 'Backing up current database...');
        const dbBackupPath = path.join(backupPath, 'database.sql');

        if (this.dbType === 'sqlite') {
          const dbPath = knexConfig.connection.filename;
          // Server-generated path, but it is interpolated into a dot-command.
          assertSafeSqlitePath(dbBackupPath);
          await spawnAsync('sqlite3', [dbPath, `.backup '${dbBackupPath}'`]);
        } else {
          // PostgreSQL backup
          const { host, port, user, password, database } = knexConfig.connection;
          const env = { ...process.env, PGPASSWORD: password };
          await spawnToFile('pg_dump', ['-h', host, '-p', String(port), '-U', user, '-d', database], dbBackupPath, { env });
        }

        // Compress database backup
        await this.compressFile(dbBackupPath, `${dbBackupPath}.gz`);
        await fs.unlink(dbBackupPath);
      }

      // Backup files
      if (backsUpFiles) {
        this.log('info', 'Backing up current files...');
        const filesBackupPath = path.join(backupPath, 'files.tar.gz');
        await spawnAsync('tar', ['-czf', filesBackupPath, '-C', path.dirname(storageRoot), '--', path.basename(storageRoot)]);
        this.rollbackStorageRoot = storageRoot;
      }

      // Create backup manifest
      const backupManifest = {
        timestamp: new Date().toISOString(),
        type: 'pre-restore-safety-backup',
        restoreOptions: this.sanitizeOptions(options),
        contents: await fs.readdir(backupPath)
      };

      await fs.writeFile(
        path.join(backupPath, 'backup-manifest.json'),
        JSON.stringify(backupManifest, null, 2)
      );

      for (const entry of await fs.readdir(backupPath)) await syncFile(path.join(backupPath, entry));
      await syncDirectory(backupPath);
      await syncDirectory(path.dirname(backupPath));
      await syncDirectory(path.dirname(path.dirname(backupPath)));

      return backupPath;

    } catch (error) {
      // Clean up on failure
      await fs.rm(backupPath, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Failed to create pre-restore backup: ${error.message}`);
    }
  }

  /**
   * Download backup from S3
   */
  async downloadFromS3(s3Url, manifest, options) {
    const s3PathMatch = s3Url.match(/^s3:\/\/([^/]+)\/(.+)$/);
    if (!s3PathMatch) {
      throw new Error('Invalid S3 URL format');
    }

    const [, bucket, prefix] = s3PathMatch;
    const configuredObjectPrefix = String(manifest?.metadata?.backup_settings?.backup_s3_prefix || 'backups')
      .replace(/^\/+|\/+$/g, '');
    const normalizeS3Prefix = (value) => {
      const raw = String(value || '').replace(/^\/+|\/+$/g, '');
      if (!raw || raw.split('/').some((part) => part === '.' || part === '..' || !part)) return null;
      return path.posix.normalize(raw);
    };
    const backupPathUri = String(manifest?.backup?.path || '').match(/^s3:\/\/([^/]+)\/(.+)$/);
    const manifestKey = normalizeS3Prefix(prefix);
    const declaredBackupPrefix = backupPathUri && backupPathUri[1] === bucket
      ? normalizeS3Prefix(backupPathUri[2])
      : null;
    const keyPrefix = manifestKey?.match(/^(.*)\/manifests\/[^/]+$/)?.[1] || manifestKey;
    const backupObjectPrefix = declaredBackupPrefix || keyPrefix;
    if (!backupObjectPrefix || !configuredObjectPrefix
      || (backupObjectPrefix !== configuredObjectPrefix && !backupObjectPrefix.startsWith(`${configuredObjectPrefix}/`))) {
      throw new Error('Backup manifest contains an unsafe S3 object prefix');
    }
    const isAllowedS3Key = (key) => {
      const normalized = normalizeS3Prefix(key);
      return Boolean(normalized && (normalized === configuredObjectPrefix || normalized.startsWith(`${configuredObjectPrefix}/`)));
    };
    // testConnection() only vets the endpoint hostname once; the SDK would
    // resolve it again for every download below. Carry the parsed bucket so
    // the request agent can validate the correct virtual-hosted destination.
    const pinnedAgents = await this.s3RequestAgents({ ...options.s3Config, bucket });
    const s3Client = new S3StorageAdapter({
      ...options.s3Config,
      bucket,
      ...pinnedAgents
    });

    const localPath = path.join(this.tempDir, 'restore-download');
    await fs.mkdir(localPath, { recursive: true });
    const maxBytes = await getRestoreMaxFileBytes();

    try {
      // Test S3 connection
      await s3Client.testConnection();

      // Download database backup if needed
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        if (manifest.database.backup_file) {
          const dbS3Key = manifest.database.storage_key
            || path.posix.join(backupObjectPrefix, 'database', path.basename(manifest.database.backup_file));
          if (!isAllowedS3Key(dbS3Key)) {
            throw new Error('Database backup object is outside the configured S3 prefix');
          }
          const localDbPath = path.join(localPath, 'database', path.basename(manifest.database.backup_file));

          await fs.mkdir(path.dirname(localDbPath), { recursive: true });

          this.log('info', 'Downloading database backup from S3...', { key: dbS3Key });
          await downloadS3ObjectBounded(s3Client, dbS3Key, localDbPath, maxBytes, {
            label: 'Database backup',
            expectedSize: manifest.database.size,
            onProgress: (loaded, total) => {
              const percent = Math.round((loaded / total) * 100);
              this.updateProgress(`Downloading database backup: ${percent}%`);
            }
          });
        }
      }

      // Download files if needed
      if (options.restoreType === 'full' || options.restoreType === 'files') {
        const filesToDownload = manifest.files.manifest;

        let downloaded = 0;
        for (const file of filesToDownload) {
          const normalizedRelativePath = String(file.path || '').replace(/\\/g, '/');
          if (!normalizedRelativePath || path.posix.isAbsolute(normalizedRelativePath)
            || normalizedRelativePath.split('/').some((part) => !part || part === '.' || part === '..')) {
            throw new Error(`Backup manifest contains an unsafe file path: ${file.path}`);
          }
          const s3Key = file.storage_key || path.posix.join(backupObjectPrefix, normalizedRelativePath);
          if (!isAllowedS3Key(s3Key)) {
            throw new Error(`Backup object is outside the configured S3 prefix: ${file.path}`);
          }
          const localFilePath = path.join(localPath, file.path);

          // Containment guard (GHSA-fm58): reject a manifest path that would
          // write outside the download staging dir.
          if (pathEscapes(localPath, localFilePath)) {
            this.log('error', `Refusing unsafe manifest path on download: ${file.path}`);
            continue;
          }

          await fs.mkdir(path.dirname(localFilePath), { recursive: true });

          try {
            await downloadS3ObjectBounded(s3Client, s3Key, localFilePath, maxBytes, {
              label: file.path,
              expectedSize: file.size,
              onProgress: (loaded, total) => {
                const filePercent = Math.round((loaded / total) * 100);
                const totalPercent = Math.round(((downloaded + (loaded / total)) / filesToDownload.length) * 100);
                this.updateProgress(`Downloading files: ${totalPercent}% (${file.path}: ${filePercent}%)`);
              }
            });

            // Verify checksum if available
            if (file.checksum) {
              const downloadedChecksum = await this.calculateChecksum(localFilePath);
              if (downloadedChecksum !== file.checksum) {
                throw new Error(`Checksum mismatch for ${file.path}`);
              }
            }

            downloaded++;
          } catch (error) {
            this.log('error', `Failed to download ${file.path}`, { error: error.message });
            throw error;
          }
        }
      }

      return localPath;

    } catch (error) {
      // Clean up on failure
      await fs.rm(localPath, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Failed to download from S3: ${error.message}`);
    }
  }

  /**
   * Perform full restore (database + files)
   */
  async performFullRestore(backupPath, manifest, options) {
    const result = {
      databaseRestored: false,
      filesRestored: 0,
      errors: []
    };

    try {
      // Restore database first
      const dbResult = await this.performDatabaseRestore(backupPath, manifest, options);
      result.databaseRestored = dbResult.success;

      // Then restore files
      const filesResult = await this.performFilesRestore(backupPath, manifest);
      result.filesRestored = filesResult.filesRestored;

      return result;

    } catch (error) {
      result.errors.push(error.message);
      throw new Error(`Full restore failed: ${error.message}`);
    }
  }

  /**
   * Perform database-only restore
   */
  async performDatabaseRestore(backupPath, manifest, _options) {
    this.updateProgress('Restoring database...');

    const dbBackupFile = manifest.database.backup_file;
    if (!dbBackupFile) {
      throw new Error('No database backup file found in manifest');
    }

    // Layered resolution for the database dump path:
    //
    //   1. Manifest stores the absolute path the dumper wrote to
    //      (e.g. `/backup/database/picpeak-db-postgresql-<ts>.sql.gz`).
    //      That's the truth — try it first.
    //   2. Some older manifests store a path RELATIVE to the file-backup
    //      destination root (`database/<file>.sql.gz`). Reconstruct that
    //      way as a fallback.
    //   3. Final fallback: `<backupPath>/database/<basename>`, the
    //      historical reconstruction used before this fix. Preserved so
    //      no existing valid path breaks.
    //
    // The original code used (3) exclusively, which meant the restore
    // service ignored the absolute path the manifest recorded and
    // looked under a synthetic `<backupPath>/database/<file>` root —
    // which on Ralf's install became `local/database/<file>` because
    // `backupPath` was the source type string, not a directory. Caused
    // the canonical disaster-recovery flow to fail with
    // `Database backup file not found: local/database/...sql.gz`
    // even though the file existed at exactly the path the manifest
    // recorded.
    // GHSA-xfvx: `dbBackupFile` comes straight out of the manifest, which is
    // attacker-influenceable (hand-crafted or tampered backup). Neither
    // candidate (1) nor (2) below used to be checked for containment, so a
    // manifest could point `.restore` at an arbitrary file anywhere on disk
    // (absolute path, or `../../` traversal through the path.join). Resolve
    // each candidate and drop any that escape the configured backup roots
    // BEFORE it's ever fs.access'd/candidate-listed. Candidate (3) is
    // inherently safe (path.basename() strips any directory component) and
    // is always inside `backupPath`, which is itself always one of the
    // allowed roots below.
    const dbBackupPath = await resolveExistingContainedDbBackupPath(
      backupPath, dbBackupFile, (msg, meta) => this.log('warn', msg, meta)
    );

    if (!dbBackupPath) {
      throw new Error(
        'The database backup file is missing or resolves outside configured backup locations.'
      );
    }

    // Before anything is decompressed or replayed: the dump must be the one
    // the manifest describes.
    await verifyDatabaseDumpChecksum(
      dbBackupPath, manifest.database.checksum, (msg) => this.log('warn', msg)
    );
    this.log('info', 'Database dump checksum checked against the manifest');

    const { file: restoreFile, directory: extractedDump } = await this.prepareDatabaseDump(dbBackupPath);

    // Snapshot of operator-meta keys captured BEFORE the DROP.
    // Stashed onto `this.preservedMetaSnapshot` so the parent
    // `restore()` method can drain + apply it AFTER post-restore
    // verification passes. Order matters here:
    //
    //   - PR #596 round 1: lifted the declaration above the
    //     SQLite/PG split to fix a ReferenceError when the replay
    //     was inline at the bottom of this method.
    //   - PR #596 round 3: moved the REPLAY itself out of here and
    //     into restore(), because the round-1 in-method replay ran
    //     BEFORE post-restore verification — which then counted the
    //     replayed row and flagged
    //       Table app_settings row count mismatch: expected 190, got 191
    //     as a verification failure even though both Stage A and
    //     the replay had succeeded. Verification now sees the
    //     as-restored DB (matches the backup exactly), replay layers
    //     on top after verification has signed off.
    //
    // SQLite branch leaves `preservedMetaSnapshot` empty — verification
    // and replay both no-op for it, unchanged behaviour.
    const PRESERVED_META_KEYS = [
      'restore_allow_force',
      'restore_allow_force_auto_upgraded',
    ];

    try {
      if (this.dbType === 'sqlite') {
        // SQLite restore
        const dbPath = knexConfig.connection.filename;

        // Close all database connections
        await this.recordRestoreMutation('database');
        await db.destroy();

        // Backup current database
        const currentBackup = `${dbPath}.restore-backup`;
        await fs.copyFile(dbPath, currentBackup);

        try {
          // Restore from backup. `restoreFile` is contained-checked above,
          // but the FILENAME component still comes from the manifest — a
          // quote in it would break out of the `.restore '<path>'` dot-
          // command sqlite3 parses (GHSA-xfvx). Charset-validate right
          // before use as the final gate.
          assertSafeSqlitePath(restoreFile);
          await spawnAsync('sqlite3', [dbPath, `.restore '${restoreFile}'`]);

          // Verify integrity
          const integrityCheck = await spawnAsync('sqlite3', [dbPath, 'PRAGMA integrity_check']);
          if (!integrityCheck.stdout.includes('ok')) {
            throw new Error('Database integrity check failed after restore');
          }

          // Remove backup of previous database
          await fs.unlink(currentBackup);

        } catch (error) {
          // Rollback on failure
          await fs.copyFile(currentBackup, dbPath);
          await fs.unlink(currentBackup);
          throw error;
        }

      } else {
        // PostgreSQL restore
        const { host, port, user, password, database } = knexConfig.connection;
        const env = { ...process.env, PGPASSWORD: password };

        // Snapshot operator-meta settings BEFORE the DROP so we can
        // restore them after the psql load. These keys are about how
        // the operator wants the install to behave (force-restore
        // permission, auto-upgrade tracking), not user-facing state —
        // they should NOT be overwritten by whatever values the backup
        // happens to contain.
        //
        // Chicken-and-egg this closes: `restore_allow_force` defaults
        // to true (post tonight's migration 032 edit), but every
        // restore would overwrite it with whatever the backup carried.
        // Admin sets it to true → restores → wakes up with the row
        // back to whatever was in the backup. Two consecutive restores
        // needed the SQL workaround again. With this snapshot/replay,
        // the operator's policy persists across restores.
        //
        // PRESERVED_META_KEYS is declared above the SQLite/PG split
        // (~L820). The snapshot READ happens here in the PG branch
        // (must run before DROP), but is stashed on
        // `this.preservedMetaSnapshot` for the parent `restore()`
        // method to consume AFTER verification — see the round-3
        // notes there.
        try {
          this.preservedMetaSnapshot = await db('app_settings')
            .whereIn('setting_key', PRESERVED_META_KEYS)
            .select('setting_key', 'setting_value', 'setting_type');
          this.log('info', `Snapshotted ${this.preservedMetaSnapshot.length} restore-meta setting(s) for post-restore replay`, {
            keys: this.preservedMetaSnapshot.map(r => r.setting_key),
          });
        } catch (err) {
          this.log('warn', `Could not snapshot restore-meta settings (continuing): ${err.message}`);
        }

        await this.recordRestoreMutation('database');
        await this.replacePostgresDatabase(restoreFile);

        // Re-sync every SERIAL / IDENTITY sequence in the public schema
        // to MAX(id)+1 of its owning table. pg_dump emits setval()
        // statements, but they don't always land cleanly when:
        //   - the dump has `--clean` (the setval may execute before
        //     the rebuilt rows, depending on dump ordering)
        //   - the in-process knex pool had a cached sequence value
        //     before db.destroy() (already mitigated, but defensive)
        //   - rows were inserted mid-restore (the pre-restore safety
        //     backup creates a database_backup_runs row before DROP)
        // Result if skipped: every subsequent INSERT into a serial-id
        // table fails with `duplicate key value violates unique
        // constraint "<table>_pkey"`. Surfaced on Ralf's install as
        // "A record with this value already exists" on every CRUD
        // action AND `database_backup_runs_pkey` violation on the
        // next Run Backup Now. Fix is a single DO block that walks
        // pg_class + pg_attribute and setval()s each sequence to
        // GREATEST(MAX(<col>), 1). Cheap (a few ms even on large
        // schemas), safe (doesn't touch row data), idempotent.
        this.log('info', 'Re-syncing PostgreSQL sequences to MAX(id) of each table...');
        await spawnAsync('psql', [
          '-h', host, '-p', String(port), '-U', user, '-d', database,
          '-c',
          `DO $$
DECLARE
  r RECORD;
  max_id BIGINT;
BEGIN
  FOR r IN
    SELECT n.nspname AS schema_name, t.relname AS table_name, a.attname AS column_name,
           pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(t.relname), a.attname) AS seq_name
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid
    WHERE n.nspname = 'public'
      AND t.relkind = 'r'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(t.relname), a.attname) IS NOT NULL
  LOOP
    EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM %I.%I', r.column_name, r.schema_name, r.table_name) INTO max_id;
    EXECUTE format('SELECT setval(%L, %s, true)', r.seq_name, GREATEST(max_id, 1));
  END LOOP;
END $$;`
        ], { env });
        this.log('info', 'Sequence resync completed');
      }

      // Re-initialize the in-process knex pool. The DROP/CREATE
      // DATABASE pair above destroyed our connections and the recreated
      // database has a different pg_database OID — any pooled
      // connection from before would either be dead or pointed at a
      // ghost. Without explicit reinit, every query in the process
      // after restore returns `Error: Unable to acquire a connection`
      // until the container is manually restarted (and admin sees
      // "An error occurred" on the login screen even after the restore
      // technically succeeded). reinitPool destroys + rebuilds the
      // pool and probes the new one with `SELECT 1` so failures here
      // surface immediately instead of polluting the next request.
      const { reinitPool } = require('../database/db');
      this.log('info', 'Re-initializing knex pool against the restored database...');
      await reinitPool();
      this.log('info', 'Knex pool re-initialized');


      // NOTE: we deliberately do NOT call `db.migrate.latest()` here.
      //
      // The picpeak migrations directory contains `helpers.js` (a
      // shared helper module, not a migration), plus `core/` and
      // `legacy/` subdirectories. Knex's built-in migrator scans the
      // top-level directory and rejects any file without `up`/`down`
      // exports — so `db.migrate.latest()` throws
      //   Invalid migration: helpers.js must have both an up and down function
      // every time it runs in this codebase. The production code path
      // uses `npm run migrate:safe` (run-migrations-safe.js) which
      // knows to skip helpers.js + walks core/ explicitly.
      //
      // The safe runner gets invoked AFTER verification in restore()
      // (see step 7c) to apply any post-backup migrations to the
      // restored DB. This closes the contract "backup must restore
      // completely even when new features have been added in the
      // meantime" — without this step, restoring an old backup on a
      // newer image would leave the running process serving a
      // mismatched schema until the next container restart.
      this.log('info', 'Schema migrations deferred to restore() step 7c (npm run migrate:safe subprocess)');

      // NOTE: operator-meta REPLAY does NOT happen here any more.
      // PR #596 round 3: if the replay runs inside performDatabaseRestore,
      // it lands BEFORE post-restore verification — and verification
      // then counts the replayed row as a mismatch (e.g. "expected 190,
      // got 191" because the fresh-install seeded
      // `restore_allow_force_auto_upgraded` that wasn't in the backup).
      // Replay is now drained by the parent `restore()` method AFTER
      // verification passes. Snapshot lives on
      // `this.preservedMetaSnapshot` for that drain.

      return { success: true };

    } catch (error) {
      this.log('error', 'Database restore failed', { error: error.message });
      throw error;
    } finally {
      if (extractedDump) await fs.rm(extractedDump, { recursive: true, force: true });
    }
  }

  async ensureRestoreParent(storageRoot, parent) {
    let dir = storageRoot;
    const parts = path.relative(storageRoot, parent).split(path.sep).filter(Boolean);
    for (const part of parts) {
      dir = path.join(dir, part);
      const current = await fs.lstat(dir).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (current) {
        if (!current.isDirectory()) throw new Error('Restore destination parent is not a regular directory');
        continue;
      }
      const stage = await this.createRestoreStage(path.dirname(dir));
      try {
        const stagedDir = path.join(stage, 'directory');
        await fs.mkdir(stagedDir);
        await syncDirectory(stage);
        const identity = await fs.lstat(stagedDir);
        await this.recordRestoreMutation('directory', dir, identity);
        await fs.rename(stagedDir, dir);
        this.createdRestoreDirs.set(dir, identity);
        await syncDirectory(path.dirname(dir));
      } finally {
        await fs.rm(stage, { recursive: true, force: true });
      }
    }
  }

  async removeNewRestoreEntries() {
    for (const [file, identity] of this.createdRestoreFiles) {
      try {
        const parent = path.dirname(file);
        if (await fs.realpath(parent) !== parent) {
          throw new Error(`Restore destination parent changed: ${parent}`);
        }
        const current = await fs.lstat(file);
        const identities = Array.isArray(identity) ? identity : [identity];
        if (!current.isFile() || !identities.some(item => current.dev === item.dev && current.ino === item.ino)) {
          throw new Error(`Restore destination was replaced: ${file}`);
        }
        await fs.unlink(file);
        await syncDirectory(parent);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    for (const dir of [...this.createdRestoreDirs.keys()].reverse()) {
      try {
        if (await fs.realpath(path.dirname(dir)) !== path.dirname(dir)) {
          throw new Error(`Restore destination parent changed: ${path.dirname(dir)}`);
        }
        const identity = this.createdRestoreDirs.get(dir);
        if (identity) {
          const current = await fs.lstat(dir);
          if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
            throw new Error(`Restore directory was replaced: ${dir}`);
          }
        }
        await fs.rmdir(dir);
        await syncDirectory(path.dirname(dir));
      } catch (error) {
        // Leave unrelated files created during restore in place.
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    }
  }

  /** Restore the file manifest without publishing unverified bytes. */
  async performFilesRestore(backupPath, manifest) {
    this.updateProgress('Restoring files...');

    const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
    const filesToRestore = manifest.files.manifest;

    let restoredCount = 0;
    const errors = [];
    const maxBytes = await getRestoreMaxFileBytes();
    // Symlink checks below compare against the REAL root (macOS keeps
    // /var -> /private/var, for one).
    const realBackupRoot = await fs.realpath(backupPath);
    await fs.mkdir(storagePath, { recursive: true });
    const realStorageRoot = await fs.realpath(storagePath);
    if (this.recoveryState && isContainedInRealRoots(
      await fs.realpath(this.recoveryJournal.directory), [realStorageRoot],
    )) {
      throw new Error('The restore recovery journal must be outside photo storage');
    }
    if (this.rollbackStorageRoot && this.rollbackStorageRoot !== realStorageRoot) {
      throw new Error('Restore storage location changed after creating the safety backup');
    }

    for (const file of filesToRestore) {
      try {
        const sourcePath = path.join(backupPath, file.path);
        const targetPath = path.join(realStorageRoot, file.path);

        // Containment guard (GHSA-fm58): a crafted manifest path like
        // `../../etc/cron.d/x` would otherwise escape the storage root and
        // overwrite arbitrary files. Skip any entry that escapes.
        if (pathEscapes(backupPath, sourcePath) || pathEscapes(realStorageRoot, targetPath)) {
          errors.push(`Refusing unsafe manifest path: ${file.path}`);
          continue;
        }

        if (Number.isFinite(Number(file.size)) && Number(file.size) > maxBytes) {
          errors.push(`Refusing ${file.path}: recorded at ${file.size} bytes, above the restore size limit`);
          continue;
        }

        // Check that the source exists, is a regular file (no symlinks, no
        // devices) and really lives under the backup root — then keep the
        // open descriptor for the copy.
        let sourceHandle;
        try {
          sourceHandle = await openRestoreSource(realBackupRoot, file.path, maxBytes);
        } catch (error) {
          errors.push(error.code === 'ENOENT'
            ? `Source file not found: ${file.path}`
            : `Refusing source ${file.path}: ${error.message}`);
          continue;
        }

        let stagedDir;
        try {
          const parent = path.dirname(targetPath);
          await this.ensureRestoreParent(realStorageRoot, parent);
          const existing = await fs.lstat(targetPath).catch(error => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (existing && !existing.isFile()) throw new Error('Restore destination is not a regular file');

          // Validate on the target filesystem before replacing live data.
          stagedDir = await this.createRestoreStage(parent);
          const staged = path.join(stagedDir, 'file');
          await writeBounded(sourceHandle.createReadStream(), staged, maxBytes, file.path);
          if (file.checksum && await this.calculateChecksum(staged) !== file.checksum) {
            throw new Error('Checksum verification failed');
          }
          if (file.permissions) await fs.chmod(staged, file.permissions);
          else if (existing) await fs.chmod(staged, existing.mode & 0o777);
          if (file.modified) {
            const mtime = new Date(file.modified);
            await fs.utimes(staged, mtime, mtime);
          }

          if (await fs.realpath(parent) !== parent) throw new Error('Restore destination parent changed while staging');
          await syncFile(staged);
          const identity = await fs.lstat(staged);
          if (existing) {
            const current = await fs.lstat(targetPath);
            if (current.dev !== existing.dev || current.ino !== existing.ino) {
              throw new Error('Restore destination changed while staging');
            }
            const newlyRestored = this.createdRestoreFiles.has(targetPath);
            await this.recordRestoreMutation(newlyRestored ? 'file' : 'overwrite', targetPath, identity);
            await fs.rename(staged, targetPath);
            if (newlyRestored) this.createdRestoreFiles.set(targetPath, identity);
          } else {
            // Durable undo needs the exact inode before publication. An
            // exclusive hardlink publishes those bytes without overwriting a
            // file a concurrent writer created at this path.
            await this.recordRestoreMutation('file', targetPath, identity);
            await fs.link(staged, targetPath);
            this.createdRestoreFiles.set(targetPath, identity);
          }
          await syncDirectory(parent);
          restoredCount++;
          if (restoredCount % 100 === 0) {
            this.updateProgress(`Restored ${restoredCount}/${filesToRestore.length} files`);
          }
        } finally {
          await sourceHandle.close();
          if (stagedDir) await fs.rm(stagedDir, { recursive: true, force: true });
        }

      } catch (error) {
        errors.push(`Failed to restore ${file.path}: ${error.message}`);
        this.log('error', `Failed to restore file ${file.path}`, { error: error.message });
      }
    }

    // Every entry in the manifest (or in the selection) is required. A single
    // missing, unsafe or checksum-failing file used to be tolerated as long as
    // one other file copied, and the run was then recorded as a successful
    // restore with storage and database out of step. Fail the run instead so
    // the caller's rollback runs.
    if (errors.length > 0) {
      throw new Error(
        `${errors.length} of ${filesToRestore.length} file restorations failed: ${errors.slice(0, 5).join('; ')}`
      );
    }

    return {
      filesRestored: restoredCount,
      totalFiles: filesToRestore.length,
      errors
    };
  }

  /**
   * Perform post-restore verification
   */
  async performPostRestoreVerification(manifest, options) {
    const verification = {
      isValid: true,
      errors: [],
      checksums: {}
    };

    try {
      // Verify database
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        // Check database connectivity
        try {
          await db.raw('SELECT 1');
        } catch (error) {
          verification.errors.push('Database connection failed after restore');
          verification.isValid = false;
        }

        // Compare table checksums if available
        if (manifest.database.row_counts) {
          for (const [table, expected] of Object.entries(manifest.database.row_counts)) {
            try {
              const result = await db(table).count('* as count').first();
              // pg-driver serialises `bigint` as string to preserve
              // precision for huge counts, so `result.count` on PG is
              // e.g. `"16"` while the manifest's `expected.rowCount`
              // is the JS number `16`. Strict `!==` flagged every
              // match as a mismatch on PG. Caught on PR #596 review:
              //   `Table activity_logs row count mismatch:
              //    expected 16, got 16`
              // every table, all "matching". Coerce both sides to
              // Number to compare reliably across SQLite (number) and
              // PG (string).
              const actual = Number(result.count);
              if (actual !== expected.rowCount) {
                verification.errors.push(
                  `Table ${table} row count mismatch: expected ${expected.rowCount}, got ${actual}`
                );
              }
            } catch (error) {
              verification.errors.push(`Failed to verify table ${table}: ${error.message}`);
            }
          }
        }
      }

      // Verify files. The whole required set, not a prefix: the first 100
      // entries used to be sampled "for performance", so a crafted manifest
      // only had to order the bad entry after them to pass.
      if (options.restoreType === 'full' || options.restoreType === 'files') {
        const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
        const filesToVerify = manifest.files.manifest;

        for (const file of filesToVerify) {
          const filePath = path.join(storagePath, file.path);
          // Same containment guard as performFilesRestore: a traversal
          // manifest entry (e.g. `../../etc/passwd`) was skipped during the
          // restore, so it must not be fs.access'd/hashed here either —
          // otherwise an existing outside file makes the skipped entry look
          // "verified" (and we'd read an arbitrary file off disk).
          if (pathEscapes(storagePath, filePath)) {
            verification.errors.push(`Refusing unsafe manifest path on verification: ${file.path}`);
            continue;
          }
          try {
            await fs.access(filePath);

            if (file.checksum) {
              const actualChecksum = await this.calculateChecksum(filePath);
              verification.checksums[file.path] = {
                expected: file.checksum,
                actual: actualChecksum,
                match: actualChecksum === file.checksum
              };

              if (actualChecksum !== file.checksum) {
                verification.errors.push(`Checksum mismatch for ${file.path}`);
              }
            }
          } catch (error) {
            verification.errors.push(`File not found after restore: ${file.path}`);
          }
        }
      }

    } catch (error) {
      verification.errors.push(`Verification error: ${error.message}`);
      verification.isValid = false;
    }

    verification.isValid = verification.errors.length === 0;
    return verification;
  }

  async replacePostgresDatabase(sqlFile) {
    const { host, port, user, password, database } = knexConfig.connection;
    const env = { ...process.env, PGPASSWORD: password };
    const args = ['-X', '-v', 'ON_ERROR_STOP=1', '-h', host, '-p', String(port), '-U', user];
    const maintenance = [...args, '-d', process.env.DB_CHECK_DB || 'postgres'];
    const range = await readPostgresDumpTimeoutRange(sqlFile);
    let omitTimeout = false;
    if (range) {
      const { stdout } = await spawnAsync('psql', [...maintenance, '-Atc', 'SHOW server_version_num'], { env });
      const version = Number(stdout.trim());
      if (!Number.isInteger(version) || version <= 0) throw new Error('Unable to determine PostgreSQL server version before restore');
      omitTimeout = version < 170000;
    }
    const databaseIdentifier = '"' + database.replace(/"/g, '""') + '"';
    const databaseLiteral = '\'' + database.replace(/'/g, '\'\'') + '\'';
    await db.destroy();
    await spawnAsync('psql', [...maintenance, '-c',
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${databaseLiteral} AND pid <> pg_backend_pid()`], { env });
    try {
      await spawnAsync('psql', [...maintenance, '-c', `DROP DATABASE IF EXISTS ${databaseIdentifier} WITH (FORCE)`], { env });
    } catch (error) {
      if (!/syntax error/i.test(error.stderr || error.message)) throw error;
      await spawnAsync('psql', [...maintenance, '-c', `DROP DATABASE IF EXISTS ${databaseIdentifier}`], { env });
    }
    await spawnAsync('psql', [...maintenance, '-c', `CREATE DATABASE ${databaseIdentifier}`], { env });
    const restoreArgs = [...args, '-d', database];
    if (omitTimeout) {
      await spawnFromStream('psql', restoreArgs, postgresDumpWithoutTimeout(sqlFile, range), { env });
    } else {
      await spawnFromFile('psql', restoreArgs, sqlFile, { env });
    }
  }

  async cleanInterruptedRestoreStages() {
    for (const stage of this.recoveryStages) {
      if (!path.basename(stage).startsWith(`.picflow-restore-${this.recoveryState.id}-`)) {
        throw new Error('Restore recovery journal contains an invalid staging path');
      }
      const parent = path.dirname(stage);
      const realParent = await fs.realpath(parent).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (realParent === null) continue;
      if (realParent !== parent) throw new Error('Restore staging parent changed');
      await fs.rm(stage, { recursive: true, force: true });
      await syncDirectory(parent);
    }
  }

  /** Recover only the parts the restore actually modified. */
  async attemptRollback(preRestoreBackupPath) {
    this.log('warn', 'Attempting rollback to pre-restore state...');

    // The same safety manifest anchors both rollback steps. Do not touch
    // either destination if it is missing or unreadable.
    JSON.parse(await fs.readFile(path.join(preRestoreBackupPath, 'backup-manifest.json'), 'utf8'));

    const rollbackResults = {};
    const failures = [];
    const runStep = async (part, rollback) => {
      try {
        await rollback();
        rollbackResults[part] = 'succeeded';
        this.log('info', `Rollback succeeded: ${part}`);
      } catch (error) {
        rollbackResults[part] = 'failed';
        failures.push(`${part}: ${error.message}`);
        this.log('error', `Rollback failed: ${part}`, { error: error.message });
      }
    };

    if (this.restoreDatabaseTouched) {
      await runStep('database', async () => {
        const dbBackupPath = path.join(preRestoreBackupPath, 'database.sql.gz');
        const decompressedPath = path.join(preRestoreBackupPath, 'database.sql');
        try {
          await this.decompressFile(dbBackupPath, decompressedPath);
          if (this.dbType === 'sqlite') {
            await db.destroy();
            const dbPath = knexConfig.connection.filename;
            assertSafeSqlitePath(decompressedPath);
            await spawnAsync('sqlite3', [dbPath, `.restore '${decompressedPath}'`]);
            const { stdout } = await spawnAsync('sqlite3', [dbPath, 'PRAGMA integrity_check']);
            if (stdout.trim() !== 'ok') throw new Error('SQLite rollback integrity check failed');
          } else {
            await this.replacePostgresDatabase(decompressedPath);
          }
          await require('../database/db').reinitPool();
          await invalidateSessionsIssuedSoFar();
        } finally {
          await fs.unlink(decompressedPath).catch(() => {});
        }
      });
    }

    if (this.restoreFilesTouched) {
      await runStep('files', async () => {
        const storageRoot = this.rollbackStorageRoot;
        const { getStoragePath } = require('../config/storage');
        if (!storageRoot || await fs.realpath(getStoragePath()) !== storageRoot
            || await fs.realpath(storageRoot) !== storageRoot) {
          throw new Error('Original storage location is no longer available for rollback');
        }
        const filesBackupPath = path.join(preRestoreBackupPath, 'files.tar.gz');
        await spawnAsync('tar', ['-xzf', filesBackupPath, '-C', path.dirname(storageRoot)]);
        await this.cleanInterruptedRestoreStages();
        await this.removeNewRestoreEntries();
        for (const file of this.overwrittenRestoreFiles) {
          if (await fs.realpath(file) !== file) throw new Error(`Rollback file changed: ${file}`);
          await syncFile(file);
          await syncDirectory(path.dirname(file));
        }
      });
    }

    if (failures.length) {
      const statuses = Object.entries(rollbackResults).map(([part, result]) => `${part} ${result}`).join(', ');
      const error = new Error(`Rollback failed (${statuses}): ${failures.join('; ')}. Manual intervention may be required.`);
      error.rollbackResults = rollbackResults;
      throw error;
    }
    this.log('info', 'Rollback completed successfully');
  }

  // Utility methods

  /**
   * Calculate file checksum
   */
  async calculateChecksum(filePath) {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);

    return new Promise((resolve, reject) => {
      stream.on('data', data => hash.update(data));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  /**
   * Compress file using gzip
   */
  async compressFile(inputPath, outputPath) {
    const gzip = zlib.createGzip({ level: 6 });
    const source = createReadStream(inputPath);
    const destination = createWriteStream(outputPath);
    await pipeline(source, gzip, destination);
  }

  async prepareDatabaseDump(inputPath) {
    if (!inputPath.endsWith('.gz')) return { file: inputPath };
    await fs.mkdir(this.tempDir, { recursive: true });
    const directory = await fs.mkdtemp(path.join(this.tempDir, 'database-'));
    try {
      let file = path.join(directory, 'dump');
      await this.decompressFile(inputPath, file);
      if (this.dbType === 'postgresql' && await hasGzipHeader(file)) {
        const sql = path.join(directory, 'legacy.sql');
        await this.decompressFile(file, sql);
        if (await hasGzipHeader(sql)) throw new Error('Unsupported PostgreSQL backup: more than two gzip layers');
        await fs.unlink(file);
        file = sql;
      }
      return { file, directory };
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Decompress gzip file
   */
  async decompressFile(inputPath, outputPath) {
    // Bound the EXPANDED size (GHSA-h652). gunzip happily inflates a small
    // crafted .gz into an unbounded stream, filling the disk before any later
    // validation runs. Cap it and fail the pipeline the moment the limit is
    // crossed. The default is deliberately generous — real database dumps are
    // large — and overridable for installs with genuinely bigger data.
    const configured = Number(process.env.RESTORE_MAX_DECOMPRESSED_BYTES);
    const maxBytes = Number.isFinite(configured) && configured > 0
      ? configured
      : 50 * 1024 * 1024 * 1024; // 50 GB

    let written = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        written += chunk.length;
        if (written > maxBytes) {
          return cb(new Error(
            `Decompressed size exceeds limit of ${maxBytes} bytes — refusing to continue`
          ));
        }
        cb(null, chunk);
      },
    });

    const gunzip = zlib.createGunzip();
    const source = createReadStream(inputPath);
    const destination = createWriteStream(outputPath);
    await pipeline(source, gunzip, limiter, destination);
  }

  /**
   * Pinned http/https agents for an S3 client, built from the endpoint's
   * validated addresses. Every restore download from S3 goes through this.
   *
   * SSRF guard: an admin-configured S3 endpoint could point at a
   * private/internal or cloud-metadata address for unauthenticated egress
   * via the server, so the endpoint is resolved and vetted first.
   * Prod-only, matching S3StorageAdapter's own gate (dev points at
   * localhost MinIO deliberately). No custom endpoint (default AWS) means
   * nothing to pin.
   *
   * A boolean isHostAllowed() preflight is check-then-connect: the AWS
   * SDK re-resolves the endpoint hostname on its own when it actually
   * connects, so a DNS-rebinding attacker (or an infra rebinding
   * condition) could answer the preflight lookup with a public address
   * and the SDK's own later lookup with a private/metadata one.
   * validateExternalUrlAsync's resolved addresses get pinned into the
   * S3Client's requestHandler via pinnedRequestOptions for path-style
   * requests. Virtual-hosted S3 requests change the hostname to
   * bucket.endpoint, so those use s3EndpointAgents instead: it accepts only
   * that exact configured bucket host and revalidates every DNS answer.
   */
  async s3RequestAgents(s3Config) {
    if (process.env.NODE_ENV !== 'production' || !s3Config || !s3Config.endpoint) return {};
    const { validateExternalUrlAsync } = require('../utils/networkValidation');
    const { pinnedRequestOptions } = require('../utils/pinnedRequest');
    const endpointUrl = /^https?:\/\//.test(s3Config.endpoint)
      ? s3Config.endpoint
      : `https://${s3Config.endpoint}`;
    const urlCheck = await validateExternalUrlAsync(endpointUrl);
    if (!urlCheck.valid) {
      const approved = urlCheck.reason === 'private' && await this.approvedPrivateS3Agents(s3Config);
      if (approved) return approved;
      throw new Error('S3 endpoint resolves to a private or internal network address');
    }
    const forcePathStyle = s3Config.forcePathStyle === true || s3Config.forcePathStyle === 'true';
    const autoPathStyle = s3Config.autoPathStyleForCustomEndpoint !== false
      && s3Config.autoPathStyleForCustomEndpoint !== 'false';
    if (!forcePathStyle && !autoPathStyle && s3Config.bucket) {
      const policy = require('../utils/s3EndpointPolicy');
      return policy.s3EndpointAgents(s3Config.endpoint, {
        sslEnabled: s3Config.sslEnabled !== false,
        bucket: s3Config.bucket,
      });
    }
    const { httpAgent, httpsAgent } = pinnedRequestOptions(urlCheck);
    return { httpAgent, httpsAgent };
  }

  /**
   * A private endpoint a Super Admin approved for backups (issue 1641) is
   * restorable from too. Its agents re-validate every connection instead of
   * pinning, which holds the same line against rebinding; link-local and
   * metadata answers stay refused. Null when not approved, including when the
   * approval cannot be read.
   */
  async approvedPrivateS3Agents(s3Config) {
    const policy = require('../utils/s3EndpointPolicy');
    let approval = null;
    try {
      const row = await db('app_settings').where({ setting_key: policy.APPROVAL_SETTING }).first();
      approval = row ? row.setting_value : null;
      try { approval = JSON.parse(approval); } catch (_) { /* stored unquoted */ }
    } catch (error) {
      logger.warn('Could not read the S3 private endpoint approval; treating it as absent', { error: error.message });
      return null;
    }
    const sslEnabled = s3Config.sslEnabled !== false;
    if (!policy.isPrivateEndpointApproved(s3Config.endpoint, sslEnabled, approval)) return null;
    const access = { sslEnabled, allowPrivate: true, bucket: s3Config.bucket };
    await policy.assertS3EndpointAllowed(s3Config.endpoint, access);
    return { ...policy.s3EndpointAgents(s3Config.endpoint, access), allowPrivateEndpoint: true };
  }

  /**
   * Download file from S3
   */
  async downloadFileFromS3(s3Url, localPath, s3Config) {
    const s3PathMatch = s3Url.match(/^s3:\/\/([^/]+)\/(.+)$/);
    if (!s3PathMatch) {
      throw new Error('Invalid S3 URL format');
    }

    const [, bucket, key] = s3PathMatch;
    // This method calls S3StorageAdapter.download() directly rather than
    // going through testConnection(), so it depends entirely on the vetted
    // agents. Include the parsed bucket for virtual-hosted addressing.
    const pinnedAgents = await this.s3RequestAgents({ ...s3Config, bucket });

    const s3Client = new S3StorageAdapter({
      ...s3Config,
      bucket,
      ...pinnedAgents
    });

    // Only the manifest comes through here; it is read whole into memory.
    await downloadS3ObjectBounded(s3Client, key, localPath, MAX_MANIFEST_BYTES, { label: 'Backup manifest' });
  }

  /**
   * Calculate current storage usage
   */
  async calculateCurrentStorageUsage() {
    const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

    let totalSize = 0;
    async function calculateDirSize(dirPath) {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          await calculateDirSize(fullPath);
        } else if (entry.isFile()) {
          const stats = await fs.stat(fullPath);
          totalSize += stats.size;
        }
      }
    }

    await calculateDirSize(storagePath);
    return totalSize;
  }

  /**
   * Format bytes to human readable
   */
  formatBytes(bytes, decimals = 2) {
    return formatBytes(bytes, decimals);
  }

  /**
   * Update progress
   */
  updateProgress(message, details = {}) {
    this.currentProgress = {
      message,
      details,
      timestamp: new Date()
    };
    logger.info(`Restore progress: ${message}`, details);
  }

  /**
   * Get current progress
   */
  getProgress() {
    return this.currentProgress;
  }

  /**
   * Log message
   */
  log(level, message, details = {}) {
    const logEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      details
    };

    this.restoreLog.push(logEntry);
    logger[level](message, details);
  }

  /**
   * Sanitize options for logging
   */
  sanitizeOptions(options) {
    const sanitized = { ...options };
    if (sanitized.s3Config) {
      sanitized.s3Config = {
        ...sanitized.s3Config,
        accessKeyId: sanitized.s3Config.accessKeyId ? '***' : undefined,
        secretAccessKey: sanitized.s3Config.secretAccessKey ? '***' : undefined
      };
    }
    return sanitized;
  }

  /**
   * Get restore history
   */
  async getRestoreHistory(limit = 10) {
    return await db('restore_runs')
      .orderBy('started_at', 'desc')
      .limit(limit);
  }

  /**
   * Generate restore report
   */
  generateRestoreReport(restoreResult) {
    const report = [];

    report.push('=== RESTORE OPERATION REPORT ===');
    report.push(`Status: ${restoreResult.success ? 'SUCCESS' : 'FAILED'}`);
    report.push(`Duration: ${restoreResult.duration}s`);
    report.push(`Dry Run: ${restoreResult.dryRun ? 'Yes' : 'No'}`);

    if (restoreResult.result) {
      report.push('\n--- Restore Results ---');
      report.push(`Database Restored: ${restoreResult.result.databaseRestored ? 'Yes' : 'No'}`);
      report.push(`Files Restored: ${restoreResult.result.filesRestored || 0}`);
      if (restoreResult.result.errors && restoreResult.result.errors.length > 0) {
        report.push(`Errors: ${restoreResult.result.errors.length}`);
        restoreResult.result.errors.forEach(err => report.push(`  - ${err}`));
      }
    }

    if (restoreResult.verification) {
      report.push('\n--- Verification Results ---');
      report.push(`Valid: ${restoreResult.verification.isValid ? 'Yes' : 'No'}`);
      if (restoreResult.verification.errors.length > 0) {
        report.push('Errors:');
        restoreResult.verification.errors.forEach(err => report.push(`  - ${err}`));
      }
    }

    if (restoreResult.preRestoreBackup) {
      report.push('\n--- Safety Backup ---');
      report.push(`Location: ${restoreResult.preRestoreBackup}`);
    }

    report.push('\n--- Operation Log ---');
    restoreResult.logs.forEach(log => {
      report.push(`[${log.timestamp}] ${log.level.toUpperCase()}: ${log.message}`);
    });

    return report.join('\n');
  }
}

// Create singleton instance
const restoreService = new RestoreService();

module.exports = {
  restoreService,
  RestoreService, // Export class for testing
  // Exposed for tests: the manifest `database.backup_file` containment +
  // sqlite dot-command charset rules (GHSA-xfvx) are worth pinning directly.
  _internal: {
    getConfiguredBackupRoots,
    isContainedInRoots,
    assertSafeSqlitePath,
    pathEscapes,
    resolveContainedDbBackupCandidates,
    resolveExistingContainedDbBackupPath,
    getRealRoots,
    isContainedInRealRoots,
    verifyDatabaseDumpChecksum,
    getRestoreMaxFileBytes,
    nextSessionCutoff,
    openRestoreSource,
    writeBounded,
    downloadS3ObjectBounded,
    MAX_MANIFEST_BYTES,
  },
};
