import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogApi } from '../../../api/catalogApi';
import type { SearchResponse, SearchResult } from '../../../api/types';
import { renderWithApi } from '../../../test/renderWithApi';
import { DiscoverPage } from './DiscoverPage';

const base = { composer: null, catalogueNumber: null, workId: null, files: [], filesListed: true, alsoAt: [], source: 'europeana' as const, attribution: 'Bavarian State Library · via German Digital Library · Europeana' };
const results: SearchResult[] = [
  { ...base, title: 'Il Bajazet, Excerpts', pageUrl: 'https://www.europeana.eu/item/1493/item_A', creators: ['Agostino Piovene', 'Andrea Bernasconi'], institution: 'Bavarian State Library', documentType: 'Music manuscript', date: '1754', licence: 'CC BY-NC-SA (http://creativecommons.org/licenses/by-nc-sa/4.0/)', access: { status: 'digital-score', label: 'View digital score', url: 'http://mdz-nbn-resolving.de/urn:nbn:de:bvb:12-bsb00107174-8' } },
  { ...base, title: 'L\'Orfeo', pageUrl: 'https://www.europeana.eu/item/2/item_B', institution: 'National Central Library of Rome', documentType: 'Printed or notated score', licence: null, access: { status: 'record', label: 'View archival record', url: 'https://www.europeana.eu/item/2/item_B' } },
  { ...base, title: 'Dido and Aeneas', pageUrl: 'https://www.europeana.eu/item/3/item_C', institution: 'Some Library', documentType: 'Vocal score', licence: 'Public Domain Mark (http://creativecommons.org/publicdomain/mark/1.0/)', files: [{ format: 'pdf', kind: 'pdf', url: 'https://example.org/dido.pdf' }], access: { status: 'pdf', label: 'Download PDF', url: 'https://example.org/dido.pdf' } },
];
const response: SearchResponse = {
  query: 'opera', page: 1, limit: 10, results,
  sources: [{ source: 'europeana', name: 'Europeana', status: 'ok', returned: 3, hasMore: false }, { source: 'imslp', name: 'IMSLP', status: 'ok', returned: 0, hasMore: false }],
};

describe('Discover: Europeana results', () => {
  it('shows institution, document type, rights and honest access labels (Download PDF only for a reported PDF)', async () => {
    renderWithApi(<DiscoverPage />, { searchCatalogues: vi.fn(async () => response) } as unknown as CatalogApi, { initialEntry: '/discover?q=opera' });
    const list = await screen.findByRole('list', { name: 'Search results' });
    const [bajazet, orfeo, dido] = within(list).getAllByRole('listitem').filter((li) => li.parentElement === list);
    expect(within(bajazet!).getByText('Creators (roles not stated): Agostino Piovene; Andrea Bernasconi')).toBeTruthy();
    expect(within(bajazet!).getByText('Bavarian State Library · Music manuscript · 1754')).toBeTruthy();
    expect(within(bajazet!).getByRole('link', { name: 'View digital score' }).getAttribute('href')).toBe('http://mdz-nbn-resolving.de/urn:nbn:de:bvb:12-bsb00107174-8');
    expect(within(bajazet!).getByRole('link', { name: 'Open on Europeana' })).toBeTruthy();
    expect(within(bajazet!).queryByText('Download PDF')).toBeNull();
    expect(within(bajazet!).getByText(/CC BY-NC-SA/)).toBeTruthy();

    expect(within(orfeo!).getByText(/Archival record only: no digital notation is available online/)).toBeTruthy();
    expect(within(orfeo!).queryByText('Download PDF')).toBeNull();
    expect(within(orfeo!).queryByText('View digital score')).toBeNull();

    expect(within(dido!).getByRole('link', { name: 'Download PDF' }).getAttribute('href')).toBe('https://example.org/dido.pdf');
    expect(screen.getAllByText('Download PDF')).toHaveLength(1);
  });

  it('says plainly when Europeana is not configured on the server', async () => {
    const notConfigured = { ...response, results: [], sources: [{ source: 'europeana' as const, name: 'Europeana', status: 'not-configured' as const, returned: 0, hasMore: false }] };
    renderWithApi(<DiscoverPage />, { searchCatalogues: vi.fn(async () => notConfigured) } as unknown as CatalogApi, { initialEntry: '/discover?q=opera' });
    expect(await screen.findByText('Europeana is not configured on this server.')).toBeTruthy();
    expect(screen.getByLabelText('Europeana')).toBeTruthy();
  });
});
