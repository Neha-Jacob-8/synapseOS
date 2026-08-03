import React, { createContext, useContext, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { configureAuthHandlers, restoreSession, setAccessToken } from '../api/client';
import { ActorResponse, SessionResponse } from '../api/types';

interface AuthState {
  user: ActorResponse | null;
  mustChangePassword: boolean;
  isLoading: boolean;
  login: (session: SessionResponse) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<ActorResponse | null>(null);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  /**
   * Restore the session on page load.
   *
   * The access token lives in memory, so a browser reload loses it — but the
   * refresh cookie survives, and exchanging it tells us who the user is.
   *
   * `restoreSession()` is single-flight at module level ON PURPOSE. React
   * StrictMode mounts this component twice in development, and two bootstrap
   * refreshes racing on the same single-use cookie is exactly the pattern the
   * server reads as a stolen token: it revokes the whole session family, so
   * the app logged the user out on every page load. Guarding with a ref or a
   * state flag does not help — StrictMode remounts, and the second mount gets
   * fresh refs.
   */
  useEffect(() => {
    let active = true;

    restoreSession()
      .then((session) => {
        if (!active) return;
        if (session) {
          setUser(session.user);
          setMustChangePassword(session.mustChangePassword);
        }
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  /**
   * Give the API client real router navigation. It cannot import the router
   * itself, and `window.location.href` would reload the page — discarding the
   * in-memory token and forcing another refresh round trip on a single-use
   * cookie.
   */
  useEffect(() => {
    configureAuthHandlers({
      onSessionExpired: () => {
        setUser(null);
        setMustChangePassword(false);
        queryClient.clear();
        navigate('/login', { replace: true });
      },
      onPasswordRotationRequired: () => {
        setMustChangePassword(true);
        navigate('/change-password', { replace: true });
      },
    });
  }, [navigate, queryClient]);

  const login = (session: SessionResponse) => {
    setAccessToken(session.accessToken);
    setUser(session.user);
    setMustChangePassword(session.mustChangePassword);
    queryClient.clear();
  };

  const logout = () => {
    setAccessToken(null);
    setUser(null);
    setMustChangePassword(false);
    queryClient.clear();
  };

  return (
    <AuthContext.Provider value={{ user, mustChangePassword, isLoading, login, logout }}>
      {isLoading ? (
        <div className="min-h-screen flex items-center justify-center bg-bg-primary text-text-primary">
          <div className="flex flex-col items-center gap-4">
            <div className="w-8 h-8 border-4 border-color-accent border-t-transparent rounded-full animate-spin" />
            <p className="text-text-secondary text-sm">Loading SynapseOS...</p>
          </div>
        </div>
      ) : (
        children
      )}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
}

export function useCapability(capability: string) {
  const { user } = useAuth();
  return user?.capabilities.includes(capability) ?? false;
}
