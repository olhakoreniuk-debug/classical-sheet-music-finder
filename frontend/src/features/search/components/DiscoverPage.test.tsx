import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogApi } from '../../../api/catalogApi';
import type { SearchResponse } from '../../../api/types';
import { renderWithApi } from '../../../test/renderWithApi';
import { DiscoverPage } from './DiscoverPage';

const response: SearchResponse = {
  query: 'erlkönig',
  page: 1,
  limit: 10,
  results: [
    {
      source: 'imslp', title: 'Erlkönig, D.328', composer: 'Schubert, Franz', catalogueNumber: 'D.328',
      pageUrl: 'https://imslp.org/wiki/Erlk%C3%B6nig,_D.328_(Schubert,_Franz)', workId: null,
      licence: 'Varies per file; see the IMSLP page', attribution: 'IMSLP / Petrucci Music Library',
      files: [{ format: 'mxl', kind: 'notation', url: 'https://raw.githubusercontent.com/OpenScore/Lieder/main/scores/x/lc1.mxl' }],
      filesListed: false,
      alsoAt: [{ source: 'openscore-lieder', pageUrl: 'https://github.com/OpenScore/Lieder/tree/main/scores/x', workId: null }],
    },
    {
      source: 'local', title: 'Erlkönig (local)', composer: null, catalogueNumber: null, pageUrl: null, workId: 7,
      licence: null, attribution: null, files: [], filesListed: false, alsoAt: [],
    },
  ],
  sources: [
    { source: 'local', name: 'This catalogue', status: 'ok', returned: 1, hasMore: false },
    { source: 'imslp', name: 'IMSLP', status: 'ok', returned: 1, hasMore: true },
    { source: 'openscore-lieder', name: 'OpenScore Lieder', status: 'timeout', returned: 0, hasMore: false },
  ],
};

function apiWith(search = vi.fn(async () => response)) {
  return { api: { searchCatalogues: search } as unknown as CatalogApi, search };
}

describe('DiscoverPage', () => {
  it('asks for a search before calling the API', () => {
    const { api, search } = apiWith();
    renderWithApi(<DiscoverPage />, api, { initialEntry: '/discover' });
    expect(screen.getByText('Start with a search')).toBeTruthy();
    expect(search).not.toHaveBeenCalled();
  });

  it('shows results from every source with links, editable files and source problems', async () => {
    const { api, search } = apiWith();
    renderWithApi(<DiscoverPage />, api, { initialEntry: '/discover?q=erlk%C3%B6nig' });
    const results = await screen.findByRole('list', { name: 'Search results' });
    expect(search).toHaveBeenCalledWith({ q: 'erlkönig', sources: 'local,imslp,openscore-lieder,europeana,internet-archive', limit: 10, page: 1 }, expect.anything());

    const items = within(results).getAllByRole('listitem').filter((li) => li.parentElement === results);
    const imslp = items[0]!;
    const local = items[1]!;
    expect(within(imslp).getByText('IMSLP')).toBeTruthy();
    expect(within(imslp).getByRole('link', { name: 'Open on IMSLP' }).getAttribute('href')).toBe(response.results[0]!.pageUrl);
    expect(within(imslp).getByRole('link', { name: 'Open on OpenScore Lieder' })).toBeTruthy();
    expect(within(imslp).getByRole('link', { name: 'MusicXML (.mxl)' }).getAttribute('href')).toBe(response.results[0]!.files[0]!.url);
    expect(within(imslp).getByText(/PDF scores .* are listed on the IMSLP page/)).toBeTruthy();
    expect(within(local).getByRole('link', { name: 'In this catalogue' }).getAttribute('href')).toBe('/works/7');

    expect(screen.getByText('OpenScore Lieder did not answer in time.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('submits the query with the chosen sources and pages through results', async () => {
    const user = userEvent.setup();
    const { api, search } = apiWith();
    renderWithApi(<DiscoverPage />, api, { initialEntry: '/discover' });
    await user.type(screen.getByLabelText('Title, composer or keyword'), 'erlkönig');
    await user.click(screen.getByLabelText('IMSLP'));
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByRole('list', { name: 'Search results' });
    expect(search).toHaveBeenLastCalledWith({ q: 'erlkönig', sources: 'local,openscore-lieder,europeana,internet-archive', limit: 10, page: 1 }, expect.anything());

    await user.click(screen.getByRole('button', { name: 'Next' }));
    await vi.waitFor(() => expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }), expect.anything()));
  });

  it('shows an error with retry when the search fails', async () => {
    const { api } = apiWith(vi.fn(async () => { throw new Error('network'); }));
    renderWithApi(<DiscoverPage />, api, { initialEntry: '/discover?q=x' });
    expect(await screen.findByText('The search failed.')).toBeTruthy();
  });
});
