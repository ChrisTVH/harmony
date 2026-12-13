---
name: managing-gitignores
description: Use when creating, reviewing, restructuring, or maintaining .gitignore files, initializing repositories, adding project layers, or preventing unrecognized files from entering version control.
---

# Managing Gitignores

## Overview

Use a distributed, deny-by-default whitelist. The root defines repository-wide permissions; each layer defines its own admissible file types. New, unapproved file types remain ignored without adding exclusion rules.

## Rules

- Start the root `.gitignore` with `*`, then reopen directories with `!*/` so Git can discover nested `.gitignore` files.
- Whitelist `.gitignore` files at every depth. Allow `.gitkeep` only if the project uses it.
- Admit root documentation, scripts, manifests, and other required files by exact, root-anchored paths (`!/README.md`).
- Delegate layer-specific permissions to a `.gitignore` at the nearest directory that owns them. Add deeper files only when responsibilities or allowed types differ.
- Prefer scoped file-type patterns over enumerating filenames. Use exact paths for root files, extensionless files, or intentional single-file exceptions.
- Never use `!path/**` to admit a layer wholesale or `!*.ext` at the root to admit a type throughout the repository.
- Prune private, generated, or dependency directories when required to prevent exposure or expensive traversal. Keep these exceptions targeted; do not maintain a catalog of unwanted file extensions.

## Patterns and Samples

The following samples illustrate a hypothetical repository. They are not a prescribed directory layout, technology stack, or set of permissions. Adapt each pattern to the actual repository; do not copy sample paths or file types unless they are required.

### Sample: Root Policy

Root `.gitignore`:

```gitignore
*

!*/
!.gitignore

!/README.md
!/LICENSE
!/build.sh
```

Add `!.gitkeep` only when the repository uses directory placeholders. Admit other necessary root files individually using root-anchored paths.

### Sample: Layer Policy

`docs/.gitignore`:

```gitignore
!guides/**/*.md
!reference/**/*.md

!/README.md
```

This permits Markdown files within the selected subtrees and a specific direct-child file without permitting unrelated files throughout the documentation layer.

`src/.gitignore`:

```gitignore
!*.ts
!*.tsx
```

`scripts/.gitignore`:

```gitignore
!*.sh
```

Each layer owns its file-type permissions. Patterns without a slash, such as `!*.sh`, apply recursively beneath the owning `.gitignore`. Patterns containing a slash are relative to that file's directory. Use `!/` prefixes for direct-child exceptions.

### Sample: Nested Policy

`src/assets/.gitignore`:

```gitignore
*.ts
*.tsx

!*.svg
!*.png
```

The nested policy narrows inherited permissions and admits asset types specific to its responsibility. Do not repeat the root `*` in each layer; restrict inherited permissions only when necessary, preserving access to nested policy files.

### Sample: Targeted Restrictions

Append restrictions after the relevant allow rules in the policy that owns them. For example, in `scripts/.gitignore`:

```gitignore
/private/
```

This restriction prevents traversal into a private directory, even when its files match an otherwise approved type. Prefer targeted exclusions over a catalog of unwanted extensions.

## Workflow

1. Inspect the repository tree, existing ignore rules, tracked files, and project conventions.
2. Identify required root files and permitted file types per responsibility.
3. Define or preserve the root whitelist, then delegate permissions to the smallest appropriate layer.
4. Remove redundant rules and broad recursive exceptions; preserve intentional restrictions.
5. Verify admitted files, unknown extensions, sensitive paths, and nested overrides. Review existing tracked files separately before migration.

## Verification

Use real paths from the target repository. For the hypothetical samples above:

```fish
git check-ignore -v --no-index -- docs/guides/intro.md
git check-ignore -v --no-index -- docs/guides/cache.bin
git ls-files --others --exclude-standard
git ls-files --cached --ignored --exclude-standard
```

With verbose output, a matching negated pattern (`!`) indicates an admitted path; an ordinary matching pattern indicates an ignored path. Test in an isolated repository when necessary. Expected: approved files and nested `.gitignore` files are visible; unknown files and explicitly restricted paths remain ignored.

An ignored parent directory cannot be reopened by a rule for its descendants. Deeper `.gitignore` files override inherited matching rules where Git can reach them; a later matching rule at the same level wins. Already tracked files are unaffected by ignore rules; never untrack files automatically.

A type whitelist does not distinguish legitimate source from secrets or generated files of the same type. Restrict their paths explicitly when needed.

**Done when:** new unapproved file types are ignored by default, permissions are local to their owners, and adding a file of an already approved type requires no rule changes.
