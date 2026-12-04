// SIMULATED scenarios for demonstrations (--demo). They replace a few tool
// inputs with fixtures; everything else is real. Nothing in the project is
// damaged: no file, contract, database row or source is changed.

export const DEMOS = {
  'type-mismatch': {
    task: 'tests',
    description: 'the frontend type check reports API-layer errors and the generated types are stale (fixture outputs for tsc and the types-sync check; the contract check is real)',
  },
  'external-failure': {
    task: 'integrations',
    description: 'IMSLP answers HTTP 503 (fixture for the IMSLP adapter and endpoint; the database check is real and read-only)',
  },
};

const TSC_FIXTURE = [
  "src/api/httpCatalogApi.ts(98,52): error TS2339: Property 'agent' does not exist on type 'components[\"schemas\"][\"GeorgioChatResponse\"]'.",
  "src/features/search/components/GeorgioChat.tsx(141,30): error TS2339: Property 'pending' does not exist on type 'components[\"schemas\"][\"GeorgioConversationState\"]'.",
  'Found 2 errors in 2 files.',
].join('\n');

export function demoContext(name, ctx) {
  if (name === 'type-mismatch') {
    return {
      task: DEMOS[name].task,
      ctx: {
        ...ctx,
        run: async (id) => {
          if (id === 'frontend-typecheck') return { exitCode: 2, stdout: TSC_FIXTURE, stderr: '', timedOut: false, durationMs: 1 };
          if (id === 'frontend-types-sync') return { exitCode: 1, stdout: '', stderr: 'src/api/generated/schema.ts is out of date with ../openapi.yaml. Run: npm run api:types', timedOut: false, durationMs: 1 };
          return ctx.run(id);
        },
      },
    };
  }
  // external-failure
  return {
    task: DEMOS[name].task,
    ctx: {
      ...ctx,
      createSource: (code) => (code === 'imslp'
        ? { search: async () => { throw new Error('IMSLP search returned HTTP 503'); } }
        : ctx.createSource(code)),
      fetch: async (url, init) => (String(url).startsWith('https://imslp.org/')
        ? { ok: false, status: 503, headers: new Headers({ 'content-type': 'text/html' }), text: async () => '<html>Service Unavailable</html>' }
        : ctx.fetch(url, init)),
    },
  };
}
