# Find a vocal score

A vocal score has the voices with the orchestra reduced to piano. It is not the full
(orchestral) score and not a libretto.

1. Identify the composer and the work title.
2. Call `search_scores` with title and composer words (for example "Le nozze di Figaro Mozart").
3. Review exact and alternative-title matches ("Le nozze di Figaro", "Figaros Hochzeit",
   "The Marriage of Figaro").
4. For IMSLP and OpenScore Lieder rows, call `get_score_details`: look in `versions` for
   kind `vocal-score`. Do not call a full score or a set of parts a vocal score.
5. For Europeana and Internet Archive rows, `documentType` says "Vocal score" only when the
   record says so. "Score collection or anthology (contents not verified)" is not confirmed
   to contain the work.
6. Call `get_score_access` for the chosen row.
7. Return the verified source links and rights. Label anything unverified as unverified.
