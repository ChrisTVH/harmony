# File reading

Read a regular file on Linux without using the shell. Pi exposes
`harmony_read` for text and `harmony_view` for attachments. Direct clients
can use `read.file` or the connection-local reviewed routes.

- [Read a page](#readfile)
- [Review a protected read](#review-operations)
- [Workspace boundary](#workspace-boundary)
- [Reviewed delivery](#reviewed-delivery)

Before sending a transient result to a model, Pi calls `read.check_delivery`
with the same path and view. This rechecks workspace and ancestor policy without
opening the file or regenerating its contents. Prior approval covers only the
already staged result; a new denial or unverifiable scope withholds it.

## `read.file`

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `path` | string | yes | — | Relative regular file path, up to 4,096 UTF-8 bytes. |
| `offset` | integer | no | `1` | Text line, one-based or negative from the end. Nonzero, within ±16,777,216. |
| `limit` | integer | no | `2000` | Text lines per page, 1–2,000; the byte cap can end a page earlier. |
| `line_byte_offset` | integer | for same-line continuation | — | UTF-8 byte offset within the line specified by a positive `offset`. |
| `page` | integer | no | `1` | One-based PDF page, PPT/PPTX slide, or XLSX sheet. Non-PDF formats use this only for text. |
| `image_index` | integer | no | — | One-based embedded raster in DOCX, ODT, PPTX, or XLSX. Requires `view: "image"`. Omit it to list images. |
| `view` | string | no | auto-detect | `"text"` or `"image"`. Do not combine with `pdf_mode`. Pi sets this via the chosen tool. |
| `detail` | string | no | `standard` | Raster only, with explicit `view: "image"`. `standard` fits 960 px and `high` fits 1,600 px on the longest edge. Neither bypasses input or output limits. |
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
resolved. It is not a redaction or layout tool. Comments, headers,
footers, footnotes, encrypted archives and DOCM are not supported by the
DOCX text reader.

### Other Office documents and CSV

| Format | Text mode | Visual mode |
| --- | --- | --- |
| DOCX | Main document body | List or select a packaged raster |
| ODT | Body paragraphs and headings | List or select a packaged raster |
| PPTX | Text of one slide in presentation order | List or select a packaged raster |
| XLSX | One worksheet in workbook order: stored cells and cached formula values | List or select a packaged raster |
| PPT | Text of one slide from the active saved presentation | No legacy layout or embedded image extraction |
| DOC, RTF, XLS | Best-effort isolated text extraction | No legacy layout or embedded image extraction |
| CSV | Original UTF-8 text, including quoting and line endings | Not applicable |

Use `page` with `harmony_read` for the XLSX sheet or PPT/PPTX slide.
Spreadsheet formulas are not evaluated. Inline and shared strings include
their text runs, not phonetic annotations. The XLSX text shows the row
number followed by tab-separated cells; it does not reproduce Excel's
display formatting. Legacy DOC, RTF and XLS require `catdoc` and `xls2csv` in `/usr/bin`.
PPT uses the existing 7-Zip `7z` in `/usr/bin` to read only the required
compound streams. These utilities run in Bubblewrap and receive one
sealed file, not the workspace. Historical binary formats outside the
OLE container, passwords, and macros are not supported.

For an Office package above, call `harmony_view` with the path alone
to list available PNG, JPEG, GIF and WebP assets. Call it again with the
same path and `image_index` to view exactly one selected asset. Names
are sorted, output is capped at 128 entries and 24 KiB of names, and the
catalog describes package assets, not their order or placement in the
document. The reader does not fetch external references or extract
arbitrary ZIP files. Reuse the selected index (and detail, if specified)
for image wire continuation. Do not combine `page` with `image_index` or
`detail`. In a reviewed read, listing and attachment
are separate approvals; the attachment review identifies the asset.
Full visual layout is available for PDF pages, not Office documents.

### Raster images, SVG and PDF

| Format | Text view | Visual view |
| --- | --- | --- |
| PNG, JPEG, GIF, WebP | Not supported | Prepared static image, up to 2 MiB; JPEG stays JPEG, others become PNG. |
| SVG | Source XML | Local PNG render up to 1,024 px per axis and 2 MiB. Source cap 256 KiB. Does not load linked or embedded images or run scripts. |
| PDF | Text from one selected page as `pdf_text`; no OCR | PNG of one selected page, up to 768 px on the longest axis. |

Raster reads use ImageMagick 7 (`/usr/bin/magick`) in Bubblewrap, with a
sealed snapshot and no workspace, home, network, or writable host mount.
There is no fallback that sends unchecked originals. The source cap is
8 MiB, the axis cap is 8,192 px, and the decoded pixel cap is 12 million.
The worker probes dimensions first, decodes only the first frame, applies
orientation, strips metadata and downsizes without upscaling. PNG output
preserves transparency. `raster` reports source and output dimensions and
the selected detail; the revision binds the transformed bytes and detail.
Continue with the same detail (and explicit image view if specifying it).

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
operations require both [read and view permission](../../user/reference/permissions.md#action-catalogue).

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
