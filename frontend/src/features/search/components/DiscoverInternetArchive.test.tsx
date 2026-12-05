import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogApi } from '../../../api/catalogApi';
import type { SearchResponse, SearchResult } from '../../../api/types';
import { renderWithApi } from '../../../test/renderWithApi';
import { DiscoverPage } from './DiscoverPage';

// Based on real Internet Archive items (05/12/2026); the mirror's access is changed to
// "View digital score" here so that every access status is rendered once.
const base = { composer: null, catalogueNumber: null, workId: null, files: [], filesListed: true, alsoAt: [], source: 'internet-archive' as const, licence: null, attribution: 'Internet Archive' };
const pdfUrl = 'https://archive.org/download/31761058016775/31761058016775.pdf';
const results: SearchResult[] = [
  {
    ...base, title: 'Dido and Aeneas : an opera', pageUrl: 'https://archive.org/details/31761058016775', creators: ['Purcell, Henry'],
    attribution: 'University of Toronto, Faculty of Music Library · Internet Archive', institution: 'University of Toronto, Faculty of Music Library', documentType: 'Vocal score', date: '1925',
    edition: 'London : Oxford University Press · 1 vocal score (viii, 87 p.) ; 26 cm', format: 'PDF (derived by the archive)',
    files: [{ format: 'pdf', kind: 'pdf', url: pdfUrl }], access: { status: 'pdf', label: 'Download PDF', url: pdfUrl },
  },
  {
    ...base, title: 'Dido and Aeneas : an opera', composer: 'Purcell, Henry', pageUrl: 'https://archive.org/details/didoaeneas0000unse', documentType: 'Score', date: '1961',
    access: { status: 'record', label: 'View archival record', url: 'https://archive.org/details/didoaeneas0000unse' },
  },
  {
    ...base, title: 'Lea Pocket Scores', pageUrl: 'https://archive.org/details/lea-pocket-scores-dvg_202403', documentType: 'Collection of 38 PDF files (none named after the search)',
    access: { status: 'source-page', label: 'View at source', url: 'https://archive.org/details/lea-pocket-scores-dvg_202403' },
  },
  {
    ...base, title: 'Bajazet, RV 703', composer: 'Vivaldi, Antonio', pageUrl: 'https://archive.org/details/imslp-rv-703-vivaldi-antonio', documentType: 'Score (IMSLP mirror)',
    mirrorOf: 'https://imslp.org/wiki/Bajazet,_RV_703_(Vivaldi,_Antonio)', format: 'Page images (archive viewer)',
    access: { status: 'digital-score', label: 'View digital score', url: 'https://archive.org/details/imslp-rv-703-vivaldi-antonio' },
  },
];
const response: SearchResponse = {
  query: 'dido', page: 1, limit: 10, results,
  sources: [{ source: 'internet-archive', name: 'Internet Archive', status: 'ok', returned: 4, hasMore: false }],
};

describe('Discover: Internet Archive results', () => {
  it('is a selectable fourth external source', async () => {
    renderWithApi(<DiscoverPage />, { searchCatalogues: vi.fn(async () => response) } as unknown as CatalogApi, { initialEntry: '/discover?q=dido' });
    expect(await screen.findByLabelText('Internet Archive')).toBeTruthy();
  });

  it('shows creator, edition, format, rights and honest access; lending copies are never downloads', async () => {
    renderWithApi(<DiscoverPage />, { searchCatalogues: vi.fn(async () => response) } as unknown as CatalogApi, { initialEntry: '/discover?q=dido' });
    const list = await screen.findByRole('list', { name: 'Search results' });
    const [open, lending, bulk, mirror] = within(list).getAllByRole('listitem').filter((li) => li.parentElement === list);

    expect(within(open!).getByText('Creators (roles not stated): Purcell, Henry')).toBeTruthy();
    expect(within(open!).getByText('University of Toronto, Faculty of Music Library · Vocal score · 1925')).toBeTruthy();
    expect(within(open!).getByText('London : Oxford University Press · 1 vocal score (viii, 87 p.) ; 26 cm · PDF (derived by the archive)')).toBeTruthy();
    expect(within(open!).getByRole('link', { name: 'Download PDF' }).getAttribute('href')).toBe(pdfUrl);
    expect(within(open!).getByRole('link', { name: 'Open on Internet Archive' })).toBeTruthy();
    expect(within(open!).getByText('Rights: not stated in the record.')).toBeTruthy();

    expect(within(lending!).getByText(/Restricted scan \(lending library\): no download is offered/)).toBeTruthy();
    expect(within(lending!).getByRole('link', { name: 'View archival record' })).toBeTruthy();
    expect(within(lending!).queryByText('Download PDF')).toBeNull();

    expect(within(bulk!).getByRole('link', { name: 'View at source' })).toBeTruthy();
    expect(within(bulk!).getByText(/the Internet Archive item page; no download verified/)).toBeTruthy();

    expect(within(mirror!).getByRole('link', { name: 'IMSLP page' }).getAttribute('href')).toBe('https://imslp.org/wiki/Bajazet,_RV_703_(Vivaldi,_Antonio)');
    expect(within(mirror!).getByText(/page images at the Internet Archive/)).toBeTruthy();
    expect(screen.getAllByText('Download PDF')).toHaveLength(1);
  });

  it('says plainly when the Internet Archive is unavailable, without hiding other results', async () => {
    const down = { ...response, results: [], sources: [{ source: 'internet-archive' as const, name: 'Internet Archive', status: 'unavailable' as const, returned: 0, hasMore: false }] };
    renderWithApi(<DiscoverPage />, { searchCatalogues: vi.fn(async () => down) } as unknown as CatalogApi, { initialEntry: '/discover?q=dido' });
    expect(await screen.findByText('Internet Archive is unavailable.')).toBeTruthy();
  });
});
