import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useDevToolsProtection } from '../../hooks/useDevToolsProtection';
import { X, ChevronLeft, ChevronRight, Download, ZoomIn, ZoomOut, Minimize2, MessageSquare, Heart, Star, ClipboardList } from 'lucide-react';
import type { DownloadResolutionChoice, Photo } from '../../types';
import { photoDisplayFilename } from '../../utils/photoFilename';
import { useSavePhotoToDevice } from '../../hooks/useGallery';
import { AuthenticatedImage } from '../common';
import { PhotoFeedback } from './PhotoFeedback';
import { viewerImageUrl } from './imageTiers';
import { feedbackService, type ColorLabel, type KeybindMode } from '../../services/feedback.service';
import { PhotoColorLabels } from './PhotoColorLabels';
import { WorkflowPhotoAction } from './WorkflowPhotoAction';
import { resolveFeedbackKey, colorShortcutHints } from '../../utils/feedbackKeybinds';
import { FeedbackIdentityModal } from './FeedbackIdentityModal';
import { VideoPlayer } from './VideoPlayer';
import { useGuestIdentityOptional } from '../../contexts/GuestIdentityContext';
import { useFeedbackLimitModal } from '../../hooks/useFeedbackLimitModal';
import { PhotoRetouchRequests } from './PhotoRetouchRequests';

interface PhotoLightboxProps {
  photos: Photo[];
  initialIndex: number;
  onClose: () => void;
  slug: string;
  feedbackEnabled?: boolean;
  allowDownloads?: boolean;
  protectionLevel?: 'basic' | 'standard' | 'enhanced' | 'maximum';
  useEnhancedProtection?: boolean;
  useCanvasRendering?: boolean;
  initialShowFeedback?: boolean;
  onFeedbackChange?: () => void | Promise<void>;
  disableRightClick?: boolean;
  enableDevtoolsProtection?: boolean;
  // When true, surface each photo's original camera filename in the
  // bottom toolbar — useful for photographers matching guest selections
  // back to source files (#508). Tied to the admin-side toggle that
  // also drives original-filename downloads (#493).
  showOriginalFilename?: boolean;
  /** Optional per-photo rendition choices configured for this gallery. */
  downloadChoices?: DownloadResolutionChoice[];
  /** Opens the parent gallery's resolution picker for the requested photo. */
  onPickResolution?: (photoIds: number[]) => void;
  /** Skip the feedback-settings request for read-only surfaces that have no feedback controls. */
  loadFeedbackSettings?: boolean;
}

export const PhotoLightbox: React.FC<PhotoLightboxProps> = ({
  photos,
  initialIndex,
  onClose,
  slug,
  feedbackEnabled = false,
  allowDownloads = true,
  protectionLevel = 'standard',
  useEnhancedProtection = false,
  useCanvasRendering = false,
  initialShowFeedback = false,
  onFeedbackChange,
  disableRightClick = false,
  enableDevtoolsProtection = false,
  showOriginalFilename = false,
  downloadChoices,
  onPickResolution,
  loadFeedbackSettings = true,
}) => {
  const { t: tAudit } = useTranslation();
  const queryClient = useQueryClient();
  // A replacement can reorder the gallery. Follow the open photo by ID
  // without resetting the zoom, swipe track, or feedback panel.
  const [position, setPosition] = useState(() => ({ index: initialIndex, id: photos[initialIndex]?.id }));
  const match = photos[position.index]?.id === position.id ? position.index : photos.findIndex(p => p.id === position.id);
  const currentIndex = match >= 0 ? match : Math.min(position.index, photos.length - 1);
  const [zoom, setZoom] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [touchDistance, setTouchDistance] = useState<number | null>(null);
  // Ref (not state) so handleTouchEnd reads the value set by handleTouchStart
  // even when both fire in the same render batch.
  const swipeStartRef = useRef<{ x: number; y: number; t: number } | null>(null);

  // Carousel swipe state. A 3-slide track (prev/current/next) is shifted
  // so the current slide is centered; the user's finger drags the track,
  // and the track snaps to the neighbour or springs back when released.
  // Percentage-based transforms avoid the need to measure the container
  // before the first paint.
  // - 'idle': showing the current slide, no transition
  // - 'dragging': finger is down, track follows the finger (no transition)
  // - 'committing': finger lifted past the threshold, animating to the
  //   neighbouring slot. On transitionend we advance currentIndex and reset.
  // - 'springing': finger lifted below threshold, animating back to center.
  const trackContainerRef = useRef<HTMLDivElement>(null);
  const [dragX, setDragX] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'dragging' | 'committing' | 'springing'>('idle');
  const [commitDirection, setCommitDirection] = useState<-1 | 1>(1);
  const [showFeedback, setShowFeedback] = useState(initialShowFeedback);
  const [isSmallScreen, setIsSmallScreen] = useState<boolean>(typeof window !== 'undefined' ? window.innerWidth < 640 : false);
  const [feedbackSettings, setFeedbackSettings] = useState<{
    feedback_enabled?: boolean;
    allow_likes?: boolean;
    allow_ratings?: boolean;
    allow_comments?: boolean;
    allow_reactions?: boolean;
    allow_color_labels?: boolean;
    keybind_mode?: KeybindMode;
    show_feedback_to_guests?: boolean;
    /** Legacy gallery setting now requires only a display name. */
    require_name_email?: boolean;

  } | null>(null);
  const [myLiked, setMyLiked] = useState<boolean>(false);
  const [myRating, setMyRating] = useState<number>(0);
  const [myColorLabel, setMyColorLabel] = useState<ColorLabel | null>(null);
  const [colorLabelCounts, setColorLabelCounts] = useState<Partial<Record<ColorLabel, number>>>({});
  const [likeCount, setLikeCount] = useState<number>(0);
  const [avgRating, setAvgRating] = useState<number>(0);
  const [totalRatings, setTotalRatings] = useState<number>(0);
  const [savedIdentity, setSavedIdentity] = useState<{ name: string } | null>(null);
  const [showIdentityModal, setShowIdentityModal] = useState(false);
  const [pendingAction, setPendingAction] = useState<null | { type: 'like' | 'rating' | 'color_label'; rating?: number; color?: ColorLabel }>(null);
  const likeSubmittingRef = useRef(false);
  const guestIdentity = useGuestIdentityOptional();
  const isGuestMode = guestIdentity?.identityMode === 'guest';
  // Which shortcut scheme this gallery uses (#1044).
  const keybindMode: KeybindMode = feedbackSettings?.keybind_mode || 'colors';
  // Per-guest cap modal (#655) — shared across every submitFeedback call site
  // in the lightbox (guest mode, simple mode, identity-modal-confirm path).
  const { modal: limitModal, handleError: handleLimitError } = useFeedbackLimitModal();

  useEffect(() => {
    const onResize = () => setIsSmallScreen(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // The bottom toolbar is opaque and the image area stops above it (#888)
  // so the toolbar never masks part of the photo. Its height varies
  // (flex-wrap on small screens, optional filename line, safe-area
  // padding), so measure it and keep the measurement fresh.
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    setToolbarHeight(el.offsetHeight);
    const observer = new ResizeObserver(() => setToolbarHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const visibleId = photos[currentIndex]?.id;
  useEffect(() => {
    if (!photos.length) onClose();
    else if (position.id !== visibleId || position.index !== currentIndex) {
      setPosition({ id: visibleId, index: currentIndex });
    }
  }, [photos.length, currentIndex, visibleId, position, onClose]);

  const move = (direction: number) => {
    if (!photos.length) return;
    const index = (currentIndex + direction + photos.length) % photos.length;
    setPosition({ index, id: photos[index].id });
  };

  // Save-aware download. On mobile (where Web Share + files is supported)
  // this opens the OS share sheet so "Save to Photos" actually lands in
  // the Photos/Gallery app — matters for non-technical clients who
  // otherwise have to chain Files → unzip → save (#531). Desktop and
  // unsupported browsers fall through to a regular <a download>.
  const downloadPhotoMutation = useSavePhotoToDevice();
  // Fall back to the last photo when the list shrinks under us: clearing
  // your rating under the "Rated" feedback filter (#884) — like unliking
  // under "Likes" — refetches the gallery and can drop the current photo,
  // leaving currentIndex past the end. The effect below re-syncs the
  // index (or closes the lightbox when nothing is left).
  const currentPhoto = photos[currentIndex] ?? photos[photos.length - 1];
  const currentPhotoId = currentPhoto?.id;
  const currentPhotoRetouchEnabled = currentPhoto?.retouch_workflow_enabled;

  const feedbackQueryKey = ['photo-feedback', slug, String(currentPhotoId)] as const;
  const { data: currentPhotoFeedback } = useQuery({
    queryKey: feedbackQueryKey,
    queryFn: () => feedbackService.getPhotoFeedback(slug, String(currentPhotoId)),
    enabled: currentPhotoId != null && (!!feedbackSettings?.feedback_enabled || !!currentPhotoRetouchEnabled),
    staleTime: 0,
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });

  const refreshPhotoFeedback = async () => {
    const refreshes: Promise<unknown>[] = [];
    if (currentPhotoId != null) refreshes.push(queryClient.invalidateQueries({ queryKey: feedbackQueryKey }));
    if (onFeedbackChange) refreshes.push(Promise.resolve(onFeedbackChange()));
    await Promise.all(refreshes);
  };

  const { t } = useTranslation();

  // Per-category download permission (#640). AND'd with the event-level
  // allowDownloads — disabling at either level hides the download button.
  // Defaults true for uncategorised photos and pre-migration-135 categories.
  const photoAllowsDownload =
    allowDownloads && currentPhoto?.category_allow_downloads !== false && currentPhoto?.download_allowed !== false;

  // DevTools protection - enabled by individual setting OR legacy protection level
  const devToolsEnabled = enableDevtoolsProtection || (useEnhancedProtection && (protectionLevel === 'enhanced' || protectionLevel === 'maximum'));

  useDevToolsProtection({
    enabled: devToolsEnabled,
    detectionSensitivity: protectionLevel === 'maximum' ? 'high' : 'medium',
    onDevToolsDetected: () => {
      console.warn('DevTools detected in photo lightbox');

      // Close lightbox immediately for maximum protection
      if (protectionLevel === 'maximum') {
        onClose();
      }
    },
    redirectOnDetection: false, // Don't redirect, just close lightbox
  });

  // Right-click blocking in lightbox
  useEffect(() => {
    if (!disableRightClick) return;

    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      return false;
    };

    document.addEventListener('contextmenu', handleContextMenu);
    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
    };
  }, [disableRightClick]);

  // The keyboard listener reads the latest callbacks without being
  // re-registered whenever the lightbox state changes.
  const keyboardActionsRef = useRef({
    onClose,
    goToPrevious: () => {},
    goToNext: () => {},
    handleZoomIn: () => {},
    handleZoomOut: () => {},
  });
  const proofingRef = useRef({
    feedbackEnabled: false,
    allowColorLabels: false,
    allowRatings: false,
    keybindMode: 'colors' as KeybindMode,
    myRating: 0,
    submitColorLabel: (async () => {}) as (color: ColorLabel | null) => Promise<void>,
    submitRating: (async () => {}) as (value: number) => Promise<void>,
  });
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const actions = keyboardActionsRef.current;
      switch (e.key) {
        case 'Escape':
          actions.onClose();
          break;
        case 'ArrowLeft':
          actions.goToPrevious();
          break;
        case 'ArrowRight':
          actions.goToNext();
          break;
        case '+':
        case '=':
          actions.handleZoomIn();
          break;
        case '-':
        case '_':
          actions.handleZoomOut();
          break;
        default: {
          // Proofing shortcuts (#1044). Resolved from the event's keybind
          // scheme so 1/2/3 mean colours in colour-only mode and stars in
          // Lightroom mode; the helper ignores modified keys and anything
          // typed into a field.
          const proofing = proofingRef.current;
          if (!proofing.feedbackEnabled) break;
          const action = resolveFeedbackKey(e, {
            mode: proofing.keybindMode,
            allowColorLabels: proofing.allowColorLabels,
            allowRatings: proofing.allowRatings,
          });
          if (!action) break;
          e.preventDefault();
          if (action.type === 'color') {
            void proofing.submitColorLabel(action.color);
          } else if (action.type === 'rating') {
            // Pressing the current rating again clears it (#884).
            void proofing.submitRating(action.value === proofing.myRating ? 0 : action.value);
          } else {
            void proofing.submitColorLabel(null);
          }
          break;
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = '';
    };
  }, []);

  useEffect(() => {
    document.body.classList.remove('protection-maximum', 'protection-enhanced');
    if (protectionLevel === 'maximum') {
      document.body.classList.add('protection-maximum');
    } else if (protectionLevel === 'enhanced') {
      document.body.classList.add('protection-enhanced');
    }
    return () => document.body.classList.remove('protection-maximum', 'protection-enhanced');
  }, [protectionLevel]);

  // Load feedback settings once
  useEffect(() => {
    if (!loadFeedbackSettings) return;
    let mounted = true;
    (async () => {
      try {
        const settings = await feedbackService.getGalleryFeedbackSettings(slug);
        if (mounted) setFeedbackSettings(settings as any);
      } catch {
        // ignore
      }
    })();
    return () => { mounted = false; };
  }, [slug, loadFeedbackSettings]);

  // The toolbar and feedback panel share the same query cache. This keeps
  // feedback controls in sync regardless of which side the guest uses.
  useEffect(() => {
    if (!currentPhotoFeedback) return;
    setMyLiked(!!currentPhotoFeedback.my_feedback.liked);
    setMyRating(currentPhotoFeedback.my_feedback.rating || 0);
    setMyColorLabel((currentPhotoFeedback.my_feedback.color_label as ColorLabel) || null);
    setColorLabelCounts(currentPhotoFeedback.color_labels || {});
    setLikeCount(Number(currentPhotoFeedback.summary?.like_count) || 0);
    setAvgRating(Number(currentPhotoFeedback.summary?.average_rating) || 0);
    setTotalRatings(Number(currentPhotoFeedback.summary?.total_ratings) || 0);
  }, [currentPhotoFeedback]);

  const submitLike = async () => {
    if (likeSubmittingRef.current) return;
    likeSubmittingRef.current = true;
    try {
    // Guest identity mode: ensure we have a per-person guest token. The
    // server reads the name from the token — body values are ignored.
    if (isGuestMode && guestIdentity) {
      try {
        await guestIdentity.ensureIdentity();
      } catch {
        // User cancelled the prompt — abort silently.
        return;
      }
      try {
        await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
          feedback_type: 'like',
        });
        setMyLiked(prev => {
          const next = !prev;
          setLikeCount(c => Math.max(0, c + (next ? 1 : -1)));
          return next;
        });
        await refreshPhotoFeedback();
      } catch (err) {
        // Per-guest cap reached (#655) surfaces the shared modal.
        if (handleLimitError(err)) return;

        console.warn('Like submit failed', err);
      }
      return;
    }

    // Simple mode: legacy inline identity modal flow.
    const needIdentity = !!feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingAction({ type: 'like' });
      setShowIdentityModal(true);
      return;
    }
    try {
      await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
        feedback_type: 'like',
        guest_name: savedIdentity?.name,
      });
      setMyLiked(prev => {
        const next = !prev;
        setLikeCount(c => Math.max(0, c + (next ? 1 : -1)));
        return next;
      });
      // Keep the gallery's photo list (like_count drives the feedback
      // filter chips) in sync — the guest-mode path above already does
      // this; without it, likes made in the lightbox don't appear in
      // the Likes filter until a full page reload.
      await refreshPhotoFeedback();
    } catch (err) {
      if (handleLimitError(err)) return;

      console.warn('Like submit failed', err);
    }
    } finally {
      likeSubmittingRef.current = false;
    }
  };

  const submitRating = async (value: number) => {
    // Guest identity mode.
    if (isGuestMode && guestIdentity) {
      try {
        await guestIdentity.ensureIdentity();
      } catch {
        return;
      }
      try {
        await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
          feedback_type: 'rating',
          rating: value,
        });
        setMyRating(value);
        await refreshPhotoFeedback();
      } catch (err) {

        console.warn('Rating submit failed', err);
      }
      return;
    }

    // Simple mode: legacy inline identity modal flow.
    const needIdentity = !!feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingAction({ type: 'rating', rating: value });
      setShowIdentityModal(true);
      return;
    }
    await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
      feedback_type: 'rating',
      rating: value,
      guest_name: savedIdentity?.name,
    });
    setMyRating(value);
    // Sync gallery photo list so the Rated filter reflects this rating
    // without a reload (parity with the guest-mode path above).
    await refreshPhotoFeedback();
  };

  /**
   * Set / switch / clear the guest's colour label (#1044). Same identity
   * handling as submitLike above; `null` means "clear", which the backend
   * expresses as submitting the current colour again.
   */
  const submitColorLabel = async (color: ColorLabel | null) => {
    if (!feedbackSettings?.allow_color_labels && !currentPhoto.retouch_workflow_enabled) return;
    // Clearing means re-submitting the current colour — the backend toggles
    // a repeat submission off. With nothing set there is nothing to clear.
    const value = color ?? myColorLabel;
    if (!value) return;
    // What the server did, not what this client guessed. In shared mode the
    // tag belongs to the photo and another guest can move it between this
    // viewer's last read and this keypress (#1197), so a locally computed
    // toggle can blank a swatch the server has just set. The per-guest modes
    // always agree with the guess — only the guest can move their own label.
    const resolve = (result: any) => (result?.removed ? null : value);

    if (isGuestMode && guestIdentity) {
      try {
        await guestIdentity.ensureIdentity();
      } catch {
        return;
      }
      try {
        const result = await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
          feedback_type: 'color_label',
          color_label: value,
        });
        setMyColorLabel(resolve(result));
        await refreshPhotoFeedback();
      } catch (err) {
        if (handleLimitError(err)) return;
        console.warn('Color label submit failed', err);
      }
      return;
    }

    const needIdentity = !!feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingAction({ type: 'color_label', color: value });
      setShowIdentityModal(true);
      return;
    }
    try {
      const result = await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
        feedback_type: 'color_label',
        color_label: value,
        guest_name: savedIdentity?.name,
      });
      setMyColorLabel(resolve(result));
      await refreshPhotoFeedback();
    } catch (err) {
      if (handleLimitError(err)) return;
      console.warn('Color label submit failed', err);
    }
  };

  // Refreshed on every render (see the ref's declaration above): the keydown
  // listener reads current settings and handlers without being re-registered.
  proofingRef.current = {
    feedbackEnabled: (!!feedbackEnabled && !!feedbackSettings?.feedback_enabled) || !!currentPhoto.retouch_workflow_enabled,
    allowColorLabels: !!feedbackSettings?.allow_color_labels,
    allowRatings: !!feedbackSettings?.allow_ratings,
    keybindMode,
    myRating,
    submitColorLabel,
    submitRating,
  };

  const goToPrevious = () => {
    move(-1);
    resetZoom();
  };

  const goToNext = () => {
    move(1);
    resetZoom();
  };

  const resetZoom = () => {
    setZoom(1);
    setDragOffset({ x: 0, y: 0 });
  };

  const handleZoomIn = () => {
    setZoom((prev) => Math.min(prev + 0.5, 3));
  };

  const handleZoomOut = () => {
    setZoom((prev) => Math.max(prev - 0.5, 1));
    if (zoom - 0.5 <= 1) {
      setDragOffset({ x: 0, y: 0 });
    }
  };

  keyboardActionsRef.current = {
    onClose,
    goToPrevious,
    goToNext,
    handleZoomIn,
    handleZoomOut,
  };

  const handleDownload = () => {
    if (!photoAllowsDownload) return;
    if (downloadChoices && downloadChoices.length > 1 && onPickResolution) {
      onPickResolution([currentPhoto.id]);
      return;
    }
    downloadPhotoMutation.mutate({ slug, photoId: currentPhoto.id, filename: currentPhoto.filename });
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (zoom > 1) {
      setIsDragging(true);
      setDragStart({ x: e.clientX - dragOffset.x, y: e.clientY - dragOffset.y });
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging && zoom > 1) {
      setDragOffset({
        x: e.clientX - dragStart.x,
        y: e.clientY - dragStart.y,
      });
    }
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  // Double-click returns a zoomed image to fit-to-screen (#886). At zoom 1
  // it does nothing.
  const handleDoubleClick = () => {
    if (zoom > 1) {
      resetZoom();
    }
  };

  // Mouse-wheel zoom centered on the cursor (#885). Multiplicative steps
  // feel uniform across the 1–3 range and are finer than the 0.5-step
  // toolbar buttons. Attached as a native non-passive listener because
  // the event must be preventDefault()ed to keep the page behind the
  // lightbox from scrolling, and React's onWheel can't guarantee that.
  const wheelStateRef = useRef({ zoom, dragOffset });
  wheelStateRef.current = { zoom, dragOffset };
  useEffect(() => {
    const el = trackContainerRef.current;
    if (!el || currentPhoto?.media_type === 'video') return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { zoom: prevZoom, dragOffset: prevOffset } = wheelStateRef.current;
      // Normalise deltaY to pixels: deltaMode 1 = lines (Firefox),
      // deltaMode 2 = pages (rare; deltaY is ±1 per notch there).
      const deltaPx = e.deltaMode === 1 ? e.deltaY * 33
        : e.deltaMode === 2 ? e.deltaY * 300
        : e.deltaY;
      const nextZoom = Math.min(3, Math.max(1, prevZoom * Math.exp(-deltaPx * 0.002)));
      if (nextZoom === prevZoom) return;
      if (nextZoom <= 1) {
        // Sync the ref before the async setState so a burst of wheel
        // events landing within one render frame chains each step off
        // the previous one instead of all reading the same stale zoom.
        wheelStateRef.current = { zoom: 1, dragOffset: { x: 0, y: 0 } };
        setZoom(1);
        setDragOffset({ x: 0, y: 0 });
        return;
      }
      // Keep the image point under the cursor fixed while the scale
      // changes: take the cursor's offset from the container centre (the
      // image's natural centre) and rescale its distance to the current
      // pan offset by the zoom ratio.
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      const ratio = nextZoom / prevZoom;
      const nextOffset = {
        x: cx - (cx - prevOffset.x) * ratio,
        y: cy - (cy - prevOffset.y) * ratio,
      };
      wheelStateRef.current = { zoom: nextZoom, dragOffset: nextOffset };
      setZoom(nextZoom);
      setDragOffset(nextOffset);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [currentPhoto]);

  // Touch event handlers: pinch-to-zoom (2 fingers) + single-finger
  // carousel-style swipe nav. Swipe is suppressed while zoomed in so the
  // user can pan instead. The carousel is also disabled mid-animation.
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const touch1 = e.touches[0];
      const touch2 = e.touches[1];
      const distance = Math.hypot(
        touch2.clientX - touch1.clientX,
        touch2.clientY - touch1.clientY
      );
      setTouchDistance(distance);
      swipeStartRef.current = null;
      // Cancel any in-progress carousel motion when a pinch starts —
      // spring the track back so the image doesn't jerk under the user.
      if (phase === 'dragging') {
        if (dragX === 0) {
          setPhase('idle');
        } else {
          setPhase('springing');
          setDragX(0);
        }
      }
    } else if (e.touches.length === 1 && zoom > 1) {
      // Single-finger pan when zoomed in (#532). Mirrors the desktop
      // handleMouseDown path so mobile users can drag a zoomed image
      // around instead of being stuck looking at the centre crop.
      // Carousel swipe is disabled in this branch — when zoom > 1 the
      // gesture has to mean "pan", not "next photo", or zoomed nav
      // becomes unusable.
      const t = e.touches[0];
      setIsDragging(true);
      setDragStart({ x: t.clientX - dragOffset.x, y: t.clientY - dragOffset.y });
    } else if (e.touches.length === 1 && zoom <= 1 && (phase === 'idle' || phase === 'dragging')) {
      const t = e.touches[0];
      swipeStartRef.current = { x: t.clientX, y: t.clientY, t: Date.now() };
      setPhase('dragging');
      setDragX(0);
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && touchDistance !== null) {
      const touch1 = e.touches[0];
      const touch2 = e.touches[1];
      const newDistance = Math.hypot(
        touch2.clientX - touch1.clientX,
        touch2.clientY - touch1.clientY
      );

      const scale = newDistance / touchDistance;
      const newZoom = Math.max(1, Math.min(3, zoom * scale));
      setZoom(newZoom);
      setTouchDistance(newDistance);
      // Pinch-out back down to 1.0 has to re-centre the image — without
      // this the previous pan offset persists and the photo sits off-
      // centre at the natural zoom level (#532 follow-on).
      if (newZoom <= 1 && (dragOffset.x !== 0 || dragOffset.y !== 0)) {
        setDragOffset({ x: 0, y: 0 });
      }
      return;
    }

    if (isDragging && zoom > 1 && e.touches.length === 1) {
      // Single-finger pan when zoomed (#532). Touch counterpart to
      // handleMouseMove. Same dragOffset state so the transform on the
      // <img> stays consistent across input modalities.
      const t = e.touches[0];
      setDragOffset({
        x: t.clientX - dragStart.x,
        y: t.clientY - dragStart.y,
      });
      return;
    }

    if (phase === 'dragging' && e.touches.length === 1 && swipeStartRef.current) {
      const t = e.touches[0];
      const dx = t.clientX - swipeStartRef.current.x;
      const dy = t.clientY - swipeStartRef.current.y;
      // Cancel the carousel drag if the gesture turns out to be vertical
      // (e.g. an accidental scroll attempt while not zoomed). If we
      // haven't moved horizontally yet, snap straight to idle — there's
      // no transition to wait on — otherwise let the spring carry it back.
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 24) {
        swipeStartRef.current = null;
        if (dragX === 0) {
          setPhase('idle');
        } else {
          setPhase('springing');
          setDragX(0);
        }
        return;
      }
      setDragX(dx);
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    setTouchDistance(null);
    // Release single-finger pan state (#532). The pan offset itself
    // persists so the image stays where the user left it — only the
    // "actively dragging" flag clears.
    if (isDragging) setIsDragging(false);
    const start = swipeStartRef.current;
    if (phase === 'dragging' && start && e.changedTouches.length > 0) {
      const t = e.changedTouches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      const dt = Math.max(1, Date.now() - start.t);
      const velocity = Math.abs(dx) / dt; // px / ms
      const containerWidth = trackContainerRef.current?.offsetWidth ?? 0;
      const threshold = Math.max(60, containerWidth * 0.2);
      const isHorizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
      const shouldCommit = isHorizontal && (Math.abs(dx) > threshold || (velocity > 0.5 && Math.abs(dx) > 40));

      if (shouldCommit) {
        setCommitDirection(dx < 0 ? 1 : -1);
        setDragX(dx);
        setPhase('committing');
      } else if (dragX === 0) {
        // Tap with no movement — no transition would fire, so skip the
        // springing phase to avoid getting stuck waiting for transitionend.
        setPhase('idle');
      } else {
        setPhase('springing');
        setDragX(0);
      }
    } else if (phase === 'dragging') {
      // Touch ended without changedTouches data (rare) — reset cleanly.
      setPhase('idle');
      setDragX(0);
    }
    swipeStartRef.current = null;
  };

  const handleTouchCancel = () => {
    // System took over the gesture (incoming call, edge swipe, etc.).
    // Spring back if the carousel was being dragged.
    if (phase === 'dragging') {
      if (dragX === 0) {
        setPhase('idle');
      } else {
        setPhase('springing');
        setDragX(0);
      }
    }
    swipeStartRef.current = null;
    setTouchDistance(null);
  };

  // Track transform. Percentages on translateX are self-referential (a
  // 300%-wide track translated -33.333% moves left by exactly one container
  // width), so we never need to know the container width to position the
  // slides. The drag delta is added in pixels.
  // - idle / springing target: -33.333% (current centered)
  // - dragging: -33.333% + dragX px (finger follows)
  // - committing next: -66.666% (next centered)
  // - committing prev: 0% (previous centered)
  const trackTransform = (() => {
    if (phase === 'dragging') return `translate3d(calc(-33.3333% + ${dragX}px), 0, 0)`;
    if (phase === 'committing') {
      return commitDirection === 1
        ? 'translate3d(-66.6666%, 0, 0)'
        : 'translate3d(0%, 0, 0)';
    }
    return 'translate3d(-33.3333%, 0, 0)'; // idle | springing
  })();

  const trackTransition = phase === 'committing' || phase === 'springing'
    ? 'transform 280ms cubic-bezier(0.22, 0.61, 0.36, 1)'
    : 'none';

  const handleTrackTransitionEnd = (e: React.TransitionEvent) => {
    if (e.propertyName !== 'transform') return;
    if (phase === 'committing') {
      if (commitDirection === 1) {
        move(1);
      } else {
        move(-1);
      }
      setDragX(0);
      setPhase('idle');
    } else if (phase === 'springing') {
      setPhase('idle');
    }
  };

  const prevPhoto = photos.length > 1
    ? photos[(currentIndex - 1 + photos.length) % photos.length]
    : null;
  const nextPhoto = photos.length > 1
    ? photos[(currentIndex + 1) % photos.length]
    : null;

  // Apply protection class to the lightbox container
  const lightboxClass = useEnhancedProtection ?
    `fixed inset-0 bg-black z-50 flex items-center justify-center protected-image protection-${protectionLevel}` :
    'fixed inset-0 bg-black z-50 flex items-center justify-center';

  // Empty list (last photo dropped out of the current filter): the effect
  // above is about to close the lightbox — render nothing meanwhile.
  if (!currentPhoto) {
    return null;
  }

  const desktopFeedbackWidth = 416; // 26rem; keep in sync with panel width
  const isDesktopFeedback = showFeedback && !isSmallScreen;

  return (
    <div className={lightboxClass}>
      {/* Close button. top respects iOS safe-area (notch) so it doesn't
         disappear under the camera/dynamic-island. */}
      <button
        onClick={onClose}
        className="absolute p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors z-30"
        aria-label={tAudit("ui.close")}
        style={{
          top: 'max(1rem, env(safe-area-inset-top))',
          right: isDesktopFeedback ? `${desktopFeedbackWidth + 16}px` : 'max(1rem, env(safe-area-inset-right))'
        }}
      >
        <X className="w-6 h-6 text-white" />
      </button>

      {/* Navigation buttons */}
      <button
        onClick={goToPrevious}
        className="absolute left-4 top-1/2 -translate-y-1/2 p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors z-20"
        aria-label={tAudit("ui.previousPhoto")}
      >
        <ChevronLeft className="w-6 h-6 text-white" />
      </button>

      {!showFeedback || !isSmallScreen ? (
        <button
          onClick={goToNext}
          className="absolute top-1/2 -translate-y-1/2 p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors z-30"
          aria-label={tAudit("ui.nextPhoto")}
          style={{ right: isDesktopFeedback ? `${desktopFeedbackWidth + 16}px` : '1rem' }}
        >
          <ChevronRight className="w-6 h-6 text-white" />
        </button>
      ) : null}

      {/* Bottom toolbar. flex-wrap + reduced gap/padding on mobile prevent
         the action row from clipping when feedback (likes / 5-star ratings /
         comments) is enabled. pb-[env(safe-area-inset-bottom)] keeps the
         buttons above the iOS home indicator. Opaque, and the image area
         above is shortened by toolbarHeight so it never masks the photo
         (#888). */}
      <div
        ref={toolbarRef}
        className="absolute bottom-0 left-0 bg-black px-3 pt-3 pb-3 sm:p-4 z-20"
        style={{
          right: isDesktopFeedback ? `${desktopFeedbackWidth}px` : 0,
          paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))'
        }}
      >
        <div className="max-w-4xl mx-auto flex items-center justify-between gap-2 flex-wrap">
          <div className="text-white min-w-0">
            <p className="gallery-numeric text-sm opacity-75">
              {currentIndex + 1} / {photos.length}
              {currentPhoto.retouch_workflow_enabled && currentPhoto.retouch_state && <span className="ml-2 text-emerald-300">· {tAudit(`photographyWorkflow.clientState.${currentPhoto.retouch_state}`)}{currentPhoto.retouch_state === 'delivered' && currentPhoto.retouch_version ? ` V${currentPhoto.retouch_version}` : ''}{currentPhoto.retouch_delivered_retained && currentPhoto.retouch_version ? ` · ${tAudit('photographyWorkflow.retainedDeliveredVersion', { version: currentPhoto.retouch_version })}` : ''}{currentPhoto.retouch_added_during_editing ? ` · ${tAudit('photographyWorkflow.clientAdditionalSelection')}` : ''}</span>}
            </p>
            {/* #508 — original camera filename next to the counter when
                the admin has flipped the matching toggle. Falls back to
                the storage filename only if `original_filename` is null
                (pre-migration-062 uploads). truncate + max-w keep long
                names from pushing the action row to another line. */}
            {showOriginalFilename && photoDisplayFilename(currentPhoto) && (
              <p
                className="text-xs opacity-60 truncate max-w-[14rem] sm:max-w-md mt-0.5"
                title={photoDisplayFilename(currentPhoto)}
              >
                {photoDisplayFilename(currentPhoto)}
              </p>
            )}

          </div>

          <div className="flex items-center gap-1 sm:gap-2 flex-wrap justify-end">
            <button
              onClick={handleZoomOut}
              disabled={zoom <= 1}
              className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={tAudit("ui.zoomOut")}
            >
              <ZoomOut className="w-5 h-5 text-white" />
            </button>
            <span className="text-white text-sm w-12 text-center">
              {Math.round(zoom * 100)}%
            </span>
            <button
              onClick={handleZoomIn}
              disabled={zoom >= 3}
              className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={tAudit("ui.zoomIn")}
            >
              <ZoomIn className="w-5 h-5 text-white" />
            </button>
            {/* One-click return from zoomed to fit-to-screen (#886).
                Double-clicking the image does the same. */}
            <button
              onClick={resetZoom}
              disabled={zoom <= 1}
              className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={tAudit("ui.fitToScreen")}
              title={tAudit("ui.fitToScreen")}
            >
              <Minimize2 className="w-5 h-5 text-white" />
            </button>

            <div className="w-px h-6 bg-white/20 mx-2" />

            {photoAllowsDownload && (
              <button
                onClick={handleDownload}
                className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors"
                aria-label={tAudit("ui.downloadPhoto")}
              >
                <Download className="w-5 h-5 text-white" />
              </button>
            )}

            {/* Inline Like */}
            {feedbackEnabled && feedbackSettings?.allow_likes && (
              <div className="flex items-center gap-1">
                <button
                  onClick={submitLike}
                  className={`p-2 rounded-full transition-colors ${myLiked ? 'bg-red-500/80 hover:bg-red-500' : 'bg-white/10 hover:bg-white/20'}`}
                  aria-label={myLiked ? t('feedback.unlike') : t('feedback.like')}
                  title={myLiked ? t('feedback.unlike') : t('feedback.like')}
                >
                  {/* fill-current on the liked state so the heart is
                      actually visible against the red background — both
                      branches were `text-white` only (#538 follow-on
                      bug from @Tietge86). */}
                  <Heart className={`w-5 h-5 text-white ${myLiked ? 'fill-current' : ''}`} />
                </button>
                {/* Aggregate like count is admin-only when the admin
                    has hidden feedback from guests (#538 bug 3). Without
                    this gate, a guest could see how many other guests
                    liked a photo even with show_feedback_to_guests off. */}
                {feedbackSettings?.show_feedback_to_guests && (
                  <span className="text-white text-xs min-w-[1.5rem] text-center select-none">{likeCount}</span>
                )}
              </div>
            )}

            {/* Inline Rating */}
            {feedbackEnabled && feedbackSettings?.allow_ratings && (
              <div className="flex items-center gap-1 ml-1" aria-label={tAudit("ui.ratePhoto")}>
                {[1,2,3,4,5].map((i) => (
                  <button
                    key={i}
                    // Clicking the current rating again clears it (#884) —
                    // 0 tells the backend to delete the guest's rating.
                    onClick={() => submitRating(i === myRating ? 0 : i)}
                    className="p-1"
                    aria-label={i === myRating ? tAudit('ui.removeRating') : t('feedback.rateStar', { count: i })}
                    title={i === myRating ? tAudit('ui.removeRating') : t('feedback.rateStar', { count: i })}
                  >
                    <Star className={`w-5 h-5 ${myRating >= i ? 'text-yellow-400 fill-yellow-400' : 'text-white/70'}`} />
                  </button>
                ))}
                {/* The average is other guests' ratings: shown only when the
                    event shares feedback with guests, like the like count. */}
                {feedbackSettings?.show_feedback_to_guests && (
                  <span className="gallery-numeric text-white/90 text-xs ml-2 select-none">{avgRating.toFixed(1)} ({totalRatings})</span>
                )}
              </div>
            )}

            {/* Inline color labels (#1044). In the toolbar rather than the
                feedback panel: the whole point is a fast keyboard/click
                proofing pass, which a panel toggle would interrupt. */}
            {feedbackEnabled && feedbackSettings?.allow_color_labels && (
              <div className="flex items-center gap-1 ml-1">
                <PhotoColorLabels
                  photoId={String(currentPhoto.id)}
                  gallerySlug={slug}
                  myColorLabel={myColorLabel}
                  colorLabelCounts={feedbackSettings?.show_feedback_to_guests ? colorLabelCounts : {}}
                  isEnabled
                  requireGuestName={!!feedbackSettings?.require_name_email}
                  shortcutHints={colorShortcutHints(keybindMode)}
                  onColorLabelChange={(label) => {
                    setMyColorLabel(label);
                    void refreshPhotoFeedback();
                  }}
                />
              </div>
            )}

            {currentPhoto.retouch_workflow_enabled && (
              <WorkflowPhotoAction
                photo={{ ...currentPhoto, my_color_label: myColorLabel }}
                slug={slug}
                placement="toolbar"
                onFeedbackChange={() => { void refreshPhotoFeedback(); }}
                onRequestClick={() => setShowFeedback(true)}
              />
            )}

            {/* Feedback button with indicator. Likes/ratings have their
                own dedicated toolbar buttons above, so this panel toggle
                only has work to do when comments (#518) or the emoji
                reaction bar (#839) live inside the panel. */}
            {feedbackEnabled && (feedbackSettings?.allow_comments || feedbackSettings?.allow_reactions || (currentPhoto.retouch_workflow_enabled && feedbackSettings?.allow_comments)) && (
              <button
                onClick={() => {
                  setShowFeedback(!showFeedback);
                }}
                className="relative p-2 bg-black/40 hover:bg-black/60 rounded-full border border-white/40 transition-colors"
                aria-label={tAudit("ui.toggleFeedback")}
                title={tAudit('ui.feedbackButton')}
              >
                <MessageSquare className="w-5 h-5 text-white" />
                {((currentPhoto.comment_count ?? 0) > 0 || (currentPhoto.average_rating ?? 0) > 0) && (
                  <span className="gallery-numeric absolute -top-1 -right-1 bg-accent-dark/150 text-white text-xs rounded-full w-5 h-5 flex items-center justify-center">
                    {(currentPhoto.comment_count ?? 0) > 0 ? currentPhoto.comment_count ?? 0 : '★'}
                  </span>
                )}
              </button>
            )}
            {currentPhoto.retouch_workflow_enabled && (
              <button
                type="button"
                onClick={() => setShowFeedback(true)}
                className="p-2 bg-emerald-700 hover:bg-emerald-600 rounded-full transition-colors"
                aria-label={tAudit('retouchRequest.open')}
                title={tAudit('retouchRequest.open')}
              >
                <ClipboardList className="w-5 h-5 text-white" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Image/Video container.
         For photos this hosts a 3-slide carousel (prev/current/next) so
         swipe gestures animate the track and the neighbour images preload
         while the user views the current one. Videos still render as a
         single player — sliding video elements during a drag is awkward
         and the carousel adds nothing for that case. */}
      {(() => {
        const isVideoCurrent = currentPhoto.media_type === 'video';

        // Stable per-slide keys so React's reconciler can MOVE existing
        // DOM nodes across slot positions on commit rather than
        // re-fetching the AuthenticatedImage at the new position (#505 —
        // that re-fetch is what caused the black blink during swipe).
        // Edge case: 2-photo galleries assign the same photo to both
        // `prev` and `next`; fall back to slot-prefixed keys to keep
        // siblings unique. >2-photo galleries (the common case) get
        // plain photo.id keys so a "next becomes current" commit
        // preserves the loaded image instance.
        const slideKey = (photo: Photo | null, slot: 'prev' | 'current' | 'next') => {
          if (!photo) return `empty-${slot}`;
          if (photos.length === 2) return `${slot}-${photo.id}`;
          return `photo-${photo.id}`;
        };

        const renderSlide = (photo: Photo | null, isCurrent: boolean, slot: 'prev' | 'current' | 'next') => {
          // Reserve the slot even when there's no neighbour (single-photo
          // gallery) so the flex layout keeps slides aligned.
          if (!photo) {
            return <div key={slideKey(photo, slot)} className="h-full" style={{ flex: '0 0 33.3333%' }} aria-hidden="true" />;
          }

          // Neighbouring slides are plain thumbnails — they're only on
          // screen during the swipe animation, so we save the work of a
          // protected canvas pipeline for them. The current slide keeps
          // the full protection chain. Wrapper className matches the
          // current slide so object-contain sizing renders the same
          // visible height (#505 — earlier `px-2` made wide images
          // shorter on neighbours than on current).
          if (!isCurrent) {
            return (
              <div key={slideKey(photo, slot)} className="h-full flex items-center justify-center" style={{ flex: '0 0 33.3333%' }}>
                {photo.media_type === 'video' && photo.thumbnail_url ? (
                  <img
                    src={photo.thumbnail_url}
                    alt={photo.filename}
                    className="max-w-full max-h-full object-contain select-none pointer-events-none"
                    draggable={false}
                  />
                ) : (
                  <AuthenticatedImage
                    // One arrow-key press from being on screen: ahead of the
                    // grid backlog, but never ahead of the slide being
                    // viewed (#1287).
                    queuePriority="prefetch"
                    // Prefer the preview, including the slideshow preview
                    // when the legacy viewer setting is off.
                    src={viewerImageUrl(photo)}
                    alt={photo.filename}
                    fallbackSrc={photo.thumbnail_url || undefined}
                    className="max-w-full max-h-full object-contain select-none pointer-events-none"
                    draggable={false}
                    isGallery={true}
                    slug={slug}
                  />
                )}
              </div>
            );
          }

          return (
            <div
              key={slideKey(photo, slot)}
              className="h-full flex items-center justify-center"
              style={{ flex: '0 0 33.3333%' }}
            >
              <AuthenticatedImage
                // The user is looking at this one right now: top tier, ahead of
                // both the grid backlog and the neighbour prefetches enqueued
                // around it (#1287).
                livePhotoId={photo.id}
                queuePriority="high"
                // Same preview-prefer-with-fallback logic as the
                // off-screen tile above (#492).
                src={viewerImageUrl(photo)}
                alt={photo.filename}
                fallbackSrc={photo.thumbnail_url || undefined}
                className="max-w-full max-h-full object-contain select-none"
                style={{
                  transform: `scale(${zoom}) translate(${dragOffset.x / zoom}px, ${dragOffset.y / zoom}px)`,
                  transition: isDragging ? 'none' : 'transform 0.2s',
                }}
                draggable={false}
                isGallery={true}
                slug={slug}
                useCanvasRendering={useCanvasRendering || protectionLevel === 'maximum'}
                onProtectionViolation={(violationType) => {
                  console.warn(`Protection violation in lightbox for photo ${photo.id}: ${violationType}`);

                  if (protectionLevel === 'maximum' &&
                      ['devtools_detected', 'print_screen_detected', 'canvas_access_blocked'].includes(violationType)) {
                    onClose();
                  }
                }}
              />
            </div>
          );
        };

        return (
          <div
            ref={trackContainerRef}
            className="absolute top-0 left-0 overflow-hidden z-0"
            onDoubleClick={isVideoCurrent ? undefined : handleDoubleClick}
            onMouseDown={isVideoCurrent ? undefined : handleMouseDown}
            onMouseMove={isVideoCurrent ? undefined : handleMouseMove}
            onMouseUp={isVideoCurrent ? undefined : handleMouseUp}
            onMouseLeave={isVideoCurrent ? undefined : handleMouseUp}
            onTouchStart={isVideoCurrent ? undefined : handleTouchStart}
            onTouchMove={isVideoCurrent ? undefined : handleTouchMove}
            onTouchEnd={isVideoCurrent ? undefined : handleTouchEnd}
            onTouchCancel={isVideoCurrent ? undefined : handleTouchCancel}
            style={{
              cursor: isVideoCurrent ? 'default' : (zoom > 1 ? (isDragging ? 'grabbing' : 'grab') : 'default'),
              right: isDesktopFeedback ? `${desktopFeedbackWidth}px` : 0,
              // Stop above the opaque toolbar so it never masks the
              // photo (#888).
              bottom: `${toolbarHeight}px`,
              // Tell the browser we handle horizontal gestures ourselves so
              // it doesn't fight us with edge-swipe back navigation, native
              // pinch-zoom, etc. Videos keep default touch behaviour.
              touchAction: isVideoCurrent ? 'auto' : 'none',
            }}
          >
            {isVideoCurrent ? (
              <div className="w-full h-full flex items-center justify-center">
                <VideoPlayer
                  src={currentPhoto.url}
                  poster={currentPhoto.thumbnail_url}
                  className="max-w-full max-h-full"
                  controls={true}
                  autoPlay={false}
                />
              </div>
            ) : (
              <div
                className="absolute inset-0 flex items-stretch"
                style={{
                  width: '300%',
                  transform: trackTransform,
                  transition: trackTransition,
                  willChange: 'transform',
                }}
                onTransitionEnd={handleTrackTransitionEnd}
              >
                {renderSlide(prevPhoto, false, 'prev')}
                {renderSlide(currentPhoto, true, 'current')}
                {renderSlide(nextPhoto, false, 'next')}
              </div>
            )}
          </div>
        );
      })()}

      {/* Feedback Panel */}
      {showFeedback && (
        <div className="absolute right-0 top-0 bottom-0 w-full sm:w-[26rem] bg-surface shadow-xl z-20 overflow-y-auto flex flex-col border-l border-surface">
          <div className="sticky top-0 bg-surface border-b border-surface px-4 py-3 flex items-center justify-between">
            <h3 className="font-semibold" style={{ color: 'var(--color-text)' }}>{t('feedback.title')}</h3>
            <button
              onClick={() => setShowFeedback(false)}
              className="p-1 hover:bg-black/10 rounded transition-colors"
              aria-label={tAudit("ui.closeFeedback")}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="p-4 flex-1 overflow-y-auto">
            {currentPhoto.retouch_workflow_enabled && (
              <div className="mb-4">
                <PhotoRetouchRequests slug={slug} photo={currentPhoto} />
              </div>
            )}
            {feedbackEnabled && feedbackSettings?.feedback_enabled && feedbackSettings?.allow_comments && (
              <PhotoFeedback
                photoId={String(currentPhoto.id)}
                gallerySlug={slug}
                showComments={true}
                className="space-y-4"
                onFeedbackUpdate={() => {
                  void refreshPhotoFeedback();
                }}
              />
            )}
          </div>
        </div>
      )}

      {/* Identity Modal for required name */}
      <FeedbackIdentityModal
        isOpen={showIdentityModal}
        onClose={() => { setShowIdentityModal(false); setPendingAction(null); }}
        onSubmit={async (name) => {
          setSavedIdentity({ name });
          setShowIdentityModal(false);
          if (pendingAction?.type === 'like') {
            try {
              await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
                feedback_type: 'like',
                guest_name: name,
              });
              setMyLiked(true);
            } catch (err) {
              // Per-guest cap reached (#655) on the post-identity-modal submit.
              if (!handleLimitError(err)) throw err;
            }
          } else if (pendingAction?.type === 'rating' && typeof pendingAction.rating === 'number') {
            // Explicit number check above: a pending rating of 0 (= clear
            // my rating, #884) must still be submitted.
            await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
              feedback_type: 'rating',
              rating: pendingAction.rating,
              guest_name: name,
            });
            setMyRating(pendingAction.rating);
          } else if (pendingAction?.type === 'color_label' && pendingAction.color) {
            try {
              await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
                feedback_type: 'color_label',
                color_label: pendingAction.color,
                guest_name: name,
              });
              setMyColorLabel(pendingAction.color === myColorLabel ? null : pendingAction.color);
            } catch (err) {
              if (!handleLimitError(err)) throw err;
            }
          }
          // Sync gallery photo list (feedback filter chips) — parity with
          // the direct submit paths.
          await refreshPhotoFeedback();
          setPendingAction(null);
        }}
        feedbackType={
          pendingAction?.type === 'rating' ? 'rating'
            : pendingAction?.type === 'color_label' ? 'color label'
              : 'like'
        }
      />
      {/* Per-guest cap modal (#655). Single instance fires for any of the
          lightbox's submitFeedback paths via the shared hook. */}
      {limitModal}
    </div>
  );
};
