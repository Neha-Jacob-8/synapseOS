import axios, { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import { ApiError, SessionResponse } from './types';
import { isWorkspaceScoped, scopeParams } from '../workspace/workspace';

export const API_BASE = (import.meta as any).env.VITE_API_BASE_URL || 'http://localhost:3000';

export class AppError extends Error {
  public type?: string;
  public title?: string;
  public status?: number;
  public detail?: string;
  public code?: string;
  public instance?: string;
  public requestId?: string;

  constructor(data: ApiError) {
    super(data.detail || data.title || 'Unknown API Error');
    this.name = 'AppError';
    this.type = data.type;
    this.title = data.title;
    this.status = data.status;
    this.detail = data.detail;
    this.code = data.code;
    this.instance = data.instance;
    this.requestId = data.requestId;
  }
}

export const apiClient: AxiosInstance = axios.create({
  baseURL: API_BASE,
  withCredentials: true, // GLOBALLY set credentials: 'include'
  headers: {
    'Content-Type': 'application/json',
  },
});

let accessToken: string | null = null;
export const setAccessToken = (token: string | null) => {
  accessToken = token;
};
export const getAccessToken = () => accessToken;

apiClient.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  if (accessToken && !config.headers['Authorization']) {
    config.headers['Authorization'] = `Bearer ${accessToken}`;
  }
  // HR elevated access: every workspace-scoped request names the subject and
  // the reason, so the API can authorize and audit it. Added here so no
  // screen can forget.
  if (isWorkspaceScoped(config.url)) {
    config.params = { ...(config.params ?? {}), ...scopeParams() };
  }
  return config;
});

// SINGLE-FLIGHT REFRESH LOGIC
let refreshPromise: Promise<SessionResponse> | null = null;

export const refreshSession = (): Promise<SessionResponse> => {
  if (!refreshPromise) {
    refreshPromise = apiClient
      .post<SessionResponse>('/api/v1/auth/refresh')
      .then((res) => {
        setAccessToken(res.data.accessToken);
        return res.data;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
};

apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean };
    const isAuthRequest = originalRequest?.url?.includes('/auth/refresh') || originalRequest?.url?.includes('/auth/login') || originalRequest?.url?.includes('/auth/password');
    
    if (
      error.response?.status === 401 && 
      !isAuthRequest &&
      originalRequest && 
      !originalRequest._retry
    ) {
      const data = error.response.data as ApiError;
      if (data.code === 'auth.invalid_token' || data.code === 'auth.missing_token' || !data.code) { // Sometimes code might be missing, assume it's token issue if 401 and not password
        originalRequest._retry = true;
        try {
          const session = await refreshSession();
          originalRequest.headers['Authorization'] = `Bearer ${session.accessToken}`;
          return apiClient(originalRequest);
        } catch (refreshError) {
          setAccessToken(null);
          // Don't loop infinitely, just reject
          return Promise.reject(refreshError);
        }
      }
    }

    if (error.response?.data) {
      const apiErrorData = error.response.data as ApiError;
      return Promise.reject(new AppError(apiErrorData));
    }
    
    return Promise.reject(error);
  }
);
