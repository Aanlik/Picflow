const { db } = require('../database/db');
const { resolvePhotoStorageKey } = require('./photoResolver');
const gallery = require('./cloudGalleryAssetService');
const delivery = require('./objectDeliveryService');
const logger = require('../utils/logger');

const tables = ['object_delivery_files', 'object_gallery_derivatives'];
const jobs = 'delivery_revision_cleanup';

// The same readiness contract drives both the photographer's status and
// deletion. Missing rows count as pending: the queue may still be expanding.
async function revisionStates(event, config, photoId, expectedPath) {
  const states = new Map();
  if (!event || event.is_archived || event.is_archiving) return states;
  const query = db('photos').where({ event_id: event.id, source_origin: 'managed', download_source_kind: 'delivery' })
    .whereNull('external_missing_at').select('id', 'path', 'source_origin');
  if (photoId) query.where({ id: photoId });
  if (expectedPath) query.where({ path: expectedPath });
  const photos = await query;
  if (!photos.length) return states;
  const required = event.cloud_sync_enabled ? ['delivery'] : [];
  const { THUMBNAIL, PREVIEW, HERO } = gallery.ASSET_KINDS;
  for (const kind of [THUMBNAIL, PREVIEW]) {
    if (gallery.enabledFor(event, kind)) {
      for (const width of await gallery.getWidths(kind, {})) required.push(`${kind}:${width}`);
    }
  }
  if (!required.length || !config.enabled || !delivery.isConfigured(config)) {
    for (const photo of photos) states.set(photo.id, required.length ? 'paused' : 'local');
    return states;
  }
  const scope = { event_id: event.id, target_id: delivery.getTargetId(config), is_current: true };
  if (photoId) scope.photo_id = photoId;
  const assets = new Map();
  for (const table of tables) {
    const columns = ['photo_id', 'source_key', 'state'];
    if (table === tables[1]) columns.push('asset_kind', 'width');
    for (const row of await db(table).where(scope).select(columns)) {
      if (!assets.has(row.photo_id)) assets.set(row.photo_id, new Map());
      assets.get(row.photo_id).set(row.asset_kind ? `${row.asset_kind}:${row.width}` : 'delivery', row);
    }
  }
  for (const photo of photos) {
    const source = resolvePhotoStorageKey(event, photo);
    const expected = Number(event.hero_photo_id) === photo.id && gallery.enabledFor(event, HERO)
      ? [...required, HERO + ':1920'] : required;
    const statuses = expected.map(key => {
      const row = assets.get(photo.id)?.get(key);
      return row?.source_key === source ? row.state : null;
    });
    states.set(photo.id, statuses.includes('failed') ? 'failed' :
      statuses.includes('paused') ? 'paused' : statuses.every(s => s === 'ready') ? 'complete' : 'syncing');
  }
  return states;
}

async function annotate(event, photos) {
  if (!Array.isArray(photos) || !photos.length) return;
  let states;
  try {
    states = await revisionStates(event, await delivery.getObjectStorageConfig());
  } catch (error) {
    logger.warn('Cannot read delivery sync status', { eventId: event.id, error: error.message });
  }
  for (const photo of photos) {
    const phase = { PENDING: 'detected', UPLOADING: 'replacing', FAILED: 'failed', UNKNOWN: 'unknown' }[photo.delivery_state];
    photo.sync_state = photo.change_detected ? 'detected' : phase || (photo.delivered ? states?.get(Number(photo.photo_id)) || 'unknown' : null);
  }
}

async function cleanup(job, config) {
  const { event_id, photo_id, source_key } = job;
  const event = await db('events').where({ id: event_id }).first();
  // A -> B -> C: a ready B must not authorize a sweep while C is pending.
  const current = await db('photos').where({ id: photo_id, event_id, download_source_kind: 'delivery' }).first();
  if (!event || !current || !current.path || resolvePhotoStorageKey(event, current) === source_key) return;
  const states = await revisionStates(event, config, photo_id, current.path);
  if (states.get(photo_id) !== 'complete') return;
  const target_id = delivery.getTargetId(config);
  const scope = { event_id, photo_id, source_key };
  const obsolete = [];
  for (const table of tables) {
    for (const row of await db(table).where(scope)) {
      if (row.is_current || row.state === 'uploading' || row.target_id !== target_id) return;
      // Disabling a category is not permission to delete its last copy.
      if (row.asset_kind ? !gallery.enabledFor(event, row.asset_kind) : !event.cloud_sync_enabled) return;
      obsolete.push(row);
    }
  }
  const stillCurrent = await db('photos as p').join('events as e', 'p.event_id', 'e.id')
    .where({ 'p.id': photo_id, 'p.event_id': event_id, 'p.path': current.path,
      'p.download_source_kind': 'delivery', 'e.is_archiving': false, 'e.is_archived': false,
      'e.cloud_sync_enabled': event.cloud_sync_enabled, 'e.cloud_thumbnail_sync_enabled': event.cloud_thumbnail_sync_enabled,
      'e.cloud_preview_sync_enabled': event.cloud_preview_sync_enabled })
    .whereNull('p.external_missing_at').first('p.id');
  if (!stillCurrent) return;
  if (obsolete.length) {
    const keys = obsolete.map(row => [config.prefix, row.object_key].filter(Boolean).join('/'));
    const result = await delivery.buildAdapter(config).deleteMany(keys);
    // A partial failure keeps the entire intent; deleting an absent key is idempotent.
    if (result.Errors?.length) throw new Error('Some obsolete objects could not be deleted');
  }
  await db.transaction(async trx => {
    for (const table of tables) await trx(table).where({ ...scope, target_id, is_current: false }).whereNot('state', 'uploading').delete();
    await trx(jobs).where({ id: job.id }).delete();
  });
}

async function cleanupDue(config) {
  const now = new Date();
  const due = await db(jobs).where('next_check', '<=', now).orderBy('next_check').orderBy('id').limit(8);
  for (const job of due) {
    const claim = await db(jobs).where({ id: job.id }).where('next_check', '<=', now)
      .update({ next_check: new Date(Date.now() + 60000) });
    if (!claim) continue;
    try {
      await cleanup(job, config);
    } catch (error) {
      logger.warn('Retrying obsolete delivery cleanup later', { jobId: job.id, error: error.message });
    }
  }
}

module.exports = { annotate, cleanupDue, revisionStates };
