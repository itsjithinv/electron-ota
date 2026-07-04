import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

// The browser only ever persists a SHORT-LIVED session token (derived from the
// admin/API token via POST /api/v1/auth/session), and only in sessionStorage —
// never the long-lived credential in localStorage. On any 401 the token is
// cleared and the user is bounced back to the login screen.
const STORAGE_KEY = 'electron-ota-session';

interface AuthState {
  token: string | null;
  login: (sessionToken: string) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthState>({ token: null, login: () => {}, logout: () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem(STORAGE_KEY));
  const login = useCallback((next: string) => {
    sessionStorage.setItem(STORAGE_KEY, next);
    setToken(next);
  }, []);
  const logout = useCallback(() => {
    sessionStorage.removeItem(STORAGE_KEY);
    setToken(null);
  }, []);

  // A 401 from anywhere means our session expired or was revoked — drop it so
  // the gate re-renders the login screen instead of a stuck error banner.
  registerUnauthorizedHandler(logout);

  return <AuthContext.Provider value={{ token, login, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  return useContext(AuthContext);
}

/** For pages that require a token — they render only inside the auth gate. */
export function useToken(): string {
  const { token } = useAuth();
  if (!token) throw new Error('useToken outside auth gate');
  return token;
}

// The api client is a plain module (no React context), so it reaches the auth
// layer through this tiny registration seam: the provider installs its logout
// as the "session invalidated" handler, and api.ts calls it on any 401.
let onUnauthorized: (() => void) | null = null;
function registerUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}
export function handleUnauthorized(): void {
  onUnauthorized?.();
}
