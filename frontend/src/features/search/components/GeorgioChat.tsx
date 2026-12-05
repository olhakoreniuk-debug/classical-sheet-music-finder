// The conversation with 007 Georgio (shown in the floating chat window). Each
// turn goes to POST /georgio/chat; the conversation state comes back from the
// server and is sent with the next message (kept in this browser tab only).
// Progress shown while Georgio works comes from the server's real events.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { describeError, isAbortError } from '../../../api/apiError';
import type { GeorgioChatResponse, GeorgioConversationState, GeorgioProgress, GeorgioResult } from '../../../api/types';
import { useCatalogApi } from '../../../app/ApiContext';
import controls from '../../../styles/controls.module.css';
import { GeorgioHead } from './GeorgioHead';
import { AgentSteps, ResultCard, readable } from './GeorgioResults';
import styles from './GeorgioChat.module.css';

interface Message {
  id: number;
  role: 'user' | 'georgio';
  text: string;
  response?: GeorgioChatResponse;
  error?: boolean;
}

export interface GeorgioChatHandle {
  focus: () => void;
  reset: () => void;
}

const STAGES: Record<string, string> = {
  understanding: 'Understanding your request',
  searching: 'Searching music sources',
  examining: 'Examining compositions',
  'investigating-related': 'Investigating related works',
  comparing: 'Comparing results',
  preparing: 'Preparing findings',
};
const MATCH: Record<GeorgioResult['matchType'], string> = {
  work: 'Matching work', part: 'Contains the requested piece', mention: 'Mentioned in the source notes',
  'search-hit': 'Catalogue search hit', 'search-hit-without-details': 'Catalogue search hit',
};
const SOURCE: Record<string, string> = { local: 'This catalogue', imslp: 'IMSLP', 'openscore-lieder': 'OpenScore Lieder', europeana: 'Europeana', 'internet-archive': 'Internet Archive' };
const EXAMPLES = [
  'A dramatic Italian Baroque aria for lyric soprano, with free sheet music',
  'Where does the aria “Sposa son disprezzata” come from?',
  'Schubert songs from Winterreise',
];
const STORAGE_KEY = 'georgio-conversation';
const MAX_KEPT_MESSAGES = 30;

/** True if this browser tab already has a conversation with Georgio. */
export function hasConversation(): boolean {
  return load().messages.length > 0;
}

function load(): { messages: Message[]; state?: GeorgioConversationState } {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { messages: Message[]; state?: GeorgioConversationState }) : { messages: [] };
  } catch {
    return { messages: [] };
  }
}

function Looking({ response }: { response: GeorgioChatResponse }) {
  const c = response.constraints;
  const parts = [
    c.title && `“${c.title}”`, c.workTitle && `in “${c.workTitle}”`, c.composer && `by ${c.composer}`, c.catalogueNumber,
    ...(c.genres ?? []).map(readable), ...(c.voices ?? []).map(readable), ...(c.periods ?? []).map(readable),
    ...(c.instruments ?? []).map(readable), c.language, c.key, ...(c.character ?? []), c.difficulty && `${c.difficulty} difficulty`,
    c.versionKind && readable(c.versionKind), c.freeScoresOnly && 'free scores',
  ].filter(Boolean);
  if (!parts.length) return null;
  return (
    <p className={styles.looking}>
      Looking for: {parts.join(' · ')}
      <span className={styles.muted}>
        {response.understoodBy === 'language-model'
          ? ` · understood with ${response.languageModel.model}`
          : ` · understood with built-in rules${response.languageModel.status === 'not-configured' ? '' : ` (language model ${response.languageModel.status})`}`}
      </span>
    </p>
  );
}

/** A compact result for the chat; the full record folds out under "Details". */
function ChatResult({ result, n }: { result: GeorgioResult; n: number }) {
  const part = result.matchedParts[0];
  const facts = [result.catalogueNumber, result.details?.period && readable(result.details.period), result.details?.language, result.institution, result.documentType, result.date].filter(Boolean);
  const notation = result.files.filter((f) => f.kind === 'notation');
  const who = result.composer ?? (result.creators?.length ? `Creators (roles not stated): ${result.creators.join('; ')}` : 'Composer unknown');
  return (
    <li className={styles.result}>
      <p className={styles.resultTitle}><span className={styles.n}>{n}</span> {result.title}</p>
      <p className={styles.muted}>{who} · {SOURCE[result.source] ?? result.source} · {MATCH[result.matchType]}</p>
      {part && <p className={styles.found}>Contains the {part.kind ?? 'piece'} “{part.title}”{part.character && ` (${part.character})`}</p>}
      {!part && result.mentions[0] && <p className={styles.quote}>“{result.mentions[0].excerpt.slice(0, 220)}{result.mentions[0].excerpt.length > 220 ? '…' : ''}”</p>}
      {result.details?.attributionNote && <p className={styles.small}>{result.details.attributionNote}</p>}
      {facts.length > 0 && <p className={styles.small}>{facts.join(' · ')}</p>}
      <p className={styles.links}>
        {result.pageUrl && <a href={result.pageUrl} target="_blank" rel="noopener noreferrer">Open on {SOURCE[result.source] ?? 'source'}</a>}
        {notation.map((f) => <a key={f.url} href={f.url} rel="noopener noreferrer" download>{f.format.toUpperCase()}</a>)}
        {result.access && result.access.url !== result.pageUrl && <a href={result.access.url} target="_blank" rel="noopener noreferrer">{result.access.label}</a>}
      </p>
      {result.access?.status === 'record' && (
        <p className={styles.small}>
          {result.source === 'internet-archive'
            ? 'Restricted scan (lending library): no download is offered.'
            : 'Archival record only: no digital notation is available online.'}
        </p>
      )}
      {result.licence && (result.source === 'europeana' || result.source === 'internet-archive') && <p className={styles.small}>{result.licence} · {result.attribution}</p>}
      {result.details && (
        <details className={styles.details}>
          <summary>Details and editions</summary>
          <ol className={styles.plainList}><ResultCard result={result} /></ol>
        </details>
      )}
    </li>
  );
}

function GeorgioMessage({ message, onOption, busy }: { message: Message; onOption: (text: string) => void; busy: boolean }) {
  const r = message.response;
  return (
    <li className={`${styles.message} ${styles.agent}`}>
      <GeorgioHead size={32} className={styles.msgAvatar} decorative />
      <div className={styles.bubble}>
        <p className={message.error ? styles.error : styles.text}>{message.text}</p>
        {r && <Looking response={r} />}
        {r && r.highlights.length > 0 && (
          <ul className={styles.highlights}>{r.highlights.map((h) => <li key={h.ref}><strong>{h.ref}.</strong> {h.why}</li>)}</ul>
        )}
        {r && r.results.length > 0 && (
          <ol className={styles.results} aria-label="Georgio's results">
            {r.results.map((result, i) => <ChatResult key={`${result.source}-${result.pageUrl ?? result.title}`} result={result} n={i + 1} />)}
          </ol>
        )}
        {r?.clarification && (
          <div className={styles.clarify}>
            <p>{r.clarification.question}{!r.clarification.blocking && <span className={styles.muted}> (optional)</span>}</p>
            {r.clarification.options.map((o) => (
              <button key={o} type="button" className={controls.secondary} disabled={busy} onClick={() => onOption(o)}>{o}</button>
            ))}
          </div>
        )}
        {r && r.notes.length > 0 && <ul className={styles.notes}>{r.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        {r?.agent && r.agent.steps.length > 0 && <AgentSteps agent={{ ...r.agent, stopNote: r.agent.stopNote ?? null }} title="Georgio's research steps" />}
      </div>
    </li>
  );
}

export const GeorgioChat = forwardRef<GeorgioChatHandle, { onBusyChange?: (busy: boolean) => void }>(function GeorgioChat({ onBusyChange }, ref) {
  const api = useCatalogApi();
  const initial = useRef(load());
  const [messages, setMessages] = useState<Message[]>(initial.current.messages);
  const [state, setState] = useState<GeorgioConversationState | undefined>(initial.current.state);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<GeorgioProgress[]>([]);
  const controller = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const nextId = useRef(messages.length + 1);

  useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus(), reset }));
  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ messages: messages.slice(-MAX_KEPT_MESSAGES), state }));
    } catch { /* storage unavailable: the conversation still works in memory */ }
  }, [messages, state]);
  useEffect(() => { endRef.current?.scrollIntoView?.({ block: 'end' }); }, [messages, progress]);
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  useEffect(() => () => controller.current?.abort(), []);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setDraft('');
    setBusy(true);
    setProgress([]);
    setMessages((m) => [...m, { id: nextId.current++, role: 'user', text: message }]);
    controller.current = new AbortController();
    try {
      const response = await api.georgioChat({ message, ...(state ? { state } : {}) }, {
        signal: controller.current.signal,
        onProgress: (p) => setProgress((list) => (list.at(-1)?.stage === p.stage ? list : [...list, p])),
      });
      setState(response.state);
      setMessages((m) => [...m, { id: nextId.current++, role: 'georgio', text: response.reply, response }]);
    } catch (error) {
      if (isAbortError(error)) return;
      setMessages((m) => [...m, { id: nextId.current++, role: 'georgio', text: `Sorry, I could not finish: ${describeError(error)}`, error: true }]);
    } finally {
      setBusy(false);
      setProgress([]);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void send(draft);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(draft);
    }
  }

  function reset() {
    controller.current?.abort();
    setMessages([]);
    setState(undefined);
    setProgress([]);
    setBusy(false);
    inputRef.current?.focus();
  }

  return (
    <div className={styles.chat}>
      <div className={styles.scroll}>
        <ol className={styles.log} aria-label="Conversation with 007 Georgio" aria-live="polite">
          <li className={`${styles.message} ${styles.agent}`}>
            <GeorgioHead size={32} className={styles.msgAvatar} decorative />
            <div className={styles.bubble}>
              <p className={styles.text}>
                Hello, I am 007 Georgio, your music research agent. Tell me what kind of classical music you are looking for, and I will explore the sources, investigate compositions and help you find the right score.
              </p>
              {messages.length === 0 && (
                <div className={styles.examples}>
                  {EXAMPLES.map((e) => <button key={e} type="button" className={controls.secondary} onClick={() => void send(e)}>{e}</button>)}
                </div>
              )}
            </div>
          </li>
          {messages.map((m) => m.role === 'user'
            ? <li key={m.id} className={`${styles.message} ${styles.user}`}><div className={styles.bubble}><p className={styles.text}>{m.text}</p></div></li>
            : <GeorgioMessage key={m.id} message={m} busy={busy} onOption={(o) => void send(o)} />)}
        </ol>
        {busy && (
          <div className={styles.activity} role="status">
            <GeorgioHead animated size={40} decorative />
            <ul aria-label="What Georgio is doing">
              {(progress.length ? progress : [{ stage: 'understanding', detail: null }]).map((p, i, all) => (
                <li key={`${p.stage}-${i}`} className={i === all.length - 1 ? styles.current : styles.done}>
                  {STAGES[p.stage] ?? p.stage}{i === all.length - 1 ? '…' : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className={styles.composer} onSubmit={submit}>
        <label htmlFor="georgio-input" className={styles.visuallyHidden}>Message to Georgio</label>
        <textarea
          id="georgio-input"
          ref={inputRef}
          rows={2}
          maxLength={1000}
          value={draft}
          placeholder="Describe the music you need…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className={controls.primary} disabled={busy || !draft.trim()}>Send</button>
      </form>
    </div>
  );
});
