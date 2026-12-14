# File reading

Read a regular file on Linux without using the shell. Pi exposes
`harmony_read` for text and `harmony_view` for attachments. Direct clients
can use `read.file` or the connection-local reviewed routes.

- [Read a page](#readfile)
- [Review a protected read](#review-operations)
- [Workspace boundary](#workspace-boundary)
- [Reviewed delivery](#reviewed-delivery)

## `read.file`

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `path` | string | yes | — | Relative regular file path, up to 4,096 UTF-8 bytes. |
| `offset` | integer | no | `1` | Text line, one-based or negative from the end. Nonzero, within ±16,777,216. |
| `limit` | integer | no | `2000` | Text lines per page, 1–2,000; the byte cap can end a page earlier. |
| `line_byte_offset` | integer | for same-line continuation | — | UTF-8 byte offset within the line specified by a positive `offset`. |
| `page` | integer | no | `1` | PDF page, one-based, at most 1,000,000 and within the document. |
| `view` | string | no | auto-detect | `"text"` or `"image"`. Do not combine with `pdf_mode`. Pi sets this via the chosen tool. |
| `pdf_mode` | string | no | `"text"` | Legacy PDF selector when `view` is absent: `"text"` or `"image"`. |
| `byte_offset` | integer | for image continuation | — | Previous response's positive `next_byte_offset`. Use it together with `revision`. |
| `revision` | string | for image continuation | — | Exact image revision from the previous response. |

```jsonl
{"id":"readme","version":1,"operation":"read.file","params":{"path":"README.md","limit":12}}
```

### Text and DOCX

Plain text must be UTF-8 and at most 16 MiB. Harmony strips the leading
BOM and preserves line endings and the final newline in JSONL `content`.
Pi adds reference line numbers. Read the next one-based line from `next`;
null means the end. A requested positive line past EOF is rejected.

Pages contain up to 8 KiB of source text. A long line may return
`oversized` with its line number, total size, an excerpt and
`next_line_byte_offset`. Continue that line using its line number as
`offset` and the returned byte offset as `line_byte_offset`. Join the
excerpts to recover its exact bytes. Using the ordinary `next` instead
skips the rest of the long line.

DOCX returns `docx_text`: body paragraphs, text in links, breaks and table
cells in reading order. It reads the package relationships and main Word
part without extracting files to disk or opening external references.
Limits are 16 MiB compressed, 2,048 ZIP entries and 4 MiB for the main XML.
Directly hidden runs are omitted, but inherited style visibility is not
resolved. It is not a redaction or layout tool. Images, comments, headers,
footers, footnotes, encrypted archives, DOC and DOCM are not supported.

### Raster images, SVG and PDF

| Format | Text view | Visual view |
| --- | --- | --- |
| PNG, JPEG, GIF, WebP | Not supported | Header-detected raster bytes, unchanged, up to 2 MiB. |
| SVG | Source XML | Local PNG render up to 1,024 px per axis and 2 MiB. Source cap 256 KiB. Does not load linked or embedded images or run scripts. |
| PDF | Text from one selected page as `pdf_text`; no OCR | PNG of one selected page, up to 768 px on the longest axis. |

PDF is identified by header and limited to a 16 MiB source. The result
reports `page`, `page_count` and `next_page`. A scanned page without
searchable text needs visual inspection. PDFs requiring passwords are not
supported. Reading requires Bubblewrap, Linux user namespaces and Poppler
(`pdfinfo`, `pdftotext`, `pdftoppm` in `/usr/bin`). The subprocess has
no workspace, home or network access; it gets the PDF through a sealed
in-memory file and runs with bounded time, address space and output. No
unsandboxed fallback is used.

Visual wire results contain `mime`, `total_bytes`, `revision`,
`byte_offset`, `next_byte_offset` and base64 `data`. Each raw fragment
is at most 45 KiB. Reuse the exact file, view and page while continuing.
A changed revision requires starting over. Pi assembles bytes before
delivering one image. It only declares visual reading to a physical model
that advertises image input; virtual selections are not valid destinations
for restricted visual delivery. Audio, video and whole native document
attachments are not supported.

## Review operations

Use these routes when policy requires review of an exact file. Ancestor
permissions must already allow the traversal.

| Operation | Input | Behavior |
| --- | --- | --- |
| `read.prepare` | File read parameters, explicit `view`, no byte continuation | Validate the exact request and return `review_id`, workspace, path, view and range or page. No file contents are returned. |
| `read.approve` | `review_id` | Consume the pending review once. Recheck the file's identity and metadata before and after reading. |
| `read.continue` | `review_id`, `offset` | Read the next expected byte fragment of the exact approved image or PDF page; use the returned `next_byte_offset`. |

The reviewed operations use the same live connection. A different page
requires a new review. Closing the connection drops the pending state.
A prepared review is not an authentication token or an immutable filesystem
snapshot. The client must obtain real approval before calling
`read.approve`.

## Workspace boundary

Paths resolve relative to Pi's working directory. They cannot use absolute
paths, parent components, symlinks, hard-linked files, special files, or
mount crossings. Linux `openat2` and `/proc/self/fd` are required. The
shared policy denies `.git` and known credential names such as `.ssh`,
`.env`, and `sftp-config.json`. It does not identify sensitive contents
under ordinary names.

For explicit project enforcement, set `HARMONY_REQUIRE_READ_ROOT=1` and
`HARMONY_READ_ROOT` to the absolute project root. The plain package does
not select a Git worktree for you. Root and current-directory checks reject
broad locations such as home and enforce membership in the project. Visual
operations require both [read and view permission](permissions.md#action-catalogue).

## Reviewed delivery

Pi shows the range or page and the selected model and endpoint before
approval. Reviewed text and visual results are held in memory and sent on
the current request to the verified model. History receives a receipt, not
the original content. Later calls do not reattach the data from that
receipt. Unreviewed text can still persist normally.

Harmony withholds old read output whose provenance it cannot establish from
current model context, and prevents summaries that would forward it. It
does not edit existing history, retract provider data, or redact quotes
that a model already generated. Start a clean session when changing
providers after sensitive work in an older version.
