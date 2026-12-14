# Read reference

`read.file` reads a regular file beneath the Harmony process working
directory on Linux. It does not list directories or write files. Pi uses the
session's working directory and exposes two tools:

- `harmony_read` reads plain text, SVG source, DOCX body text, and PDF page text.
- `harmony_view` attaches an image, a rendered SVG, or one rendered PDF page.
  Harmony declares it to physical models with image input, without modifying
  Pi's configured tool selection or the tools remembered by a branch. Virtual
  selections are not used for visual reads, because the physical destination
  can change on the next request. Harmony rechecks the selected model after
  closing the read process and before returning the image.

Visual capability filtering is not a privacy rule. Pi can retain image
results in the session and reuse them when resuming or switching to another
vision-capable provider. Use a fresh session before switching providers if
previous attachments should not be carried over.

## `read.file`

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `path` | string | yes | — | Workspace-relative path, up to 4096 UTF-8 bytes. Absolute paths, parent components, `.git`, symlinks and mount crossings are rejected. |
| `offset` | integer | no | `1` | Text only. One-based line, or a negative line counted from the end. Nonzero, between −16,777,216 and 16,777,216. |
| `limit` | integer | no | `2000` | Text only. Maximum lines per page, from 1 to 2000. The byte limit may end a page sooner. |
| `line_byte_offset` | integer | for same-line continuation | — | Zero-based UTF-8 byte index within the line named by a positive `offset`. Use the previous result’s `next_line_byte_offset`. |
| `page` | integer | no | `1` | PDF only: one-based page number, between 1 and 1,000,000 and within the document. |
| `view` | string | no | — | Require `"text"` or `"image"`. Pi supplies this automatically through its two tools. Do not combine with `pdf_mode`. |
| `pdf_mode` | string | no | `"text"` | PDF only: `"text"` extracts searchable text; `"image"` renders the selected page as PNG. |
| `byte_offset` | integer | for image continuation | — | Use `next_byte_offset` from the previous image result, not an arbitrary position. |
| `revision` | string | for image continuation | — | Copy the previous image result's revision so replacement or ordinary concurrent edits are detected. |

### Text

```json
{"id":"read-1","version":1,"operation":"read.file","params":{"path":"README.md","offset":1,"limit":20}}
```

- Text is strict UTF-8 up to 16 MiB per file. A leading BOM is stripped; original
  line endings and the final newline are preserved in JSONL `content`. Pi adds
  reference line numbers and escapes control characters in its display.
- Each page contains up to 8 KiB of source text. `next` is the next one-based
  line, or `null` at EOF. A line too large for a page returns a separate
  `oversized` object with the line number, total byte count and a UTF-8-safe
  `excerpt` of up to 8 KiB. While `oversized.next_line_byte_offset` is non-null,
  use `offset: oversized.line` and that value as `line_byte_offset` to continue
  the same line. Joining the excerpts preserves every byte, including line
  endings. The ordinary `next` cursor still advances to the next line if you
  intentionally skip the remainder. Pi displays fragments as quoted JSON and
  suggests finishing the current line before moving on.
- A positive offset beyond EOF is reported rather than silently changing the
  request. Negative offsets before the first line clamp to the first line.

### DOCX

```json
{"id":"outline","version":1,"operation":"read.file","params":{"path":"proposal.docx","offset":1,"limit":20}}
```

- `.docx` files are read locally. Harmony opens only the package manifest,
  root relationships and the main Word document part. It never extracts
  members to disk or follows external relationships.
- Body paragraphs, inline links' visible text, explicit breaks, tabs and
  table cells in reading order become numbered text lines. Adjacent cells in
  a row are separated by tabs when possible. These are extracted text lines,
  not Word page or layout coordinates. Use `offset`, `limit` and
  `line_byte_offset` as for plain text; the result kind is `docx_text`.
- Maximum 16 MiB compressed, 2048 ZIP entries and 4 MiB for the
  decompressed main XML. The count is checked before traversing the archive's
  members. Runs directly marked hidden are omitted; inherited style visibility
  is not evaluated, so this reader is not a redaction tool. The tool does not render pages, read images,
  headers, footers, comments or footnotes, execute embedded content, or open
  files requiring a password. Other Word formats such as DOC and DOCM are
  not supported. Convert to PDF separately when visual layout matters.

### Images

```json
{"id":"read-2","version":1,"operation":"read.file","params":{"path":"docs/screenshot.png"}}
```

- PNG, JPEG, GIF and WebP are selected using file headers, not filenames.
  These raster images are sent unchanged, up to 2 MiB. Audio, video and other binary formats are not supported.
- Pi renders a `.svg` file to PNG through `harmony_view` and returns its XML through `harmony_read`. Direct JSONL calls without a view still rasterize SVG by default. UTF-8 SVG source may
  be up to 256 KiB; rendered images keep their aspect ratio and are at most
  1024 pixels on either axis and 2 MiB. Scripts and external or embedded
  image references are not loaded; document types are rejected. Text uses
  available local fonts. Supply a line `offset` or `limit` to inspect the XML
  source instead. Converted responses carry `source_mime: "image/svg+xml"`.
- The image result contains `mime`, `total_bytes`, `revision`, `byte_offset`,
  `next_byte_offset` and base64 `data`. Raw chunks are at most 45 KiB so every
  JSONL envelope stays within 64 KiB, including a request ID of up to 256 UTF-8
  bytes. Pi assembles the pages and emits one image result for vision-capable
  models. It does not display base64 as text.
- In Pi, all image chunks use one JSONL connection for the tool call. A
  rendered SVG or PDF page is cached for that connection (one PNG, up to 2 MiB)
  and each continuation checks the source metadata and render revision.
  Direct clients can continue in a fresh process: a cache miss regenerates
  the PNG and requires the same digest. If a file changes, start again.
  The CLI opens only regular files using Linux
  `openat2` and `/proc/self/fd`, and fails closed if unavailable.

### PDF

```json
{"id":"report-text","version":1,"operation":"read.file","params":{"path":"report.pdf","page":2}}
{"id":"report-image","version":1,"operation":"read.file","params":{"path":"report.pdf","page":2,"pdf_mode":"image"}}
```

PDF identification uses the byte header, not the extension. Harmony processes
one page per call, never sends the whole PDF, and limits the input to 16 MiB.
Each result reports `page`, `page_count`, and `next_page` (null at the last page).

- **Text:** the result is `pdf_text` with the regular text-page fields. `offset`
  and `limit` select lines within the extracted page. A page without searchable
  text returns no text; use `harmony_view` (or image mode in direct JSONL) to inspect a scan. There is no local OCR.
- **Image:** the requested page renders to PNG at up to 768 pixels on the
  longest side. Keep `page` and `pdf_mode: "image"` unchanged for byte
  continuations. The result marks `source_mime: "application/pdf"`; Pi
  reassembles it as one attachment for a vision-capable model.

This feature requires `/usr/bin/bwrap`, Linux user namespaces, and the Poppler
utilities `pdfinfo`, `pdftotext`, and `pdftoppm` in `/usr/bin`. Bubblewrap starts
Poppler with an isolated network and no home or workspace mounts. Only the
selected binary, system libraries, fonts, and Poppler runtime data are mounted
read-only. The PDF arrives as a sealed in-memory file on stdin. There is no
unsandboxed fallback. Each process is limited to 1.8 seconds wall time,
512 MiB of address space, and bounded output.
Encrypted PDFs that require a password are not supported.

## Project and sensitive-file policy

The Harmony-only Pi launcher sets `HARMONY_REQUIRE_READ_ROOT=1` and selects
the enclosing Git worktree. For a project without Git, set
`HARMONY_READ_ROOT` to its absolute directory before launching Pi from inside
it. Home, its ancestors, sensitive directories, and working directories
outside that root are refused. Paths still resolve relative to Pi's working
directory. An opted-in patch must also be inside the selected root in this mode.

The shared path policy blocks common credential locations and names, including
`.ssh`, `.env`, and `.env.*`. Discovery omits protected entries and both text
and visual reading refuse hard-linked files. This is a filename policy; it
does not recognize private content saved under an ordinary name.

## Relationship to OpenCode

OpenCode's `packages/core/src/tool/read-filesystem.ts` at `d98c6c1`
establishes the reference behavior for ranges, negative offsets, long-line
previews, header sniffing and native attachments. Harmony intentionally chooses
smaller pages to fit the existing JSONL envelope and reports invalid UTF-8 or
an offset past EOF rather than substituting content. Use [workspace discovery](discovery.md) for directory listing. Path correction, remote and `skill://` reads, and
instruction discovery are not part of this operation.

OpenCode recognizes PDF by its header and attaches the original document (up to
20 MiB). Harmony keeps header detection but extracts or renders only the requested
page, because Pi 1.10's extension result contract
(`AgentToolResult` in `packages/agent/src/types.ts`) carries text and images. Native PDF, audio and video attachments would require
a different host integration.


## Exact file and page approvals

When policy asks about a specific file, Pi can present a one-use approval
for a text request, an image, or one PDF page. The dialog shows the file,
range or page, and the selected model and endpoint, not file contents.
A subsequent PDF page requires a new approval, but the fragments of one
approved page share its review. Harmony refuses changed files; Pi
withholds content if the model changes around an approved delivery.

Approved text and visual attachments reach the approved model from
memory. Harmony keeps a receipt instead of the raw result in Pi history.
This does not erase content from older sessions, retract data a provider
already received, or prevent the model from quoting it in an answer.

A visual operation requires both `read` and `view`. Named profiles
must add an explicit `view` decision. Ancestors still need existing
permission. Recursive discovery does not prompt. See
[permissions](permissions.md) for scope and migration behavior.
