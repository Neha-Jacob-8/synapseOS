import React, { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { refreshSession, setAccessToken } from '../api/client';
import { SessionResponse } from '../api/types';
import { auth } from '../api/endpoints';
import { setElevatedWorkspace } from '../workspace/workspace';

interface AuthContextValue {
  session: SessionResponse | null;
  setSession: (session: SessionResponse | null) => void;
  isLoading: boolean;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

// Module-level promise for bootstrap to prevent strict mode double-mount issues
let bootstrapPromise: Promise<SessionResponse> | null = null;

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSessionState] = useState<SessionResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const setSession = (newSession: SessionResponse | null) => {
    setSessionState(newSession);
    setAccessToken(newSession?.accessToken || null);
  };

  const logout = () => {
    // Revoke the refresh token server-side first: clearing local state alone
    // leaves the httpOnly cookie valid, and a reload signs the user back in —
    // on a shared machine, as them.
    void auth.logout().catch(() => undefined).finally(() => {
      setAccessToken(null);
      setElevatedWorkspace(null);
      setSession(null);
    });
  };

  useEffect(() => {
    let isMounted = true;
    
    if (!bootstrapPromise) {
      bootstrapPromise = refreshSession();
    }

    bootstrapPromise
      .then((sess) => {
        if (isMounted) {
          setSession(sess);
          setIsLoading(false);
        }
      })
      .catch(() => {
        if (isMounted) {
          setSession(null);
          setIsLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, []);

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
        <div className="w-8 h-8 border-4 border-accent border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={{ session, setSession, isLoading, logout }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const useCapability = (capability: string) => {
  const { session } = useAuth();
  return session?.user?.capabilities?.includes(capability) || false;
};
