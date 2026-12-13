---
name: catalog-docs
description: Write catalog-style reference documentation where every item follows the same shape (heading, one-line description, field table, realistic examples). Use whenever the user asks for reference docs, a catalog page, a config, CLI or API reference, or "document every X" for a declarative or config-driven system (TOML, YAML or JSON settings, CLI commands and flags, actions, triggers, options), even if they don't say "catalog". Do not use for tutorials, how-to guides or explanations; those follow Diátaxis, and this skill covers only its reference quadrant.
---

# Catalog-Style Reference Docs

Reference pages describe machinery. Readers scan them, look up one item and
leave, so every entry has the same shape: once a reader understands one entry,
they can read any other.

## Source of truth

The implementation is the authority, not existing docs or examples. Before
writing, locate where items are defined (structs, parser, CLI definitions,
schema) and where they are validated.

- Every item the implementation reads appears exactly once; nothing it does
  not read appears.
- When code and existing docs disagree, follow the code and tell the user.
- When something cannot be verified from the material provided, ask instead
  of guessing.
- A field that is parsed but has no effect is documented as such ("Accepted;
  currently has no effect"), never described as working.

## Page skeleton

1. `# Title` and one or two sentences on what the page covers.
2. Index listing every item, each linked to its heading.
3. One section per item in a stable order: the structure of the file (table
   by table) for configuration, logical grouping for commands.
4. A horizontal rule only between major parts.

Rationale, design history and safety reasoning do not belong here; link to
the explanation page instead.

## Per-item section

1. Heading with the item's exact implemented name, in code formatting for
   keys, tables and commands.
2. One sentence. Commands and actions are imperative ("Start a configured
   server."). Fields and options are a noun phrase stating what the value is
   ("Maximum JVM heap size.").
3. Availability notes in bold when they apply: `**Applies to:** paper`,
   `**Requires:** provider_url`.
4. Field table:

   | Field | Type | Required | Default | Meaning |
   | ----- | ---- | -------- | ------- | ------- |

   - Required is `yes`, `no` or `if <condition>`, e.g. `if kind = "paper"`.
   - Default is the literal value, or `—` when there is none; never blank.
   - Meaning states units, ranges, format, limits (length, charset, scheme)
     and interactions with other fields.
5. Titled examples: prefer a minimal one and a complete one over one long one.

## Structured configuration

- Document each table or section as an item group (`[global]`,
  `[[servers]]`), stating whether it is a single table or an array of tables
  and whether it is required.
- When entries have variants selected by a field (`kind`, `type`), document
  shared fields once, then one subsection per variant with only its extra or
  differing fields.
- Cross-field rules (requires, mutually exclusive, unique across entries,
  non-overlapping paths) go in a **Constraints** list at the end of the group
  and in the Meaning of each affected field.
- Examples include their real table header so they can be pasted into a file.

## Command-line items

- Global options get their own section before the commands.
- Per command: synopsis in a code block, arguments table (Name, Required,
  Meaning), options table (Flag, Type, Default, Meaning), output and exit
  behavior when the implementation defines them, then examples.
- Internal commands are omitted, or listed once as "not for operator use" if
  users can see them in help output.
- Interactive key bindings follow the same pattern: one table (Key, Action,
  Context).

## Examples

- Copy-paste realistic: plausible IDs, names and values, never `foo`, `bar`
  or `xxx`. Reuse values from the project's own example files when they exist.
- Every example validates against the implementation.
- Comment only lines whose effect is not evident from the field table.

## Type vocabulary

Use the target format's own types and keep them identical across pages:

- TOML: `string`, `integer`, `float`, `boolean`, `datetime`, `array<T>`,
  `table`, `array of tables`.
- YAML/JSON: `string`, `integer`, `number`, `boolean`, `object`, `array<T>`,
  `null`.
- Enumerations are written literally: `"en" | "es"`.
- Units go in Meaning ("in MB", "in seconds"), even if the key name hints at
  them.

## Links and anchors

Default target is plain Markdown rendered by GitHub or GitLab:

- Use the auto-generated heading anchors (lowercase, spaces to hyphens,
  punctuation dropped). Keep headings short and unique within a page so
  anchors stay stable.
- Cross-page links are relative: `[servers](../reference/configuration.md#servers)`.
- If the project uses a site generator (MkDocs, Docusaurus, Fumadocs...),
  check its configuration and follow its anchor and link syntax instead.

## Callouts

Use GitHub alerts sparingly: `> [!WARNING]` for destructive or irreversible
effects, `> [!NOTE]` for a non-obvious shorthand. Never use a callout for
something the table expresses. Use tabs only if the site generator supports
them.

## Language and consistency

- Write in the project's documentation language; ask if it is unclear. Item
  names stay exactly as implemented in any language.
- Present tense. One page, one concept; anything belonging elsewhere becomes a
  link, never a duplicate.
- One term per concept across all pages.

## Before finishing

Verify that every implemented item appears exactly once, every example
validates, every default and unit matches the code, every link and anchor
resolves, and inert or experimental fields are labeled.
