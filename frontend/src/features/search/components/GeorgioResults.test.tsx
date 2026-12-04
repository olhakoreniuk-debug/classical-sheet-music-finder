import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogApi } from '../../../api/catalogApi';
import type { GeorgioSearchResponse, WorkRecord } from '../../../api/types';
import { renderWithApi } from '../../../test/renderWithApi';
import { DiscoverPage } from './DiscoverPage';

const ev = (field: string, excerpt: string) => ({ source: 'imslp', url: 'https://imslp.org/wiki/X', field, excerpt });
const bajazet: WorkRecord = {
  source: 'imslp', title: 'Bajazet/Il Tamerlano, RV 703', alternativeTitles: [], composer: 'Vivaldi, Antonio',
  attributionNote: 'This is a pasticcio by Antonio Vivaldi with music by Riccardo Broschi, Geminiano Giacomelli and Johann Adolph Hasse.',
  catalogueNumber: 'RV 703', genres: ['opera', 'pasticcio'], instruments: ['voice', 'orchestra'], instrumentation: 'voices, orchestra',
  period: 'baroque', language: 'Italian', key: null, firstPerformance: '1735 Carnival', compositionDate: null,
  contributors: [{ name: 'Agostino Piovene', role: 'librettist' }], structure: '3 Acts',
  parts: [{ title: 'Sposa son disprezzata', kind: 'aria', character: 'Irene', location: null, verified: true, evidence: [ev('Section heading', 'Aria (Irene): Sposa son disprezzata')] }],
  versions: [{ kind: 'arrangement', label: 'For Cello and Piano (Cellofun.eu)', part: 'Aria (Irene): Sposa Son Disprezzata', contributors: [{ name: 'Cellofun.eu', role: 'arranger' }], files: [{ name: 'a.pdf', format: 'pdf', kind: 'pdf', url: null }], keyNote: 'In the original key.', publisher: null, copyright: null, notes: null }],
  relatedWorks: [{ title: 'Merope', composer: 'Giacomelli, Geminiano', pageUrl: 'https://imslp.org/wiki/Merope_(Giacomelli,_Geminiano)', relation: 'borrows-from', evidence: [], foundInResults: { title: 'Merope', pageUrl: null, source: 'imslp' } }],
  pageUrl: 'https://imslp.org/wiki/Bajazet/Il_Tamerlano,_RV_703_(Vivaldi,_Antonio)', evidence: [],
};
const response: GeorgioSearchResponse = {
  query: 'Sposa son disprezzata',
  interpretation: { searchText: 'sposa son disprezzata', title: null, keywords: ['sposa', 'son', 'disprezzata'], composer: null, contributor: null, catalogueNumber: null, genres: [], voices: ['soprano'], instruments: [], periods: [], versionKinds: [], key: null, aCappella: false },
  results: [{
    source: 'imslp', title: bajazet.title, composer: bajazet.composer, catalogueNumber: 'RV 703', pageUrl: bajazet.pageUrl, workId: null,
    licence: null, attribution: 'IMSLP', files: [], filesListed: false, alsoAt: [],
    matchType: 'part', matchedParts: bajazet.parts, mentions: [], details: bajazet, calculated: null,
    criteria: [{ criterion: 'voice: Soprano', status: 'unknown', basis: null }],
  }],
  sources: [{ source: 'imslp', name: 'IMSLP', status: 'ok', returned: 1, hasMore: false }, { source: 'openscore-lieder', name: 'OpenScore Lieder', status: 'timeout', returned: 0, hasMore: false }],
  notes: ['Some results are works that contain the requested piece (for example an aria inside an opera).'],
  agent: {
    steps: [{ step: 1, tool: 'search_scores', input: { query: 'Sposa son disprezzata' }, reason: 'Start with the request as asked.', observation: '2 result(s): Bajazet (part); Merope (mention)', durationMs: 6100 }],
    stopReason: 'success', stopNote: 'Found the requested work or the work that contains it, with details; nothing left to verify.', maxSteps: 6, timeBudgetMs: 45000,
  },
};

describe('Discover: deep search (007 Georgio)', () => {
  it('shows the parent work, the found aria, stated facts, unknowns and source problems', async () => {
    const georgioSearch = vi.fn(async () => response);
    renderWithApi(<DiscoverPage />, { georgioSearch } as unknown as CatalogApi, { initialEntry: '/discover?q=Sposa%20son%20disprezzata&mode=deep&voice=soprano' });
    const results = await screen.findByRole('list', { name: 'Deep search results' });
    expect(georgioSearch).toHaveBeenCalledWith({ q: 'Sposa son disprezzata', sources: 'local,imslp,openscore-lieder', voice: 'soprano' }, expect.anything());
    const card = within(results).getAllByRole('listitem')[0]!;
    expect(within(card).getByText('Contains the requested piece')).toBeTruthy();
    expect(within(card).getByText(/Found inside: aria “Sposa son disprezzata” \(Irene\) · stated by the source/)).toBeTruthy();
    expect(within(card).getByText(/pasticcio by Antonio Vivaldi/)).toBeTruthy();
    expect(within(card).getByText('voice: Soprano: unknown')).toBeTruthy();
    expect(within(card).getAllByText('unknown').length).toBeGreaterThan(0);
    expect(within(card).getByText(/Borrows from/)).toBeTruthy();
    expect(within(card).getByText(/arranger: Cellofun.eu/)).toBeTruthy();
    expect(screen.getByText('OpenScore Lieder: timeout.')).toBeTruthy();
    expect(screen.getByText(/Georgio understood: Soprano/)).toBeTruthy();
    expect(screen.getByText(/Georgio's steps \(1 of max 6\), stopped: found what was asked/)).toBeTruthy();
    expect(screen.getByText('Start with the request as asked.', { exact: false })).toBeTruthy();
    expect(within(card).getByText('Baroque')).toBeTruthy();
  });

  it('switches to deep mode with filters from the form', async () => {
    const user = userEvent.setup();
    const georgioSearch = vi.fn(async () => response);
    renderWithApi(<DiscoverPage />, { georgioSearch } as unknown as CatalogApi, { initialEntry: '/discover' });
    await user.click(screen.getByLabelText('Deep search: 007 Georgio'));
    await user.type(screen.getByRole('searchbox'), 'Sposa son disprezzata');
    await user.selectOptions(screen.getByLabelText('Period'), 'baroque');
    await user.type(screen.getByLabelText('Key'), 'D minor');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByRole('list', { name: 'Deep search results' });
    expect(georgioSearch).toHaveBeenLastCalledWith({ q: 'Sposa son disprezzata', sources: 'local,imslp,openscore-lieder', period: 'baroque', key: 'D minor' }, expect.anything());
  });
});
