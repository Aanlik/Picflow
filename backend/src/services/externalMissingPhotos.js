const fs = require('fs').promises;
const path = require('path');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const { assertRealpathUnder } = require('../utils/fileSecurityUtils');

// Only reconcile proofs belonging to this exact source. A delivered replacement
// can keep its original external_relpath, but no longer depends on that file.
async function reconcileMissing({ source, baseAbs, present, eligible }) {
  const scope = { event_id: source.event_id, external_source_id: source.id,
    source_origin: 'external', download_source_kind: 'original' };
  const rows = await db('photos').where(scope).whereNotNull('external_relpath')
    .select('id', 'external_relpath', 'external_missing_at');
  const pending = new Set(await db('object_gallery_derivatives').where({ event_id: source.event_id })
    .whereIn('photo_id', db('photos').where(scope).whereNotNull('external_missing_at').select('id'))
    .distinct().pluck('photo_id'));
  const absent = rows.filter(row => !present.has(row.external_relpath) &&
    (!row.external_missing_at || pending.has(row.id)));
  const restored = rows.filter(row => row.external_missing_at && present.has(row.external_relpath));
  const result = { removed: 0, restored: 0, cleanupFailed: 0 };
  if (!absent.length && !restored.length) return result;

  const cloud = require('./cloudGalleryAssetService');
  const root = path.resolve('/', source.relative_path);
  const candidates = [];
  for (const row of absent) {
    const rel = path.relative(root, path.resolve('/', row.external_relpath));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const full = path.join(baseAbs, rel);
    // A failed directory listing, disconnected mount or access denial is not
    // a deletion. Require an accessible parent and an explicit missing leaf.
    try {
      await assertRealpathUnder(baseAbs, path.dirname(full));
      await fs.access(path.dirname(full));
    } catch { continue; }
    if (await missing(full)) candidates.push({ row, full });
  }
  if (candidates.length) await new Promise(resolve => setTimeout(resolve, 2000));
  for (const { row, full } of candidates) {
    if (!await eligible()) break;
    await assertRealpathUnder(baseAbs, path.dirname(full));
    await fs.access(path.dirname(full));
    if (!await missing(full)) continue;
    const photo = () => db('photos').where({ ...scope, id: row.id, external_relpath: row.external_relpath });
    if (!row.external_missing_at) {
      const changed = await photo().whereNull('external_missing_at').update({ external_missing_at: new Date() });
      if (!changed) continue;
      result.removed++;
    }
    // Keep the cloud keys on failure. The next complete scan retries cleanup.
    try {
      await cloud.deletePhotoAssets(source.event_id, row.id, { missingSourceId: source.id });
    } catch (error) {
      result.cleanupFailed++;
      logger.warn('Missing proof cloud cleanup failed', { photoId: row.id, error: error.message });
    }
  }
  for (const row of restored) {
    if (!await eligible()) break;
    const changed = await db('photos').where({ ...scope, id: row.id, external_relpath: row.external_relpath })
      .whereNotNull('external_missing_at').update({ external_missing_at: null });
    if (changed) {
      result.restored++;
      await cloud.queuePhotoIfEnabled(source.event_id, row.id);
    }
  }
  if (result.removed || result.restored) require('./downloadZipService').invalidate(source.event_id);
  return result;
}

async function missing(file) {
  try { await fs.lstat(file); return false; }
  catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

module.exports = { reconcileMissing };
