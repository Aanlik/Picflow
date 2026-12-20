const express = require('express');
const { db } = require('../../database/db');
const path = require('path');
const { resolvePhotoContentType } = require('../../utils/photoContentType');
const router = express.Router();
const watermarkService = require('../../services/watermarkService');
const watermarkGeneratorService = require('../../services/watermarkGeneratorService');
const { verifyGalleryAccess, denySlideshowToken } = require('../../middleware/gallery');
const withPreview = (req, url) => (req.isAdminPreview ? `${url}${url.includes('?') ? '&' : '?'}admin_preview=1` : url);
const secureImageService = require('../../services/secureImageService');
const logger = require('../../utils/logger');
const { pipeStreamToResponse } = require('../../utils/streamResponse');
const { respondWithCloudAsset } = require('../../services/galleryCloudResponse');

const { errorResponse } = require('../../utils/routeHelpers');
const { blockHiddenGallery } = require('../../utils/revealMode');
const { ensureThumbnail, ensureHeroImage, ensurePreviewImage, withLocalCopy } = require('../../services/imageProcessor');
const { isStorageUnavailableError } = require('../../services/storage/storageErrors');
const { heroQueryRedirect } = require('../../utils/heroAnchor');
const { getStorage } = require('../../services/storage');
const fs = require('fs');
const { getStoragePath } = require('../../config/storage');
const { isPhotoHiddenFromViewer } = require('../../utils/photoVisibility');

/**
 * Is this photo outside what the viewer's grant may reach?
 *
 * Client-hidden photos are blocked for everyone but the client. A slideshow
 * session of an event that pins show_category_id sees that category only:
 * the list is filtered that way server-side (galleryQueryService), and the
 * media routes must agree, or a link holder could request every other
 * category's photos by id. Applied by every route below that resolves a photo.
 */
async function isPhotoOutsideGrant(req, photo) {
  if (isPhotoHiddenFromViewer(photo, req.accessLevel)) return true;
  if (req.accessLevel === 'delivery') {
    return !(await require('../../services/deliveryPortalService').isDeliveredPhoto(req.event.id, photo.id));
  }
  return req.accessLevel === 'slideshow' && req.event?.show_category_id != null
    && Number(photo.category_id) !== Number(req.event.show_category_id);
}

// Batch only signed thumbnail addresses; every candidate still passes the
// same event, visibility and slideshow checks as the individual route.
router.get('/:slug/thumbnail-urls', verifyGalleryAccess, blockHiddenGallery, async (req, res) => {
  try {
    const raw = typeof req.query.ids === 'string' ? req.query.ids.split(',') : [];
    if (!raw.length || raw.length > 40 || raw.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
      return res.status(400).json({ error: 'Invalid thumbnail batch' });
    }
    res.set('Cache-Control', 'no-store');
    const urls = {};
    const { parseBooleanInput } = require('../../utils/parsers');
    if (!parseBooleanInput(req.event.cloud_thumbnail_sync_enabled, false) || (await watermarkService.getWatermarkSettings())?.enabled) return res.json({ urls });
    const processor = require('../../services/imageProcessor');
    const tier = processor.normalizeTierWidth(req.query.w, processor.THUMBNAIL_WIDTHS);
    const settings = await processor.getThumbnailSettings();
    const width = tier || settings.width || processor.DEFAULT_THUMBNAIL_WIDTH;
    const photos = await db('photos').whereNull('photos.external_missing_at').where({ event_id: req.event.id }).whereIn('id', [...new Set(raw.map(Number))]);
    const allowedPhotos = [];
    for (const photo of photos) {
      if (!await isPhotoOutsideGrant(req, photo)) allowedPhotos.push(photo);
    }
    await Promise.all(allowedPhotos.map(async (photo) => {
      try {
        const url = await require('../../services/cloudGalleryAssetService').getReadyAssetUrl(req.event, photo, 'thumbnail', width);
        if (url) urls[String(photo.id)] = url;
      } catch (error) {
        logger.warn('Cloud thumbnail URL unavailable', { photoId: photo.id, error: error.message });
      }
    }));
    return res.json({ urls });
  } catch (error) { return errorResponse(res, error, 500, 'Failed to resolve thumbnail batch'); }
});

// View single photo (with watermark if enabled)
router.get('/:slug/photo/:photoId',
  verifyGalleryAccess,
  // This route answers with the stored original (or the source video). A
  // slideshow session is display-only and the kiosk renders the preview tier
  // (slideshow_url), so it has no business here.
  denySlideshowToken,
  blockHiddenGallery,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos').whereNull('photos.external_missing_at')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Block guest access to hidden photos
      if (await isPhotoOutsideGrant(req, photo)) {
        return res.status(403).json({ error: 'Photo not available' });
      }

      // Check if this is a video
      const isVideo = photo.media_type === 'video' || (photo.mime_type && photo.mime_type.startsWith('video/'));

      // Check protection level - basic and standard protection allow direct JWT access
      const protectionLevel = req.event.protection_level || 'standard';

      // Videos are exempt (#1370). The secure-images endpoint this bounces to
      // pipes every byte through sharp (secureImageService.processProtectedImage),
      // which throws on an mp4 — so under enhanced/maximum a video was
      // unservable by either route, and the lightbox showed a poster stuck at
      // 0:00. Serving it here instead is not a new exposure: thumbnails of the
      // same videos already come from this route at every protection level, and
      // the guest still needs a valid gallery token to get here at all.
      if (!isVideo && (protectionLevel === 'enhanced' || protectionLevel === 'maximum')) {
        // For enhanced/maximum protection, redirect to secure endpoint
        return res.status(302).json({
          error: 'Secure access required',
          secureEndpoint: `/api/secure-images/${req.params.slug}/generate-token`,
          photoId: photoId
        });
      }

      // Resolve where to read the photo bytes from. For external/reference
      // photos the source is always a local mount path. For managed photos
      // we go through the storage abstraction so S3 deployments work too
      // (#432 — previously this route did fs.* directly and 500'd in S3
      // mode because the file wasn't on the container's local fs).
      const { resolvePhotoStorageKey, resolvePhotoFilePath } = require('../../services/photoResolver');
      const storage = getStorage();
      const isExternal = photo.source_origin === 'external' || photo.source_origin === 'reference';
      const useStorageBackend = !isExternal;

      let filePath = null;     // Local fs path (external photos OR LocalFs storage)
      let storageKey = null;   // Relative storage key (managed photos via storage abstraction)
      let stat;
      let fileSize;

      if (useStorageBackend) {
        try {
          storageKey = resolvePhotoStorageKey(req.event, photo);
        } catch (resolveError) {
          logger.error('Failed to resolve photo storage key', {
            slug: req.params.slug,
            photoId,
            eventId: req.event.id,
            error: resolveError.message,
            photoPath: photo.path,
            photoFilename: photo.filename
          });
          return res.status(404).json({ error: 'Photo file not found' });
        }
        stat = await storage.stat(storageKey);
        if (!stat) {
          logger.error('Photo not found in storage backend', {
            slug: req.params.slug,
            photoId,
            eventId: req.event.id,
            storageKey
          });
          return res.status(404).json({ error: 'Photo file not found' });
        }
        fileSize = stat.size;
      } else {
        try {
          filePath = resolvePhotoFilePath(req.event, photo);
        } catch (resolveError) {
          logger.error('Failed to resolve photo path', {
            slug: req.params.slug,
            photoId,
            eventId: req.event.id,
            error: resolveError.message,
            photoPath: photo.path,
            photoFilename: photo.filename
          });
          return res.status(404).json({ error: 'Photo file not found' });
        }
        if (!fs.existsSync(filePath)) {
          logger.error('Photo file does not exist at resolved path', {
            slug: req.params.slug,
            photoId,
            eventId: req.event.id,
            resolvedPath: filePath,
            photoPath: photo.path
          });
          return res.status(404).json({ error: 'Photo file not found' });
        }
        stat = fs.statSync(filePath);
        fileSize = stat.size;
      }

      // Handle video streaming with range requests
      if (isVideo) {
        const range = req.headers.range;

        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
          // Validate before writing the 206: a NaN, inverted or out-of-file
          // range used to be committed to the headers and then throw while
          // streaming (or read past the end).
          if (!Number.isInteger(start) || !Number.isInteger(end)
              || start < 0 || end < start || start >= fileSize) {
            res.set('Content-Range', `bytes */${fileSize}`);
            return res.status(416).end();
          }
          const boundedEnd = Math.min(end, fileSize - 1);
          const chunksize = (boundedEnd - start) + 1;

          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${boundedEnd}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': resolvePhotoContentType(photo),
            'Cache-Control': 'private, max-age=1800',
            'X-Protection-Level': 'basic'
          });

          const file = useStorageBackend
            ? await storage.getRange(storageKey, start, boundedEnd)
            : fs.createReadStream(filePath, { start, end: boundedEnd });
          pipeStreamToResponse(file, res, { context: `video range for photo ${photo.id}` });
        } else {
          res.writeHead(200, {
            'Content-Length': fileSize,
            'Content-Type': resolvePhotoContentType(photo),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=1800',
            'X-Protection-Level': 'basic'
          });
          const file = useStorageBackend
            ? await storage.get(storageKey)
            : fs.createReadStream(filePath);
          pipeStreamToResponse(file, res, { context: `video for photo ${photo.id}` });
        }
        return;
      }

      // Image path
      const watermarkSettings = await watermarkService.getWatermarkSettings();

      const mtimeMs = stat.mtime ? stat.mtime.getTime() : 0;
      const watermarkHash = watermarkSettings?.enabled
        ? `-wm${watermarkSettings.opacity}${watermarkSettings.position}${watermarkSettings.size}`
        : '-nowm';
      // orientation_checked_at participates because the backfill (#1198) can
      // change these bytes without touching either of the other two inputs:
      // it rewrites the derived renditions while the ORIGINAL's mtime and the
      // watermark settings both stay exactly as they were. Without it a guest
      // holding a pre-fix ETag keeps getting 304 and keeps their cached
      // sideways image, however many times the backfill succeeds.
      const orientationVersion = photo.orientation_checked_at
        ? `-o${new Date(photo.orientation_checked_at).getTime()}`
        : '';
      // A replacement can update the canonical managed rendition while its
      // external NAS source keeps the same mtime. Include the Bridge's
      // retouch version in validators as well as in the URL, otherwise a
      // conditional request may reuse the previous ETag and return 304 for V1.
      const requestedRetouchVersion = Number.parseInt(req.query.retouch_v, 10);
      const retouchVersion = Number.isSafeInteger(requestedRetouchVersion) && requestedRetouchVersion > 0
        ? `-r${requestedRetouchVersion}`
        : '';
      const requestedRetouchRevision = Number.parseInt(req.query.retouch_r, 10);
      const retouchRevision = Number.isSafeInteger(requestedRetouchRevision) && requestedRetouchRevision > 0
        ? `-c${requestedRetouchRevision}`
        : '';
      const etag = `"${photoId}-${mtimeMs}${watermarkHash}${orientationVersion}${retouchVersion}${retouchRevision}"`;

      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      if (watermarkSettings && watermarkSettings.enabled) {
        // Pre-generated watermarked file: served via the storage backend
        // (managed) or directly from local fs (external).
        if (photo.watermark_path) {
          try {
            if (useStorageBackend) {
              const wmStat = await storage.stat(photo.watermark_path);
              if (wmStat) {
                res.set({
                  'Content-Type': resolvePhotoContentType(photo),
                  'Content-Length': wmStat.size,
                  'Cache-Control': 'private, max-age=1800',
                  'ETag': etag,
                  'X-Protection-Level': 'basic'
                });
                const wmStream = await storage.get(photo.watermark_path);
                return pipeStreamToResponse(wmStream, res, { context: `watermarked photo ${photo.id}` });
              }
            } else {
              const watermarkFilePath = path.join(getStoragePath(), photo.watermark_path);
              if (fs.existsSync(watermarkFilePath)) {
                res.set({
                  'Content-Type': resolvePhotoContentType(photo),
                  'Cache-Control': 'private, max-age=1800',
                  'ETag': etag,
                  'X-Protection-Level': 'basic'
                });
                return res.sendFile(watermarkFilePath);
              }
            }
          } catch (err) {
            logger.warn(`Pre-generated watermark not found for photo ${photoId}, falling back to on-the-fly`);
          }
        }

        // Fallback: apply watermark on-the-fly. applyWatermark needs a
        // local file path (sharp + fs.readFile) — for managed photos in
        // S3 mode, withLocalCopy materializes to a tmp file and cleans up.
        const watermarkedBuffer = useStorageBackend
          ? await withLocalCopy(storageKey, (localPath) =>
            watermarkService.applyWatermark(localPath, watermarkSettings))
          : await watermarkService.applyWatermark(filePath, watermarkSettings);

        // Queue watermark generation in background for next request
        watermarkGeneratorService.generateForPhoto(photo.id)
          .catch(err => logger.warn(`Background watermark generation failed for photo ${photo.id}:`, err.message));

        res.set({
          'Content-Type': resolvePhotoContentType(photo),
          'Cache-Control': 'private, max-age=1800',
          'ETag': etag,
          'X-Protection-Level': 'basic'
        });

        res.send(watermarkedBuffer);
      } else {
        res.set({
          'Cache-Control': 'private, max-age=1800',
          'ETag': etag,
          'X-Protection-Level': 'basic'
        });
        if (useStorageBackend) {
          res.set('Content-Length', stat.size);
          res.set('Content-Type', resolvePhotoContentType(photo));
          const stream = await storage.get(storageKey);
          pipeStreamToResponse(stream, res, { context: `photo ${photo.id}` });
        } else {
          const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
          res.sendFile(absolutePath);
        }
      }
    } catch (error) {
      errorResponse(res, error, 500, 'Failed to serve photo');
    }
  }
);

// Serve thumbnail
router.get('/:slug/thumbnail/:photoId',
  verifyGalleryAccess,
  blockHiddenGallery,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos').whereNull('photos.external_missing_at')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Block guest access to hidden photos
      if (await isPhotoOutsideGrant(req, photo)) {
        return res.status(403).json({ error: 'Photo not available' });
      }

      // Ensure thumbnail exists and is valid, regenerate if needed
      // Responsive tier (#1095), whitelisted the same way the preview route's
      // is. Unrecognised or absent falls through to the canonical 300px
      // thumbnail, so existing clients are untouched.
      const { THUMBNAIL_WIDTHS, normalizeTierWidth, ensureThumbnailAtWidth } =
        require('../../services/imageProcessor');
      const thumbTier = normalizeTierWidth(req.query.w, THUMBNAIL_WIDTHS);

      // The app/NAS remains the source of truth. Only an explicitly enabled
      // project's ready derivative may short-circuit image bytes to COS; if
      // watermarking is active, keep the existing in-app transformation path.
      const watermarkSettings = await watermarkService.getWatermarkSettings();
      if (req.query.cloud_source !== 'nas' && !watermarkSettings?.enabled && req.event.cloud_thumbnail_sync_enabled) {
        const imageProcessor = require('../../services/imageProcessor');
        const settings = await imageProcessor.getThumbnailSettings();
        const width = thumbTier || settings.width || imageProcessor.DEFAULT_THUMBNAIL_WIDTH;
        if (await respondWithCloudAsset(req, res, photo, 'thumbnail', width)) return;
      }

      const thumbnailPath = thumbTier
        ? (await ensureThumbnailAtWidth(photo, thumbTier)) || (await ensureThumbnail(photo))
        : await ensureThumbnail(photo);

      // What was actually resolved, not what was asked for. A tier request can
      // land on the canonical thumbnail — generation failed, or the row is a
      // video — and stamping the requested tier into the ETag below would then
      // have the client cache a 300px image under its 900px key for the full
      // max-age, with no way to notice.
      const servedTier = thumbTier && thumbnailPath
        && path.basename(thumbnailPath).startsWith(`thumb_w${thumbTier}_`)
        ? thumbTier
        : null;

      if (!thumbnailPath) {
        logger.error(`Failed to generate thumbnail for photo ${photoId}`);
        return res.status(404).json({ error: 'Thumbnail generation failed' });
      }

      // Read thumbnail metadata via the storage abstraction so we work in
      // both LocalFs and S3 modes (#432). The previous fs.statSync on the
      // resolved local path 500'd in S3 deployments because the thumbnail
      // only exists in the bucket, not on the container's local fs.
      const storage = getStorage();
      const stat = await storage.stat(thumbnailPath);
      if (!stat) {
        logger.error(`Thumbnail not found in storage backend for photo ${photoId}`, { thumbnailPath });
        return res.status(404).json({ error: 'Thumbnail not found' });
      }

      // Log thumbnail access
      await secureImageService.logImageAccess(
        photoId,
        req.event.id,
        req.clientInfo,
        'thumbnail'
      );

      // Check if watermarks are enabled and apply to thumbnail
      // ETag uses storage stat mtime + photo id + watermark hash.
      const mtimeMs = stat.mtime ? stat.mtime.getTime() : 0;
      const watermarkHash = watermarkSettings?.enabled
        ? `-wm${watermarkSettings.opacity}${watermarkSettings.position}${watermarkSettings.size}`
        : '-nowm';
      // Tier in the ETag, same reason as the preview route: without it a
      // client holding the 300px thumbnail gets a 304 for its 600px request
      // and renders the small one, which is this feature inverted.
      const etag = `"thumb-${photoId}-${servedTier || 'def'}-${mtimeMs}${watermarkHash}"`;

      // Check if client has valid cached version
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      // Set appropriate headers with enhanced security
      res.set({
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=1800', // Reduced cache time
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Protected-Thumbnail': 'true',
        'ETag': etag
      });

      if (watermarkSettings && watermarkSettings.enabled) {
        // Watermarking needs a local file path (sharp + fs.readFile).
        // Materialize via withLocalCopy — no-op in local mode, downloads
        // to a tmp file then cleans up in S3 mode.
        const watermarkedBuffer = await withLocalCopy(thumbnailPath, (localPath) =>
          watermarkService.applyWatermark(localPath, watermarkSettings)
        );
        res.send(watermarkedBuffer);
      } else {
        res.setHeader('Content-Length', stat.size);
        const stream = await storage.get(thumbnailPath);
        pipeStreamToResponse(stream, res, { context: `thumbnail for photo ${photoId}` });
      }
    } catch (error) {
      errorResponse(res, error, 500, 'Failed to serve thumbnail');
    }
  }
);

// Serve hero-optimized image (1920x1080 for full-width hero sections)
router.get('/:slug/hero/:photoId',
  verifyGalleryAccess,
  // Reveal-gated too: this route serves a 1920px derivative of ANY photo id,
  // not just the chosen hero — an open bypass while hidden (review round 1).
  blockHiddenGallery,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos').whereNull('photos.external_missing_at')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Block guest access to hidden photos
      if (await isPhotoOutsideGrant(req, photo)) {
        return res.status(403).json({ error: 'Photo not available' });
      }

      // Check if this is a video - videos don't get hero images
      const isVideo = photo.media_type === 'video' || (photo.mime_type && photo.mime_type.startsWith('video/'));
      if (isVideo) {
        // A hero is a display image, not a source-video URL. The thumbnail
        // route lazily generates a video poster (or placeholder) and avoids
        // downloading the full clip into a CSS background.
        return res.redirect(withPreview(req, `/api/gallery/${req.params.slug}/thumbnail/${photoId}`));
      }

      // The rendition follows the event's focal point and the response below
      // is cached for an hour under the URL it was requested at (issue 1737).
      // A URL whose `fp` is not the current anchor — an open tab whose payload
      // predates the admin moving it — is sent to the current crop's URL
      // instead of being served bytes that would then sit in the cache under
      // the wrong URL. A redirect is not cached.
      const redirectQuery = heroQueryRedirect(req.query, req.event.hero_image_anchor);
      if (redirectQuery !== null) {
        return res.redirect(`/api/gallery/${req.params.slug}/hero/${photoId}${redirectQuery}`);
      }

      const watermarkSettings = await watermarkService.getWatermarkSettings();
      if (req.query.cloud_source !== 'nas' && !watermarkSettings?.enabled && req.event.cloud_preview_sync_enabled) {
        if (await respondWithCloudAsset(req, res, photo, 'hero', 1920)) return;
      }

      // Ensure hero image exists, is valid and was cut at the event's focal
      // point (issue 1737); regenerate if needed.
      const heroPath = await ensureHeroImage(photo, { anchor: req.event.hero_image_anchor });

      if (!heroPath) {
        // If hero generation fails, fall back to original photo
        logger.warn(`Failed to generate hero image for photo ${photoId}, falling back to original`);
        return res.redirect(withPreview(req, `/api/gallery/${req.params.slug}/photo/${photoId}`));
      }

      // Hero images are always written via the storage abstraction (see
      // imageProcessor.generateHeroImage), so they're a managed-storage
      // key in both LocalFs and S3 modes (#432). Read via storage.
      const storage = getStorage();
      const stat = await storage.stat(heroPath);
      if (!stat) {
        logger.error('Hero image file does not exist in storage backend', {
          slug: req.params.slug,
          photoId,
          eventId: req.event.id,
          heroPath
        });
        return res.redirect(withPreview(req, `/api/gallery/${req.params.slug}/photo/${photoId}`));
      }

      const mtimeMs = stat.mtime ? stat.mtime.getTime() : 0;
      const etag = `"hero-${photoId}-${mtimeMs}"`;
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      res.set({
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=3600', // Cache for 1 hour
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Hero-Image': 'true',
        'ETag': etag
      });

      if (watermarkSettings && watermarkSettings.enabled) {
        // applyWatermark needs a local file path; materialize via
        // withLocalCopy so this works in S3 mode too.
        const watermarkedBuffer = await withLocalCopy(heroPath, (localPath) =>
          watermarkService.applyWatermark(localPath, watermarkSettings)
        );
        res.send(watermarkedBuffer);
      } else {
        res.setHeader('Content-Length', stat.size);
        const stream = await storage.get(heroPath);
        pipeStreamToResponse(stream, res, { context: `hero for photo ${photoId}` });
      }
    } catch (error) {
      logger.error('Error serving hero image:', {
        error: error.message,
        photoId: req.params.photoId,
        eventId: req.event?.id
      });
      // Fall back to original photo on any error. Unlike the preview route
      // this one keeps redirecting when storage cannot be reached (issue
      // 1785): the hero is loaded as a CSS background by the Premium layout
      // and with the original as fallbackSrc by HeroHeader, and neither can
      // retry a 503. What changed is upstream: an unreachable backend no
      // longer makes ensureHeroImage regenerate a healthy rendition.
      res.redirect(withPreview(req, `/api/gallery/${req.params.slug}/photo/${req.params.photoId}`));
    }
  }
);

// Storage that cannot be reached is not a broken rendition (issue 1785). The
// original sits behind the same backend and is many times the size, so
// redirecting there only adds load to whatever is already failing. A 503 lets
// the client retry the small file instead. The headers staged for the image
// go first: Express keeps a Content-Type that is already set, and the JSON
// would leave as image/jpeg.
function answerStorageUnavailable(res) {
  res.removeHeader('ETag');
  res.removeHeader('Content-Type');
  res.removeHeader('Content-Length');
  res.set({ 'Retry-After': '5', 'Cache-Control': 'no-store' });
  return res.status(503).json({ error: 'Storage temporarily unavailable', code: 'STORAGE_UNAVAILABLE' });
}

// Lightbox preview tier (#492). Aspect-preserved JPEG capped at 1920px
// long edge — admin-controlled opt-in via app_settings.lightbox_preview_enabled.
// Mirrors the hero route shape: same auth, ETag from preview mtime,
// fall back to original when the rendition is broken so the lightbox never
// shows a broken image (storage that cannot be reached answers 503 instead,
// see answerStorageUnavailable). The watermark application path is preserved so a
// preview surfaced in the lightbox carries the same protection a
// guest would see on the full original.
// A preview that cannot be served falls back to the original, so the lightbox
// always renders. Not for a slideshow session, which /photo refuses
// (denySlideshowToken): it would send the request straight back here.
function fallBackToOriginal(req, res) {
  if (req.accessLevel === 'slideshow') {
    return res.status(404).json({ error: 'Preview not available' });
  }
  return res.redirect(withPreview(req, `/api/gallery/${req.params.slug}/photo/${req.params.photoId}`));
}

router.get('/:slug/preview/:photoId',
  verifyGalleryAccess,
  blockHiddenGallery,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos').whereNull('photos.external_missing_at')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      if (await isPhotoOutsideGrant(req, photo)) {
        return res.status(403).json({ error: 'Photo not available' });
      }

      // Videos don't get a preview tier — fall through to the regular
      // photo endpoint (which serves the source). The frontend should
      // already be checking media_type before requesting /preview but
      // belt-and-braces in case a stale tab does.
      const isVideo = photo.media_type === 'video' || (photo.mime_type && photo.mime_type.startsWith('video/'));
      if (isVideo) {
        return fallBackToOriginal(req, res);
      }

      // Responsive tier (#1095). Whitelisted only — an open ?w= would let
      // anyone fill the disk with renditions nobody asked for. An unrecognised
      // or absent value falls through to the canonical 1920 preview, so old
      // clients and hand-typed URLs behave exactly as before.
      const { PREVIEW_WIDTHS, normalizeTierWidth, ensurePreviewImageAtWidth } =
        require('../../services/imageProcessor');
      const tierWidth = normalizeTierWidth(req.query.w, PREVIEW_WIDTHS);

      const watermarkSettings = await watermarkService.getWatermarkSettings();
      if (req.query.cloud_source !== 'nas' && !watermarkSettings?.enabled && req.event.cloud_preview_sync_enabled) {
        if (await respondWithCloudAsset(req, res, photo, 'preview', tierWidth || 1920)) return;
      }

      // Lazy generation: ensurePreviewImage returns null when it cannot
      // make the rendition (corrupt source, sharp OOM, …). Fall back to the
      // original so the lightbox always renders. It throws when the storage
      // backend cannot be reached while checking the stored rendition; the
      // catch below answers that with a 503.
      const previewPath = tierWidth
        ? (await ensurePreviewImageAtWidth(photo, tierWidth)) || (await ensurePreviewImage(photo))
        : await ensurePreviewImage(photo);
      if (!previewPath) {
        logger.warn(`Failed to generate preview for photo ${photoId}, falling back to original`);
        return fallBackToOriginal(req, res);
      }

      const storage = getStorage();
      const stat = await storage.stat(previewPath);
      if (!stat) {
        logger.error('Preview file does not exist in storage backend', {
          slug: req.params.slug, photoId, eventId: req.event.id, previewPath,
        });
        return fallBackToOriginal(req, res);
      }

      const mtimeMs = stat.mtime ? stat.mtime.getTime() : 0;
      const watermarkHash = watermarkSettings?.enabled
        ? `-wm${watermarkSettings.opacity}${watermarkSettings.position}${watermarkSettings.size}`
        : '-nowm';
      // Tier is part of the etag: without it a client that already holds the
      // 1920 rendition would get a 304 for its 640 request and render the
      // wrong size, which is the whole point of the feature inverted.
      // External-media replacement can preserve source mtime while replacing
      // the managed rendition. Include the delivery version in the validator
      // as well as the URL so a lightbox cannot receive a V1 304 for V2.
      const requestedRetouchVersion = Number.parseInt(req.query.retouch_v, 10);
      const retouchVersion = Number.isSafeInteger(requestedRetouchVersion) && requestedRetouchVersion > 0
        ? `-r${requestedRetouchVersion}`
        : '';
      const requestedRetouchRevision = Number.parseInt(req.query.retouch_r, 10);
      const retouchRevision = Number.isSafeInteger(requestedRetouchRevision) && requestedRetouchRevision > 0
        ? `-c${requestedRetouchRevision}`
        : '';
      const etag = `"preview-${photoId}-${tierWidth || 'def'}-${mtimeMs}${watermarkHash}${retouchVersion}${retouchRevision}"`;
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      res.set({
        // From the key, not hard-coded: a preview of a transparent or animated
        // source is WebP, because JPEG carries neither. `nosniff` below means
        // getting this wrong shows a broken image rather than being silently
        // corrected by the browser. Pre-existing keys have no .webp suffix and
        // are JPEG, so they keep their old header.
        'Content-Type': previewPath.endsWith('.webp') ? 'image/webp' : 'image/jpeg',
        // Cache aggressively — preview only changes on photo
        // re-upload (which generates a new preview key) or settings
        // regenerate (which writes a new mtime + ETag).
        'Cache-Control': 'private, max-age=3600',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Preview-Image': 'true',
        'ETag': etag,
      });

      if (watermarkSettings && watermarkSettings.enabled) {
        // No Content-Type override here. applyWatermark PRESERVES the source
        // format (watermarkService.js: png -> png, webp -> webp, else jpeg),
        // and its input is this preview — so the output format matches the key
        // the header was already derived from. Forcing image/jpeg would
        // mislabel a watermarked WebP preview, and `nosniff` means the browser
        // will not correct it.
        //
        // What is still lost is the animation: the compositor flattens a
        // multi-frame source to one frame while keeping the WebP container.
        // That is a separate problem and a much larger one.
        const watermarkedBuffer = await withLocalCopy(previewPath, (localPath) =>
          watermarkService.applyWatermark(localPath, watermarkSettings)
        );
        res.send(watermarkedBuffer);
      } else {
        res.setHeader('Content-Length', stat.size);
        const stream = await storage.get(previewPath);
        pipeStreamToResponse(stream, res, {
          context: `preview for photo ${photoId}`,
          onStorageUnavailable: answerStorageUnavailable,
        });
      }
    } catch (error) {
      logger.error('Error serving preview image:', {
        error: error.message,
        photoId: req.params.photoId,
        eventId: req.event?.id,
      });
      if (res.headersSent) return;
      if (isStorageUnavailableError(error)) return answerStorageUnavailable(res);
      fallBackToOriginal(req, res);
    }
  }
);

// GET /:slug/feedback-settings lives in galleryFeedback.js. A duplicate of it
// used to sit here, and since server.js mounts galleryRoutes before
// galleryFeedback it shadowed the real handler — dropping the per-guest caps
// (#655) from the guest payload, so the gallery could never render the
// favorite/like limits or their counters (#1030).

module.exports = router;
