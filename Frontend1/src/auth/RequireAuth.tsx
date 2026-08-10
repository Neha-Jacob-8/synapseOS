import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './AuthProvider';

export const RequireAuth = ({ children }: { children: React.ReactNode }) => {
  const { session } = useAuth();
  const location = useLocation();

  if (!session) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // Handle forced password rotation
  if (session.mustChangePassword && location.pathname !== '/change-password') {
    return <Navigate to="/change-password" replace />;
  }

  return <>{children}</>;
};

export const RequireCapability = ({ capability, children }: { capability: string | string[], children: React.ReactNode }) => {
  const { session } = useAuth();
  
  const hasAccess = Array.isArray(capability) 
    ? capability.some(cap => session?.user?.capabilities?.includes(cap))
    : session?.user?.capabilities?.includes(capability);

  if (!hasAccess) {
    return <Navigate to="/dashboard" replace />;
  }

  return <>{children}</>;
};
