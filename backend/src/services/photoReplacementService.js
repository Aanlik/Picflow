/**
 * PhotoReplacementService
 *
 * Handles replacing existing photos by matching original_filename.
 * Preserves the photo's ID, position, feedback, category, and visibility
 * while updating the physical file and metadata.
 */

const path = require('path');
const fsp = require('fs/promises');
const sharp = require('sharp');
const { db } = require('../database/db');
const {
  generateThumbnail, extractCaptureDate, withProcessableImage,
  deleteThumbnailTiers, deletePreviewTiers,
} = require('./imageProcessor');
const { generatePhotoFilename } = require('../utils/filenameSanitizer');
const watermarkGeneratorService = require('./watermarkGeneratorService');
const { getStorage } = require('./storage');
const { resolvePhotoStorageKey } = require('./photoResolver');
const logger = require('../utils/logger');

/**
 * The trailing digit run of a filename stem, e.g. `Smith_Wedding_11234.jpg`
 * -> `11234`. Used by the `number_token` match mode below.
 *
 * Deliberately the LONGEST trailing run and never a fixed last-N slice.
 * Multi-camera shoots disambiguate by prefixing the camera index into the
 * number (`cam11234.jpg`, `cam21234.jpg`); a last-4 slice reads `1234` from
 * both bodies and reintroduces exactly the collision the prefix removes.
 *
 * @param {string} filename
 * @returns {string|null} the digit run, or null when there is none
 */
function trailingDigitRun(filename) {
  if (!filename) return null;
  const stem = String(filename).replace(/\.[^.]+$/, '');
  const match = stem.match(/(\d+)$/);
  return match ? match[1] : null;
}

/**
 * Find a replacement candidate.
 *
 * Two modes:
 *
 * - `exact` (default, unchanged behaviour): case-insensitive match on the
 *   name the photo was uploaded under.
 * - `number_token` (#745): match on the trailing digit run instead, so an
 *   editor who renamed `IMG_1234.JPG` to `Smith_Wedding_1234.jpg` in
 *   Lightroom still lands on the right photo. Opt-in, because a digit run is
 *   a much weaker key than a filename.
 *
 * Both modes prefer `source_filename` (the camera-original name, preserved
 * across replaces by migration 193) and fall back to `original_filename` for
 * rows that predate it.
 *
 * Returns the photo row on exactly one match, `{ ambiguous: true, count }`
 * when several match, or null. Ambiguity is never resolved by guessing — the
 * caller uploads the file as new rather than overwriting the wrong photo.
 *
 * @param {number} eventId
 * @param {string} originalFilename
 * @param {Object} [opts]
 * @param {'exact'|'number_token'} [opts.matchMode='exact']
 */
async function findReplacementCandidate(eventId, originalFilename, opts = {}) {
  if (!originalFilename) return null;
  const { matchMode = 'exact' } = opts;

  if (matchMode === 'number_token') {
    const token = trailingDigitRun(originalFilename);
    if (!token) return null;

    // The token has to be compared against the STEM of the stored name, not
    // the whole string, so `IMG_1234.JPG` yields `1234` on both sides. That
    // comparison stays in JS — expressing it in SQL across two engines is
    // more trouble than it is worth — but the CANDIDATE SET is narrowed in
    // SQL first.
    //
    // Without the LIKE this read every photo row in the event, once per
    // uploaded file, and twice per file when a photo cap is configured. At
    // the 2000-file upload limit against a 5000-photo event that is up to 20M
    // rows before any image processing starts. The token is a digit run
    // extracted by regex, so it is safe to interpolate and cannot carry a
    // LIKE wildcard.
    //
    // The LIKE over-matches on purpose (it ignores position and extension);
    // the exact trailing-run check below is still what decides, so semantics
    // are unchanged and only the row count drops.
    const pattern = '%' + token + '%';
    const rows = await db('photos')
      .where({ event_id: eventId })
      .where(function () {
        this.where('source_filename', 'like', pattern)
          .orWhere('original_filename', 'like', pattern);
      })
      .select('id', 'source_filename', 'original_filename');

    const matches = rows.filter((row) => {
      const stored = row.source_filename || row.original_filename;
      return stored && trailingDigitRun(stored) === token;
    });

    if (matches.length > 1) return { ambiguous: true, count: matches.length };
    if (matches.length === 1) {
      // Re-read the full row: replacePhoto() needs the columns the narrowed
      // select above deliberately skipped (type, filename, source_filename).
      return db('photos').where({ id: matches[0].id }).first();
    }
    return null;
  }

  const matches = await db('photos')
    .where({ event_id: eventId })
    .where(function () {
      this.whereRaw('LOWER(original_filename) = LOWER(?)', [originalFilename])
        .orWhereRaw('LOWER(source_filename) = LOWER(?)', [originalFilename]);
    });

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return { ambiguous: true, count: matches.length };
  return null;
}

/**
 * Replace an existing photo's file while preserving its DB identity.
 *
 * @param {Object} existingPhoto - The current photo DB row
 * @param {string} newFileTempPath - Path to the new file (will be moved)
 * @param {Object} opts - { originalFilename, mimeType, event }
 * @returns {{ success: boolean, photo?: Object, error?: string }}
 */
async function replacePhoto(existingPhoto, newFileTempPath, { originalFilename, mimeType, event, downloadSourceKind }) {
  let newKey = null;
  let thumbnailPath = null;
  let committed = false;
  const categorySlug = existingPhoto.type === 'collage' ? 'collages' : 'individual';

  try {
    // Generate new filename + storage key
    const ext = path.extname(originalFilename);
    const newFilename = generatePhotoFilename(event.event_name, categorySlug, Date.now(), ext);
    const relativePath = path.posix.join(event.slug, categorySlug, newFilename);
    const finalKey = path.posix.join('events/active', relativePath);
    const storage = getStorage();

    // Sharp/EXIF need a local file. The temp file from multer still satisfies
    // that — we read metadata before uploading the original to storage.
    let capturedAt = null;
    try {
      capturedAt = await extractCaptureDate(newFileTempPath);
    } catch {
      // No EXIF — keep null
    }

    const stats = await fsp.stat(newFileTempPath);

    // RAW/DNG isn't sharp-decodable — extract the embedded JPEG preview first
    // (pass-through for ordinary images), then measure + thumbnail that. Mirrors
    // the ingest paths (processPhoto / processUploadedPhotos).
    let width = null;
    let height = null;
    // Detect/name by the unique stored filename (newFilename), not the
    // client-supplied original, so RAW derivative keys can't collide.
    const proc = await withProcessableImage(newFileTempPath, newFilename);
    try {
      // Validate the complete pixel stream before touching storage or the row.
      // metadata alone accepts truncated images; derivative errors must not turn
      // an unreadable replacement into a successful delivery.
      const image = sharp(proc.path, { failOn: 'warning' });
      let metadata;
      try {
        metadata = await image.metadata();
        await image.stats();
      } catch (error) {
        error.code = 'INVALID_IMAGE_CONTENT';
        throw error;
      }
      ({ width, height } = require('./imageProcessor').orientedDimensions(metadata));
      if (!width || !height) throw Object.assign(new Error('精修文件不是有效图片'), { code: 'INVALID_IMAGE_CONTENT' });
      try {
        thumbnailPath = await generateThumbnail(proc.path, { outputBasename: proc.outputBasename });
      } catch {
        logger.warn('Failed to generate thumbnail for replaced photo', { photoId: existingPhoto.id });
      }
    } finally {
      await proc.cleanup();
    }

    // Upload the new original. `putFromFile` COPIES (LocalFsStorage) or
    // uploads (S3) — neither consumes the source, and this function used to
    // leave it behind. The v1 route additionally stops its own cleanup on the
    // (wrong) assumption that this moved the file, so every replacement
    // stranded up to 100 MB in storage/temp. Cleaning up here closes the v1
    // and the admin path at once: adminPhotos only unlinks in its
    // new-files branch, so replaced files leaked there too.
    newKey = finalKey;
    await storage.putFromFile(finalKey, newFileTempPath, { contentType: mimeType });
    await fsp.unlink(newFileTempPath).catch(() => {});

    // Update DB record — preserve id, event_id, category_id, type, visibility,
    // uploaded_at, sort_order, feedback counts, view/download counts
    const updates = {
      filename: newFilename,
      original_filename: originalFilename,
      // source_filename is deliberately NOT in this list. It holds the
      // camera-original name and must survive a replace, otherwise the
      // Lightroom round-trip (#745) loses its match key the first time an
      // editor uploads a renamed render over the proof. Backfilled here only
      // when the row predates migration 193 and has nothing stored yet.
      ...(existingPhoto.source_filename
        ? {}
        : { source_filename: existingPhoto.original_filename || originalFilename }),
      path: relativePath,
      thumbnail_path: thumbnailPath,
      // A replacement is a new image version. The canonical preview is a
      // separately stored, full-size derivative keyed by the previous row;
      // retaining its path makes ensurePreviewImage treat V1 as current and
      // clients keep seeing the old pixels even after the version/ETag moves.
      // Null it atomically with the file metadata so the next request builds
      // the preview from the newly committed original.
      preview_path: null,
      size_bytes: stats.size,
      width,
      height,
      captured_at: capturedAt,
      mime_type: mimeType,
      media_type: mimeType?.startsWith('video/') ? 'video' : 'image',
      // The replacement lives in the managed backend, so the row has to say
      // so. resolvePhotoStorageKey gives photo.source_origin precedence over
      // everything and returns null for 'reference'/'external' — so leaving
      // this set meant the new file was stored and recorded while every
      // viewer kept being served the untouched NAS original, with the upload
      // orphaned and the API reporting success.
      //
      // external_relpath is deliberately KEPT. It is no longer used to
      // resolve the photo — source_origin decides that, and every other
      // consumer reads the two together — but it is still the key
      // adminExternalMedia dedupes on when the folder is re-scanned
      // (`where({ event_id, external_relpath })`) and the column the unique
      // index from migration 186 covers. Clearing it would make the next scan
      // treat the NAS original as a new file and import a duplicate
      // alongside the photo that just replaced it.
      //
      // The external file itself is never touched: this repoints the row, it
      // does not delete or move anything on the share.
      source_origin: 'managed',
      external_missing_at: null,
      // An untyped replacement is not necessarily the same kind as the
      // previous bytes. Require review rather than inheriting access rights.
      download_source_kind: downloadSourceKind || null,
    };

    const oldOriginalKey = resolvePhotoStorageKey(event, existingPhoto);
    const changed = await db.transaction(async trx => {
      const count = await trx('photos').where({ id: existingPhoto.id, filename: existingPhoto.filename }).update(updates);
      if (count && oldOriginalKey && oldOriginalKey !== finalKey &&
          existingPhoto.download_source_kind === 'delivery' && downloadSourceKind === 'delivery') {
        const scope = { event_id: event.id, photo_id: existingPhoto.id, source_key: oldOriginalKey };
        let obsolete = 0;
        for (const table of ['object_delivery_files', 'object_gallery_derivatives']) {
          obsolete += await trx(table).where(scope).update({ is_current: false });
        }
        if (obsolete) await trx('delivery_revision_cleanup').insert({ ...scope, next_check: new Date() });
      }
      return count;
    });
    if (changed !== 1) throw new Error('照片已被其他操作更新，请刷新后重试');
    committed = true;

    // The row now points to verified new bytes. Old assets can be reclaimed.
    if (oldOriginalKey && oldOriginalKey !== finalKey) {
      await storage.delete(oldOriginalKey).catch(() => {});
    }
    if (existingPhoto.thumbnail_path && existingPhoto.thumbnail_path !== thumbnailPath) {
      await storage.delete(existingPhoto.thumbnail_path).catch(() => {});
    }
    if (existingPhoto.preview_path) {
      await storage.delete(existingPhoto.preview_path).catch(() => {});
    }
    // Responsive tiers, keyed off the OLD row (#1095 / #492). Their key embeds
    // the basename, which the update below replaces — so this is the last
    // moment they can be derived at all. Miss it and a later delete or archive
    // computes keys from the new basename and leaves them in storage forever.
    await deleteThumbnailTiers(existingPhoto).catch(() => {});
    await deletePreviewTiers(existingPhoto).catch(() => {});
    try {
      await watermarkGeneratorService.deleteForPhoto(existingPhoto.id);
    } catch {
      // Ignore — watermark may not exist
    }



    const updatedPhoto = await db('photos').where({ id: existingPhoto.id }).first();

    // The replacement path is the durable handoff point for a retouched final.
    // When project sync is enabled, enqueue a cloud copy without making the
    // customer-facing replacement request wait for the object-store upload.
    try {
      await require('./objectDeliveryService').queuePhoto(event, updatedPhoto);
    } catch (syncError) {
      logger.warn('Could not queue retouched photo for object storage', {
        eventId: event.id,
        photoId: updatedPhoto.id,
        error: syncError.message,
      });
    }

    void require('./cloudGalleryAssetService').queuePhotoIfEnabled(event.id, updatedPhoto.id)
      .catch((syncError) => logger.warn('Could not queue replaced image derivatives for cloud sync', {
        eventId: event.id,
        photoId: updatedPhoto.id,
        error: syncError.message,
      }));

    logger.info('Photo replaced', {
      photoId: existingPhoto.id,
      oldFilename: existingPhoto.filename,
      newFilename,
      originalFilename,
    });

    return {
      success: true,
      photo: updatedPhoto,
      previousFilename: existingPhoto.filename,
    };
  } catch (err) {
    if (!committed) {
      for (const key of [newKey, thumbnailPath].filter(Boolean)) await getStorage().delete(key).catch(() => {});
    }
    logger.error('replacePhoto error', { photoId: existingPhoto.id, error: err.message });
    return { success: false, error: err.message, code: err.code };
  }
}

module.exports = { trailingDigitRun, findReplacementCandidate, replacePhoto };
