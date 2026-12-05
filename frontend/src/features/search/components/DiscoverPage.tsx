// Discover: federated search (GET /search) across this catalogue, IMSLP,
// OpenScore Lieder, Europeana and the Internet Archive. Results are shown, never imported. Each result names its
// source, links to the original page and lists editable score files where the
// source publishes them (PDFs on IMSLP are listed on the IMSLP page itself).
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useCatalogApi } from '../../../app/ApiContext';
import { paths } from '../../../app/paths';
import type { ScoreFile, SearchResponse, SearchResult, SearchSourceCode, SearchSourceStatus } from '../../../api/types';
import { EmptyState } from '../../../components/EmptyState';
import { ErrorState } from '../../../components/ErrorState';
import { LoadingState } from '../../../components/LoadingState';
import { useAsyncResource } from '../../../shared/useAsyncResource';
import controls from '../../../styles/controls.module.css';
import styles from './DiscoverPage.module.css';

const SOURCES: { code: SearchSourceCode; label: string }[] = [
  { code: 'local', label: 'This catalogue' },
  { code: 'imslp', label: 'IMSLP' },
  { code: 'openscore-lieder', label: 'OpenScore Lieder' },
  { code: 'europeana', label: 'Europeana' },
  { code: 'internet-archive', label: 'Internet Archive' },
];
const SOURCE_LABEL = Object.fromEntries(SOURCES.map((s) => [s.code, s.label])) as Record<SearchSourceCode, string>;
const FORMAT_LABEL: Record<ScoreFile['format'], string> = {
  pdf: 'PDF', mxl: 'MusicXML (.mxl)', musicxml: 'MusicXML', mscz: 'MuseScore (.mscz)', mscx: 'MuseScore (.mscx)', midi: 'MIDI', other: 'File',
};
const STATUS_LABEL: Record<SearchSourceStatus['status'], string> = {
  ok: '', timeout: 'did not answer in time', unavailable: 'is unavailable', busy: 'is busy (rate limit), try again in a few seconds', skipped: '',
  'not-configured': 'is not configured on this server',
};

/** What can actually be opened (Europeana, Internet Archive): never a download button unless the source lists a PDF. */
function Access({ result }: { result: SearchResult }) {
  const access = result.access;
  if (!access) return null;
  const archive = result.source === 'internet-archive';
  if (access.status === 'record') {
    const why = archive
      ? 'Restricted scan (lending library): no download is offered.'
      : 'Archival record only: no digital notation is available online.';
    return <p className={styles.note}>{why} <a href={access.url} target="_blank" rel="noopener noreferrer">{access.label}</a></p>;
  }
  return (
    <p className={styles.access}>
      <a href={access.url} target="_blank" rel="noopener noreferrer">{access.label}</a>
      {access.status === 'digital-score' && <span className={styles.note}> ({archive ? 'page images at the Internet Archive' : `at ${result.institution ?? 'the holding institution'}`})</span>}
      {access.status === 'source-page' && <span className={styles.note}>{archive ? ' (the Internet Archive item page; no download verified)' : " (the institution's catalogue page; digital notation not confirmed)"}</span>}
    </p>
  );
}

/** Institution, document type, date, edition and format, when the source provides them. */
function RecordDetails({ result }: { result: SearchResult }) {
  const parts = [result.institution, result.documentType, result.date].filter(Boolean);
  const edition = [result.edition, result.format].filter(Boolean);
  return parts.length || edition.length || result.mirrorOf ? (
    <>
      {parts.length > 0 && <p className={styles.meta}>{parts.join(' · ')}</p>}
      {edition.length > 0 && <p className={styles.meta}>{edition.join(' · ')}</p>}
      {result.mirrorOf && (
        <p className={styles.note}>
          A copy of an <a href={result.mirrorOf} target="_blank" rel="noopener noreferrer">IMSLP page</a>.
        </p>
      )}
    </>
  ) : null;
}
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
        {result.composer ?? (result.creators?.length ? `Creators (roles not stated): ${result.creators.join('; ')}` : 'Composer unknown')}
        {result.catalogueNumber && <> · {result.catalogueNumber}</>}
      </p>
      <RecordDetails result={result} />
      <SourceLinks result={result} />
      <Access result={result} />
      <Files result={result} />
      {(result.licence || result.attribution) && (
        <p className={styles.licence}>
          {result.licence}
          {result.licence && result.attribution && ' · '}
          {result.attribution}
        </p>
      )}
      {result.source === 'internet-archive' && !result.licence && <p className={styles.licence}>Rights: not stated in the record.</p>}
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

/** Discover: the normal search on the page; deep search and conversation in Georgio's chat. */
export function DiscoverPage() {
  const api = useCatalogApi();
  const [params, setParams] = useSearchParams();
  const q = params.get('q')?.trim() ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const selected = (params.get('sources')?.split(',') ?? SOURCES.map((s) => s.code)).filter((c): c is SearchSourceCode => c in SOURCE_LABEL);
  const [draft, setDraft] = useState(q);
  const [draftSources, setDraftSources] = useState<SearchSourceCode[]>(selected);

  const key = q ? `search|${q}|${selected.join(',')}|${page}` : 'search|none';
  const { state, reload } = useAsyncResource<SearchResponse | null>(key, (signal) =>
    q ? api.searchCatalogues({ q, sources: selected.join(','), limit: LIMIT, page }, { signal }) : Promise.resolve(null),
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || draftSources.length === 0) return;
    const next = new URLSearchParams({ q: text });
    if (draftSources.length < SOURCES.length) next.set('sources', draftSources.join(','));
    setParams(next);
  }

  function goTo(nextPage: number) {
    const next = new URLSearchParams(params);
    next.set('page', String(nextPage));
    setParams(next);
  }

  const data = state.status === 'success' ? state.data : state.status === 'loading' ? state.previous : null;
  const hasMore = data?.sources.some((s) => s.hasMore) ?? false;

  return (
    <section className={styles.page} aria-labelledby="discover-title">
      <h1 id="discover-title">Discover scores</h1>
      <p className={styles.intro}>
        Search this catalogue together with IMSLP and the OpenScore Lieder corpus, including works that are not in this catalogue yet.
        Results are only shown, nothing is added to the catalogue. For deeper research, ask 007 Georgio.
      </p>
      <form className={styles.form} onSubmit={submit} role="search">
        <label htmlFor="discover-q">Title, composer or keyword</label>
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
      </form>

      {!q && <EmptyState title="Start with a search" message="For example: Erlkönig, Winterreise or Schubert." />}
      {state.status === 'error' && <ErrorState title="The search failed." error={state.error} onRetry={reload} />}
      {state.status === 'loading' && q && <LoadingState label="Searching all sources…" inline={data !== null} />}
      {data && (
        <>
          <SourceStatuses sources={data.sources} />
          {data.results.length === 0 ? (
            <EmptyState title="No results" message={`Nothing found for “${data.query}” in the selected sources.`} />
          ) : (
            <ol className={styles.results} aria-label="Search results">
              {data.results.map((result) => (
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
