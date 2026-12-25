const workflowBackup = require('./workflowBackup');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const crypto = require('crypto');
const childProcess = require('child_process');
const os = require('os');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const cron = require('node-cron');
const { CronExpressionParser } = require('cron-parser');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const { formatBytes } = require('../utils/formatBytes');
const { formatBoolean } = require('../utils/dbCompat');
const backupManifest = require('./backupManifest');
const { collectLegacyStoredFiles, storedPathMap, storedPathChecksums } = require('../utils/legacyStoredFiles');
const S3StorageAdapter = require('./storage/s3Storage');
const { backupS3Access } = require('../utils/s3EndpointPolicy');
const { resolveBackupTarget, SHARED_TARGET_PROPERTY } = require('./sharedBackupTarget');
const packageJson = require('../../package.json');

const service = {};
let backupJob = null;
let isRunning = false;
let activeRunId = null;

function ensureMockableExec() {
  const current = childProcess.exec;
  if (current && typeof current === 'function' && current._isMockFunction) {
    return;
  }

  const original = current ? current.bind(childProcess) : (() => { throw new Error('child_process.exec unavailable'); });

  const wrapper = (...args) => {
    if (wrapper._queue && wrapper._queue.length) {
      const impl = wrapper._queue.shift();
      return impl(...args);
    }
    if (wrapper._impl) {
      return wrapper._impl(...args);
    }
    return original(...args);
  };

  wrapper.mockImplementation = (impl) => {
    wrapper._impl = impl;
    return wrapper;
  };

  wrapper.mockImplementationOnce = (impl) => {
    if (!wrapper._queue) {
      wrapper._queue = [];
    }
    wrapper._queue.push(impl);
    return wrapper;
  };

  wrapper.getMockImplementation = () => wrapper._impl || null;

  wrapper.mockReset = wrapper.mockClear = () => {
    wrapper._impl = null;
    if (wrapper._queue) {
      wrapper._queue.length = 0;
    }
  };

  Object.defineProperty(wrapper, '_isMockFunction', { value: true });

  childProcess.exec = wrapper;
}

ensureMockableExec();


async function resolveConfigWithFallback() {
  let config;
  const getter = service.getBackupConfig;

  if (getter && getter._isMockFunction) {
    const impl = getter.getMockImplementation ? getter.getMockImplementation() : null;
    if (impl) {
      config = await getter();
    } else {
      config = await getBackupConfigInternal();
    }
  } else {
    config = await getBackupConfigInternal();
  }

  const hasEnabled = config && Object.prototype.hasOwnProperty.call(config, 'backup_enabled');
  const hasSchedule = config && (Object.prototype.hasOwnProperty.call(config, 'backup_schedule')
    || (config.__raw && Object.prototype.hasOwnProperty.call(config.__raw, 'backup_schedule')));

  if (!config || !hasEnabled || !hasSchedule) {
    const fallback = await getBackupConfigInternal();
    if (!fallback) {
      return resolveBackupTarget(config);
    }
    if (!config) {
      return resolveBackupTarget(fallback);
    }

    const merged = { ...config };
    Object.keys(fallback).forEach((key) => {
      if (
        !Object.prototype.hasOwnProperty.call(merged, key)
        || key === 'backup_schedule'
        || key === 'backup_enabled'
      ) {
        merged[key] = fallback[key];
      }
    });

    const rawCombined = { ...(fallback.__raw || {}), ...(config.__raw || {}) };
    Object.defineProperty(merged, '__raw', {
      value: rawCombined,
      enumerable: false,
      configurable: true
    });

    return resolveBackupTarget(merged);
  }

  return resolveBackupTarget(config);
}

function getStoragePath() {
  return process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
}
const { localDestinationHint } = require('../utils/localBackupDestination');

function normalizeBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'true') {
      return true;
    }
    if (trimmed === 'false') {
      return false;
    }
  }
  return Boolean(value);
}

function parseSettingValue(raw) {
  if (raw === null || raw === undefined) {
    return raw;
  }

  if (typeof raw !== 'string') {
    return raw;
  }

  const trimmed = raw.trim();
  if (!trimmed.length) {
    return trimmed;
  }

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    if (trimmed.toLowerCase() === 'true') {
      return true;
    }
    if (trimmed.toLowerCase() === 'false') {
      return false;
    }
    if (!Number.isNaN(Number(trimmed))) {
      return Number(trimmed);
    }
    return raw;
  }
}

async function calculateChecksum(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fsSync.createReadStream(filePath);

  return new Promise((resolve, reject) => {
    stream.on('data', data => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function getCurrentSchemaVersion() {
  try {
    const record = await db('knex_migrations')
      .orderBy('id', 'desc')
      .first();
    return record ? record.name : 'unknown';
  } catch (error) {
    logger.error('Failed to get schema version:', error);
    return 'unknown';
  }
}

async function getBackupConfigInternal() {
  try {
    const settings = await db('app_settings')
      .where('setting_type', 'backup')
      .select('setting_key', 'setting_value');

    const config = {};
    const raw = {};
    settings.forEach(({ setting_key: key, setting_value: value }) => {
      raw[key] = value;
      config[key] = parseSettingValue(value);
    });

    Object.defineProperty(config, '__raw', {
      value: raw,
      enumerable: false,
      configurable: true
    });

    return config;
  } catch (error) {
    logger.error('Failed to get backup configuration:', error);
    return null;
  }
}

async function hasDatabaseChanged(sinceTime) {
  try {
    const tablesToCheck = [
      'events',
      'photos',
      'admin_users',
      'app_settings',
      'access_logs'
    ];

    for (const table of tablesToCheck) {
      try {
        const updated = await db(table)
          .where('updated_at', '>', sinceTime)
          .limit(1)
          .first();
        if (updated) {
          return true;
        }

        const created = await db(table)
          .where('created_at', '>', sinceTime)
          .limit(1)
          .first();
        if (created) {
          return true;
        }
      } catch (innerError) {
        logger.debug(`Skipping change detection for table ${table}:`, innerError.message);
      }
    }
    return false;
  } catch (error) {
    logger.error('Failed to check database changes:', error);
    return true;
  }
}

/**
 * Run an inline database dump (default ON) and then verify a usable dump
 * is actually on disk before letting the file-backup proceed. Returns the
 * verified `databaseInfo` so the caller can pass it straight into the
 * manifest builder without re-querying.
 *
 * Why this lives here and not inline in `runBackupInternal`:
 *   - Encapsulates the "Run Backup Now must include DB" guarantee
 *     introduced when the silent files-only bug was discovered
 *     (2026-05-29 — admin lost project data after `docker compose down -v`)
 *   - Lets the manifest path share the same `databaseInfo` object
 *     instead of doing a second `getDatabaseBackupInfo()` round-trip
 *   - Thrown errors bubble up to `runBackupInternal`'s catch, which
 *     marks the `backup_runs` row failed for the admin to review
 *
 * Default-ON semantics: `backup_database_inline_dump` is only treated
 * as disabled when explicitly set to false. `undefined` (the case on
 * every existing install that predates the setting) falls through to
 * the safe-default ON branch. `normalizeBoolean(undefined)` returns
 * false, so a naive `!== false` check would silently disable the
 * inline dump for every upgrading install.
 */
async function ensureDatabaseDumpForBackup(config) {
  const inlineDumpExplicitlyOff = config.backup_database_inline_dump !== undefined
    && config.backup_database_inline_dump !== null
    && normalizeBoolean(config.backup_database_inline_dump) === false;

  if (!inlineDumpExplicitlyOff) {
    logger.info('Running inline database dump before file backup...');
    const { databaseBackupService } = require('./databaseBackup');
    const dumpResult = await databaseBackupService.backup({});
    logger.info(`Inline database dump completed: ${dumpResult.path} ` +
      `(${(dumpResult.size / 1024 / 1024).toFixed(2)} MB)`);
  }

  const databaseInfo = await service.getDatabaseBackupInfo();
  if (!databaseInfo.backupFile) {
    throw new Error(
      'No database backup available to include in this file backup. ' +
      'Either keep backup_database_inline_dump enabled (default) or configure ' +
      'backup_database_schedule and let it run at least once first.'
    );
  }

  let dumpStat;
  try {
    dumpStat = await fs.stat(databaseInfo.backupFile);
  } catch (statErr) {
    if (statErr.code === 'ENOENT') {
      throw new Error(
        `Database backup file at ${databaseInfo.backupFile} is missing from disk. ` +
        'Refusing to proceed with file backup; configure backup_database_schedule or ' +
        'keep backup_database_inline_dump enabled.'
      );
    }
    throw statErr;
  }
  if (!dumpStat.size) {
    throw new Error(
      `Database backup file at ${databaseInfo.backupFile} is empty (0 bytes). ` +
      'Refusing to proceed with file backup to avoid shipping a manifest with no DB content.'
    );
  }

  return databaseInfo;
}

async function getDatabaseBackupInfoInternal() {
  try {
    const recent = await db('database_backup_runs')
      .where('status', 'completed')
      .orderBy('completed_at', 'desc')
      .first();

    if (recent && recent.file_path) {
      const hasChanged = await hasDatabaseChanged(recent.completed_at);
      // Postgres jsonb columns come back already parsed; sqlite TEXT comes
      // back as a JSON string. Accept both.
      const parseField = (v) => {
        if (v == null) return null;
        if (typeof v === 'object') return v;
        try { return JSON.parse(v); } catch { return null; }
      };
      const stats = parseField(recent.statistics);
      const checksums = parseField(recent.table_checksums);
      return {
        type: recent.backup_type || 'unknown',
        backupFile: recent.file_path,
        // file_size_bytes is a bigInteger column — node-postgres returns int8
        // as a STRING, and `backedUpSize += size` then concatenates instead of
        // adding (issue #871: "167.6 TB" dashboard size). Coerce at the source.
        size: Number(recent.file_size_bytes) || 0,
        checksum: recent.checksum,
        hasChanged,
        backupTime: recent.completed_at,
        tables: (stats && stats.tables) || {},
        rowCounts: checksums || {}
      };
    }

    return {
      type: process.env.DB_TYPE === 'postgresql' ? 'postgresql' : 'sqlite',
      backupFile: null,
      size: 0,
      checksum: null,
      hasChanged: true,
      tables: {},
      rowCounts: {}
    };
  } catch (error) {
    logger.error('Failed to get database backup info:', error);
    return {
      type: 'unknown',
      backupFile: null,
      size: 0,
      checksum: null,
      hasChanged: true,
      tables: {},
      rowCounts: {}
    };
  }
}

function isExcludedName(name, excludePatterns) {
  return excludePatterns.some(pattern => {
    if (pattern.includes('*')) {
      // Escape regex metacharacters before expanding the glob star — the
      // raw replace turned '.nfs*' into /^.nfs.*$/ whose leading dot
      // matched any character (e.g. 'anfs-photo.jpg' was excluded too).
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const regex = new RegExp(`^${escaped}$`);
      return regex.test(name);
    }
    return name === pattern;
  });
}

/**
 * The directories below the storage root that a local backup writes into, as
 * the walker will meet them (issue 1780).
 *
 * A local destination inside a backed-up folder (say <storage>/uploads/backups)
 * made every run copy the previous run's output: one more nested copy of the
 * tree per backup, until the volume was full. The walker skips these instead.
 * Saving such a path is not refused, because installs that already have one
 * could no longer save their backup form. A destination that IS a backed-up
 * folder cannot be skipped; see backedUpFolderAtDestination.
 *
 * Only for a local destination: with S3 or rsync selected, a leftover local
 * path is not written to, and skipping it would drop real files.
 *
 * `paths` are matched by name, `ids` by what the directory is on disk.
 */
// A directory as the filesystem knows it, whatever path led there. Docker can
// show one host folder at two container paths (the /backup mount placed below
// the storage mount), and no path comparison sees that. Null when the
// directory is missing or the filesystem reports no inode.
const dirIdentity = (dir) => fs.stat(dir, { bigint: true })
  .then((stats) => (stats.ino ? `${stats.dev}:${stats.ino}` : null), () => null);

const NO_OWN_OUTPUT = { paths: [], ids: [], atStorageRoot: false };

async function ownOutputDirs(config, storagePath) {
  if ((config.backup_destination_type || 'local').toLowerCase() !== 'local') return NO_OWN_OUTPUT;
  // The same defaults performLocalBackup and saveManifestToLocal apply.
  const destination = config.backup_destination_path || path.join(storagePath, 'backups');
  const candidates = [destination, config.backup_manifest_path].filter(Boolean);
  // Through symlinks, so a destination reached by another name is still
  // recognised. A path that does not exist yet (the backup creates it) is
  // resolved from its nearest existing ancestor, or it would not compare
  // with a storage root that is itself reached through a link.
  const real = async (p) => {
    let current = path.resolve(p);
    const missing = [];
    for (;;) {
      try {
        return path.join(await fs.realpath(current), ...missing);
      } catch (error) {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(p);
        missing.unshift(path.basename(current));
        current = parent;
      }
    }
  };
  const root = await real(storagePath);
  const rootId = await dirIdentity(storagePath);
  const paths = [];
  const ids = [];
  let atStorageRoot = false;
  for (const candidate of candidates) {
    const rel = path.relative(root, await real(candidate));
    const id = await dirIdentity(candidate);
    // Only the destination: files are copied there under their storage-
    // relative path, so with the storage root as destination every file
    // would be copied onto itself. A manifest folder there harms nothing.
    if (candidate === destination && (rel === '' || (id && id === rootId))) atStorageRoot = true;
    const inside = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    if (inside) paths.push(path.join(storagePath, rel));
    if (id && id !== rootId) ids.push(id);
  }
  return { paths, ids, atStorageRoot };
}

/**
 * The backed-up folder a local destination (or manifest folder) IS, '.' for
 * the storage root, or null.
 *
 * Skipping cannot help here: with the destination set to <storage>/uploads
 * itself, that folder's own files and the backup's output share one
 * directory and cannot be told apart, so the walker would either keep
 * nesting copies or drop the folder from the backup. The run refuses
 * instead, and the connection test says so.
 */
async function backedUpFolderAtDestination(config, { everyPath = false } = {}) {
  const storagePath = getStoragePath();
  const own = await ownOutputDirs(config, storagePath);
  if (own.atStorageRoot) return '.';
  if (own.paths.length === 0 && own.ids.length === 0) return null;
  // everyPath: also the folders that are switched off. The connection test
  // probes a form that is not saved yet, so the "what to back up" toggles it
  // would be judged by are not the ones the next run uses.
  const targets = everyPath ? await loadBackupPathRows({ includeDisabled: true }) : await resolveBackupPaths(config);
  for (const target of targets) {
    const dir = path.join(storagePath, target.path);
    if (own.paths.includes(dir)) return target.path;
    const id = own.ids.length > 0 ? await dirIdentity(dir) : null;
    if (id && own.ids.includes(id)) return target.path;
  }
  return null;
}

function destinationIsBackedUpFolderMessage(folder) {
  if (folder === '.') {
    return 'The backup destination is the storage folder itself, so every file would be copied onto itself. '
      + 'Use a folder of its own, for example a subfolder such as "backups" or a directory outside the storage folder.';
  }
  return `The backup destination is the backed-up folder "${folder}" itself, so every run would copy the previous one. `
    + 'Use a folder of its own, for example a subfolder of it or a directory outside the storage folder.';
}

async function scanDirectory(dirPath, fileList, basePath, excludePatterns = [], skip = NO_OWN_OUTPUT, allowMissingRoot = true) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const relativePath = path.relative(basePath, fullPath);

      if (isExcludedName(entry.name, excludePatterns)) {
        continue;
      }

      // Do not silently omit configured data reached through a symlink. The
      // walker intentionally never follows links (to prevent escape and
      // cycles), so treating one as an ordinary skip could mark an
      // incomplete snapshot successful without telling the operator.
      if (entry.isSymbolicLink()) {
        throw new Error(`Backup source contains a symbolic link: ${relativePath}`);
      }

      if (entry.isDirectory()) {
        if (skip.paths.includes(fullPath)) continue;
        if (skip.ids.length > 0 && skip.ids.includes(await dirIdentity(fullPath))) continue;
        // Missing configured roots are optional (for example, archives may
        // be disabled), but a directory disappearing midway through a walk
        // must fail the backup rather than silently omit a subtree.
        await scanDirectory(fullPath, fileList, basePath, excludePatterns, skip, false);
      } else if (entry.isFile()) {
        const stats = await fs.stat(fullPath);
        fileList.push({
          path: fullPath,
          relativePath,
          size: stats.size,
          modified: stats.mtime
        });
      }
    }
  } catch (error) {
    // A missing optional folder is a valid empty input, but permission,
    // I/O, and other scan errors must fail the run. Logging and continuing
    // produced a successful-looking restore point with silently omitted data.
    if (error.code !== 'ENOENT' || !allowMissingRoot) {
      logger.error(`Failed to scan directory ${dirPath}:`, error);
      throw new Error(`Backup scan failed for a configured source directory (${error.code || 'I/O error'}).`);
    }
  }
}

/**
 * Hard-coded fallback when `backup_paths` is missing/empty. Mirrors
 * the canonical seed in migration 109 — kept here as defense in depth
 * so the walker can never silently degrade to "no directories scanned"
 * because of a seed problem.
 *
 * Order matches the legacy behavior of the inlined sequence this
 * function used to contain.
 */
const LEGACY_BACKUP_PATHS = [
  { path: 'events/active',    feature_flag: null },
  { path: 'events/archived',  feature_flag: 'backup_include_archived' },
  { path: 'thumbnails',       feature_flag: null },
  { path: 'previews',         feature_flag: null },
  { path: 'heroes',           feature_flag: null },
  { path: 'uploads',          feature_flag: null },
  { path: 'transfers',        feature_flag: null },
];

// "What to Backup" opt-OUT toggles written by BackupConfiguration.tsx.
// Default-ON semantics: only an explicit false excludes the path, so
// installs that never saved the backup form keep backing up everything
// (issue #871: unchecking Thumbnails had no effect because these keys
// were stored but never read).
const OPT_OUT_FLAGS = {
  'events/active': 'backup_include_photos',
  'thumbnails': 'backup_include_thumbnails',
};

// The UI "Archives" checkbox writes backup_include_archives (plural) while
// the feature_flag rows use backup_include_archived — accept both.
const FLAG_ALIASES = {
  backup_include_archived: 'backup_include_archives',
};

// Filesystem noise that must never land in a backup: NFS silly-rename
// artifacts (issue #871 showed .nfs* files uploaded to S3) and OS metadata.
const DEFAULT_EXCLUDE_PATTERNS = ['.nfs*', '.DS_Store', 'Thumbs.db'];

/**
 * Resolve the walker's target subdirectories from `backup_paths`.
 *
 * Layered fallback (defense in depth — no scenario where the walker
 * silently scans nothing):
 *   1. Read `backup_paths` rows where include_in_default = true,
 *      ordered by display_order.
 *   2. If the table is missing OR returns zero rows, fall back to
 *      LEGACY_BACKUP_PATHS. Logged loudly so the admin sees it.
 *
 * Per-row gating: when `feature_flag` is set, the corresponding
 * config key in `app_settings` must resolve truthy for that path to
 * be included. Mirrors the historical `includeArchived` parameter,
 * but now driven by data instead of a hard-coded boolean.
 *
 * @param {object} config  resolved backup config (parseSettingValue'd).
 *                         Used to evaluate feature_flag gates.
 * @returns {Promise<Array<{ path: string, feature_flag: string|null }>>}
 */
async function loadBackupPathRows({ includeDisabled = false } = {}) {
  try {
    if (!(await db.schema.hasTable('backup_paths'))) {
      logger.warn('backup_paths table missing — falling back to LEGACY_BACKUP_PATHS');
      return LEGACY_BACKUP_PATHS;
    }
    let query = db('backup_paths')
      .orderBy('display_order', 'asc')
      .select('path', 'feature_flag', 'include_in_default');
    if (!includeDisabled) {
      query = query.where('include_in_default', formatBoolean(true));
    }
    const rows = await query;
    if (!rows.filter((r) => normalizeBoolean(r.include_in_default)).length) {
      logger.warn('backup_paths has no rows with include_in_default=true — falling back to LEGACY_BACKUP_PATHS');
      return LEGACY_BACKUP_PATHS;
    }
    return rows;
  } catch (err) {
    logger.warn(`Failed to query backup_paths (${err.message}) — falling back to LEGACY_BACKUP_PATHS`);
    return LEGACY_BACKUP_PATHS;
  }
}

// Per-row gate. Applies the UI opt-out toggles first, then feature_flag
// gating: a row with feature_flag='backup_include_archived' requires the
// corresponding config key to be truthy (same semantics as the historical
// `includeArchived` parameter).
function backupPathIncluded(row, config) {
  const optOutKey = OPT_OUT_FLAGS[row.path];
  if (optOutKey && config) {
    const optOutValue = config[optOutKey];
    if (optOutValue !== undefined && optOutValue !== null && normalizeBoolean(optOutValue) === false) {
      return false;
    }
  }
  if (!row.feature_flag) return true;
  let flagValue;
  if (config) {
    // The alias (backup_include_archives) is what the current UI writes;
    // the canonical singular key is seeded true by migration on every
    // install, so the UI value must take precedence or the checkbox can
    // never turn the flag off.
    const alias = FLAG_ALIASES[row.feature_flag];
    if (alias && config[alias] !== undefined && config[alias] !== null) {
      flagValue = config[alias];
    } else {
      flagValue = config[row.feature_flag];
    }
  }
  return normalizeBoolean(flagValue);
}

// The raw config value the gate actually consulted for a row's feature
// flag (alias-aware) — the coverage report shows it next to the status,
// so it must not display the shadowed seeded key.
function effectiveFlagValue(row, config) {
  if (!row.feature_flag || !config) return undefined;
  const alias = FLAG_ALIASES[row.feature_flag];
  if (alias && config[alias] !== undefined && config[alias] !== null) {
    return config[alias];
  }
  return config[row.feature_flag];
}

async function resolveBackupPaths(config) {
  return (await loadBackupPathRows()).filter((row) => backupPathIncluded(row, config));
}

// The rows the admin de-selected — the rsync destination needs them as
// --exclude filters because it syncs the whole storage root rather than
// the walker's file list. Includes rows with include_in_default=false,
// which the enabled-only loader would otherwise hide from rsync entirely.
async function resolveExcludedBackupPaths(config) {
  const rows = await loadBackupPathRows({ includeDisabled: true });
  return rows.filter((row) => {
    const disabled = row.include_in_default !== undefined && !normalizeBoolean(row.include_in_default);
    return disabled || !backupPathIncluded(row, config);
  });
}

/**
 * Bucket actually-backed-up files into their owning `backup_paths` row.
 *
 * Uses longest-prefix match — e.g. `events/active/E1/photo.jpg` matches
 * `events/active` (length 13) rather than `events` (length 6, if that
 * row existed). This handles the case where a future feature ships a
 * nested backup_paths row that overlaps an existing one.
 *
 * @param {string[]} backedUpRelativePaths — paths that actually got
 *        copied / uploaded (post-incremental-filter). The exact list
 *        the destination implementation reports back.
 * @param {Array<{relativePath, size}>} allFiles — the full file
 *        catalogue from the walker, used as a size lookup table.
 * @returns {Promise<Record<string, { count: number, size: number }>>}
 *        keyed by `backup_paths.path` (e.g. 'events/active'). Paths
 *        with zero matches are omitted to keep the manifest compact.
 */
async function computePerPathStats(backedUpRelativePaths, allFiles) {
  if (!backedUpRelativePaths || backedUpRelativePaths.length === 0) {
    return {};
  }

  // Reuse the same source of truth the walker uses, so a row toggled
  // off by include_in_default doesn't appear in the breakdown either.
  let configuredPaths;
  try {
    if (await db.schema.hasTable('backup_paths')) {
      configuredPaths = await db('backup_paths')
        .where('include_in_default', formatBoolean(true))
        .orderBy('display_order', 'asc')
        .select('path');
    }
  } catch (err) {
    logger.warn(`Could not load backup_paths for per-path stats — falling back to legacy: ${err.message}`);
  }
  if (!configuredPaths || configuredPaths.length === 0) {
    configuredPaths = LEGACY_BACKUP_PATHS.map((p) => ({ path: p.path }));
  }

  // Longest-prefix-first so nested paths win over their parents.
  const sortedPaths = configuredPaths
    .map((row) => row.path)
    .sort((a, b) => b.length - a.length);

  // Size lookup. relativePath uses OS path separators in `allFiles`
  // (whatever scanDirectory built); the backup_paths rows always use
  // forward slashes. Normalize the lookup key once.
  const sizeByPath = new Map();
  for (const f of allFiles || []) {
    sizeByPath.set(f.relativePath.split(path.sep).join('/'), f.size || 0);
  }

  const stats = {};
  for (const relativePath of backedUpRelativePaths) {
    const norm = relativePath.split(path.sep).join('/');
    // Find the longest configured path that this file's relativePath starts with.
    const match = sortedPaths.find(
      (p) => norm === p || norm.startsWith(`${p}/`)
    );
    if (!match) continue; // file outside any configured path (shouldn't happen)
    if (!stats[match]) stats[match] = { count: 0, size: 0 };
    stats[match].count += 1;
    stats[match].size += sizeByPath.get(norm) || 0;
  }

  return stats;
}

async function getFilesToBackupInternal(configOrIncludeArchived = true) {
  const files = [];
  const storagePath = getStoragePath();

  // Backward-compatible call signature:
  //   - Boolean `true|false` → legacy `includeArchived` argument. We
  //     forge a config-shaped object so the feature-flag gating
  //     resolves the same way the old code path did.
  //   - Object             → full resolved backup config (preferred).
  //   - Anything else      → treated as "include archived" (truthy).
  let config;
  if (typeof configOrIncludeArchived === 'object' && configOrIncludeArchived !== null) {
    config = configOrIncludeArchived;
  } else {
    config = { backup_include_archived: normalizeBoolean(configOrIncludeArchived) };
  }

  const targets = await resolveBackupPaths(config);

  // backup_exclude_patterns was only honored by the rsync destination
  // (as --exclude args); the local/S3 walker ignored it. Merge it with
  // the always-on noise filters here so every destination agrees.
  const configuredExcludes = Array.isArray(config.backup_exclude_patterns)
    ? config.backup_exclude_patterns
    : [];
  const excludePatterns = [...new Set([...DEFAULT_EXCLUDE_PATTERNS, ...configuredExcludes])];

  // Never the backup's own output (issue 1780).
  const ownOutput = await ownOutputDirs(config, storagePath);

  for (const target of targets) {
    await scanDirectory(path.join(storagePath, target.path), files, storagePath, excludePatterns, ownOutput);
  }

  // Documents a row names in the legacy root (<cwd>/storage) when that is not
  // the storage root: the walk above never sees them. Each is backed up under
  // the storage-relative path the manifest's stored_path_map points its rows
  // at, when a selected backup path covers that path.
  // A failure here must not cost the rest of the backup.
  let legacyFiles = [];
  try {
    legacyFiles = await collectLegacyStoredFiles(db);
  } catch (error) {
    logger.warn(`Could not list documents stored outside the storage root: ${error.message}`);
  }
  for (const legacy of legacyFiles) {
    const target = targets.find((t) => legacy.rel === t.path || legacy.rel.startsWith(`${t.path}/`));
    if (!target) continue;
    // The walker's exclusions apply to every name below the backup path.
    const below = legacy.rel.slice(target.path.length).split('/').filter(Boolean);
    if (below.some((name) => isExcludedName(name, excludePatterns))) continue;
    let stats;
    try {
      stats = await fs.stat(legacy.abs);
    } catch (error) {
      logger.warn(`Skipping a document stored outside the storage root that is no longer readable: ${error.code || error.message}`);
      continue;
    }
    files.push({
      path: legacy.abs,
      relativePath: legacy.rel.split('/').join(path.sep),
      size: stats.size,
      modified: stats.mtime,
      legacyValues: legacy.values,
      legacySha256: legacy.sha256,
    });
  }

  return files;
}

async function updateFileState(filePath, checksum, size, modified) {
  try {
    const existing = await db('backup_file_states')
      .where('file_path', filePath)
      .first();

    const payload = {
      file_path: filePath,
      checksum,
      size_bytes: size,
      last_modified: modified,
      last_backed_up: new Date()
    };

    if (existing) {
      await db('backup_file_states').where('id', existing.id).update(payload);
    } else {
      await db('backup_file_states').insert(payload);
    }
  } catch (error) {
    logger.error('Failed to update file state:', error);
  }
}

function resolveLocalSnapshotPath(destinationRoot, manifestBackupPath) {
  if (typeof manifestBackupPath !== 'string' || !manifestBackupPath.trim()) return null;
  const configuredRoot = path.resolve(destinationRoot);
  const resolved = path.isAbsolute(manifestBackupPath)
    ? path.resolve(manifestBackupPath)
    : path.resolve(configuredRoot, manifestBackupPath);
  if (resolved !== configuredRoot && !resolved.startsWith(`${configuredRoot}${path.sep}`)) return null;
  return resolved;
}

async function getPreviousLocalSnapshot(destinationRoot, currentRunId) {
  const runs = await db('backup_runs')
    .where('status', 'completed')
    .whereNotNull('manifest_path')
    .whereNot('id', currentRunId)
    .orderBy('completed_at', 'desc')
    .limit(25);
  for (const run of runs) {
    if (String(run.manifest_path).startsWith('s3://')) continue;
    try {
      const manifest = await backupManifest.loadManifest(run.manifest_path);
      if (manifest?.metadata?.destination_type !== 'local' || manifest?.metadata?.local_snapshot !== true) continue;
      const snapshotRoot = resolveLocalSnapshotPath(destinationRoot, manifest?.backup?.path);
      if (!snapshotRoot) continue;
      const rootReal = await fs.realpath(destinationRoot);
      const snapshotReal = await fs.realpath(snapshotRoot);
      const snapshotStat = await fs.lstat(snapshotRoot).catch(() => null);
      if (snapshotReal === rootReal || !snapshotReal.startsWith(`${rootReal}${path.sep}`)
        || !snapshotStat?.isDirectory() || snapshotStat.isSymbolicLink()) continue;
      return { root: snapshotRoot, files: manifest?.files?.manifest || [] };
    } catch (error) {
      logger.warn('Skipping unusable prior local snapshot during deduplication', { runId: run.id, error: error.message });
    }
  }
  return null;
}

async function performLocalBackup(config, files, runId, previousSnapshot) {
  const destinationRoot = config.backup_destination_path || path.join(getStoragePath(), 'backups');
  const backupPath = path.join(path.resolve(destinationRoot), `backup-${runId}`);
  // A bare "EACCES ... mkdir '/home/ubuntu'" did not say that the configured
  // path is looked up inside the container (issue 1365). Resolved first, so
  // a ".." in it means here what path.join makes of it for the files below,
  // and what the connection test probed.
  try {
    await fs.mkdir(path.resolve(destinationRoot), { recursive: true });
    await fs.mkdir(backupPath, { recursive: false });
  } catch (mkdirError) {
    throw new Error(
      `Cannot create the backup directory ${destinationRoot}: ${mkdirError.code || mkdirError.message}. ` +
      localDestinationHint()
    );
  }

  const backedUpFiles = [];
  let backedUpSize = 0;
  const previousFiles = new Map((previousSnapshot?.files || []).map((entry) => [String(entry.path || '').replace(/\\/g, '/'), entry]));

  try {
    for (const file of files) {
      const relativePath = String(file.relativePath || '').replace(/\\/g, '/');
      if (!relativePath || path.posix.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)
        || relativePath.split('/').some((part) => part === '..' || part === '')) {
        throw new Error(`Unsafe backup file path: ${relativePath || '(empty)'}`);
      }
      const maxSizeMb = Number(config.backup_max_file_size_mb) || 5000;
      if (Number(file.size) > maxSizeMb * 1024 * 1024) {
        throw new Error(`Backup file exceeds the configured ${maxSizeMb} MB per-file limit: ${relativePath}`);
      }
      const sourceStat = await fs.lstat(file.path);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
        throw new Error(`Backup source is no longer a regular file: ${relativePath}`);
      }
      if (sourceStat.size !== Number(file.size)) {
        throw new Error(`Source changed after backup inventory was collected: ${relativePath}`);
      }
      const sourceChecksum = await calculateChecksum(file.path);
      if (file.expectedChecksum && String(file.expectedChecksum).toLowerCase() !== sourceChecksum.toLowerCase()) {
        throw new Error(`Database dump changed after verification: ${relativePath}`);
      }
      file.checksum = sourceChecksum;
      const destinationFile = path.resolve(backupPath, ...relativePath.split('/'));
      if (destinationFile !== backupPath && !destinationFile.startsWith(`${backupPath}${path.sep}`)) {
        throw new Error(`Unsafe backup file path: ${relativePath}`);
      }
      await fs.mkdir(path.dirname(destinationFile), { recursive: true });

      const prior = previousFiles.get(relativePath);
      let reused = false;
      if (prior?.checksum === sourceChecksum && previousSnapshot) {
        const priorFile = path.resolve(previousSnapshot.root, ...relativePath.split('/'));
        if (priorFile.startsWith(`${previousSnapshot.root}${path.sep}`)) {
          try {
            const priorStat = await fs.lstat(priorFile);
            const priorReal = await fs.realpath(priorFile);
            if (priorStat.isFile() && !priorStat.isSymbolicLink()
              && priorReal.startsWith(`${await fs.realpath(previousSnapshot.root)}${path.sep}`)
              && (await calculateChecksum(priorFile)) === sourceChecksum) {
              await fs.link(priorFile, destinationFile);
              reused = true;
            }
          } catch (error) {
            if (!['ENOENT', 'EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
          }
        }
      }
      if (!reused) {
        const temporaryFile = `${destinationFile}.partial-${process.pid}`;
        try {
          await fs.copyFile(file.path, temporaryFile, fsSync.constants.COPYFILE_EXCL);
          if ((await calculateChecksum(temporaryFile)) !== sourceChecksum) {
            throw new Error(`Source changed while backup was being copied: ${relativePath}`);
          }
          await fs.rename(temporaryFile, destinationFile);
        } finally {
          await fs.unlink(temporaryFile).catch(() => {});
        }
      }

      await updateFileState(file.relativePath, sourceChecksum, file.size, file.modified);
      backedUpFiles.push(relativePath);
      backedUpSize += Number(file.size) || 0;
    }
  } catch (error) {
    await fs.rm(backupPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  return {
    backedUpCount: backedUpFiles.length,
    backedUpSize,
    backedUpFiles,
    backupPath: backupPath,
    manifestBackupPath: path.basename(backupPath),
    snapshot: true
  };
}

function validateRsyncParam(value, label) {
  if (!value || typeof value !== 'string') return null;
  if (!/^[a-zA-Z0-9._/@:-]+$/.test(value)) {
    throw new Error(`Invalid ${label}: contains disallowed characters`);
  }
  if (value.length > 1024) {
    throw new Error(`Invalid ${label}: too long`);
  }
  return value;
}

function buildRsyncArgs(config, extraExcludes = []) {
  const storagePath = getStoragePath();
  const host = validateRsyncParam(config.backup_rsync_host, 'host');
  const remotePath = validateRsyncParam(config.backup_rsync_path, 'remote path');

  if (!host || !remotePath) {
    throw new Error('Rsync configuration incomplete');
  }

  // Validate host format (hostname or IP only)
  const hostRegex = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;
  const ipRegex = /^(\d{1,3}\.){3}\d{1,3}$/;
  if (!hostRegex.test(host) && !ipRegex.test(host)) {
    throw new Error('Invalid rsync host format');
  }

  // A backup destination is not a mirror: --delete would erase historical
  // files from the remote backup whenever they disappear from the live store.
  const args = ['-avz', '--stats'];
  if (config.backup_rsync_ssh_key) {
    // The setting is a key FILE path. The form used to ask for the key
    // itself, so a pasted key can still be stored here; name that plainly
    // instead of reporting "disallowed characters".
    if (/PRIVATE KEY|\n/.test(String(config.backup_rsync_ssh_key))) {
      throw new Error('The rsync SSH key setting holds a pasted key, not a key file path. Enter the absolute path to a private key file.');
    }
    const sshKey = validateRsyncParam(config.backup_rsync_ssh_key, 'SSH key path');
    const fs = require('fs');
    if (!fs.existsSync(sshKey) || !fs.statSync(sshKey).isFile()) {
      throw new Error('SSH key file not found or is not a file');
    }
    // Pass SSH options as separate array elements to avoid shell interpretation
    // Trust a host key on first use but reject it if it changes. Disabling
    // host-key checks entirely lets a network attacker impersonate the remote
    // backup target and receive every copied file.
    args.push('-e', `ssh -i ${sshKey} -o StrictHostKeyChecking=accept-new`);
  }

  // Same noise filters as the walker, plus the de-selected backup paths
  // (extraExcludes) — rsync syncs the whole storage root, so this is the
  // only place the What-to-Backup selection can take effect for rsync.
  const excludePatterns = [...new Set([
    ...DEFAULT_EXCLUDE_PATTERNS,
    ...(Array.isArray(config.backup_exclude_patterns) ? config.backup_exclude_patterns : []),
    ...extraExcludes,
  ])];
  excludePatterns.forEach(pattern => args.push('--exclude', pattern));

  const source = `${storagePath}/`;

  const user = config.backup_rsync_user;
  if (user) {
    validateRsyncParam(user, 'user');
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(user)) {
      throw new Error('Invalid rsync username format');
    }
  }

  const destination = user
    ? `${user}@${host}:${remotePath}`
    : `${host}:${remotePath}`;

  args.push(source, destination);
  return args;
}

function parseRsyncStats(output) {
  const stats = {};

  const filesMatch = output.match(/Number of files transferred: (\d+)/);
  if (filesMatch) {
    stats.filesTransferred = parseInt(filesMatch[1], 10);
  }

  const sizeMatch = output.match(/Total file size: ([\d,]+) bytes/);
  if (sizeMatch) {
    stats.totalSize = parseInt(sizeMatch[1].replace(/,/g, ''), 10);
  }

  return stats;
}

async function performRsyncBackup(config, files) {
  const { spawnAsync } = require('../utils/safeExec');
  // SSRF: the /test-connection route validates the host, but a scheduled or
  // manual /run reaches here directly with the stored host. Resolve-and-vet
  // it right before ssh/rsync does its own DNS at connect time, so a host
  // that resolves to an internal address can't be reached (GHSA-4jh8).
  const { isHostAllowed } = require('../utils/networkValidation');
  if (!(await isHostAllowed(config.backup_rsync_host))) {
    throw new Error('rsync host resolves to a private or internal network address');
  }
  // Anchored excludes for the de-selected What-to-Backup paths; rsync
  // otherwise transfers the whole storage root regardless of the walker's
  // file list (which only feeds manifests and file state).
  // rsync transfers the storage root itself, so a legacy-root document (see
  // getFilesToBackupInternal) is not in it: leave it out of the manifest
  // rather than record a file the destination never received.
  const legacyCount = files.filter((file) => file.legacyValues).length;
  if (legacyCount) {
    logger.warn(`rsync backup: ${legacyCount} document(s) stored outside the storage root are not transferred; use a local or S3 destination, or a .picpeak export, to include them`);
    files = files.filter((file) => !file.legacyValues);
  }
  const excludedPaths = await resolveExcludedBackupPaths(config);
  const rsyncArgs = buildRsyncArgs(config, excludedPaths.map((row) => `/${row.path}/`));
  const { stdout } = await spawnAsync('rsync', rsyncArgs);
  const stats = parseRsyncStats(stdout);

  const backedUpFiles = files.map(file => file.relativePath);

  const totalSize = typeof stats.totalSize === 'number'
    ? stats.totalSize
    : files.reduce((acc, file) => acc + file.size, 0);

  for (const file of files) {
    try {
      const checksum = await calculateChecksum(file.path);
      await updateFileState(file.relativePath, checksum, file.size, file.modified);
    } catch (error) {
      logger.error(`Failed to update rsync file state for ${file.relativePath}:`, error);
    }
  }

  return {
    backedUpCount: typeof stats.filesTransferred === 'number' ? stats.filesTransferred : backedUpFiles.length,
    backedUpSize: totalSize,
    backedUpFiles,
    backupPath: `${config.backup_rsync_host}:${config.backup_rsync_path}`
  };
}

async function performS3Backup(config, files, runId) {
  try {
    const bucket = config.backup_s3_bucket;
    if (!bucket || !config.backup_s3_access_key || !config.backup_s3_secret_key) {
      throw new Error('S3 backup configuration incomplete: bucket, access key, and secret key are required');
    }

    const s3Config = {
      bucket,
      region: config.backup_s3_region || 'us-east-1',
      endpoint: config.backup_s3_endpoint,
      accessKeyId: config.backup_s3_access_key,
      secretAccessKey: config.backup_s3_secret_key,
      forcePathStyle: normalizeBoolean(config.backup_s3_force_path_style),
      autoPathStyleForCustomEndpoint: !normalizeBoolean(config.backup_s3_use_object_storage),
      sslEnabled: config.backup_s3_ssl_enabled === undefined ? true : normalizeBoolean(config.backup_s3_ssl_enabled),
      maxRetries: config.backup_s3_max_retries || 3,
      retryDelay: config.backup_s3_retry_delay || 1000,
      ...backupS3Access(config)
    };

    const s3Client = new S3StorageAdapter(s3Config);
    await s3Client.testConnection();

    const now = new Date();
    const backupId = `backup-run-${runId}-${now.getTime()}`;
    const basePrefix = String(config.backup_s3_prefix || 'backups').replace(/^\/+|\/+$/g, '');
    const s3Prefix = path.posix.join(basePrefix, 'runs', backupId);

    const backedUpFiles = [];
    let backedUpSize = 0;

    for (const file of files) {
      const relativePath = String(file.relativePath || '').replace(/\\/g, '/');
      if (!relativePath || path.posix.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)
        || relativePath.split('/').some((part) => part === '..' || part === '')) {
        throw new Error(`Unsafe backup file path: ${relativePath || '(empty)'}`);
      }
      const maxSizeMb = Number(config.backup_max_file_size_mb) || 5000;
      if (Number(file.size) > maxSizeMb * 1024 * 1024) {
        throw new Error(`Backup file exceeds the configured ${maxSizeMb} MB per-file limit: ${relativePath}`);
      }

      const checksum = await calculateChecksum(file.path);
      if (file.expectedChecksum && String(file.expectedChecksum).toLowerCase() !== checksum.toLowerCase()) {
        throw new Error(`Database dump changed after verification: ${relativePath}`);
      }
      file.checksum = checksum;
      // Each run has a complete manifest, while immutable payload objects are
      // content-addressed and shared between runs. This preserves deduplication
      // without creating parent chains that are required for restore.
      const objectKey = path.posix.join(basePrefix, 'objects', 'sha256', checksum.slice(0, 2), checksum);
      let objectIsCurrent = false;
      try {
        const metadata = await s3Client.getMetadata(objectKey);
        objectIsCurrent = Number(metadata?.ContentLength) === Number(file.size)
          && String(metadata?.Metadata?.checksum || '').toLowerCase() === checksum;
      } catch (error) {
        if (error.name !== 'NotFound' && error.$metadata?.httpStatusCode !== 404) throw error;
      }
      if (!objectIsCurrent) {
        await s3Client.upload(file.path, objectKey, {
          metadata: {
            checksum,
            'original-path': relativePath,
            'backup-id': backupId,
            'backup-time': now.toISOString()
          }
        });
        const uploadedMetadata = await s3Client.getMetadata(objectKey);
        if (Number(uploadedMetadata?.ContentLength) !== Number(file.size)
          || String(uploadedMetadata?.Metadata?.checksum || '').toLowerCase() !== checksum) {
          throw new Error(`Uploaded S3 object failed size/checksum metadata verification: ${relativePath}`);
        }
      }
      file.storageKey = objectKey;
      await updateFileState(relativePath, checksum, file.size, file.modified);
      backedUpFiles.push(relativePath);
      backedUpSize += Number(file.size) || 0;
    }

    const databaseInfo = null;
    const summary = {
      backupId,
      timestamp: now.toISOString(),
      bucket,
      prefix: s3Prefix,
      filesBackedUp: backedUpFiles.length,
      totalSizeBytes: backedUpSize,
      totalSizeFormatted: formatBytes(backedUpSize)
    };
    const summaryPath = path.join(getStoragePath(), `backup-summary-${backupId}.json`);
    try {
      await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2));
      await s3Client.upload(summaryPath, path.posix.join(s3Prefix, 'backup-summary.json'), {
        contentType: 'application/json'
      });
    } finally {
      await fs.unlink(summaryPath).catch(() => {});
    }

    logger.info(`S3 backup completed: ${backedUpFiles.length} files, ${formatBytes(backedUpSize)} uploaded to ${s3Prefix}`);

    return {
      backedUpCount: backedUpFiles.length,
      backedUpSize,
      backedUpFiles,
      backupPath: `s3://${bucket}/${s3Prefix}`,
      s3Prefix,
      s3Bucket: bucket,
      s3Client,
      databaseInfo
    };
  } catch (error) {
    logger.error('S3 backup failed:', error);
    throw error;
  }
}

function buildManifestFiles(backedUpFiles, allFiles) {
  const fileMap = new Map();
  allFiles.forEach(file => {
    fileMap.set(file.relativePath, file);
  });

  return backedUpFiles.map(relativePath => {
    const source = fileMap.get(relativePath) || {};
    return {
      path: relativePath,
      size: source.size ?? null,
      checksum: source.checksum ?? null,
      ...(source.storageKey ? { storage_key: source.storageKey } : {})
    };
  });
}

async function saveManifestToLocal(manifest, manifestFileName, config) {
  const manifestDir = config.backup_manifest_path
    || path.join(config.backup_destination_path || path.join(getStoragePath(), 'backups'), 'manifests');
  await fs.mkdir(manifestDir, { recursive: true });
  const manifestPath = path.join(manifestDir, manifestFileName);
  const temporaryPath = `${manifestPath}.tmp-${process.pid}`;
  try {
    await backupManifest.saveManifest(manifest, temporaryPath, config.backup_manifest_format || 'json');
    await fs.rename(temporaryPath, manifestPath);
  } catch (error) {
    await fs.unlink(temporaryPath).catch(() => {});
    throw error;
  }
  logger.info(`Backup manifest saved to ${manifestPath}`);
  return manifestPath;
}

async function saveManifestToS3(manifest, manifestFileName, config, result) {
  const tempDir = path.join(getStoragePath(), 'temp');
  await fs.mkdir(tempDir, { recursive: true });
  const tempManifestPath = path.join(tempDir, manifestFileName);
  const manifestKey = path.posix.join(result.s3Prefix, 'manifests', manifestFileName);
  try {
    await backupManifest.saveManifest(manifest, tempManifestPath, config.backup_manifest_format || 'json');
    await result.s3Client.upload(tempManifestPath, manifestKey, {
      contentType: config.backup_manifest_format === 'xml' ? 'application/xml' : 'application/json',
      metadata: {
        'backup-type': 'manifest',
        'manifest-version': manifest.version,
        'backup-id': manifest.backup?.id || ''
      }
    });
  } finally {
    await fs.unlink(tempManifestPath).catch(() => {});
  }
  const manifestPath = `s3://${result.s3Bucket}/${manifestKey}`;
  logger.info(`Backup manifest uploaded to S3: ${manifestPath}`);
  return manifestPath;
}

async function runBackupInternal(isManual = false) {
  if (isRunning) {
    logger.warn('Backup already running, skipping');
    return;
  }

  isRunning = true;
  const startTime = new Date();
  let runId = null;
  let workflowCheckpoint = null;

  try {
    const config = await resolveConfigWithFallback();

    // For scheduled backups, check if backup is enabled
    // Manual backups should always be allowed (just need valid destination config)
    if (!isManual && (!config || !normalizeBoolean(config.backup_enabled))) {
      logger.info('Scheduled backup is disabled, skipping');
      return;
    }

    // For manual backups, just ensure we have a destination configured
    if (!config || !config.backup_destination_type) {
      logger.warn('Backup destination not configured');
      throw new Error('Backup destination not configured. Please configure backup settings first.');
    }

    const schemaVersion = await getCurrentSchemaVersion();
    const insertResult = await db('backup_runs').insert({
      started_at: startTime,
      status: 'running',
      backup_type: isManual ? 'manual' : 'scheduled',
      app_version: packageJson.version,
      node_version: process.version,
      db_schema_version: schemaVersion,
      object_storage_target_id: config[SHARED_TARGET_PROPERTY] || null,
    }).returning('id');
    runId = insertResult[0]?.id || insertResult[0];
    activeRunId = runId;

    // A destination that is itself a backed-up folder nests one more copy
    // of the tree per run (issue 1780). Before the dump, which is written
    // there too.
    const clashingFolder = await backedUpFolderAtDestination(config);
    if (clashingFolder) {
      throw new Error(destinationIsBackedUpFolderMessage(clashingFolder));
    }

    // Inline DB dump + fail-loud verification. The returned `databaseInfo`
    // is reused at manifest-build time below so we don't pay a second
    // `getDatabaseBackupInfo()` round-trip — see `ensureDatabaseDumpForBackup`
    // for the full rationale.
    workflowCheckpoint = await workflowBackup.checkpoint();
    const verifiedDatabaseInfo = await ensureDatabaseDumpForBackup(workflowCheckpoint ? { ...config, backup_database_inline_dump: true } : config);
    // Both checkpoints now describe one stopped Bridge. Picflow's durable
    // outboxes replay customer changes received during the DB dump.
    const workflowState = workflowCheckpoint?.state;

    // Pass the full config so the walker can evaluate any feature_flag
    // gates declared in the backup_paths table (e.g. `events/archived`
    // gated by `backup_include_archived`). Boolean signature is still
    // supported for legacy callers and tests — see getFilesToBackupInternal.
    const files = await service.getFilesToBackup(config);
    logger.info(`Found ${files.length} files to check for backup`);

    let result;
    const destinationType = (config.backup_destination_type || 'local').toLowerCase();
    let backupFiles = files;
    let databaseInfoForManifest = verifiedDatabaseInfo;

    if (['local', 's3'].includes(destinationType) && verifiedDatabaseInfo.backupFile) {
      const databaseStat = await fs.stat(verifiedDatabaseInfo.backupFile);
      const databaseRelativePath = path.posix.join('database', path.basename(verifiedDatabaseInfo.backupFile));
      backupFiles = files.filter((file) => String(file.relativePath).split(path.sep).join('/') !== databaseRelativePath);
      backupFiles.push({
        path: verifiedDatabaseInfo.backupFile,
        relativePath: databaseRelativePath,
        size: databaseStat.size,
        modified: databaseStat.mtime,
        expectedChecksum: verifiedDatabaseInfo.checksum || null,
        isDatabaseDump: true,
      });
      databaseInfoForManifest = {
        ...verifiedDatabaseInfo,
        backupFile: databaseRelativePath,
      };
    }

    if (destinationType === 'local') {
      const previousSnapshot = await getPreviousLocalSnapshot(
        config.backup_destination_path || path.join(getStoragePath(), 'backups'),
        runId,
      );
      result = await performLocalBackup(config, backupFiles, runId, previousSnapshot);
    } else if (destinationType === 'rsync') {
      result = await performRsyncBackup(config, files);
    } else if (destinationType === 's3') {
      result = await performS3Backup(config, backupFiles, runId);
    } else {
      throw new Error(`Unknown backup destination type: ${config.backup_destination_type}`);
    }

    await workflowBackup.release(workflowCheckpoint);
    workflowCheckpoint = null;
    const endTime = new Date();
    const durationSeconds = Math.round((endTime - startTime) / 1000);

    let manifestPath = null;
    let manifestSummary = null;

    try {
      logger.info('Generating backup manifest...');

      const manifestFiles = buildManifestFiles(result.backedUpFiles, backupFiles);
      // `verifiedDatabaseInfo` came from ensureDatabaseDumpForBackup at the
      // top of this run — reuse it so manifest building doesn't pay a
      // second `getDatabaseBackupInfo()` round-trip. The
      // `result.databaseInfo` branch is kept for destination implementations
      // (S3, future destinations) that override the local info on the result
      // object; falls back to the verified copy otherwise.
      const databaseInfo = result.databaseInfo || databaseInfoForManifest;
      if (destinationType === 's3' && databaseInfo.backupFile) {
        const databaseEntry = backupFiles.find((file) => file.isDatabaseDump);
        if (databaseEntry?.storageKey) databaseInfo.storage_key = databaseEntry.storageKey;
      }

      // Rows naming a legacy-root document are pointed at its backed-up path
      // on restore (restoreService). rsync leaves those documents out.
      // `file.checksum` (set by performLocalBackup/performS3Backup right
      // before the copy/upload) reflects the bytes actually archived; prefer
      // it over `legacySha256`, which collectLegacyStoredFiles computed
      // earlier during the collection walk and can go stale if the source
      // file changes between collection and the archive write.
      const legacyBacked = (destinationType === 'rsync' ? [] : files.filter((file) => file.legacyValues))
        .map((file) => ({
          rel: file.relativePath.split(path.sep).join('/'),
          values: file.legacyValues,
          sha256: file.checksum || file.legacySha256,
        }));
      const legacyMap = storedPathMap(legacyBacked);
      const manifestOptions = {
        backupType: 'full',
        backupPath: result.manifestBackupPath || result.backupPath,
        files: manifestFiles,
        databaseInfo,
        parentBackupId: null,
        format: config.backup_manifest_format || 'json',
        customMetadata: {
          ...(workflowState ? { workflow_state: workflowState } : {}),
          backup_run_id: runId,
          destination_type: destinationType,
          ...(result.snapshot ? { local_snapshot: true } : {}),
          retentionDays: config.backup_retention_days || 30,
          ...(Object.keys(legacyMap).length
            ? { stored_path_map: legacyMap, stored_path_sha256: storedPathChecksums(legacyBacked) }
            : {})
        }
      };

      const manifest = await backupManifest.generateManifest(manifestOptions);

      if (result.s3Client) {
        manifestPath = await saveManifestToS3(manifest, `backup-manifest-${manifest.backup.id}.${manifestOptions.format}`, config, result);
      } else {
        manifestPath = await saveManifestToLocal(manifest, `backup-manifest-${manifest.backup.id}.${manifestOptions.format}`, config);
      }

      try {
        manifestSummary = backupManifest.generateSummaryReport
          ? backupManifest.generateSummaryReport(manifest)
          : null;
      } catch (error) {
        logger.warn('Failed to generate manifest summary:', error);
      }
    } catch (error) {
      logger.error('Failed to generate backup manifest:', error);
      if (result?.snapshot && !manifestPath) {
        await fs.rm(result.backupPath, { recursive: true, force: true }).catch((cleanupError) => {
          logger.warn('Could not remove a local snapshot whose manifest failed', { error: cleanupError.message });
        });
      }
      throw new Error(workflowState
        ? '精修状态备份清单写入失败，不能将本次备份视为完整备份'
        : `Backup manifest could not be written; the run is not a valid restore point: ${error.message}`);
    }

    // Per-Stage-B-path stats — bucket the actually-backed-up files
    // into their owning backup_paths row by longest-prefix match. Lets
    // the Backup History detail pane render a true breakdown
    //   events/active: 142 files (3.2 GB)
    //   thumbnails: 142 files (12.4 MB)
    // instead of the legacy "Photos + Archives + Other" categorization
    // that didn't reflect Stage B's data-driven walker. Falls back to
    // an empty map if backup_paths is missing (defense in depth — the
    // walker has the same fallback).
    const perPath = await computePerPathStats(result.backedUpFiles, files);

    await db('backup_runs')
      .where('id', runId)
      .update({
        completed_at: endTime,
        status: 'completed',
        files_backed_up: result.backedUpCount,
        total_size_bytes: result.backedUpSize,
        duration_seconds: durationSeconds,
        manifest_path: manifestPath,
        manifest_id: manifestPath ? path.basename(manifestPath, path.extname(manifestPath)) : null,
        manifest_info: manifestSummary ? JSON.stringify({ summary: manifestSummary }) : null,
        statistics: JSON.stringify({
          // Use snake_case for frontend compatibility
          files_processed: result.backedUpCount,
          total_size: result.backedUpSize,
          total_files_checked: files.length,
          average_file_size: result.backedUpCount ? Math.round(result.backedUpSize / result.backedUpCount) : 0,
          destination: destinationType,
          // Per-Stage-B-path breakdown — { [pathKey]: { count, size } }
          per_path: perPath,
          // Keep camelCase for backward compatibility
          totalFilesChecked: files.length,
          filesBackedUp: result.backedUpCount,
          totalSize: result.backedUpSize,
          averageFileSize: result.backedUpCount ? Math.round(result.backedUpSize / result.backedUpCount) : 0,
          perPath
        })
      });

    logger.info(`Backup completed: ${result.backedUpCount} files, ${(result.backedUpSize / 1024 / 1024).toFixed(2)} MB in ${durationSeconds}s`);

  } catch (error) {
    logger.error('Backup failed:', error);

    if (runId !== null) {
      await db('backup_runs')
        .where('id', runId)
        .update({
          completed_at: new Date(),
          status: 'failed',
          error_message: error.message
        });
    }

  } finally {
    await workflowBackup.release(workflowCheckpoint).catch(error => logger.error(error.message));
    activeRunId = null;
    isRunning = false;
  }
}

// Two settings cooperate here:
//   - backup_schedule           — UI label like "daily" / "weekly" / "custom"
//   - backup_schedule_cron      — actual cron expression (custom schedules)
// Older startup code read backup_schedule and crashed when it found a label
// instead of a cron expression. Resolution order: explicit cron field, then
// map known labels, then fall back to default.
const NAMED_SCHEDULES = {
  hourly: '0 * * * *',
  daily: '0 2 * * *',
  weekly: '0 3 * * 0',  // Sunday 03:00
  monthly: '0 4 1 * *',
};

function resolveScheduleCron(config) {
  const isCronExpression = (s) => typeof s === 'string' && /^\s*\S+(\s+\S+){4}\s*$/.test(s);
  const readSetting = (key) => {
    if (config && Object.prototype.hasOwnProperty.call(config, key)) {
      return String(config[key] ?? '').trim();
    }
    if (config?.__raw && Object.prototype.hasOwnProperty.call(config.__raw, key)) {
      return String(parseSettingValue(config.__raw[key]) ?? '').trim();
    }
    return '';
  };

  let schedule = '0 2 * * *';
  const cronCandidate = readSetting('backup_schedule_cron');
  const labelCandidate = readSetting('backup_schedule');
  // A named label wins over the cron field: the UI always used to send its
  // default cron ('0 3 * * *') alongside e.g. backup_schedule='weekly', which
  // silently turned weekly schedules into daily ones (issue #871). The cron
  // field only applies for 'custom' (or when no known label is set).
  if (labelCandidate && labelCandidate.toLowerCase() !== 'custom' && NAMED_SCHEDULES[labelCandidate.toLowerCase()]) {
    schedule = NAMED_SCHEDULES[labelCandidate.toLowerCase()];
  } else if (cronCandidate && isCronExpression(cronCandidate)) {
    schedule = cronCandidate;
  } else if (labelCandidate && isCronExpression(labelCandidate)) {
    // Back-compat: a deployment that wrote a cron expression directly into
    // backup_schedule (no _cron field) still works.
    schedule = labelCandidate;
  }
  return schedule;
}

async function startBackupService() {
  try {
    // A new process cannot own runs left by its predecessor. Do not expire
    // live long-running backups when the scheduler is reconfigured.
    if (!isRunning) {
      await db('backup_runs').where({ status: 'running' }).update({
        status: 'failed', completed_at: new Date().toISOString(),
        error_message: '备份进程已中断，请重新运行备份',
      });
    }
    const config = await resolveConfigWithFallback();
    if (!config || !normalizeBoolean(config.backup_enabled)) {
      if (backupJob) {
        backupJob.stop();
        backupJob = null;
      }
      logger.info('Backup service is disabled');
      return;
    }

    if (backupJob) {
      backupJob.stop();
      backupJob = null;
    }

    const schedule = resolveScheduleCron(config);

    backupJob = cron.schedule(schedule, async () => {
      logger.info('Starting scheduled backup');
      await service.runBackup();
    });

    logger.info(`Backup service started with schedule: ${schedule}`);
  } catch (error) {
    logger.error('Failed to start backup service:', error);
  }
}

function stopBackupService() {
  if (backupJob) {
    backupJob.stop();
    backupJob = null;
    logger.info('Backup service stopped');
  }
}

async function triggerManualBackup() {
  logger.info('Starting manual backup');
  await service.runBackup(true); // Pass flag to indicate manual backup
}

async function getBackupStatus(limit = 10, history = {}) {
  try {
    const rawRuns = await db('backup_runs')
      .orderBy('started_at', 'desc')
      .limit(limit);

    // Transform runs to add frontend-compatible field aliases
    const runs = rawRuns.map(run => {
      // Parse and transform statistics to snake_case for frontend compatibility
      let statistics = run.statistics;
      if (statistics) {
        // Handle both string (SQLite) and object (PostgreSQL JSONB) types
        let stats = statistics;
        if (typeof statistics === 'string') {
          try {
            stats = JSON.parse(statistics);
          } catch (e) {
            stats = {};
          }
        }
        // Add snake_case aliases for frontend
        statistics = {
          ...stats,
          files_processed: stats.filesBackedUp || stats.files_processed || 0,
          total_size: stats.totalSize || stats.total_size || 0,
          total_files_checked: stats.totalFilesChecked || stats.total_files_checked || 0,
          average_file_size: stats.averageFileSize || stats.average_file_size || 0
        };
      }

      return {
        ...run,
        created_at: run.started_at, // Alias for frontend compatibility
        statistics
      };
    });

    let recentBackups = runs;
    let pagination;
    if (history.includeHistory) {
      const page = Math.max(1, Number(history.page) || 1);
      const historyLimit = Math.min(100, Math.max(1, Number(history.limit) || 20));
      const historyQuery = db('backup_runs');
      if (history.status) historyQuery.where('status', history.status);
      if (history.search) {
        const searchText = String(history.search).trim().toLowerCase();
        const pattern = `%${searchText}%`;
        const dateParts = searchText.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
        const compactDate = dateParts
          ? `${dateParts[1]}${dateParts[2].padStart(2, '0')}${dateParts[3].padStart(2, '0')}`
          : null;
        const displayMatchRows = await db('backup_runs')
          .modify((query) => { if (history.status) query.where('status', history.status); })
          .select('id', 'total_size_bytes', 'files_backed_up');
        const displayMatchIds = displayMatchRows
          .filter((run) => {
            const fileCount = Number(run.files_backed_up) || 0;
            const searchableFileCounts = [
              String(fileCount),
              `${fileCount} file`,
              `${fileCount} files`,
              `${fileCount} 个文件`,
              `${fileCount} 文件`,
            ];
            return formatBytes(Number(run.total_size_bytes) || 0).toLowerCase().includes(searchText)
              || searchableFileCounts.some((label) => label.toLowerCase().includes(searchText));
          })
          .map((run) => run.id);
        historyQuery.where(function () {
          this.whereRaw('LOWER(CAST(id AS TEXT)) LIKE ?', [pattern])
            .orWhereRaw('LOWER(CAST(started_at AS TEXT)) LIKE ?', [pattern])
            .orWhereRaw('LOWER(CAST(completed_at AS TEXT)) LIKE ?', [pattern])
            .orWhereRaw('LOWER(COALESCE(status, \'\')) LIKE ?', [pattern])
            .orWhereRaw('LOWER(COALESCE(backup_type, \'\')) LIKE ?', [pattern])
            .orWhereRaw('LOWER(COALESCE(manifest_path, \'\')) LIKE ?', [pattern])
            .orWhereRaw('LOWER(COALESCE(error_message, \'\')) LIKE ?', [pattern]);
          // The list formats timestamps according to the operator's locale
          // (e.g. 2026/10/14), while stored timestamps may use ISO format.
          // Match a normalized calendar date independently of display style.
          if (compactDate) {
            const normalizedStarted = 'REPLACE(REPLACE(SUBSTR(CAST(started_at AS TEXT), 1, 10), \'-\', \'\'), \'/\', \'\')';
            const normalizedCompleted = 'REPLACE(REPLACE(SUBSTR(CAST(completed_at AS TEXT), 1, 10), \'-\', \'\'), \'/\', \'\')';
            this.orWhereRaw(`${normalizedStarted} = ?`, [compactDate])
              .orWhereRaw(`${normalizedCompleted} = ?`, [compactDate]);
          }
          if (displayMatchIds.length) this.orWhereIn('id', displayMatchIds);
        });
      }
      const countRow = await historyQuery.clone().count({ count: '*' }).first();
      const total = Number(countRow?.count) || 0;
      const historyRows = await historyQuery.clone().orderBy('started_at', 'desc').limit(historyLimit).offset((page - 1) * historyLimit);
      recentBackups = historyRows.map((run) => {
        let statistics = run.statistics;
        if (typeof statistics === 'string') {
          try { statistics = JSON.parse(statistics); } catch { statistics = {}; }
        }
        const stats = statistics || {};
        return {
          ...run,
          created_at: run.started_at,
          statistics: {
            ...stats,
            files_processed: stats.filesBackedUp || stats.files_processed || 0,
            total_size: stats.totalSize || stats.total_size || 0,
            total_files_checked: stats.totalFilesChecked || stats.total_files_checked || 0,
            average_file_size: stats.averageFileSize || stats.average_file_size || 0,
          },
        };
      });
      pagination = { page, limit: historyLimit, total, pages: Math.max(1, Math.ceil(total / historyLimit)) };
    }

    const lastRun = runs[0];
    let manifestValid = false;

    if (lastRun && lastRun.manifest_path) {
      try {
        // Use validateBackupManifest which handles both local and S3 paths
        const result = await validateBackupManifest(lastRun.manifest_path);
        manifestValid = result.valid;
        if (!result.valid) {
          logger.warn('Manifest validation failed:', result.error);
        }
      } catch (error) {
        logger.warn('Manifest validation failed:', error.message);
      }
    }

    const lastRunWithManifest = lastRun ? { ...lastRun, manifestValid } : null;

    // Separate "most recent attempt" from "most recent SUCCESS" so the
    // dashboard widget can distinguish:
    //   - last attempt failed → red, "Last attempt failed at X"
    //   - last attempt running → blue spinner, "In progress since X"
    //   - never succeeded → critical, "No successful backup yet"
    //   - last attempt succeeded → green tick, "Last backup X ago"
    // Previously the widget showed the most-recent row with a generic
    // green tick regardless of status, so a crashed run from 5 minutes
    // ago looked identical to a successful one. Same "silent failure
    // not surfaced" class Stage A was designed to fight.
    const lastSuccessful = runs.find(r => r.status === 'completed') || null;
    let lastSuccessfulWithContent = lastSuccessful;
    if (lastSuccessful?.manifest_path) {
      try {
        const { manifest } = await getBackupManifest(lastSuccessful.id);
        const manifestFiles = Array.isArray(manifest?.files?.manifest) ? manifest.files.manifest : [];
        lastSuccessfulWithContent = {
          ...lastSuccessful,
          contentSummary: {
            databaseIncluded: Boolean(manifest?.database?.backup_file),
            activeProjectFiles: manifestFiles.filter((file) => String(file.path || '').replace(/\\/g, '/').startsWith('events/active/')).length,
            archivedProjectFiles: manifestFiles.filter((file) => String(file.path || '').replace(/\\/g, '/').startsWith('events/archived/')).length,
            filesInThisRun: manifestFiles.length,
            totalBytesInThisRun: Number(manifest?.files?.total_size) || 0,
          },
        };
      } catch (error) {
        logger.warn('Could not derive backup content summary from the latest manifest', { backupId: lastSuccessful.id, error: error.message });
      }
    }
    const config = await getBackupConfigInternal();
    const nextRun = getNextScheduledRun(config);
    // Detect zombie running rows (started >30min ago, never updated)
    // — these are processes that died without writing a completed_at.
    // Surface them so the admin can tell at a glance vs a live run.
    const ZOMBIE_THRESHOLD_MS = 30 * 60 * 1000;
    const zombieRuns = runs.filter(r =>
      r.status === 'running'
      && !(isRunning && String(r.id) === String(activeRunId))
      && r.started_at
      && (Date.now() - new Date(r.started_at).getTime()) > ZOMBIE_THRESHOLD_MS
    );

    return {
      isRunning,
      isHealthy: Boolean(lastRun && lastRun.status === 'completed'),
      lastRun: lastRunWithManifest,
      lastBackup: lastRunWithManifest, // Alias for frontend compatibility
      lastSuccessfulBackup: lastSuccessfulWithContent, // NEW — see comment above
      zombieRuns,                           // NEW — running >30min, likely crashed
      recentRuns: runs,
      recentBackups,
      ...(pagination && { pagination }),
      totalBackups: runs.filter(r => r.status === 'completed').length,
      nextScheduledRun: nextRun,
      nextBackup: nextRun // BackupManagement.tsx reads this name
    };
  } catch (error) {
    logger.error('Failed to get backup status:', error);
    return {
      isRunning,
      isHealthy: false,
      error: error.message
    };
  }
}

function getNextScheduledRun(config) {
  // null → the UI shows "Not scheduled". Only a real, enabled schedule
  // produces a date (issue #871: this used to be a hardcoded "tomorrow
  // 02:00" that ignored the configured schedule entirely).
  if (!config || !normalizeBoolean(config.backup_enabled)) {
    return null;
  }
  try {
    return CronExpressionParser.parse(resolveScheduleCron(config)).next().toISOString();
  } catch (error) {
    logger.warn(`Could not compute next backup run: ${error.message}`);
    return null;
  }
}

async function cleanupOldBackupRuns(retentionDays = 30) {
  try {
    const config = await getBackupConfigInternal() || {};
    const backupRoot = path.resolve(config.backup_destination_path || path.join(getStoragePath(), 'backups'));
    const manifestRoots = [backupRoot, config.backup_manifest_path]
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => path.resolve(value));
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - retentionDays);

    // New local runs are immutable snapshots; older local runs used a shared
    // rolling tree, so their payload must remain. Process newest first so an
    // expired legacy child can be removed before its expired parent.
    const backupRuns = await db('backup_runs')
      .whereNot('status', 'running')
      .orderBy('started_at', 'desc');
    // SQLite stores these fields as text; comparing a bound JS Date against
    // ISO timestamps can incorrectly classify recent runs as expired because
    // the driver formats the bound date differently from the stored value.
    // Parse both sides in JavaScript so retention is the same on SQLite and
    // PostgreSQL.
    const candidates = backupRuns.filter((run) => {
      const startedAt = new Date(run.started_at).getTime();
      return Number.isFinite(startedAt) && startedAt < cutoff.getTime();
    });
    let deleted = 0;

    for (const run of candidates) {
      if (!run.manifest_path || String(run.manifest_path).startsWith('s3://')) continue;
      let manifest = null;
      try { manifest = await backupManifest.loadManifest(run.manifest_path); } catch (_) { /* expired damaged points can still be unlisted */ }

      // Never collect a parent while a surviving incremental point depends on
      // it. New snapshots are full, but pre-existing installations may still
      // contain a legacy parent chain.
      let dependent = false;
      try {
        dependent = Boolean(await db('backup_runs').where({ parent_backup_id: run.id }).first());
      } catch (_) { /* older schemas may not have the relational link */ }
      const manifestId = manifest?.backup?.id;
      if (!dependent && manifestId) {
        const remaining = await db('backup_runs').whereNot({ id: run.id }).whereNotNull('manifest_path').select('id', 'manifest_path');
        for (const other of remaining) {
          try {
            const child = await backupManifest.loadManifest(other.manifest_path);
            const parentId = child?.incremental?.parent_backup_id || child?.backup?.parent_backup_id;
            if (String(parentId || '') === String(manifestId)) { dependent = true; break; }
          } catch (_) { /* a broken unrelated point cannot establish a dependency */ }
        }
      }
      if (dependent) continue;

      const manifestPath = path.resolve(run.manifest_path);
      const manifestAllowed = manifestRoots.some((root) => manifestPath === root || manifestPath.startsWith(`${root}${path.sep}`));
      if (!manifestAllowed) {
        logger.warn('Keeping expired backup record whose manifest is outside configured roots', { backupId: run.id });
        continue;
      }

      let snapshotToStage = null;
      if (manifest?.metadata?.destination_type === 'local' && manifest?.metadata?.local_snapshot === true) {
        const snapshotPath = resolveLocalSnapshotPath(backupRoot, manifest?.backup?.path);
        if (!snapshotPath || path.basename(snapshotPath) !== `backup-${run.id}`) {
          logger.warn('Keeping expired snapshot with an unsafe or unexpected manifest path', { backupId: run.id });
          continue;
        }
        try {
          const rootReal = await fs.realpath(backupRoot);
          const snapshotStat = await fs.lstat(snapshotPath);
          const snapshotReal = await fs.realpath(snapshotPath);
          if (!snapshotStat.isDirectory() || snapshotStat.isSymbolicLink()
            || snapshotReal === rootReal || !snapshotReal.startsWith(`${rootReal}${path.sep}`)) {
            logger.warn('Keeping expired snapshot outside its configured directory', { backupId: run.id });
            continue;
          }
          snapshotToStage = snapshotPath;
        } catch (error) {
          if (error.code !== 'ENOENT') {
            logger.warn('Could not remove expired immutable snapshot', { backupId: run.id, error: error.message });
            continue;
          }
        }
      }

      const stagedSnapshotPath = snapshotToStage ? `${snapshotToStage}.cleanup-${run.id}` : null;
      const stagedManifestPath = `${run.manifest_path}.cleanup-${run.id}`;
      let snapshotStaged = false;
      let manifestStaged = false;
      try {
        if (snapshotToStage) {
          await fs.rename(snapshotToStage, stagedSnapshotPath);
          snapshotStaged = true;
        }
        try {
          await fs.rename(run.manifest_path, stagedManifestPath);
          manifestStaged = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await db('backup_runs').where({ id: run.id }).delete();
      } catch (error) {
        if (manifestStaged) await fs.rename(stagedManifestPath, run.manifest_path).catch(() => {});
        if (snapshotStaged) await fs.rename(stagedSnapshotPath, snapshotToStage).catch(() => {});
        logger.warn('Could not complete expired backup cleanup; retained or restored the restore point', { backupId: run.id, error: error.message });
        continue;
      }

      if (snapshotStaged) {
        await fs.rm(stagedSnapshotPath, { recursive: true, force: true }).catch((error) => {
          logger.warn('Could not remove staged expired backup snapshot after deleting its restore-point record', {
            backupId: run.id, error: error.message,
          });
        });
      }
      if (manifestStaged) await fs.unlink(stagedManifestPath).catch(() => {});
      deleted += 1;
      logger.info('Removed expired backup restore point', { backupId: run.id, snapshotRemoved: snapshotStaged });
    }
    if (deleted > 0) logger.info(`Cleaned up ${deleted} old local backup runs`);
    return deleted;
  } catch (error) {
    logger.error('Failed to cleanup old backup runs:', error);
    throw error;
  }
}

// A manifest stored in S3 is fetched into a temp dir for every status
// request and read whole into memory by loadManifest(). Bound it: HeadObject
// first, then a byte counter on the body, and remove whatever landed on
// disk whether or not the download or the parse succeeded.
const MAX_S3_MANIFEST_BYTES = 16 * 1024 * 1024;

async function loadManifestFromS3Bounded(s3Client, key, backupRunLabel) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-manifest-'));
  const tempPath = path.join(tempDir, `manifest-${backupRunLabel}.json`);
  try {
    const head = await s3Client.getMetadata(key);
    const contentLength = Number(head && head.ContentLength);
    if (Number.isFinite(contentLength) && contentLength > MAX_S3_MANIFEST_BYTES) {
      throw new Error(`Backup manifest is ${contentLength} bytes, above the ${MAX_S3_MANIFEST_BYTES}-byte limit`);
    }
    let seen = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        seen += chunk.length;
        if (seen > MAX_S3_MANIFEST_BYTES) {
          return cb(new Error(`Backup manifest exceeds the ${MAX_S3_MANIFEST_BYTES}-byte limit`));
        }
        cb(null, chunk);
      },
    });
    const body = await s3Client.downloadStream(key);
    await pipeline(body, limiter, fsSync.createWriteStream(tempPath));
    return await backupManifest.loadManifest(tempPath);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function getBackupManifest(backupRunId) {
  const run = await db('backup_runs')
    .where('id', backupRunId)
    .first();

  if (!run || !run.manifest_path) {
    throw new Error('Backup manifest not found');
  }

  if (!run.manifest_path.startsWith('s3://')) {
    const manifest = await backupManifest.loadManifest(run.manifest_path);
    return {
      manifest,
      summary: backupManifest.generateSummaryReport
        ? backupManifest.generateSummaryReport(manifest)
        : null
    };
  }

  // New shared-target runs pin the object-storage target identity. Legacy S3
  // runs have no identity column value and must keep using their separately
  // configured manual S3 credentials, even when backups now reuse the cloud
  // target configured under Settings > Object Storage.
  const config = run.object_storage_target_id
    ? await resolveBackupTarget({ ...(await getBackupConfigInternal()), backup_s3_use_object_storage: true })
    : await getBackupConfigInternal();
  if (run.object_storage_target_id && config?.[SHARED_TARGET_PROPERTY] !== run.object_storage_target_id) {
    throw Object.assign(new Error('The shared object-storage target no longer matches this backup.'), {
      code: 'BACKUP_OBJECT_STORAGE_TARGET_CHANGED',
    });
  }
  const accessKey = config?.backup_s3_access_key
    ?? (config?.__raw && Object.prototype.hasOwnProperty.call(config.__raw, 'backup_s3_access_key')
      ? parseSettingValue(config.__raw.backup_s3_access_key)
      : undefined)
    ?? process.env.BACKUP_S3_ACCESS_KEY;

  const secretKey = config?.backup_s3_secret_key
    ?? (config?.__raw && Object.prototype.hasOwnProperty.call(config.__raw, 'backup_s3_secret_key')
      ? parseSettingValue(config.__raw.backup_s3_secret_key)
      : undefined)
    ?? process.env.BACKUP_S3_SECRET_KEY;

  if (!accessKey || !secretKey) {
    throw new Error('S3 credentials not configured for manifest retrieval');
  }

  const match = run.manifest_path.match(/^s3:\/\/([^/]+)\/(.+)$/);
  if (!match) {
    throw new Error('Invalid S3 manifest path');
  }

  const [, bucket, key] = match;

  const s3Client = new S3StorageAdapter({
    bucket,
    region: (config && config.backup_s3_region) || 'us-east-1',
    endpoint: config && config.backup_s3_endpoint,
    accessKeyId: accessKey,
    secretAccessKey: secretKey,
    forcePathStyle: config ? normalizeBoolean(config.backup_s3_force_path_style) : false,
    autoPathStyleForCustomEndpoint: !normalizeBoolean(config?.backup_s3_use_object_storage),
    sslEnabled: config && config.backup_s3_ssl_enabled !== undefined
      ? normalizeBoolean(config.backup_s3_ssl_enabled)
      : true,
    ...backupS3Access(config)
  });

  const manifest = await loadManifestFromS3Bounded(s3Client, key, backupRunId);

  return {
    manifest,
    summary: backupManifest.generateSummaryReport
      ? backupManifest.generateSummaryReport(manifest)
      : null
  };
}

async function validateBackupManifest(manifestPath) {
  try {
    let manifest;

    if (manifestPath.startsWith('s3://')) {
      const match = manifestPath.match(/^s3:\/\/([^/]+)\/(.+)$/);
      if (!match) {
        throw new Error('Invalid S3 manifest path');
      }
      const [, bucket, key] = match;

      const config = await resolveConfigWithFallback();
      if (!config || !config.backup_s3_access_key || !config.backup_s3_secret_key) {
        throw new Error('S3 credentials not configured for manifest validation');
      }

      const s3Client = new S3StorageAdapter({
        bucket,
        region: config.backup_s3_region || 'us-east-1',
        endpoint: config.backup_s3_endpoint,
        accessKeyId: config.backup_s3_access_key,
        secretAccessKey: config.backup_s3_secret_key,
        forcePathStyle: normalizeBoolean(config.backup_s3_force_path_style),
        autoPathStyleForCustomEndpoint: !normalizeBoolean(config.backup_s3_use_object_storage),
        sslEnabled: config.backup_s3_ssl_enabled === undefined ? true : normalizeBoolean(config.backup_s3_ssl_enabled),
        ...backupS3Access(config)
      });

      manifest = await loadManifestFromS3Bounded(s3Client, key, `validate-${Date.now()}`);
    } else {
      manifest = await backupManifest.loadManifest(manifestPath);
    }

    if (backupManifest.validateManifest) {
      backupManifest.validateManifest(manifest);
    }

    return { valid: true, manifest };
  } catch (error) {
    return { valid: false, error: error.message };
  }
}

service.getBackupConfig = getBackupConfigInternal;
service.getDatabaseBackupInfo = getDatabaseBackupInfoInternal;
service.getFilesToBackup = getFilesToBackupInternal;
service.runBackup = runBackupInternal;
service.startBackupService = startBackupService;
service.stopBackupService = stopBackupService;
service.triggerManualBackup = triggerManualBackup;
service.getBackupStatus = getBackupStatus;
service.cleanupOldBackupRuns = cleanupOldBackupRuns;
service.getBackupManifest = getBackupManifest;
service.validateBackupManifest = validateBackupManifest;
service.loadManifestFromS3Bounded = loadManifestFromS3Bounded;
service.MAX_S3_MANIFEST_BYTES = MAX_S3_MANIFEST_BYTES;
service.resolveBackupPaths = resolveBackupPaths;
service.backedUpFolderAtDestination = backedUpFolderAtDestination;
service.destinationIsBackedUpFolderMessage = destinationIsBackedUpFolderMessage;
service.resolveExcludedBackupPaths = resolveExcludedBackupPaths;
service.backupPathIncluded = backupPathIncluded;
service.effectiveFlagValue = effectiveFlagValue;
service.normalizeBoolean = normalizeBoolean;
service.buildRsyncArgs = buildRsyncArgs;
service.resolveScheduleCron = resolveScheduleCron;
service.getNextScheduledRun = getNextScheduledRun;
service._internal = { scanDirectory, performLocalBackup, resolveLocalSnapshotPath };

module.exports = service;
