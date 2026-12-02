const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const { db } = require('../database/db');
const { buildContentDisposition } = require('../utils/filenameSanitizer');
const { deleteWithHistory } = require('../services/changeHistory');
const { sqliteTimestampMs, formatBoolean } = require('../utils/dbCompat');
const { parseBooleanInput } = require('../utils/parsers');
const { slugify } = require('../utils/slug');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const StreamZip = require('node-stream-zip');
const { requireEventOwnership, scopeEventsListQuery } = require('../middleware/ownership');
const { assertZipEntriesWithin } = require('../utils/safePath');
const { escapeLikePattern, likeWithEscape } = require('../utils/sqlSecurity');
const logger = require('../utils/logger');
const { sanitizeForZipEntry } = require('../utils/filenameSanitizer');
const { getPagination } = require('../utils/routeHelpers');
const { ALLOWED_MEDIA_TYPES, ALLOWED_VIDEO_TYPES } = require('../utils/fileSecurityUtils');
const { toIso, toUtcIso } = require('../utils/dateNormalize');
const { restoreWorkflowStage, persistDeleteDeliveryIntent, flushUnbindIntent } = require('../services/photographyWorkflowBridge');
const router = express.Router();

// `events.event_date` is a calendar date, not a moment in time. Normalize
// database-driver Date objects to a UTC date-only string while preserving
// date-only values verbatim for the locale-aware UI formatter.
function archiveEventDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const dateOnly = /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0];
    if (dateOnly) return dateOnly;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/**
 * Which extracted files are media, for archives too old to carry a manifest.
 *
 * Derived from the upload map rather than listed here, so a format the
 * uploader starts accepting is restorable the same day. The hardcoded
 * jpg/jpeg/png/gif/webp list this replaced dropped every video and every DNG
 * the event held. The bytes came back, the rows did not, and a photo with no
 * row is gone as far as the gallery, the admin grid and every download are
 * concerned.
 */
const flattenExtensions = (map) => new Set(
  Object.values(map).flatMap((entry) => entry.extensions),
);
const RESTORABLE_EXTENSIONS = flattenExtensions(ALLOWED_MEDIA_TYPES);
const VIDEO_EXTENSIONS = flattenExtensions(ALLOWED_VIDEO_TYPES);

// Get all archived events
router.get('/', adminAuth, requirePermission('archives.view'), async (req, res) => {
  try {
    const { page, limit, offset } = getPagination(req);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const sortBy = ['date', 'name', 'size'].includes(req.query.sortBy) ? req.query.sortBy : 'date';

    // Search and type filtering run in SQL so both the returned rows and
    // the total count cover the whole archive table, not just the page the
    // client happens to be on. Values are bound, never interpolated. A
    // literal % or _ typed into the search box has to match itself rather
    // than act as a wildcard: escapeLikePattern() backslash-escapes them and
    // likeWithEscape() names that backslash in an explicit ESCAPE clause,
    // which matters because SQLite has no default escape character. Case
    // folding is likeWithEscape()'s job too (ILIKE on Postgres); LOWER() on
    // both sides is not an option because SQLite's LOWER() is ASCII-only.
    const applyFilters = (query) => {
      // Same visibility as the events list, so the rows, the total and the
      // stat cards never describe another owner's archives to a role limited
      // to its own events.
      scopeEventsListQuery(query, req.admin, 'events.created_by');
      if (search) {
        query.whereRaw(
          likeWithEscape('events.event_name'),
          [`%${escapeLikePattern(search)}%`]
        );
      }
      return query;
    };

    // Totals for the filtered set, so pagination AND the stat cards describe
    // the whole result rather than the page. Unjoined: joining photos here
    // would multiply archive_size by the event's photo count.
    const totalCount = await applyFilters(
      db('events').where('events.is_archived', formatBoolean(true))
    )
      .count('events.id as count')
      .sum({ archive_size: 'events.archive_size' })
      .first();

    // Photo total needs the join, so it is its own query for the same reason.
    // count(photos.id) rather than count(*): a left-joined event with no
    // photos must contribute 0, not 1.
    const photoTotal = await applyFilters(
      db('events').where('events.is_archived', formatBoolean(true))
    )
      .leftJoin('photos', 'events.id', 'photos.event_id')
      .count('photos.id as count')
      .first();

    // Get archived events
    const archivesQuery = applyFilters(
      db('events')
        .select(
          'events.*',
          db.raw('COUNT(DISTINCT photos.id) as photo_count'),
          db.raw('SUM(photos.size_bytes) as total_size')
        )
        .leftJoin('photos', 'events.id', 'photos.event_id')
        .where('events.is_archived', formatBoolean(true))
    ).groupBy('events.id');

    if (sortBy === 'name') {
      archivesQuery.orderBy('events.event_name', 'asc');
    } else if (sortBy === 'size') {
      // events.archive_size — the same number the Size column renders. It was
      // the archived *content* size (SUM(photos.size_bytes)) until the column
      // existed, which meant the list could be ordered by a value that is not
      // on screen. NULL is an archive whose zip could not be measured (missing
      // file, or a storage backend the backfill could not stat); it sorts as 0,
      // i.e. last, which is also what it displays as.
      archivesQuery.orderByRaw('COALESCE(events.archive_size, 0) desc');
    } else {
      if (db.client.config.client === 'pg') archivesQuery.orderBy('events.archived_at', 'desc');
      else {
        const stamp = sqliteTimestampMs('events.archived_at');
        archivesQuery.orderByRaw(`${stamp.sql} desc`, stamp.bindings);
      }
      archivesQuery.orderBy('events.id', 'desc');
    }

    const archives = await archivesQuery.limit(limit).offset(offset);

    const archivesWithFileInfo = archives.map((archive) => {
      return {
        id: archive.id,
        slug: archive.slug,
        eventName: archive.event_name,
        eventDate: archiveEventDate(archive.event_date),
        archivedAt: toUtcIso(archive.archived_at),
        expiresAt: toUtcIso(archive.expires_at),
        photoCount: archive.photo_count || 0,
        originalSize: archive.total_size || 0,
        // Number(): bigInteger comes back from the pg driver as a string.
        archiveSize: Number(archive.archive_size) || 0,
        archivePath: archive.archive_path
      };
    });

    res.json({
      archives: archivesWithFileInfo,
      pagination: {
        page,
        limit,
        total: totalCount.count,
        totalPages: Math.ceil(totalCount.count / limit)
      },
      // Aggregates over the FILTERED set — the stat cards used to sum the rows
      // the client could see, so every figure was page-scoped while the footer
      // beside them reported the real total.
      totals: {
        archives: Number(totalCount.count) || 0,
        photos: Number(photoTotal.count) || 0,
        archiveSize: Number(totalCount.archive_size) || 0
      }
    });
  } catch (error) {
    logger.error('Archives list error:', error);
    res.status(500).json({ error: 'Failed to fetch archives' });
  }
});

// Get single archive details
router.get('/:id', adminAuth, requirePermission('archives.view'), requireEventOwnership, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    // Get photo details
    const photos = await db('photos')
      .where('event_id', archive.id)
      .select('filename', 'type', 'size_bytes', 'uploaded_at');

    // Check archive file
    let archiveFileInfo = null;
    if (archive.archive_path) {
      try {
        const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
        const fullArchivePath = path.join(storagePath, archive.archive_path);
        const stats = await fs.stat(fullArchivePath);
        archiveFileInfo = {
          size: stats.size,
          createdAt: stats.birthtime,
          path: archive.archive_path
        };
      } catch (error) {
        logger.error('Archive file not found:', error);
      }
    }

    res.json({
      id: archive.id,
      slug: archive.slug,
      eventName: archive.event_name,
      eventDate: archiveEventDate(archive.event_date),
      colorTheme: archive.color_theme,
      createdAt: archive.created_at,
      expiresAt: archive.expires_at,
      archivedAt: archive.archived_at,
      photos: photos,
      archiveFile: archiveFileInfo
    });
  } catch (error) {
    logger.error('Archive details error:', error);
    res.status(500).json({ error: 'Failed to fetch archive details' });
  }
});

// Restore archive
router.post('/:id/restore', adminAuth, requirePermission('archives.restore'), requireEventOwnership, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      // Extraction and the event-state update may finish even if the client
      // times out before receiving the response. Treat a repeated restore as
      // successful when the project is already active, so retrying the UI
      // cannot turn a completed restore into a misleading 404.
      const existingEvent = await db('events')
        .where('id', req.params.id)
        .where('is_archived', formatBoolean(false))
        .first();
      if (existingEvent) {
        return res.json({ message: 'Archive already restored', alreadyRestored: true });
      }
      return res.status(404).json({ error: 'Archive not found' });
    }

    // Check if archive file exists
    if (!archive.archive_path) {
      return res.status(400).json({ error: 'No archive file found' });
    }

    const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
    const fullArchivePath = path.join(storagePath, archive.archive_path);

    try {
      await fs.access(fullArchivePath);
    } catch (error) {
      return res.status(404).json({ error: 'Archive file not found on disk' });
    }

    // Extract the archive
    try {
      // node-stream-zip streams each entry to disk on extract — adm-zip used
      // to load the whole archive into a Node Buffer up front, which capped
      // restore at 2 GiB (ERR_FS_FILE_TOO_LARGE). Real-world wedding archives
      // routinely cross that line. Credit: 8digit/picpeak@69033c6.
      const zip = new StreamZip.async({ file: fullArchivePath });
      const eventsDir = path.join(storagePath, 'events/active');
      const eventDir = path.join(eventsDir, archive.slug);

      // Create event directory if it doesn't exist
      await fs.mkdir(eventDir, { recursive: true });

      // Log ZIP contents for debugging
      logger.info(`Extracting archive to: ${eventDir}`);
      const entries = Object.values(await zip.entries());
      logger.info(`Archive contains ${entries.length} entries`);

      // Reject ZIP-slip entries before writing anything to disk — extract()
      // does not neutralise `../` in entry names (GHSA-jfhw-fj23-fx6x).
      try {
        assertZipEntriesWithin(entries, eventDir);
      } catch (slipErr) {
        await zip.close();
        logger.warn(`Refusing archive restore — unsafe entry path: ${slipErr.message}`);
        return res.status(400).json({ error: 'Archive contains invalid entry paths' });
      }

      // Stream-extract everything to disk
      await zip.extract(null, eventDir);
      await zip.close();

      // Load photos manifest if present. The gallery filenames are renamed on
      // upload, so `original_filename` (and category linkage) can't be derived
      // from the extracted files alone — they're only recoverable from the
      // manifest the archive process writes. Older archives have no manifest;
      // we fall back to filename for those.
      const manifestByFilename = new Map();
      const manifestByZipEntry = new Map();
      // Aliases that more than one manifest row claims — see the loop below.
      const ambiguousAliases = new Set();
      try {
        const manifestRaw = await fs.readFile(
          path.join(eventDir, 'photos_manifest.json'), 'utf8',
        );
        const parsed = JSON.parse(manifestRaw);
        if (Array.isArray(parsed)) {
          // Two passes, and the order is the point. Canonical photos.filename
          // keys are claimed first and never yielded afterwards; aliases only
          // fill names no canonical row wanted. Interleaving them made the
          // result depend on manifest iteration order — the query has no
          // ORDER BY — and could delete a canonical key because some OTHER
          // row's original_filename happened to collide with it.
          const rows = parsed.filter((m) => m && m.filename);

          // photos.filename is not unique within an event: s3AutoImporter
          // takes path.basename(entry.key) and dedupes by path, so two
          // imported files in different subfolders both land as `IMG_1234.jpg`
          // with different `path` values. At restore both ZIP entries reduce
          // to the same basename, so whichever row won the key would hand the
          // other photo someone else's category. Contested names are dropped
          // rather than guessed.
          const contestedFilenames = new Set();
          for (const m of rows) {
            const held = manifestByFilename.get(m.filename);
            if (held && held !== m) {
              contestedFilenames.add(m.filename);
              continue;
            }
            manifestByFilename.set(m.filename, m);
          }
          for (const name of contestedFilenames) manifestByFilename.delete(name);
          if (contestedFilenames.size) {
            logger.warn(
              `Photos manifest: ${contestedFilenames.size} filename(s) claimed by more than one photo; `
              + 'those fall back to the directory for their category.'
            );
          }

          // Every canonical name, contested ones included — an alias must not
          // claim a name that a canonical row wanted and lost, either.
          for (const m of rows) if (typeof m.zip_entry === 'string') manifestByZipEntry.set(m.zip_entry, m);
          const canonicalNames = new Set(rows.map((m) => m.filename));

          for (const m of rows) {
            // Also index by original_filename. When
            // general_use_original_filenames_for_downloads was on at archive
            // time, archiveService names each ZIP entry after the ORIGINAL
            // filename, while the manifest stays keyed by the internal
            // photos.filename — so a lookup by the extracted basename misses
            // every entry and the restore silently loses categories on exactly
            // those archives. Never overwrite a real filename key: that one is
            // authoritative if both happen to collide.
            // Index the name as the ZIP would have EMITTED it, not the raw
            // column: archiveService runs original names through
            // sanitizeForZipEntry() before writing the entry, so an original
            // with a slash or a control byte lands under a different name than
            // the manifest records. Index both, so either spelling resolves.
            //
            // Still not total: uniquifyZipNames() appends `_1` when two photos
            // in one event share an original name, and that suffix cannot be
            // reconstructed from the manifest. Those few fall through to the
            // directory, exactly as they did before this fix — no worse, just
            // not better. Closing that needs the emitted name recorded at
            // archive time, which is a writer change and a new archive format.
            for (const alias of [m.original_filename, sanitizeForZipEntry(m.original_filename)]) {
              if (!alias) continue;
              // An alias colliding with someone else's canonical name is
              // genuinely undecidable, so it is dropped rather than resolved
              // either way. Which photo the ZIP emitted under that name
              // depends on whether original-filename archiving was on at
              // archive time, and the manifest does not record that: with it
              // ON the entry is the ALIAS owner's file, with it OFF it is the
              // canonical owner's. Preferring either one silently mislabels
              // the other half of the time.
              //
              // What the two-pass split buys is that this is now decided the
              // same way every run — the archive query has no ORDER BY, so
              // interleaving the passes previously made it a coin flip
              // between dropping the name and overwriting it.
              if (canonicalNames.has(alias)) {
                if (manifestByFilename.get(alias) !== m) ambiguousAliases.add(alias);
                continue;
              }
              if (manifestByFilename.has(alias)) {
                // Two rows want the same alias — e.g. `individual/IMG.jpg` and
                // `collages/IMG.jpg`, which archiveService treats as distinct
                // paths and does not suffix, but which collapse to one basename
                // here. Whichever won would give the other photo someone else's
                // category. Drop the alias so both fall through to the
                // directory instead: an unresolved category is recoverable, a
                // confidently wrong one is not.
                if (manifestByFilename.get(alias) !== m) ambiguousAliases.add(alias);
                continue;
              }
              manifestByFilename.set(alias, m);
            }
          }
        }
        for (const alias of ambiguousAliases) manifestByFilename.delete(alias);
        if (ambiguousAliases.size) {
          logger.warn(
            `Photos manifest: ${ambiguousAliases.size} original-filename alias(es) claimed by more than one `
            + 'photo; those fall back to the directory for their category.'
          );
        }
        logger.info(`Loaded photos manifest: ${manifestByFilename.size} entries`);
      } catch (e) {
        if (e.code !== 'ENOENT') {
          logger.warn('Photos manifest present but unreadable; falling back to filenames', e.message);
        } else {
          logger.info('No photos manifest in archive (older archive); original_filename falls back to filename');
        }
      }

      // Get list of extracted files to update database
      const extractedPhotos = [];

      // Category name -> id, resolved once per name for the whole restore.
      const categoriesMap = new Map();

      // Find-or-create the category by name, among the ones this event can see.
      const resolveCategoryId = async (categoryName) => {
        if (!categoryName) return null;
        if (categoriesMap.has(categoryName)) return categoriesMap.get(categoryName);

        // Globals count as existing. A photo filed under the seeded "Ceremony"
        // has event_id NULL on its category row, so an event-only lookup misses
        // it and creates a second "Ceremony" — and since is_global defaults to
        // TRUE, that duplicate then shows up in every other event's category
        // list. Same visibility rule the photo routes use: own rows or global.
        // Two queries, not one with an OR: an event-scoped category and a
        // global one may share a name, and a single .first() would return
        // whichever the engine felt like — silently reassigning a photo to the
        // global row and losing event-local settings like allow_downloads.
        // The event's own row is the more specific answer, so it wins.
        //
        // The global arm requires event_id IS NULL, not just is_global. The
        // bug fixed here left legacy rows behind on upgraded instances —
        // event-owned AND is_global true, because the column defaults true —
        // and matching on the flag alone would let one event's leftover row be
        // adopted by another event's restore, tying photos to a category that
        // vanishes with someone else's gallery.
        // Two event-scoped categories CAN share a display name when their
        // slugs differ, and .first() would then pick one arbitrarily — both
        // manifest names collapse onto a single id and half the photos
        // inherit the wrong per-category settings (allow_downloads above all).
        // Resolving that properly needs a stable category identifier in the
        // manifest, which is a writer change and an archive-format bump, and
        // could not help any archive already written. So: surface it instead
        // of fixing it blind. If this never fires in real logs, the format
        // change is not worth making; if it does, this is the evidence for it.
        const ownRows = await db('photo_categories')
          .where({ event_id: archive.id, name: categoryName })
          .select('id');
        if (ownRows.length > 1) {
          logger.warn(
            `Photos manifest: category name "${categoryName}" matches ${ownRows.length} rows in event `
            + `${archive.id}; picking the lowest id. Photos from the other row(s) will inherit its settings.`
          );
        }

        const existingCategory =
          // Lowest id, not engine order — an arbitrary-but-stable choice beats
          // a nondeterministic one, so a re-run lands the same way.
          (ownRows.length
            ? await db('photo_categories')
              .where('id', Math.min(...ownRows.map((r) => r.id)))
              .first()
            : null)
          || await db('photo_categories')
            .where('name', categoryName)
            .whereNull('event_id')
            .where('is_global', formatBoolean(true))
            .first();

        if (existingCategory) {
          categoriesMap.set(categoryName, existingCategory.id);
        } else {
          const insertResult = await db('photo_categories').insert({
            event_id: archive.id,
            name: categoryName,
            slug: slugify(categoryName),
            // Explicit: the column defaults to true, and a restore inventing a
            // GLOBAL category would leak this event's naming into every other
            // gallery. Anything created here belongs to this event alone.
            is_global: formatBoolean(false),
            created_at: new Date()
          }).returning('id');

          categoriesMap.set(categoryName, insertResult[0]?.id || insertResult[0]);
        }

        return categoriesMap.get(categoryName);
      };

      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const filename = path.basename(entry.name);
        // The manifest names every photo the event held, so an entry it claims
        // is a photo whatever its extension. The extension set only has to
        // carry pre-manifest archives, and it keeps the metadata files the
        // archive writer adds alongside the photos out of the photos table.
        const manifestEntry = manifestByZipEntry.get(entry.name) || manifestByFilename.get(filename);
        const extension = path.extname(filename).toLowerCase();
        if (manifestEntry || RESTORABLE_EXTENSIONS.has(extension)) {
          const dirPath = path.dirname(entry.name);
          const actualFilePath = path.join(eventDir, entry.name);

          try {
            // Check if file was extracted successfully
            const stats = await fs.stat(actualFilePath);

            // The manifest is the only faithful source for the category, and
            // it is authoritative INCLUDING when it says "none". A manifest
            // entry with a null category_name means the photo was genuinely
            // uncategorized, so falling through to the directory would
            // contradict the very record being restored from.
            //
            // That matters because the directory is not a category. Archive
            // entry names are the storage key minus `events/active/{slug}`,
            // and that layout is `individual/{filename}` / `collages/…` —
            // categories have never been directories there. Reading the first
            // path segment on a real archive therefore invents categories
            // literally named "individual" and "collages".
            //
            // So the fallback is confined to photos with NO manifest entry at
            // all: archives written before the manifest existed, where the
            // directory is the only signal left and inventing those two names
            // is still better than losing every category.
            // Check if photo already exists in database
            const existingPhoto = await db('photos')
              .where('event_id', archive.id)
              .where((query) => {
                if (manifestEntry?.id) query.where('id', manifestEntry.id);
                else query.where('filename', manifestEntry?.filename || filename);
              })
              .first();
            if (existingPhoto) {
              await db('photos').where({ id: existingPhoto.id, event_id: archive.id }).update({
                path: path.relative(storagePath, actualFilePath),
                thumbnail_path: null,
                size_bytes: stats.size,
              });
            }

            if (!existingPhoto) {
              // Resolved HERE, not above: resolveCategoryId find-or-CREATES,
              // and archiveEvent retains photo rows. Resolving before this
              // check meant restoring an archive whose rows still exist
              // created a category from the stale manifest name that nothing
              // then used — so renaming a category while its event was
              // archived left the old name behind as an empty duplicate.
              let categoryId = null;
              if (manifestEntry) {
                categoryId = await resolveCategoryId(manifestEntry.category_name);
              } else if (dirPath && dirPath !== '.') {
                categoryId = await resolveCategoryId(dirPath.split('/')[0]);
              }

              // Store relative path from storage root
              const relativePath = path.relative(storagePath, actualFilePath);
              const isVideoEntry = manifestEntry?.media_type === 'video'
                || String(manifestEntry?.mime_type || '').startsWith('video/')
                || VIDEO_EXTENSIONS.has(extension);
              extractedPhotos.push({
                event_id: archive.id,
                filename: filename,
                // Recover original_filename from the manifest if present;
                // legacy archives without a manifest lose nothing (filename
                // is what they had before).
                original_filename: manifestEntry?.original_filename || filename,
                source_filename: manifestEntry?.source_filename || manifestEntry?.original_filename || filename,
                path: relativePath,
                thumbnail_path: null, // Will be regenerated by thumbnail service
                // Two values, 'individual' or 'collage', and the download zip
                // groups its folders by them. Restore used to write the file
                // extension here, which is neither, so every restored photo
                // filed itself under "Collages". An event restored by that
                // code and archived again carries the extension in its
                // manifest, so only the two real values are trusted. The
                // archive layout is `individual/` / `collages/`, so the
                // directory is a faithful fallback for the rest, manifest
                // or not. Zip entry names always use '/'.
                type: (manifestEntry?.type === 'individual' || manifestEntry?.type === 'collage')
                  ? manifestEntry.type
                  : (dirPath.split('/')[0] === 'collages' ? 'collage' : 'individual'),
                // Omitted entirely before, and the column defaults to 'image',
                // so restoring an event turned its videos into photos the
                // player would not play. Any video signal wins over a manifest
                // 'image': fileWatcher never sets media_type, so its videos sit
                // at the 'image' default with a video/* mime_type, and every
                // reader recognises them through the mime alone.
                media_type: isVideoEntry ? 'video' : 'image',
                // The readers' second signal, and the only one a watcher video
                // has. Legacy archives never carried it and still resolve
                // through the extension.
                mime_type: manifestEntry?.mime_type || null,
                size_bytes: stats.size,
                category_id: categoryId,
                // Restore order is not upload order; stamping the clock here
                // reshuffled the whole gallery. The manifest holds whatever
                // shape the row had, and on SQLite a `new Date()` written
                // through knex is epoch milliseconds, so normalise to ISO
                // rather than write the number back.
                uploaded_at: toIso(manifestEntry?.uploaded_at) || new Date().toISOString()
              });
            }
          } catch (statError) {
            logger.error(`Failed to stat file: ${actualFilePath}`);
            logger.error(`Entry name was: ${entry.name}`);
            logger.error('Error:', statError.message);
            // Skip this file if we can't stat it
            continue;
          }
        }
      }

      // Insert new photos if any
      if (extractedPhotos.length > 0) {
        await db('photos').insert(extractedPhotos);
      }

    } catch (extractError) {
      logger.error('Archive extraction error:', extractError);
      return res.status(500).json({ error: 'Failed to extract archive: ' + extractError.message });
    }

    // Update event status
    const thirtyDaysFromNow = new Date();
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30);

    await db('events')
      .where('id', req.params.id)
      .update({
        is_archived: false,
        // Never publish a draft while restoring it. Older create code left
        // is_active=true on drafts, so normalise that legacy combination;
        // otherwise preserve the exact active/inactive state of published
        // projects.
        is_active: parseBooleanInput(archive.is_draft, false)
          ? formatBoolean(false)
          : archive.is_active,
        archive_path: null,
        // Cleared with the path it measures — a restored event has no zip, and
        // a stale size would be re-shown verbatim if it is archived again
        // before the new archive finishes writing.
        archive_size: null,
        archived_at: null,
        expires_at: thirtyDaysFromNow.toISOString() // Reset expiration - works on both DBs
      });

    const workflowRestore = await restoreWorkflowStage(archive.id).catch(() => null);
    if (workflowRestore && workflowRestore.status !== 200 && workflowRestore.status !== 404) {
      logger.warn(`Bridge workflow state restore failed for event ${archive.id}: HTTP ${workflowRestore.status}`);
    }

    let cloudSync = null;
    const restoredEvent = await db('events').where({ id: archive.id }).first('cloud_sync_enabled', 'cloud_thumbnail_sync_enabled', 'cloud_preview_sync_enabled');
    if (restoredEvent?.cloud_sync_enabled) {
      try {
        cloudSync = await require('../services/objectDeliveryService').queueCurrentDeliveredFinals(archive.id);
        if (cloudSync.error) {
          logger.warn(`Archived project ${archive.id} restored without queuing cloud finals`, { error: cloudSync.error });
          cloudSync = { queued: 0, warning: true };
        }
      } catch (syncError) {
        logger.warn(`Archived project ${archive.id} restored, but cloud finals could not be queued`, { error: syncError.message });
        cloudSync = { queued: 0, warning: true };
      }
    }

    const galleryAssets = require('../services/cloudGalleryAssetService');
    if (restoredEvent?.cloud_thumbnail_sync_enabled) {
      await galleryAssets.queueProjectAssets(archive.id, galleryAssets.ASSET_KINDS.THUMBNAIL)
        .catch((error) => logger.warn(`Restored project ${archive.id} could not queue cloud thumbnails`, { error: error.message }));
    }
    if (restoredEvent?.cloud_preview_sync_enabled) {
      await galleryAssets.queueProjectAssets(archive.id, galleryAssets.ASSET_KINDS.PREVIEW)
        .catch((error) => logger.warn(`Restored project ${archive.id} could not queue cloud previews`, { error: error.message }));
    }

    // The project and files are already restored at this point. Audit-log
    // storage is ancillary: a logging failure must not turn a completed,
    // destructive restore into a client-visible failure that invites a
    // duplicate retry and leaves the operator unsure whether it succeeded.
    try {
      await db('activity_logs').insert({
        activity_type: 'archive_restored',
        actor_type: 'admin',
        actor_id: req.admin.id,
        actor_name: req.admin.username,
        event_id: archive.id,
        metadata: JSON.stringify({ event_name: archive.event_name })
      });
    } catch (auditError) {
      logger.warn(`Archive ${archive.id} restored, but its audit event could not be saved: ${auditError.message}`);
    }

    require('../services/localStorageUsage').resetLocalStorageUsageCache();

    res.json({ message: 'Archive restored successfully', ...(cloudSync ? { cloudSync } : {}) });
  } catch (error) {
    logger.error('Archive restore error:', error);
    res.status(500).json({ error: 'Failed to restore archive' });
  }
});

// Download archive
router.get('/:id/download', adminAuth, requirePermission('archives.download'), requireEventOwnership, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    if (!archive.archive_path) {
      return res.status(404).json({ error: 'Archive file not found' });
    }

    // Check if file exists
    const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
    const fullArchivePath = path.join(storagePath, archive.archive_path);

    try {
      await fs.access(fullArchivePath);
    } catch (error) {
      return res.status(404).json({ error: 'Archive file not found on disk' });
    }

    // Set headers for download
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', buildContentDisposition(`${archive.event_name || archive.slug}.zip`));

    // Stream the file
    const fileStream = require('fs').createReadStream(fullArchivePath);
    await require('node:stream/promises').pipeline(fileStream, res);

    // Log download
    await db('activity_logs').insert({
      activity_type: 'archive_downloaded',
      actor_type: 'admin',
      actor_id: req.admin.id,
      actor_name: req.admin.username,
      event_id: archive.id,
      metadata: JSON.stringify({ event_name: archive.event_name })
    });
  } catch (error) {
    logger.error('Archive download error:', error);
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: 'Failed to download archive' });
  }
});

// Delete archive permanently
router.delete('/:id', adminAuth, requirePermission('archives.delete'), requireEventOwnership, async (req, res) => {
  try {
    const archive = await db('events')
      .where('id', req.params.id)
      .where('is_archived', formatBoolean(true))
      .first();

    if (!archive) {
      return res.status(404).json({ error: 'Archive not found' });
    }

    if (archive.is_archiving) return res.status(409).json({ error: '项目正在归档，请稍后再删除' });

    // Delete archive file if exists
    if (archive.archive_path) {
      try {
        const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
        const fullArchivePath = path.join(storagePath, archive.archive_path);
        await fs.unlink(fullArchivePath);
      } catch (error) {
        logger.error('Failed to delete archive file:', error);
      }
    }

    // Delete thumbnails for this event
    const photos = await db('photos').where('event_id', req.params.id).select('thumbnail_path');
    const storagePath = process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

    for (const photo of photos) {
      if (photo.thumbnail_path) {
        try {
          const thumbPath = path.join(storagePath, photo.thumbnail_path.replace(/^\//, ''));
          await fs.unlink(thumbPath);
        } catch (error) {
          // Ignore errors - thumbnail might already be deleted
        }
      }
    }

    // The child rows, explicitly, then the event. This used to delete the
    // event row alone and rely on the FK cascade, but activity_logs,
    // access_logs reference events WITHOUT ON DELETE CASCADE
    // (db.js), so on PostgreSQL the delete failed on the foreign key. SQLite
    // never enforces the keys (Picflow does not set `PRAGMA foreign_keys =
    // ON`), which is why it went unnoticed there — and why the declared
    // cascade on feedback_rate_limits is inert there too. Same table list and order as deleteEventCascade
    // (adminEvents/helpers.js), which carries the reasons for each one; not
    // reused because it sweeps and audits as an event delete, and this is an
    // archive delete.
    await db.transaction(async (trx) => {
      await persistDeleteDeliveryIntent(req.params.id, trx);
      await trx('activity_logs').where('event_id', req.params.id).del();
      await trx('access_logs').where('event_id', req.params.id).del();
      await trx('feedback_rate_limits').where('event_id', req.params.id).del();
      await trx('customer_download_attempts').where('event_id', req.params.id).del();
      await trx('photos').where('event_id', req.params.id).del();
      await deleteWithHistory(trx, 'events', { id: req.params.id },
        { actor: req.admin.id, source: 'archive.delete' });
    });

    // Best effort now; the durable intent is retried after restart or a Bridge
    // outage by the workflow reconciler. The Bridge deletes only the project's
    // selected/final/history folders and leaves the Camera RAW source intact.
    try {
      await flushUnbindIntent(archive.id);
    } catch (error) {
      logger.warn('Could not immediately clean archived project delivery files', {
        eventId: archive.id, error: error.message,
      });
    }
    const pendingCleanup = await db('workflow_unbind_intents')
      .where({ event_id: archive.id }).first();

    require('../services/localStorageUsage').resetLocalStorageUsageCache();

    // Log activity
    await db('activity_logs').insert({
      activity_type: 'archive_deleted',
      actor_type: 'admin',
      actor_id: req.admin.id,
      actor_name: req.admin.username,
      metadata: JSON.stringify({
        event_name: archive.event_name,
        archived_date: archive.archived_at
      })
    });

    res.json({
      message: 'Archive deleted permanently',
      deliveryCleanupPending: Boolean(pendingCleanup && (pendingCleanup.delete_delivery === true || pendingCleanup.delete_delivery === 1)),
    });
  } catch (error) {
    logger.error('Archive delete error:', error);
    res.status(500).json({ error: 'Failed to delete archive' });
  }
});

module.exports = router;
