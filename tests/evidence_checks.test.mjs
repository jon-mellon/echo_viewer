import test from "node:test";
import assert from "node:assert/strict";
import { lookupEvidenceChecks, evidenceChecksPage } from "../site/evidence_checks.mjs";

test("looks up unique DOIs in batches and shows only confirmed positive counts", async () => {
  const dois = Array.from({ length: 52 }, (_, i) => `10.1234/paper${i}`);
  const requests = [];
  const matches = await lookupEvidenceChecks([...dois, dois[0]], async (url, options) => {
    requests.push({ url: new URL(url), options });
    const ids = requests.at(-1).url.searchParams.getAll("id");
    return { ok: true, json: async () => ({ schema_version: "approved-public-identifier-counts/1",
      results: ids.map((id, i) => i === 0 ? { status: "ok", approved_count: 1 }
        : { status: "invalid", approved_count: null }) }) };
  });
  assert.deepEqual([...matches], [dois[0], dois[50]]);
  assert.deepEqual(requests.map(r => r.url.searchParams.getAll("id").length), [50, 2]);
  assert.equal(requests[0].url.searchParams.getAll("id")[0], `doi:${dois[0]}`);
  assert.equal(requests[0].options.credentials, "omit");
  assert.equal(requests[0].options.cache, "no-store");
});

test("failed and malformed responses remain unknown", async () => {
  assert.equal((await lookupEvidenceChecks(["10.1234/x"], async () => { throw Error("offline"); })).size, 0);
  assert.equal((await lookupEvidenceChecks(["10.1234/x"], async () => ({ ok: true,
    json: async () => ({ schema_version: "unexpected", results: [{ status: "ok", approved_count: 1 }] }) }))).size, 0);
  assert.equal((await lookupEvidenceChecks(["10.1234/x"], async () => ({ ok: true,
    json: async () => ({ schema_version: "approved-public-identifier-counts/1", results: [] }) }))).size, 0);
});

test("paper link preserves the DOI as a URL parameter", () => {
  const url = new URL(evidenceChecksPage("10.1234/a+b?c"));
  assert.equal(url.origin, "https://evidence.guide");
  assert.equal(url.pathname, "/paper-checks");
  assert.equal(url.searchParams.get("scheme"), "doi");
  assert.equal(url.searchParams.get("value"), "10.1234/a+b?c");
});

test("rate limiting stops later lookups until Retry-After", async () => {
  let calls = 0;
  const throttled = async () => { calls++; return { status: 429, headers: new Headers({ "Retry-After": "60" }) }; };
  assert.equal((await lookupEvidenceChecks(["10.1234/x"], throttled)).size, 0);
  assert.equal((await lookupEvidenceChecks(["10.1234/y"], throttled)).size, 0);
  assert.equal(calls, 1);
});
