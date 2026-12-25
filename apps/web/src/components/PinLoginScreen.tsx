import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { UserDto } from '@1pill/shared';
import { ApiError, apiClient } from '../api/client';

interface PinLoginScreenProps {
  onLoginSuccess: (token: string, user: UserDto) => void;
}

const MAX_PIN_LENGTH = 12;

export const PinLoginScreen: React.FC<PinLoginScreenProps> = ({ onLoginSuccess }) => {
  const [username, setUsername] = useState('admin');
  const [pin, setPin] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const usernameInputRef = useRef<HTMLInputElement>(null);
  const pinInputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);

  const focusPinInput = useCallback(() => {
    requestAnimationFrame(() => {
      pinInputRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    pinInputRef.current?.focus();
  }, []);

  const appendDigit = useCallback((digit: string) => {
    if (submittingRef.current) return;
    setErrorMessage(null);
    setPin((prev) => (prev.length < MAX_PIN_LENGTH ? prev + digit : prev));
  }, []);

  const handleBackspace = useCallback(() => {
    if (submittingRef.current) return;
    setErrorMessage(null);
    setPin((prev) => prev.slice(0, -1));
  }, []);

  const handleKeypadDigit = useCallback(
    (digit: string) => {
      appendDigit(digit);
      pinInputRef.current?.focus();
    },
    [appendDigit],
  );

  const handleKeypadBackspace = useCallback(() => {
    handleBackspace();
    pinInputRef.current?.focus();
  }, [handleBackspace]);

  const handleClear = useCallback(() => {
    if (submittingRef.current) return;
    setErrorMessage(null);
    setPin('');
    pinInputRef.current?.focus();
  }, []);

  const submitLogin = useCallback(async () => {
    if (submittingRef.current) return;

    const trimmedUsername = username.trim() || 'admin';
    if (!pin.trim()) {
      setErrorMessage('Please enter your PIN');
      focusPinInput();
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const result = await apiClient.login(trimmedUsername, pin);
      onLoginSuccess(result.token, result.user);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : 'Unable to reach local billing server. Please retry.';
      setErrorMessage(msg);
      setPin('');
      focusPinInput();
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  }, [focusPinInput, onLoginSuccess, pin, username]);

  const handleFormSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submitLogin();
  };

  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (submittingRef.current) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        setPin('');
        setErrorMessage(null);
        focusPinInput();
        return;
      }

      const active = document.activeElement;
      if (active === usernameInputRef.current || active === pinInputRef.current) {
        return;
      }

      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        appendDigit(e.key);
        return;
      }

      if (e.key === 'Backspace') {
        e.preventDefault();
        handleBackspace();
        return;
      }

      if (e.key === 'Enter' && !(active instanceof HTMLButtonElement)) {
        e.preventDefault();
        void submitLogin();
      }
    };

    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [appendDigit, focusPinInput, handleBackspace, submitLogin]);

  const dotSlotCount = Math.max(4, pin.length);

  return (
    <main className="login-shell" data-testid="pin-login-screen">
      <section className="login-card" aria-labelledby="login-heading">
        <header className="login-brand">
          <div className="login-logo" aria-hidden="true">
            1P
          </div>
          <div>
            <h1 id="login-heading" className="login-title">
              1Pill Pharmacy POS
            </h1>
            <p className="login-subtitle">Offline Local Terminal · Enter Staff PIN</p>
          </div>
        </header>

        <form className="login-form" onSubmit={handleFormSubmit} noValidate>
          <div className="field-group">
            <label className="field-label" htmlFor="login-username-input">
              Username
            </label>
            <input
              ref={usernameInputRef}
              id="login-username-input"
              data-testid="login-username-input"
              className="text-input"
              type="text"
              value={username}
              onChange={(e) => {
                setErrorMessage(null);
                setUsername(e.target.value);
              }}
              autoComplete="username"
              readOnly={isSubmitting}
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="login-pin-input">
              PIN
            </label>
            <input
              ref={pinInputRef}
              id="login-pin-input"
              data-testid="login-pin-input"
              className="text-input pin-input"
              type="password"
              inputMode="numeric"
              aria-label="Enter PIN"
              autoComplete="current-password"
              placeholder="Enter 4-digit PIN"
              value={pin}
              readOnly={isSubmitting}
              onChange={(e) => {
                const digitsOnly = e.target.value.replace(/\D/g, '').slice(0, MAX_PIN_LENGTH);
                setErrorMessage(null);
                setPin(digitsOnly);
              }}
            />

            <div
              className="pin-dots"
              data-testid="pin-dots"
              data-pin-length={pin.length}
              aria-hidden="true"
            >
              {Array.from({ length: dotSlotCount }).map((_, idx) => (
                <span
                  key={idx}
                  className={`pin-dot ${idx < pin.length ? 'pin-dot--filled' : ''}`}
                />
              ))}
            </div>
          </div>

          {errorMessage && (
            <div
              className="pin-error"
              role="alert"
              data-testid="pin-error"
            >
              {errorMessage}
            </div>
          )}

          <div className="keypad-grid" role="group" aria-label="PIN numeric keypad">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
              <button
                key={digit}
                type="button"
                className="keypad-btn"
                data-testid={`keypad-${digit}`}
                disabled={isSubmitting}
                onClick={() => handleKeypadDigit(digit)}
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              className="keypad-btn keypad-btn--secondary"
              data-testid="keypad-clear"
              disabled={isSubmitting}
              onClick={handleClear}
            >
              Clear
            </button>
            <button
              type="button"
              className="keypad-btn"
              data-testid="keypad-0"
              disabled={isSubmitting}
              onClick={() => handleKeypadDigit('0')}
            >
              0
            </button>
            <button
              type="button"
              className="keypad-btn keypad-btn--secondary"
              data-testid="keypad-backspace"
              aria-label="Backspace"
              disabled={isSubmitting}
              onClick={handleKeypadBackspace}
            >
              ⌫
            </button>
          </div>

          <button
            type="submit"
            className="btn btn--primary btn--block login-submit-btn"
            data-testid="login-submit-button"
            disabled={isSubmitting}
          >
            {isSubmitting ? 'Verifying PIN...' : 'Unlock POS'}
          </button>

          <p className="login-hint">
            Keyboard: 0–9 to enter PIN · Backspace to delete · Esc to clear · Enter to unlock
          </p>
        </form>
      </section>
    </main>
  );
};
