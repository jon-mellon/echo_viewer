import { createHash } from "node:crypto";
import { stableJson } from "../site/grouping_schema_writer.mjs";
import { edgeKey, isPresentLink, normalizeLinkDecision } from "../site/dag_link_aggregation.mjs";

const commonCauseStatuses = new Set([
  "unaddressed", "explicitly_controlled", "accounted_for_by_design", "not_in_minimal_adjustment_set",
]);
const adjustmentStatuses = new Set(["unaddressed", "explicitly_controlled", "accounted_for_by_design"]);

export function estimateKey({ paperId, specification }, { ivId, dvId, instrumentId }) {
  return JSON.stringify([paperId, specification, ivId, dvId, instrumentId ?? null]);
}

export function reviewFingerprint(project) {
  const memberships = Object.fromEntries(project.groups.map(group =>
    [group.group_id, [...group.variable_ids].sort()]));
  const exclusions = decisions => Object.keys(decisions || {}).filter(id =>
    normalizeLinkDecision(decisions[id])?.display_status === "excluded").sort();
  return createHash("sha256").update(stableJson([memberships, exclusions(project.finding_decisions),
    exclusions(project.link_decisions), project.conditionedGroupIds || []])).digest("hex");
}

function hasRoute(rows, from, to, project, avoid) {
  const owners = new Map(project.groups.flatMap(group => group.variable_ids.map(id => [id, group.group_id])));
  const reachable = new Set([from]);
  for (const node of reachable) {
    if (node === to) return true;
    for (const row of rows) {
      if (owners.get(row.source_variable_id) !== node || !isPresentLink(row)
        || project.finding_decisions[row.raw_causal_link_id]?.display_status === "excluded") continue;
      const next = owners.get(row.target_variable_id);
      if (!next || next === avoid) continue;
      const { iv_group_id: iv, dv_group_id: dv } = project;
      const focalPair = (node === iv && next === dv) || (node === dv && next === iv);
      const [a, b] = focalPair ? [iv, dv] : [node, next].sort((left, right) => left.localeCompare(right));
      if (normalizeLinkDecision(project.link_decisions[edgeKey(a, b)])?.display_status !== "excluded") reachable.add(next);
    }
  }
  return false;
}

export async function validateReview({ evidence, status, text, groupId, project, rawLinks }) {
  const { sharedCause, exposureFindingIds, outcomeFindingIds, adjustmentSource } = evidence || {};
  if (!text.trim() || !["supported", "insufficient"].includes(sharedCause)
    || ![exposureFindingIds, outcomeFindingIds].every(ids =>
      Array.isArray(ids) && ids.every(id => typeof id === "string" && id.trim()))) {
    throw new Error("Provide a rationale, a shared-cause judgment, and finding ID lists for both arms. Use an empty list if no finding was available.");
  }
  if (commonCauseStatuses.has(status) && sharedCause !== "supported") {
    throw new Error("This status requires a supported shared cause. Use insufficient_evidence_of_shared_cause when the two arms do not support a common cause.");
  }
  if (["insufficient_evidence_of_shared_cause", "causes_y_only_via_x",
    "subsumed_into_iv_definition", "subsumed_into_dv_definition"].includes(status) && sharedCause !== "insufficient") {
    throw new Error("This status requires an insufficient shared-cause judgment.");
  }
  if (adjustmentStatuses.has(status) && !(typeof adjustmentSource === "string" && adjustmentSource.trim())) {
    throw new Error("Cite the section, table, model, or design evidence used to judge adjustment for this estimate.");
  }
  if (status === "unaddressed" && project.conditionedGroupIds.includes(groupId)) {
    throw new Error("The estimate already lists this group as conditioned on. Reconcile the conditioning list or the status.");
  }
  const ids = [...new Set([...exposureFindingIds, ...outcomeFindingIds])];
  const byId = new Map(ids.length ? (await rawLinks(ids)).map(row => [row.raw_causal_link_id, row]) : []);
  if (ids.some(id => !byId.has(id))) throw new Error("A cited finding ID is absent from the pinned evidence snapshot.");
  const exposure = exposureFindingIds.map(id => byId.get(id));
  const outcome = outcomeFindingIds.map(id => byId.get(id));
  const { iv_group_id: iv, dv_group_id: dv } = project;
  if (sharedCause === "supported" && (!hasRoute(exposure, groupId, iv, project, dv)
    || !hasRoute(outcome, groupId, dv, project, iv))) {
    throw new Error("The cited active findings must support a directed route to each endpoint without passing through the other endpoint.");
  }
  if (status === "causes_y_only_via_x" && (!hasRoute(exposure, groupId, iv, project, dv)
    || !hasRoute(outcome, iv, dv, project, groupId))) {
    throw new Error("Cite a directed route from the candidate to the exposure and a directed route from the exposure to the outcome.");
  }
  const review = { sharedCause, exposureFindingIds: [...new Set(exposureFindingIds)],
    outcomeFindingIds: [...new Set(outcomeFindingIds)] };
  if (typeof adjustmentSource === "string" && adjustmentSource.trim()) review.adjustmentSource = adjustmentSource.trim();
  return review;
}

export function decisionChanges(before = {}, after = {}) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(key =>
    stableJson(before[key]) === stableJson(after[key]) ? [] : [{ key, before: before[key] ?? null, after: after[key] ?? null }]);
}
