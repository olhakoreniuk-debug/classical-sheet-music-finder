// Floating "Ask 007 Georgio" button and chat window (bottom right; full screen on phones),
// mounted once in the app layout so the conversation survives navigation. Non-modal:
// the page stays usable. Escape closes it; focus returns to the button.
//
// Proactive suggestion: once per browser session, a small bubble beside the button
// invites the user to try Deep Search, after a short delay, only while the chat is
// closed and no conversation is under way. It never opens the chat by itself.
import { useCallback, useEffect, useRef, useState } from 'react';
import controls from '../../../styles/controls.module.css';
import { GeorgioChat, hasConversation, type GeorgioChatHandle } from './GeorgioChat';
import { GeorgioHead } from './GeorgioHead';
import styles from './GeorgioChat.module.css';

const OPEN_KEY = 'georgio-open';
const HINT_KEY = 'georgio-hint-shown';
export const HINT_DELAY_MS = 6000;

const session = {
  get: (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } },
  set: (key: string, value: string) => { try { sessionStorage.setItem(key, value); } catch { /* storage unavailable */ } },
};

export function GeorgioLauncher({ hintDelayMs = HINT_DELAY_MS }: { hintDelayMs?: number }) {
  const [open, setOpen] = useState(() => session.get(OPEN_KEY) === '1');
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState(false);
  const chat = useRef<GeorgioChatHandle | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);
  const onBusyChange = useCallback((b: boolean) => setBusy(b), []);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    session.set(OPEN_KEY, open ? '1' : '0');
    if (open) {
      setHint(false);
      chat.current?.focus();
    }
  }, [open]);

  // Escape closes the window; focus goes back to the launcher once it is rendered again.
  useEffect(() => {
    if (!open) {
      if (wasOpen.current) button.current?.focus();
      return undefined;
    }
    wasOpen.current = true;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  // The suggestion: once per session, never during or after a conversation.
  useEffect(() => {
    if (open || session.get(HINT_KEY) === '1' || hasConversation()) return undefined;
    const timer = setTimeout(() => {
      if (hasConversation()) return;
      session.set(HINT_KEY, '1');
      setHint(true);
    }, hintDelayMs);
    return () => clearTimeout(timer);
  }, [open, hintDelayMs]);

  return (
    <>
      {!open && hint && (
        <aside className={styles.hint} aria-label="Suggestion from 007 Georgio">
          <p>Looking for a particular score? I can help with Deep Search!</p>
          <div className={styles.hintActions}>
            <button type="button" className={controls.primary} onClick={() => setOpen(true)}>Ask Georgio</button>
            <button type="button" className={styles.hintClose} onClick={() => setHint(false)} aria-label="Dismiss the suggestion">×</button>
          </div>
        </aside>
      )}
      {!open && (
        <button ref={button} type="button" className={styles.launcher} onClick={() => setOpen(true)} aria-haspopup="dialog">
          <GeorgioHead animated size={52} decorative />
          <span className={styles.launcherText}>Ask 007 Georgio</span>
        </button>
      )}
      {open && (
        <div className={styles.window} role="dialog" aria-modal="false" aria-labelledby="georgio-window-title">
          <header className={styles.windowHeader}>
            <GeorgioHead animated={busy} size={48} className={busy ? styles.busyHead : undefined} />
            <div className={styles.windowTitle}>
              <h2 id="georgio-window-title">007 Georgio</h2>
              <p>AI Music Research Agent{busy ? ' · researching…' : ''}</p>
            </div>
            <button type="button" className={controls.secondary} onClick={() => chat.current?.reset()}>New conversation</button>
            <button type="button" className={styles.close} onClick={close} aria-label="Close the chat with Georgio">×</button>
          </header>
          <GeorgioChat ref={chat} onBusyChange={onBusyChange} />
        </div>
      )}
    </>
  );
}
