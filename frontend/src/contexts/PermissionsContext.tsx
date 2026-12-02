import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import type { ReactNode } from 'react';
import { api } from '../config/api';
import { useAdminAuth } from './AdminAuthContext';
import type { AdminPermissions } from '../types';

interface PermissionsContextType {
  permissions: string[];
  role: { name: string; displayName: string } | null;
  hasPermission: (permission: string) => boolean;
  hasAnyPermission: (permissions: string[]) => boolean;
  hasAllPermissions: (permissions: string[]) => boolean;
  isSuperAdmin: boolean;
  isLoading: boolean;
  refresh: () => Promise<void>;
}

const PermissionsContext = createContext<PermissionsContextType | undefined>(undefined);
const EMPTY_PERMISSIONS: string[] = [];

export const usePermissions = () => {
  const context = useContext(PermissionsContext);
  if (!context) {
    throw new Error('usePermissions must be used within a PermissionsProvider');
  }
  return context;
};

interface PermissionsProviderProps {
  children: ReactNode;
}

export const PermissionsProvider: React.FC<PermissionsProviderProps> = ({ children }) => {
  const { isAuthenticated, isLoading: authLoading, user } = useAdminAuth();
  const accountId = user?.id ?? null;
  const [resolved, setResolved] = useState<{
    accountId: typeof accountId;
    permissions: string[];
    role: PermissionsContextType['role'];
  } | null>(null);
  const [fetching, setFetching] = useState(false);
  const request = useRef(0);
  const advanceRequest = useCallback(() => ++request.current, []);
  const current = isAuthenticated && resolved?.accountId === accountId ? resolved : null;
  const permissions = current?.permissions ?? EMPTY_PERMISSIONS;
  const role = current?.role ?? null;
  const isLoading = authLoading || (isAuthenticated && (fetching || !current));

  const fetchPermissions = useCallback(async () => {
    const requestId = advanceRequest();
    if (authLoading || !isAuthenticated) {
      setResolved(null);
      setFetching(false);
      return;
    }

    setFetching(true);
    try {
      const response = await api.get<AdminPermissions>('/admin/users/me/permissions');
      if (request.current === requestId) {
        setResolved({ accountId, permissions: response.data.permissions || EMPTY_PERMISSIONS, role: response.data.role || null });
      }
    } catch {
      if (request.current === requestId) {
        setResolved({ accountId, permissions: EMPTY_PERMISSIONS, role: null });
      }
    } finally {
      if (request.current === requestId) setFetching(false);
    }
  }, [accountId, advanceRequest, authLoading, isAuthenticated]);

  useEffect(() => {
    void fetchPermissions();
    return () => { advanceRequest(); };
  }, [advanceRequest, fetchPermissions]);

  const hasPermission = useCallback(
    (permission: string): boolean => {
      // Super admin has all permissions
      if (role?.name === 'super_admin') {
        return true;
      }
      return permissions.includes(permission);
    },
    [permissions, role]
  );

  const hasAnyPermission = useCallback(
    (perms: string[]): boolean => {
      // Super admin has all permissions
      if (role?.name === 'super_admin') {
        return true;
      }
      return perms.some((p) => permissions.includes(p));
    },
    [permissions, role]
  );

  const hasAllPermissions = useCallback(
    (perms: string[]): boolean => {
      // Super admin has all permissions
      if (role?.name === 'super_admin') {
        return true;
      }
      return perms.every((p) => permissions.includes(p));
    },
    [permissions, role]
  );

  const isSuperAdmin = role?.name === 'super_admin';

  const refresh = useCallback(async () => {
    await fetchPermissions();
  }, [fetchPermissions]);

  return (
    <PermissionsContext.Provider
      value={{
        permissions,
        role,
        hasPermission,
        hasAnyPermission,
        hasAllPermissions,
        isSuperAdmin,
        isLoading,
        refresh,
      }}
    >
      {children}
    </PermissionsContext.Provider>
  );
};

export { PermissionsContext };
