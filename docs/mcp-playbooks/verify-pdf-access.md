# Verify PDF access

1. Call `get_score_access` with the row's `ref`.
2. Read `access.status`:
   - `pdf`: the source's metadata lists a PDF; `access.url` is that file. `pdfOrigin` says
     whether it is the original upload or a PDF derived by the archive. The server did not
     open the file.
   - `digital-score`: page images or notation files can be opened, but no verified PDF.
   - `source-page`: only the source page; on IMSLP the PDFs and their licences are listed
     there, per file.
   - `record`: a catalogue or archival record only, or a restricted (lending-library) scan.
     It is never a download.
3. Report `rights` exactly. If it is null, say "rights not stated in the record".
4. Report every entry in `restrictions` and `limitations`.
5. Never turn a source page or a record into a download link, and never build a URL yourself.
