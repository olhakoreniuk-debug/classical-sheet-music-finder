# Compare editions of a work

There is no compare tool yet (planned for Phase 2). Compare only what the sources state.

1. Call `search_scores` for the work.
2. Call `get_score_details` for the IMSLP or OpenScore Lieder row: its `versions` list the
   editions with kind (full score, vocal score, parts, arrangement), contributors (editor,
   arranger), publisher and files.
3. For Europeana and Internet Archive rows, use `edition`, `date`, `documentType` and
   `institution` from the search row; call `get_score_access` for format and rights.
4. Build a table: edition, kind, publisher, editor or arranger, date, format, access, rights.
   Leave a cell empty when the source does not state it. Never guess a year or publisher.
5. Do not call an edition "original", "urtext" or "first" unless the source says so.
