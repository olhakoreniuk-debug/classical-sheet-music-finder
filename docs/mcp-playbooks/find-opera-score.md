# Find an opera score

1. Identify the composer and the opera (original title first; catalogue numbers such as
   K.492 or HWV 17 help).
2. Call `search_scores` with title and composer words.
3. Separate the whole opera from parts of it: an overture, a single aria or a scene is not
   the opera. Say which one each row is.
4. Call `get_score_details` (IMSLP, OpenScore Lieder) to see the editions: full score,
   vocal score, parts, arrangements. Different editions stay separate; a historical edition
   is not necessarily the first edition.
5. Call `get_score_access` for the rows you recommend.
6. Answer with the opera's catalogue number, the editions found, their access status and
   rights. Do not invent editions or links.
