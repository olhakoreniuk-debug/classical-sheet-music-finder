# Find a classical score

Use the Classical Sheet Music MCP tools to find a score for the request below.
Use only what the tools return. Never invent works, editions, composers, files or links.

1. Work out the composer and the work title from the request. Keep the original title
   (for example "Le nozze di Figaro"); an English title can be tried as a second search.
2. Call `search_scores` with title and composer words, for example `query: "Le nozze di Figaro Mozart"`.
   Do not put words such as "find", "score" or "please" in the query.
3. Keep only rows that are the requested work. A row with a different title, an overture,
   a single aria or an anthology is not the whole work: say what it is.
   `composer` is set only when the source states it; `creators` are names without roles.
4. For a promising row, call `get_score_details` with its `ref` (IMSLP and OpenScore Lieder).
5. Call `get_score_access` with the same `ref` to learn how it can be opened.
6. Answer with: title, composer, source, catalogue number, the access status and its link,
   and the rights statement. Say clearly what is not known.
7. If nothing matches, say so. Zero results is a valid answer.
