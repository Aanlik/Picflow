import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../config/api';
import { authService, galleryService } from '../services';
import { cleanupOldGalleryAuth } from '../utils/cleanupGalleryAuth';
import { normalizeRequirePassword } from '../utils/accessControl';
import {
  clearActiveGallerySlug,
  clearGalleryToken,
  setActiveGallerySlug,
  storeGalleryToken,
} from '../utils/galleryAuthStorage';
import { clearGuestIdentity } from '../utils/guestIdentityStorage';
import { readOptionalGallerySession } from '../utils/gallerySession';
import { safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage';
import type { GalleryAccessLevel } from '../types';

interface GalleryEvent {
  id: number;
  event_name: string;
  event_date: string | null;
  color_theme?: string;
  expires_at: string | null;
  require_password?: boolean;
}

const normalizeEvent = (incoming: GalleryEvent | null | undefined): GalleryEvent | null => {
  if (!incoming) {
    return null;
  }

  return {
    ...incoming,
    require_password: normalizeRequirePassword(incoming.require_password, true),
  };
};

interface GalleryAuthContextType {
  isAuthenticated: boolean;
  event: GalleryEvent | null;
  accessLevel: GalleryAccessLevel;
  isClient: boolean;
  login: (slug: string, password?: string) => Promise<void>;
  clientLogin: (slug: string, password: string, token: string) => Promise<void>;
  deliveryLogin: (slug: string, password: string, token: string) => Promise<void>;
  logout: () => void;
  isLoading: boolean;
  error: string | null;
}

const GalleryAuthContext = createContext<GalleryAuthContextType | undefined>(undefined);

export const useGalleryAuth = () => {
  const context = useContext(GalleryAuthContext);
  if (!context) {
    throw new Error('useGalleryAuth must be used within a GalleryAuthProvider');
  }
  return context;
};

interface GalleryAuthProviderProps {
  children: ReactNode;
}

export const GalleryAuthProvider: React.FC<GalleryAuthProviderProps> = ({ children }) => {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [event, setEvent] = useState<GalleryEvent | null>(null);
  const [accessLevel, setAccessLevel] = useState<GalleryAccessLevel>('guest');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const location = useLocation();
  const [routeInfo, setRouteInfo] = useState<{ slug: string | null; token?: string; identifier: string | null; ready: boolean }>({
    slug: null,
    token: undefined,
    identifier: null,
    ready: false,
  });
  const lastResolvedIdentifier = useRef<string | null>(null);

  useEffect(() => {
    cleanupOldGalleryAuth();
  }, []);

  useEffect(() => {
    let cancelled = false;

    const parseRoute = async () => {
      const segments = location.pathname.split('/').filter(Boolean);

      if (segments[0] !== 'gallery') {
        if (!cancelled) {
          setRouteInfo({ slug: null, token: undefined, identifier: null, ready: true });
          setRouteError(null);
        }
        return;
      }

      const identifier = segments[1] || null;
      const tokenSegment = segments[2];
      const isGallerySubpage = tokenSegment === 'delivery' || tokenSegment === 'client-access';

      if (!identifier) {
        if (!cancelled) {
          setRouteInfo({ slug: null, token: undefined, identifier: null, ready: true });
        }
        return;
      }

      const looksLikeToken = /^[0-9a-fA-F]{32}$/.test(identifier) && !tokenSegment;

      if (looksLikeToken) {
        if (lastResolvedIdentifier.current === identifier) {
          setRouteInfo(prev => ({
            slug: prev.slug,
            token: prev.token,
            identifier,
            ready: true,
          }));
          setRouteError(null);
          return;
        }

        try {
          const resolved = await galleryService.resolveIdentifier(identifier);
          if (cancelled) return;
          lastResolvedIdentifier.current = identifier;
          setRouteInfo({
            slug: resolved.slug,
            token: resolved.token,
            identifier,
            ready: true,
          });
          setRouteError(null);
        } catch (err: any) {
          if (cancelled) return;
          lastResolvedIdentifier.current = identifier;
          setRouteInfo({
            slug: null,
            token: undefined,
            identifier,
            ready: true,
          });
          setRouteError(err?.response?.data?.error || 'Unable to resolve gallery link');
        }
      } else {
        lastResolvedIdentifier.current = null;
        setRouteInfo({
          slug: identifier,
          token: isGallerySubpage ? undefined : tokenSegment,
          identifier,
          ready: true,
        });
        setRouteError(null);
      }
    };

    setRouteInfo(prev => ({ ...prev, ready: false }));
    parseRoute();

    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  useEffect(() => {
    if (!routeInfo.ready) {
      return;
    }

    if (!routeInfo.slug) {
      clearActiveGallerySlug();
      setIsAuthenticated(false);
      setEvent(null);
      setIsLoading(false);
      return;
    }

    const currentSlug = routeInfo.slug;
    setActiveGallerySlug(currentSlug);

    const storedEvent = safeGetItem('session', `gallery_event_${currentSlug}`);
    if (storedEvent) {
      try {
        const parsed = JSON.parse(storedEvent);
        if (parsed && parsed.id) {
          const normalizedStored = normalizeEvent(parsed);
          setEvent(normalizedStored);
          if (normalizedStored) {
            safeSetItem('session', `gallery_event_${currentSlug}`, JSON.stringify(normalizedStored));
          }
        }
      } catch {
        safeRemoveItem('session', `gallery_event_${currentSlug}`);
      }
    }

    // Restore access level from session storage
    const storedAccessLevel = safeGetItem('session', `gallery_access_level_${currentSlug}`);
    const cachedAccessLevel: GalleryAccessLevel = storedAccessLevel === 'client' || storedAccessLevel === 'delivery'
      ? storedAccessLevel
      : 'guest';
    setAccessLevel(cachedAccessLevel);

    let cancelled = false;
    const initialise = async () => {
      try {
        setIsLoading(true);
        const sessionResponse = await readOptionalGallerySession(() => api.get<{
          valid: boolean; type: string; eventSlug?: string;
          accessLevel?: GalleryAccessLevel;
        }>(
          '/auth/session',
          { params: { slug: currentSlug } }
        ));

        if (cancelled) return;
        if (sessionResponse?.data?.valid && sessionResponse.data.type === 'gallery' && sessionResponse.data.eventSlug === currentSlug) {
          setIsAuthenticated(true);
          // The SERVER's view of this session, not the per-tab sessionStorage
          // guess above (#1149). A second tab has no sessionStorage but the
          // same cookie, so the stored value silently downgraded a client
          // session to 'guest' while the backend kept serving it as a client.
          const restoredAccessLevel: GalleryAccessLevel = sessionResponse.data.accessLevel === 'client'
            || sessionResponse.data.accessLevel === 'delivery'
            ? sessionResponse.data.accessLevel
            : 'guest';
          setAccessLevel(restoredAccessLevel);
          safeSetItem('session', `gallery_access_level_${currentSlug}`, restoredAccessLevel);

          // Always refresh from the server — the stored event from sessionStorage
          // is shown above as an instant placeholder for perceived perf, but it
          // must NOT win permanently: admin edits to the project name /
          // hero_logo / colour theme need to land on the next page load for
          // returning guests. sessionStorage survives Cmd+Shift+R, so without
          // this refresh the cache could only be cleared by closing the tab or
          // wiping site data manually (#625).
          const galleryData = await galleryService.getGalleryPhotos(currentSlug);
          if (cancelled) return;
          if (galleryData?.event) {
            const normalizedEvent = normalizeEvent(galleryData.event);
            setEvent(normalizedEvent);
            if (normalizedEvent) {
              safeSetItem('session', `gallery_event_${currentSlug}`, JSON.stringify(normalizedEvent));
            }
          }

          return;
        }

        if (routeInfo.token) {
          const verify = await galleryService.verifyToken(currentSlug, routeInfo.token);
          if (cancelled) return;
          if (verify?.valid) {
            // An admin preview does not take a guest session (#1386). The admin
            // cookie plus admin_preview=1 already authorizes every gallery call,
            // and shareLinkLogin refuses drafts AND records a failed attempt
            // when it does — so opening a draft preview five times would lock
            // share-link logins out for that IP, even after publishing.
            const isAdminPreview = typeof window !== 'undefined'
              && new URLSearchParams(window.location.search).get('admin_preview') === '1';
            if (isAdminPreview) {
              const previewData = await galleryService.getGalleryPhotos(currentSlug);
              if (cancelled) return;
              if (previewData?.event) {
                const previewEvent = normalizeEvent(previewData.event);
                setEvent(previewEvent);
                setActiveGallerySlug(currentSlug);
                setIsAuthenticated(true);
                return;
              }
            }

            const response = await authService.shareLinkLogin(currentSlug, routeInfo.token);
            if (cancelled) return;
            if (response?.event) {
              // Store token and slug BEFORE setting authenticated state to avoid
              // race condition where photo queries fire before token is available
              if (response.token) {
                storeGalleryToken(currentSlug, response.token);
              }
              setActiveGallerySlug(currentSlug);
              const normalizedEvent = normalizeEvent(response.event);
              setEvent(normalizedEvent);
              if (normalizedEvent) {
                safeSetItem('session', `gallery_event_${currentSlug}`, JSON.stringify(normalizedEvent));
              }
              setIsAuthenticated(true);
              return;
            }
          }
        }

        setIsAuthenticated(false);
        safeRemoveItem('session', `gallery_event_${currentSlug}`);
        setEvent(null);
        setAccessLevel('guest');
        safeRemoveItem('session', `gallery_access_level_${currentSlug}`);
        clearGalleryToken(currentSlug);
      } catch (initialiseError: any) {
        if (cancelled) return;
        setIsAuthenticated(false);
        safeRemoveItem('session', `gallery_event_${currentSlug}`);
        setEvent(null);
        setAccessLevel('guest');
        safeRemoveItem('session', `gallery_access_level_${currentSlug}`);
        clearGalleryToken(currentSlug);
        if (initialiseError?.response?.data?.error) {
          setError(initialiseError.response.data.error);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    initialise();

    return () => {
      cancelled = true;
      clearActiveGallerySlug();
    };
  }, [routeInfo]);

  const login = async (slug: string, password?: string) => {
    try {
      setRouteError(null);
      setError(null);
      setIsLoading(true);
      const response = await authService.verifyGalleryPassword(slug, password);
      // Store token and slug BEFORE setting authenticated state to avoid
      // race condition where photo queries fire before token is available
      if (response.token) {
        storeGalleryToken(slug, response.token);
      }
      setActiveGallerySlug(slug);
      const normalizedEvent = normalizeEvent(response.event);
      setEvent(normalizedEvent);
      if (normalizedEvent) {
        safeSetItem('session', `gallery_event_${slug}`, JSON.stringify(normalizedEvent));
      }
      setIsAuthenticated(true);
      setAccessLevel('guest');
      safeSetItem('session', `gallery_access_level_${slug}`, 'guest');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Invalid password');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const clientLoginFn = async (slug: string, password: string, token: string) => {
    try {
      setRouteError(null);
      setError(null);
      setIsLoading(true);
      const response = await authService.clientLogin(slug, password, token);
      if (response.token) {
        storeGalleryToken(slug, response.token);
      }
      setActiveGallerySlug(slug);
      const normalizedEvent = normalizeEvent(response.event);
      setEvent(normalizedEvent);
      if (normalizedEvent) {
        safeSetItem('session', `gallery_event_${slug}`, JSON.stringify(normalizedEvent));
      }
      setAccessLevel(response.accessLevel || 'client');
      safeSetItem('session', `gallery_access_level_${slug}`, 'client');
      setIsAuthenticated(true);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Invalid PIN');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const deliveryLoginFn = async (slug: string, password: string, token: string) => {
    try {
      setRouteError(null);
      setError(null);
      setIsLoading(true);
      const response = await authService.deliveryPortalLogin(slug, password, token);
      if (response.token) storeGalleryToken(slug, response.token);
      setActiveGallerySlug(slug);
      const normalizedEvent = normalizeEvent(response.event);
      setEvent(normalizedEvent);
      if (normalizedEvent) safeSetItem('session', `gallery_event_${slug}`, JSON.stringify(normalizedEvent));
      setAccessLevel('delivery');
      safeSetItem('session', `gallery_access_level_${slug}`, 'delivery');
      setIsAuthenticated(true);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Invalid credentials');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const logout = () => {
    const currentSlug = routeInfo.slug;
    if (currentSlug) {
      safeRemoveItem('session', `gallery_event_${currentSlug}`);
      safeRemoveItem('session', `gallery_access_level_${currentSlug}`);
      clearGalleryToken(currentSlug);
      // Logout is the "I am leaving this device" signal. Now that the guest
      // identity outlives the tab (#1265), leaving it behind would greet the
      // next person who enters the shared gallery password by this guest's
      // name — with "forget me", which erases THIS guest's selections
      // server-side, one click away. Local only; the server row is untouched.
      clearGuestIdentity(currentSlug);
    }
    authService.galleryLogout(currentSlug || undefined);
    setIsAuthenticated(false);
    setEvent(null);
    setAccessLevel('guest');
    clearActiveGallerySlug();
  };

  return (
    <GalleryAuthContext.Provider
      value={{
        isAuthenticated,
        event,
        accessLevel,
        isClient: accessLevel === 'client',
        login,
        clientLogin: clientLoginFn,
        deliveryLogin: deliveryLoginFn,
        logout,
        isLoading,
        error: routeError ?? error,
      }}
    >
      {children}
    </GalleryAuthContext.Provider>
  );
};
