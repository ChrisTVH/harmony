import assert from "node:assert/strict";
import { test } from "bun:test";
import { ExternalDirectoryConsent } from "../../../src/permissions/external-directory.ts";

test("external directory consent is live only and cannot return after scope replacement or revocation", () => {
  const session = new ExternalDirectoryConsent();
  const initial = session.revision();
  assert.equal(session.has("directory-A"), false);
  session.remember("directory-A", initial);
  assert.equal(session.has("directory-A"), true);
  assert.equal(new ExternalDirectoryConsent().has("directory-A"), false);
  assert.equal(session.has("directory-B"), false);
  assert.equal(session.has("directory-A"), false);
  session.remember("directory-A", initial);
  assert.equal(session.has("directory-A"), false);

  const beforeRevocation = session.revision();
  session.remember("directory-B", beforeRevocation);
  assert.equal(session.clear(), true);
  session.remember("directory-B", beforeRevocation);
  assert.equal(session.has("directory-B"), false);
});
