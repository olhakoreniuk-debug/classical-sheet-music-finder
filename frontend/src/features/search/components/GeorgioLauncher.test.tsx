import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { CatalogApi } from '../../../api/catalogApi';
import type { GeorgioChatResponse } from '../../../api/types';
import { ApiProvider } from '../../../app/ApiContext';
import { Layout } from '../../../app/Layout';
import { GeorgioLauncher } from './GeorgioLauncher';

const constraints = { title: 'Sposa son disprezzata', workTitle: null, composer: null, catalogueNumber: null, genres: [], voices: [], periods: [], instruments: [], character: [], language: null, key: null, difficulty: null, versionKind: null, freeScoresOnly: false };
const answer: GeorgioChatResponse = {
  reply: 'I found 2 results.', highlights: [], clarification: null, notes: [], results: [], agent: null,
  understoodBy: 'rules', languageModel: { model: null, status: 'not-configured' }, constraints, changes: ['title'],
  state: { constraints, lastResults: [], history: [], asked: [] },
};

function api(): CatalogApi {
  return {
    georgioChat: vi.fn(async () => answer),
    listSources: vi.fn(async () => ({ data: [] })),
    listWorks: vi.fn(async () => ({ data: [], page: { limit: 20, offset: 0, total: 0 }, links: { self: '', next: null, prev: null } })),
    searchCatalogues: vi.fn(), georgioSearch: vi.fn(), getWork: vi.fn(), createWork: vi.fn(),
  } as unknown as CatalogApi;
}

beforeEach(() => sessionStorage.clear());

describe('Georgio everywhere (layout)', () => {
  it('is in the shared layout on every page, and the conversation survives navigation', async () => {
    const user = userEvent.setup();
    render(
      <ApiProvider api={api()} isDemo={false}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<p>Home page</p>} />
              <Route path="works" element={<p>Browse page</p>} />
              <Route path="discover" element={<p>Discover page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ApiProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Ask 007 Georgio' }));
    await user.type(screen.getByLabelText('Message to Georgio'), 'Sposa son disprezzata{Enter}');
    expect(await screen.findByText('I found 2 results.')).toBeTruthy();

    await user.click(screen.getByRole('link', { name: 'Browse' }));
    expect(screen.getByText('Browse page')).toBeTruthy();
    expect(screen.getAllByRole('dialog', { name: '007 Georgio' })).toHaveLength(1);
    expect(screen.getByText('I found 2 results.')).toBeTruthy();
    expect(screen.getByText('Sposa son disprezzata', { selector: 'p' })).toBeTruthy();
  });
});

describe('proactive Deep Search suggestion', () => {
  const renderLauncher = (delay = 20) => render(<ApiProvider api={api()} isDemo={false}><GeorgioLauncher hintDelayMs={delay} /></ApiProvider>);

  it('appears after a short delay, opens the chat on request, and is not shown again this session', async () => {
    const user = userEvent.setup();
    const first = renderLauncher();
    expect(screen.queryByText(/I can help with Deep Search/)).toBeNull();
    expect(await screen.findByText('Looking for a particular score? I can help with Deep Search!')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ask Georgio' }));
    expect(screen.getByRole('dialog', { name: '007 Georgio' })).toBeTruthy();
    expect(screen.queryByText(/I can help with Deep Search/)).toBeNull();
    first.unmount();

    sessionStorage.setItem('georgio-open', '0');
    renderLauncher();
    await new Promise((r) => setTimeout(r, 60));
    expect(screen.queryByText(/I can help with Deep Search/)).toBeNull();
  });

  it('can be dismissed, and is not shown during an existing conversation', async () => {
    const user = userEvent.setup();
    const first = renderLauncher();
    await user.click(await screen.findByRole('button', { name: 'Dismiss the suggestion' }));
    expect(screen.queryByText(/I can help with Deep Search/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Ask 007 Georgio' })).toBeTruthy();
    first.unmount();

    sessionStorage.clear();
    sessionStorage.setItem('georgio-conversation', JSON.stringify({ messages: [{ id: 1, role: 'user', text: 'hi' }] }));
    renderLauncher();
    await new Promise((r) => setTimeout(r, 60));
    await waitFor(() => expect(screen.queryByText(/I can help with Deep Search/)).toBeNull());
  });
});
