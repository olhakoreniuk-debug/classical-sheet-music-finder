// Discover: federated search (GET /search) across this catalogue, IMSLP and
// OpenScore Lieder. Results are shown, never imported. Each result names its
// source, links to the original page and lists editable score files where the
// source publishes them (PDFs on IMSLP are listed on the IMSLP page itself).
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useCatalogApi } from '../../../app/ApiContext';
import { paths } from '../../../app/paths';
import type { GeorgioSearchResponse, ScoreFile, SearchResponse, SearchResult, SearchSourceCode, SearchSourceStatus } from '../../../api/types';
import { EmptyState } from '../../../components/EmptyState';
import { ErrorState } from '../../../components/ErrorState';
import { LoadingState } from '../../../components/LoadingState';
import { useAsyncResource } from '../../../shared/useAsyncResource';
import controls from '../../../styles/controls.module.css';
import { GeorgioAvatar } from './GeorgioAvatar';
import { GeorgioResults } from './GeorgioResults';
import styles from './DiscoverPage.module.css';

const SOURCES: { code: SearchSourceCode; label: string }[] = [
  { code: 'local', label: 'This catalogue' },
  { code: 'imslp', label: 'IMSLP' },
  { code: 'openscore-lieder', label: 'OpenScore Lieder' },
];
const SOURCE_LABEL = Object.fromEntries(SOURCES.map((s) => [s.code, s.label])) as Record<SearchSourceCode, string>;
const FORMAT_LABEL: Record<ScoreFile['format'], string> = {
  pdf: 'PDF', mxl: 'MusicXML (.mxl)', musicxml: 'MusicXML', mscz: 'MuseScore (.mscz)', mscx: 'MuseScore (.mscx)', midi: 'MIDI', other: 'File',
};
const STATUS_LABEL: Record<SearchSourceStatus['status'], string> = {
  ok: '', timeout: 'did not answer in time', unavailable: 'is unavailable', busy: 'is busy (rate limit), try again in a few seconds', skipped: '',
};
const LIMIT = 10;

function SourceLinks({ result }: { result: SearchResult }) {
  const links = [{ source: result.source, pageUrl: result.pageUrl, workId: result.workId }, ...result.alsoAt];
  return (
    <ul className={styles.links} aria-label="Where to find it">
      {links.map((link) => (
        <li key={`${link.source}-${link.pageUrl ?? link.workId}`}>
          {link.source === 'local' && link.workId !== null ? (
            <Link to={paths.work(link.workId)}>In this catalogue</Link>
          ) : link.pageUrl ? (
            <a href={link.pageUrl} target="_blank" rel="noopener noreferrer">
              Open on {SOURCE_LABEL[link.source]}
            </a>
          ) : (
            <span>{SOURCE_LABEL[link.source]}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function Files({ result }: { result: SearchResult }) {
  const notation = result.files.filter((f) => f.kind === 'notation');
  const other = result.files.filter((f) => f.kind !== 'notation');
  const onImslp = result.source === 'imslp' || result.alsoAt.some((a) => a.source === 'imslp');
  if (result.files.length === 0 && !onImslp) return null;
  return (
    <div className={styles.files}>
      {notation.length > 0 && (
        <p>
          <span className={styles.fileKind}>Editable notation:</span>{' '}
          {notation.map((f, i) => (
            <span key={f.url}>
              {i > 0 && ' · '}
              <a href={f.url} rel="noopener noreferrer" download>
                {FORMAT_LABEL[f.format]}
              </a>
            </span>
          ))}
        </p>
      )}
      {other.length > 0 && (
        <p>
          <span className={styles.fileKind}>Files:</span>{' '}
          {other.map((f, i) => (
            <span key={f.url}>
              {i > 0 && ' · '}
              <a href={f.url} rel="noopener noreferrer">{FORMAT_LABEL[f.format]}</a>
            </span>
          ))}
        </p>
      )}
      {onImslp && (
        <p className={styles.note}>PDF scores (and sometimes MIDI or audio) are listed on the IMSLP page, with a licence per file.</p>
      )}
    </div>
  );
}

function ResultItem({ result }: { result: SearchResult }) {
  return (
    <li className={styles.result}>
      <div className={styles.head}>
        <h3 className={styles.title}>{result.title}</h3>
        <span className={styles.badge}>{SOURCE_LABEL[result.source]}</span>
      </div>
      <p className={styles.meta}>
        {result.composer ?? 'Composer unknown'}
        {result.catalogueNumber && <> · {result.catalogueNumber}</>}
      </p>
      <SourceLinks result={result} />
      <Files result={result} />
      {(result.licence || result.attribution) && (
        <p className={styles.licence}>
          {result.licence}
          {result.licence && result.attribution && ' · '}
          {result.attribution}
        </p>
      )}
    </li>
  );
}

function SourceStatuses({ sources }: { sources: SearchSourceStatus[] }) {
  const problems = sources.filter((s) => s.status !== 'ok' && s.status !== 'skipped');
  return (
    <div className={styles.statuses}>
      <p>
        {sources.filter((s) => s.status === 'ok').map((s) => `${SOURCE_LABEL[s.source]}: ${s.returned}${s.hasMore ? '+' : ''}`).join(' · ')}
      </p>
      {problems.map((s) => (
        <p key={s.source} role="status" className={styles.warning}>
          {SOURCE_LABEL[s.source]} {STATUS_LABEL[s.status]}.
        </p>
      ))}
    </div>
  );
}

/** Live progress while the agent works (one request; the steps are shown afterwards). */
function GeorgioProgress() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const stage = seconds < 3 ? 'Searching the catalogues' : seconds < 12 ? 'Reading work pages (IMSLP allows one request every 2 seconds)' : 'Checking related works';
  return (
    <div className={styles.progress} role="status" aria-live="polite">
      <GeorgioAvatar size={40} />
      <div>
        <p>007 Georgio is researching… {seconds} s</p>
        <p className={styles.note}>{stage}. A deep search usually takes 5 to 25 seconds.</p>
        <progress aria-label="Deep search in progress" />
      </div>
    </div>
  );
}

const FILTERS = {
  genre: ['opera', 'oratorio', 'cantata', 'mass', 'motet', 'madrigal', 'art-song', 'aria', 'concert-aria', 'choral-work', 'symphony', 'sonata', 'concerto', 'suite'],
  voice: ['soprano', 'mezzo-soprano', 'contralto', 'countertenor', 'tenor', 'baritone', 'bass', 'satb', 'ssa', 'ttbb'],
  period: ['renaissance', 'baroque', 'classical', 'romantic', 'early-20th-century'],
} as const;
type FilterName = keyof typeof FILTERS | 'key';
const FILTER_NAMES: FilterName[] = ['genre', 'voice', 'period', 'key'];
const labelOf = (id: string) => id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

export function DiscoverPage() {
  const api = useCatalogApi();
  const [params, setParams] = useSearchParams();
  const q = params.get('q')?.trim() ?? '';
  const deep = params.get('mode') === 'deep';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const selected = (params.get('sources')?.split(',') ?? SOURCES.map((s) => s.code)).filter((c): c is SearchSourceCode => c in SOURCE_LABEL);
  const filters = Object.fromEntries(FILTER_NAMES.map((n) => [n, params.get(n) ?? ''])) as Record<FilterName, string>;
  const [draft, setDraft] = useState(q);
  const [draftSources, setDraftSources] = useState<SearchSourceCode[]>(selected);
  const [draftDeep, setDraftDeep] = useState(deep);
  const [draftFilters, setDraftFilters] = useState(filters);

  const activeFilters = Object.fromEntries(Object.entries(filters).filter(([, v]) => v));
  const key = q ? `${deep ? 'deep' : 'search'}|${q}|${selected.join(',')}|${page}|${JSON.stringify(activeFilters)}` : 'search|none';
  const { state, reload } = useAsyncResource<SearchResponse | GeorgioSearchResponse | null>(key, (signal) => {
    if (!q) return Promise.resolve(null);
    if (deep) return api.georgioSearch({ q, sources: selected.join(','), ...activeFilters }, { signal });
    return api.searchCatalogues({ q, sources: selected.join(','), limit: LIMIT, page }, { signal });
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || draftSources.length === 0) return;
    const next = new URLSearchParams({ q: text });
    if (draftSources.length < SOURCES.length) next.set('sources', draftSources.join(','));
    if (draftDeep) {
      next.set('mode', 'deep');
      for (const [name, value] of Object.entries(draftFilters)) if (value.trim()) next.set(name, value.trim());
    }
    setParams(next);
  }

  function goTo(nextPage: number) {
    const next = new URLSearchParams(params);
    next.set('page', String(nextPage));
    setParams(next);
  }

  const data = state.status === 'success' ? state.data : state.status === 'loading' ? state.previous : null;
  const deepData = data && 'interpretation' in data ? data : null;
  const standardData = data && !('interpretation' in data) ? data : null;
  const hasMore = standardData?.sources.some((s) => s.hasMore) ?? false;

  return (
    <section className={styles.page} aria-labelledby="discover-title">
      <div className={styles.titleRow}>
        <h1 id="discover-title">Discover scores</h1>
        {(draftDeep || deep) && <GeorgioAvatar />}
      </div>
      <p className={styles.intro}>
        Search this catalogue together with IMSLP and the OpenScore Lieder corpus, including works that are not in this catalogue yet.
        Results are only shown, nothing is added to the catalogue.
      </p>
      <form className={styles.form} onSubmit={submit} role="search">
        <fieldset className={styles.modes}>
          <legend>Search mode</legend>
          <label>
            <input type="radio" name="mode" checked={!draftDeep} onChange={() => setDraftDeep(false)} /> Standard search (fast)
          </label>
          <label>
            <input type="radio" name="mode" checked={draftDeep} onChange={() => setDraftDeep(true)} /> Deep search: 007 Georgio
          </label>
        </fieldset>
        <label htmlFor="discover-q">{draftDeep ? 'Ask Georgio (for example: soprano arias by Vivaldi, or an aria title)' : 'Title, composer or keyword'}</label>
        <div className={styles.row}>
          <input id="discover-q" type="search" value={draft} maxLength={200} onChange={(e) => setDraft(e.target.value)} />
          <button type="submit" className={controls.primary}>Search</button>
        </div>
        <fieldset className={styles.sources}>
          <legend>Sources</legend>
          {SOURCES.map((s) => (
            <label key={s.code}>
              <input
                type="checkbox"
                checked={draftSources.includes(s.code)}
                onChange={(e) => setDraftSources((current) => (e.target.checked ? [...current, s.code] : current.filter((c) => c !== s.code)))}
              />{' '}
              {s.label}
            </label>
          ))}
        </fieldset>
        {draftDeep && (
          <details className={styles.advanced} open={FILTER_NAMES.some((n) => filters[n])}>
          <summary>Advanced filters</summary>
          <div className={styles.filters}>
            {(Object.keys(FILTERS) as (keyof typeof FILTERS)[]).map((name) => (
              <label key={name}>
                {labelOf(name)}
                <select value={draftFilters[name]} onChange={(e) => setDraftFilters((f) => ({ ...f, [name]: e.target.value }))}>
                  <option value="">Any</option>
                  {FILTERS[name].map((id) => <option key={id} value={id}>{labelOf(id)}</option>)}
                </select>
              </label>
            ))}
            <label>
              Key
              <input value={draftFilters.key} maxLength={40} placeholder="e.g. D minor" onChange={(e) => setDraftFilters((f) => ({ ...f, key: e.target.value }))} />
            </label>
          </div>
          </details>
        )}
      </form>

      {!q && <EmptyState title="Start with a search" message="For example: Erlkönig, Winterreise or Schubert." />}
      {state.status === 'error' && <ErrorState title="The search failed." error={state.error} onRetry={reload} />}
      {state.status === 'loading' && q && (
        deep ? <GeorgioProgress /> : <LoadingState label="Searching all sources…" inline={data !== null} />
      )}
      {deepData && <GeorgioResults data={deepData} />}
      {deepData && deepData.results.length === 0 && deepData.notes.length === 0 && (
        <EmptyState title="No results" message={`Georgio found nothing for “${deepData.query}” in the selected sources.`} />
      )}
      {standardData && (
        <>
          <SourceStatuses sources={standardData.sources} />
          {standardData.results.length === 0 ? (
            <EmptyState title="No results" message={`Nothing found for “${standardData.query}” in the selected sources.`} />
          ) : (
            <ol className={styles.results} aria-label="Search results">
              {standardData.results.map((result) => (
                <ResultItem key={`${result.source}-${result.pageUrl ?? result.workId ?? result.title}`} result={result} />
              ))}
            </ol>
          )}
          {(page > 1 || hasMore) && (
            <nav className={styles.pager} aria-label="Result pages">
              <button type="button" className={controls.secondary} onClick={() => goTo(page - 1)} disabled={page <= 1}>Previous</button>
              <span>Page {page}</span>
              <button type="button" className={controls.secondary} onClick={() => goTo(page + 1)} disabled={!hasMore}>Next</button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
