// Results of 007 Georgio's deep search. Shows only what the sources state
// (with evidence), marks calculated values as calculated and unknowns as unknown.
import type { GeorgioResult, GeorgioSearchResponse, WorkRecord } from '../../../api/types';
import styles from './DiscoverPage.module.css';

const MATCH_LABEL: Record<GeorgioResult['matchType'], string> = {
  work: 'Matching work',
  part: 'Contains the requested piece',
  mention: 'Mentioned in the source notes',
  'search-hit': 'Catalogue search hit',
  'search-hit-without-details': 'Catalogue search hit (details not read)',
};
const SOURCE_LABEL: Record<string, string> = { local: 'This catalogue', imslp: 'IMSLP', 'openscore-lieder': 'OpenScore Lieder' };
const RELATION_LABEL: Record<string, string> = { 'borrows-from': 'Borrows from', 'reused-in': 'Reused in', collection: 'Part of the collection', related: 'Related' };
const unknown = <em className={styles.unknown}>unknown</em>;
/** Vocabulary ids -> readable labels ("early-20th-century" -> "Early 20th century"). */
const LABELS: Record<string, string> = { 'art-song': 'Art song', 'concert-aria': 'Concert aria', 'choral-work': 'Choral work', satb: 'SATB', ssa: 'SSA', ssaa: 'SSAA', ttbb: 'TTBB' };
export const readable = (id: string) => LABELS[id] ?? id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
const STOP_LABEL: Record<string, string> = {
  success: 'found what was asked', 'no-more-actions': 'nothing more to check', 'step-limit': 'step limit reached',
  'time-budget': 'time budget used', 'needs-input': 'needs a more specific request',
};

function AgentSteps({ agent }: { agent: GeorgioSearchResponse['agent'] }) {
  return (
    <details className={styles.steps} open>
      <summary>Georgio's steps ({agent.steps.length} of max {agent.maxSteps}), stopped: {STOP_LABEL[agent.stopReason] ?? agent.stopReason}</summary>
      <ol>
        {agent.steps.map((s) => (
          <li key={s.step}>
            <strong>{s.tool.replace(/_/g, ' ')}</strong>{' '}
            <span className={styles.note}>({(s.durationMs / 1000).toFixed(1)} s)</span>
            <br />
            {s.reason}
            <br />
            <span className={styles.note}>→ {s.observation}</span>
          </li>
        ))}
      </ol>
      {agent.stopNote && <p className={styles.note}>{agent.stopNote}</p>}
    </details>
  );
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value ?? unknown}</dd>
    </>
  );
}

function Details({ record }: { record: WorkRecord }) {
  const arrangements = record.versions.filter((v) => v.kind === 'arrangement');
  const editions = record.versions.filter((v) => v.kind !== 'arrangement');
  return (
    <>
      <dl className={styles.facts}>
        {record.attributionNote && <Fact label="Attribution" value={record.attributionNote} />}
        <Fact label="Catalogue number" value={record.catalogueNumber} />
        <Fact label="Genre" value={record.genres.length ? record.genres.map(readable).join(', ') : null} />
        <Fact label="Period" value={record.period ? readable(record.period) : null} />
        <Fact label="Instrumentation" value={record.instrumentation} />
        <Fact label="Key" value={record.key ? `${record.key.label} (${record.key.basis})` : null} />
        <Fact label="Language" value={record.language} />
        {record.structure && <Fact label="Structure" value={record.structure} />}
        {record.firstPerformance && <Fact label="First performance" value={record.firstPerformance} />}
        {record.contributors.length > 0 && <Fact label="Contributors" value={record.contributors.map((c) => `${c.name} (${c.role})`).join('; ')} />}
      </dl>
      {record.relatedWorks.length > 0 && (
        <div>
          <h4 className={styles.subhead}>Related works (as stated by the source)</h4>
          <ul className={styles.plain}>
            {record.relatedWorks.map((w) => (
              <li key={`${w.relation}-${w.title}`}>
                {RELATION_LABEL[w.relation] ?? w.relation}:{' '}
                {w.pageUrl ? <a href={w.pageUrl} target="_blank" rel="noopener noreferrer">{w.title}</a> : w.title}
                {w.composer && ` (${w.composer})`}
                {w.foundInResults && ' · also in these results'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {record.parts.length > 0 && (
        <details>
          <summary>Known parts ({record.parts.length}, from the source page)</summary>
          <ul className={styles.plain}>
            {record.parts.map((p) => (
              <li key={p.title}>
                {p.kind && `${p.kind}: `}{p.title}{p.character && ` (${p.character})`}{p.location && `, ${p.location}`}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(arrangements.length > 0 || editions.length > 0) && (
        <details>
          <summary>Editions and arrangements ({record.versions.length})</summary>
          <ul className={styles.plain}>
            {[...arrangements, ...editions].map((v, i) => (
              <li key={i}>
                <strong>{v.kind}</strong>
                {v.part && ` · ${v.part}`}
                {v.label && ` · ${v.label}`}
                {v.contributors.length > 0 && ` · ${v.contributors.map((c) => `${c.role}: ${c.name}`).join(', ')}`}
                {v.files.length > 0 && ` · ${[...new Set(v.files.map((f) => f.format === 'other' ? f.kind : f.format.toUpperCase()))].join(', ')}`}
                {v.keyNote && <span className={styles.note}> · “{v.keyNote}”</span>}
                {v.copyright && <span className={styles.note}> · {v.copyright}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function ResultCard({ result }: { result: GeorgioResult }) {
  return (
    <li className={styles.result}>
      <div className={styles.head}>
        <h3 className={styles.title}>{result.title}</h3>
        <span className={styles.badge}>{SOURCE_LABEL[result.source] ?? result.source}</span>
      </div>
      <p className={styles.meta}>
        {result.composer ?? 'Composer unknown'} · <span className={styles.matchType}>{MATCH_LABEL[result.matchType]}</span>
      </p>
      {result.matchedParts.map((p) => (
        <p key={p.title} className={styles.found}>
          Found inside: {p.kind ?? 'part'} “{p.title}”{p.character && ` (${p.character})`}{p.location && `, ${p.location}`}
          {p.verified ? ' · stated by the source' : ' · inferred'}
        </p>
      ))}
      {result.mentions.map((m) => (
        <blockquote key={m.excerpt} className={styles.quote}>
          {m.excerpt}
          <footer>{m.field}</footer>
        </blockquote>
      ))}
      {result.criteria.length > 0 && (
        <ul className={styles.criteria} aria-label="Requested criteria">
          {result.criteria.map((c) => (
            <li key={c.criterion} className={styles[c.status]}>
              {c.criterion}: {c.status}{c.basis === 'calculated' && ' (calculated)'}
            </li>
          ))}
        </ul>
      )}
      {result.details && <Details record={result.details} />}
      {result.calculated && (
        <p className={styles.note}>
          Calculated from MusicXML: key signature {result.calculated.keySignatures.map((k) => k.label).join(', ') || 'unknown'}
          {result.calculated.parts.filter((p) => p.vocal && p.range).map((p) => ` · vocal range ${p.range!.lowest}–${p.range!.highest}`)}
          . {result.calculated.caveat}
        </p>
      )}
      <ul className={styles.links}>
        {result.pageUrl && <li><a href={result.pageUrl} target="_blank" rel="noopener noreferrer">Open on {SOURCE_LABEL[result.source] ?? result.source}</a></li>}
        {result.files.filter((f) => f.kind === 'notation').map((f) => (
          <li key={f.url}><a href={f.url} rel="noopener noreferrer" download>{f.format.toUpperCase()}</a></li>
        ))}
      </ul>
      {(result.licence || result.attribution) && <p className={styles.licence}>{[result.licence, result.attribution].filter(Boolean).join(' · ')}</p>}
    </li>
  );
}

export function GeorgioResults({ data }: { data: GeorgioSearchResponse }) {
  const i = data.interpretation;
  const understood = [
    i.title && `title “${i.title}”`, i.composer && `composer ${i.composer}`, i.catalogueNumber && `catalogue no. ${i.catalogueNumber}`,
    i.contributor && `${i.contributor.role} ${i.contributor.name}`, ...[...(i.genres ?? []), ...(i.voices ?? []), ...(i.instruments ?? []),
    ...(i.periods ?? []), ...(i.versionKinds ?? [])].map(readable), i.key?.label, i.aCappella && 'a cappella',
  ].filter(Boolean);
  return (
    <>
      <p className={styles.statuses}>
        Georgio understood: {understood.length ? understood.join(' · ') : 'free text'}
        {i.searchText && <> · searched for “{i.searchText}”</>}
      </p>
      {data.sources.filter((s) => s.status !== 'ok' && s.status !== 'skipped').map((s) => (
        <p key={s.source} role="status" className={styles.warning}>{s.name}: {s.status}.</p>
      ))}
      {data.notes.map((n) => <p key={n} className={styles.note}>{n}</p>)}
      <AgentSteps agent={data.agent} />
      {data.results.length > 0 && (
        <ol className={styles.results} aria-label="Deep search results">
          {data.results.map((r) => <ResultCard key={`${r.source}-${r.pageUrl ?? r.workId ?? r.title}`} result={r} />)}
        </ol>
      )}
    </>
  );
}
