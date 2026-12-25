import React, { useCallback, useEffect, useState } from 'react';
import type { UserDto } from '@1pill/shared';
import {
  apiClient,
  clearAuthToken,
  getAuthToken,
  setAuthToken,
} from './api/client';
import { PinLoginScreen } from './components/PinLoginScreen';
import { PosScreen } from './components/PosScreen';

type AuthState =
  | { status: 'checking' }
  | { status: 'unauthenticated' }
  | { status: 'authenticated'; user: UserDto };

export const App: React.FC = () => {
  const [authState, setAuthState] = useState<AuthState>(() =>
    getAuthToken() ? { status: 'checking' } : { status: 'unauthenticated' },
  );

  useEffect(() => {
    const token = getAuthToken();
    if (!token) {
      setAuthState({ status: 'unauthenticated' });
      return;
    }

    const controller = new AbortController();
    apiClient
      .getMe(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setAuthState({ status: 'authenticated', user: res.user });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          clearAuthToken();
          setAuthState({ status: 'unauthenticated' });
        }
      });

    return () => controller.abort();
  }, []);

  const handleLoginSuccess = useCallback((token: string, user: UserDto) => {
    setAuthToken(token);
    setAuthState({ status: 'authenticated', user });
  }, []);

  const handleUnauthorized = useCallback(() => {
    clearAuthToken();
    setAuthState({ status: 'unauthenticated' });
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await apiClient.logout();
    } catch {
      // Clear local session regardless of server logout response
    } finally {
      clearAuthToken();
      setAuthState({ status: 'unauthenticated' });
    }
  }, []);

  if (authState.status === 'checking') {
    return (
      <main className="boot-screen" aria-busy="true">
        <div className="boot-card">
          <div className="login-logo" aria-hidden="true">
            1P
          </div>
          <p>Verifying terminal session...</p>
        </div>
      </main>
    );
  }

  if (authState.status === 'unauthenticated') {
    return <PinLoginScreen onLoginSuccess={handleLoginSuccess} />;
  }

  return (
    <PosScreen
      user={authState.user}
      onLogout={handleLogout}
      onUnauthorized={handleUnauthorized}
    />
  );
};

export default App;
