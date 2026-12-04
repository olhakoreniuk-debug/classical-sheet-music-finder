import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogApi } from '../../../api/catalogApi';
import type { GeorgioChatResponse, GeorgioProgress } from '../../../api/types';
import { renderWithApi } from '../../../test/renderWithApi';
import { DiscoverPage } from './DiscoverPage';
import { GeorgioLauncher } from './GeorgioLauncher';

const constraints = { title: null, workTitle: null, composer: null, catalogueNumber: null, genres: ['aria'], voices: ['soprano'], periods: ['baroque'], instruments: [], character: [], language: null, key: null, difficulty: null, versionKind: null, freeScoresOnly: false };
const state = { constraints, lastResults: [{ ref: 1, title: 'Bajazet/Il Tamerlano, RV 703', composer: 'Vivaldi, Antonio', source: 'imslp' as const, pageUrl: 'https://imslp.org/wiki/Bajazet', workId: null }], history: [], asked: [] };
const reply = (over: Partial<GeorgioChatResponse> = {}): GeorgioChatResponse => ({
  reply: 'I found 1 result.\n1. Bajazet/Il Tamerlano, RV 703 (Vivaldi, Antonio): contains the aria "Sposa son disprezzata" (Irene).',
  highlights: [], clarification: null, notes: ['The sources do not rate difficulty, so Georgio cannot filter by it.'],
  results: [{
    source: 'imslp', title: 'Bajazet/Il Tamerlano, RV 703', composer: 'Vivaldi, Antonio', catalogueNumber: 'RV 703', pageUrl: 'https://imslp.org/wiki/Bajazet', workId: null,
    licence: null, attribution: 'IMSLP', files: [], filesListed: false, alsoAt: [], matchType: 'part',
    matchedParts: [{ title: 'Sposa son disprezzata', kind: 'aria', character: 'Irene', location: null, verified: true, evidence: [] }],
    mentions: [], criteria: [{ criterion: 'genre: aria', status: 'match', basis: 'catalogue' }], details: null, calculated: null,
  }],
  agent: { steps: [{ step: 1, tool: 'search_scores', input: { query: 'Aria' }, reason: 'Start with the request as asked.', observation: '1 result(s)', durationMs: 900 }], stopReason: 'success', stopNote: null, maxSteps: 6, timeBudgetMs: 45000 },
  understoodBy: 'rules', languageModel: { model: null, status: 'not-configured' }, constraints, changes: ['genres'], state, ...over,
});

beforeEach(() => sessionStorage.clear());

/** Renders Discover and opens Georgio's floating chat window. */
async function setup(chat: CatalogApi['georgioChat'], user = userEvent.setup()) {
  const api = { georgioChat: vi.fn(chat), searchCatalogues: vi.fn(), georgioSearch: vi.fn() } as unknown as CatalogApi;
  renderWithApi(<><DiscoverPage /><GeorgioLauncher hintDelayMs={60_000} /></>, api, { initialEntry: '/discover' });
  await user.click(screen.getByRole('button', { name: 'Ask 007 Georgio' }));
  return api.georgioChat as ReturnType<typeof vi.fn>;
}

describe('Ask 007 Georgio (floating chat)', () => {
  it('sends with Enter, shows real progress, the answer, compact results, limits and research steps', async () => {
    const user = userEvent.setup();
    let release: (r: GeorgioChatResponse) => void = () => {};
    const chat = await setup(async (_body, options) => {
      options?.onProgress?.({ stage: 'understanding', detail: null } as GeorgioProgress);
      options?.onProgress?.({ stage: 'searching', detail: 'Start with the request as asked.' } as GeorgioProgress);
      return new Promise<GeorgioChatResponse>((resolve) => { release = resolve; });
    }, user);
    expect(screen.getByRole('dialog', { name: '007 Georgio' })).toBeTruthy();
    await user.type(screen.getByLabelText('Message to Georgio'), 'A Baroque aria for soprano{Enter}');

    const activity = await screen.findByRole('list', { name: 'What Georgio is doing' });
    expect(within(activity).getByText('Understanding your request')).toBeTruthy();
    expect(within(activity).getByText('Searching music sources…')).toBeTruthy();
    expect(chat).toHaveBeenCalledWith({ message: 'A Baroque aria for soprano' }, expect.anything());

    release(reply());
    const log = screen.getByRole('list', { name: 'Conversation with 007 Georgio' });
    expect(await within(log).findByText(/contains the aria "Sposa son disprezzata"/)).toBeTruthy();
    expect(within(log).getByText('A Baroque aria for soprano')).toBeTruthy();
    expect(within(log).getByText(/Looking for: Aria · Soprano · Baroque/)).toBeTruthy();
    expect(within(log).getByText(/understood with built-in rules/)).toBeTruthy();
    expect(within(log).getByText(/do not rate difficulty/)).toBeTruthy();
    const results = within(log).getByRole('list', { name: "Georgio's results" });
    expect(within(results).getByText('Contains the aria “Sposa son disprezzata” (Irene)')).toBeTruthy();
    expect(within(results).getByRole('link', { name: 'Open on IMSLP' }).getAttribute('href')).toBe('https://imslp.org/wiki/Bajazet');
    expect(within(log).getByText(/Georgio's research steps \(1 of max 6\)/)).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'What Georgio is doing' })).toBeNull();
  });

  it('sends the conversation state back with a follow-up (context); New conversation clears it', async () => {
    const user = userEvent.setup();
    const chat = await setup(async () => reply(), user);
    await user.type(screen.getByLabelText('Message to Georgio'), 'A Baroque aria for soprano{Enter}');
    await screen.findByText(/Looking for/);
    await user.type(screen.getByLabelText('Message to Georgio'), 'Something more dramatic{Enter}');
    await waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
    expect(chat.mock.calls[1]![0]).toEqual({ message: 'Something more dramatic', state });

    await user.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(screen.queryByText('Something more dramatic')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Sposa son disprezzata/ }));
    await waitFor(() => expect(chat).toHaveBeenCalledTimes(3));
    expect(chat.mock.calls[2]![0]).toEqual({ message: 'Where does the aria “Sposa son disprezzata” come from?' });
  });

  it('offers clarification answers as buttons; Shift+Enter keeps typing', async () => {
    const user = userEvent.setup();
    const chat = await setup(async () => reply({ results: [], agent: null, clarification: { question: 'Which of the earlier results do you mean?', options: ['1. Bajazet', '2. Merope'], blocking: true } }), user);
    await user.type(screen.getByLabelText('Message to Georgio'), 'Find the original score{Shift>}{Enter}{/Shift}please');
    expect(chat).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: '2. Merope' }));
    await waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
    expect(chat.mock.calls[1]![0]).toMatchObject({ message: '2. Merope' });
  });

  it('reports a failure as Georgio\'s message without losing the conversation', async () => {
    const user = userEvent.setup();
    await setup(async () => { throw new Error('boom'); }, user);
    await user.type(screen.getByLabelText('Message to Georgio'), 'hello{Enter}');
    expect(await screen.findByText(/Sorry, I could not finish/)).toBeTruthy();
    expect(screen.getByText('hello')).toBeTruthy();
  });

  it('floats over the normal search page; Escape closes it and returns focus to the button', async () => {
    const user = userEvent.setup();
    await setup(async () => reply(), user);
    expect(screen.getByLabelText('Title, composer or keyword')).toBeTruthy();
    expect(screen.queryByText(/Deep search/)).toBeNull();
    expect(document.activeElement?.id).toBe('georgio-input');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Ask 007 Georgio' }));
  });
});
