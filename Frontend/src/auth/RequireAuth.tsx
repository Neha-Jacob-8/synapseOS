import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth, useCapability } from './AuthProvider';

export function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, mustChangePassword } = useAuth();
  const location = useLocation();

  if (!user) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // Enforce password rotation
  if (mustChangePassword && location.pathname !== '/change-password') {
    return <Navigate to="/change-password" replace />;
  }

  return <>{children}</>;
}

export function RequireCapability({ capability, children }: { capability: string | string[]; children: React.ReactNode }) {
  const { user } = useAuth();
  
  const hasCapability = Array.isArray(capability)
    ? capability.some(cap => user?.capabilities.includes(cap))
    : user?.capabilities.includes(capability);
  
  if (!hasCapability) {
    return (
      <div className="p-8 text-center text-text-secondary">
        <p>You do not have the required capabilities to view this page.</p>
      </div>
    );
  }

  return <>{children}</>;
}
