// Pure derived links. Ordering, target-pair direction and evidence IDs follow the viewer rules.
export { pairKey } from "./edge_keys.mjs";
import { pairKey } from "./edge_keys.mjs";

/** @typedef {import("./app_contracts.mjs").Project} Project */
/** @typedef {import("./app_contracts.mjs").AggregatedLink} AggregatedLink */

// A record supports an edge only when its claim is "present". Records without a
// claim (legacy data) count as present; "absent" and "uncertain" are evidence only.
export function isPresentLink(link) {
  const claim = String(link?.causal_link_existence ?? "").trim().toLowerCase();
  return !claim || claim === "present";
}

export const linkKey = (sourceId, targetId) => `${sourceId}->${targetId}`;
export const edgeKey = (a, b) => `${a}__${b}`;

export function normalizeLinkDecision(decision) {
  return decision?.display_status === "hidden" ? { ...decision, display_status: "excluded" } : decision;
}

export function applyLinkDecisions(links, decisions = {}) {
  return links.filter(link => link.edge_source !== "user_manual").map(link => {
    const decision = normalizeLinkDecision(decisions[link.edge_id]) || null;
    const { manual_edge_ids, manual_a_to_b_exists, manual_b_to_a_exists, is_manual, ...evidenceLink } = link;
    return { ...evidenceLink, edge_source: "mapping_derived",
      display_status: decision?.display_status || normalizeLinkDecision(link).display_status || "active_by_default",
      user_decision: decision || link.user_decision || null };
  });
}

/**
 * @param {{project: Project, linkLookup: Map<string, string[]>, rawLinksById: Map<string, *>}} input
 * @returns {AggregatedLink[]}
 */
export function aggregateGroupLinks({ project, linkLookup, rawLinksById }) {
  const groups = project.groups.filter(g => g.variable_ids?.length);
  const iv = project.groups.find(g => g.group_id === project.iv_group_id);
  const dv = project.groups.find(g => g.group_id === project.dv_group_id);
  const evidenceByEdge = indexGroupLinkEvidence(groups, iv, dv, linkLookup, project.finding_decisions || {});
  const presentOnly = ids => ids.filter(id => isPresentLink(rawLinksById.get(id)));
  return [...evidenceByEdge.values()].filter(({ targetPair, aToB, bToA }) =>
    targetPair || presentOnly(aToB).length || presentOnly(bToA).length).map(({ groupA, groupB, targetPair, aToB, bToA }) => {
    const aPresent = presentOnly(aToB), bPresent = presentOnly(bToA);
    const edgeId = edgeKey(groupA.group_id, groupB.group_id);
    const decision = normalizeLinkDecision(project.link_decisions[edgeId]) || null;
    return {
      edge_id: edgeId,
      group_a: groupA.group_id,
      group_b: groupB.group_id,
      is_target_relation: Boolean(targetPair),
      target_direction: targetPair ? "group_a_to_group_b" : "",
      edge_source: "mapping_derived",
      mapping_a_to_b_exists: aPresent.length > 0,
      mapping_b_to_a_exists: bPresent.length > 0,
      direction_type: directionType(aPresent.length > 0, bPresent.length > 0, targetPair),
      a_to_b_raw_link_ids: aToB,
      b_to_a_raw_link_ids: bToA,
      a_to_b_present_raw_link_ids: aPresent,
      b_to_a_present_raw_link_ids: bPresent,
      a_to_b_paper_table_keys: paperTableKeys(aPresent, rawLinksById),
      b_to_a_paper_table_keys: paperTableKeys(bPresent, rawLinksById),
      ...(aPresent.length !== aToB.length || bPresent.length !== bToA.length ? { paper_table_keys_present_only: true } : {}),
      display_status: decision?.display_status || "active_by_default",
      user_decision: decision,
    };
  }).sort((a, b) => a.edge_id.localeCompare(b.edge_id));
}

// Index only group pairs that have evidence. The previous implementation scanned
// every group pair and every cross-product of their members, even though causal
// mappings are sparse. Rank tuples retain rawLinksBetween's exact evidence order.
function indexGroupLinkEvidence(groups, iv, dv, linkLookup, findingDecisions) {
  const groupById = new Map(groups.map(group => [group.group_id, group]));
  const owners = new Map();
  const positions = new Map();
  for (const group of groups) {
    positions.set(group.group_id, new Map(group.variable_ids.map((id, index) => [id, index])));
    for (const variableId of group.variable_ids) {
      if (!owners.has(variableId)) owners.set(variableId, []);
      owners.get(variableId).push(group);
    }
  }

  const indexed = new Map();
  const ensure = (first, second) => {
    const targetPair = Boolean(iv && dv && pairKey(first.group_id, second.group_id) === pairKey(iv.group_id, dv.group_id));
    const [groupA, groupB] = targetPair
      ? [iv, dv]
      : [first, second].sort((a, b) => a.group_id.localeCompare(b.group_id));
    const edgeId = edgeKey(groupA.group_id, groupB.group_id);
    if (!indexed.has(edgeId)) indexed.set(edgeId, {
      groupA, groupB, targetPair, aRanks: new Map(), bRanks: new Map(),
    });
    return indexed.get(edgeId);
  };

  if (iv && dv && groupById.has(iv.group_id) && groupById.has(dv.group_id)) ensure(iv, dv);
  for (const [key, rawIds] of linkLookup) {
    const separator = key.indexOf("->");
    if (separator < 0) continue;
    const sourceId = key.slice(0, separator);
    const targetId = key.slice(separator + 2);
    const sourceGroups = owners.get(sourceId) || [];
    const targetGroups = owners.get(targetId) || [];
    for (const sourceGroup of sourceGroups) for (const targetGroup of targetGroups) {
      if (sourceGroup === targetGroup) continue;
      const item = ensure(sourceGroup, targetGroup);
      const forward = sourceGroup.group_id === item.groupA.group_id;
      const ranks = forward ? item.aRanks : item.bRanks;
      const sourcePosition = positions.get(sourceGroup.group_id).get(sourceId);
      const targetPosition = positions.get(targetGroup.group_id).get(targetId);
      for (let rawPosition = 0; rawPosition < rawIds.length; rawPosition += 1) {
        const rawId = rawIds[rawPosition];
        if (findingDecisions[rawId]?.display_status === "excluded") continue;
        const rank = [sourcePosition, targetPosition, rawPosition];
        const prior = ranks.get(rawId);
        if (!prior || compareRank(rank, prior) < 0) ranks.set(rawId, rank);
      }
    }
  }

  return new Map([...indexed].map(([edgeId, item]) => [edgeId, {
    groupA: item.groupA,
    groupB: item.groupB,
    targetPair: item.targetPair,
    aToB: [...item.aRanks].sort((a, b) => compareRank(a[1], b[1])).map(([id]) => id),
    bToA: [...item.bRanks].sort((a, b) => compareRank(a[1], b[1])).map(([id]) => id),
  }]));
}

function compareRank(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** @returns {AggregatedLink["direction_type"]} */
function directionType(aToB, bToA, targetPair) {
  const forward = aToB || targetPair;
  if (forward && bToA) return "BIDIRECTIONAL";
  if (forward) return "A_TO_B";
  if (bToA) return "B_TO_A";
  return "NO_MAPPING_LINK";
}

export function paperTableKeys(rawLinkIds, rawLinksById) {
  const seen = new Set();
  for (const id of rawLinkIds) {
    const link = rawLinksById.get(id);
    if (!link) continue;
    seen.add(`${link.paper_id || "unknown"}::${link.within_table_occurrence_id || "unknown"}`);
  }
  return [...seen].sort();
}

export function rawLinksBetween(sourceIds, targetIds, linkLookup) {
  const targets = new Set(targetIds);
  const ids = [];
  for (const sourceId of sourceIds) {
    for (const targetId of targets) {
      const found = linkLookup.get(linkKey(sourceId, targetId));
      if (found) ids.push(...found);
    }
  }
  return [...new Set(ids)];
}
