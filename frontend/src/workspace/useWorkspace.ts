import { useCallback, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getElevatedWorkspace,
  setElevatedWorkspace,
  subscribeToWorkspace,
  type ElevatedWorkspace,
} from './workspace';

/**
 * The current workspace, and the two ways to change it. Switching drops every
 * cached query: data fetched for one person must never be shown while looking
 * at another.
 */
export const useWorkspace = () => {
  const elevated = useSyncExternalStore(subscribeToWorkspace, getElevatedWorkspace);
  const queryClient = useQueryClient();

  const enter = useCallback(
    (workspace: ElevatedWorkspace) => {
      setElevatedWorkspace(workspace);
      queryClient.clear();
    },
    [queryClient],
  );

  const exit = useCallback(() => {
    setElevatedWorkspace(null);
    queryClient.clear();
  }, [queryClient]);

  return { elevated, enter, exit };
};
