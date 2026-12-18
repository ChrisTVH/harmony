---
name: version-standard
description: Resolve Harmony's YY.M.N version from Git and verify the number used in release artifacts or version displays. Use for current versions, versions of specific commits, and release numbering.
---

# Harmony Version Standard

Run the canonical calculator from the repository root; do not derive the
version from Cargo or Pi package placeholders, an abbreviated hash, or the
version of the Pi runtime.

```sh
bash tools/utils/release-version.sh                 # current UTC month through now, at HEAD
bash tools/utils/release-version.sh --commit HEAD   # reproducible version for a build or release
bash tools/utils/release-version.sh --commit <ref>  # version of another commit or branch
```

- `YY.M.N` is the two-digit year, the unpadded month, and the number of
  commits reachable from the selected revision whose committer timestamps
  fall in the relevant UTC calendar month through the cutoff, inclusive.
  With `--commit`, the cutoff is the selected commit's committer timestamp.
  It is not a rolling window or a first-parent count.
- An exact numeric release tag on the selected revision takes precedence.
  Shallow history without an exact valid tag cannot supply a reliable count.
  Report the error rather than guessing.
- The Rust backend and Pi integration share the version for the same
  Harmony revision. Pi's host version is a separate value. When wiring a
  build or release, pin the computed version to its artifact rather than
  hard-coding it in source manifests; do not imply that an installed binary
  matches the checkout without checking its provenance.
- Calculating a version does not create a tag or publish a release.
