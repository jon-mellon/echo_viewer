const COUNTS_URL = "https://api.evidence.guide/checks/v1/public/identifier-counts";
let retryAfter = 0;

// Public responses are no-store. A failed lookup leaves availability unknown.
export async function lookupEvidenceChecks(dois, fetchApi = globalThis.fetch) {
  const matches = new Set();
  if (Date.now() < retryAfter) return matches;
  const unique = [...new Set(dois)];
  for (let offset = 0; offset < unique.length; offset += 50) {
    const batch = unique.slice(offset, offset + 50);
    const url = new URL(COUNTS_URL);
    batch.forEach(doi => url.searchParams.append("id", `doi:${doi}`));
    try {
      const response = await fetchApi(url.href, { credentials: "omit", cache: "no-store" });
      if (response.status === 429) {
        const header = response.headers.get("Retry-After");
        const seconds = Number(header);
        const until = header && Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(header || "");
        retryAfter = Number.isFinite(until) ? Math.max(Date.now(), until) : Date.now() + 60000;
        break;
      }
      if (!response.ok) continue;
      const data = await response.json();
      if (data.schema_version !== "approved-public-identifier-counts/1"
          || !Array.isArray(data.results) || data.results.length !== batch.length) continue;
      data.results.forEach((result, index) => {
        if (result?.status === "ok" && Number.isSafeInteger(result.approved_count)
            && result.approved_count > 0) matches.add(batch[index]);
      });
    } catch { /* An unavailable lookup is unknown, not a negative result. */ }
  }
  return matches;
}

export function evidenceChecksPage(doi) {
  const url = new URL("https://evidence.guide/paper-checks");
  url.searchParams.set("scheme", "doi");
  url.searchParams.set("value", doi);
  return url.href;
}
