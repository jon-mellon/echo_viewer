import { CONFOUNDER_STATUSES } from "./confounder_status.mjs";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertSafeJson(value, label, { maxDepth = 24, maxNodes = 250000 } = {}) {
  let nodes = 0;
  const visit = (item, path, depth) => {
    nodes += 1;
    if (nodes > maxNodes) throw new Error(`${label} is too large.`);
    if (depth > maxDepth) throw new Error(`${path} is nested too deeply.`);
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new Error(`${path} must contain a finite number.`);
      return;
    }
    if (Array.isArray(item)) {
      item.forEach((entry, index) => visit(entry, `${path}[${index}]`, depth + 1));
      return;
    }
    if (!isRecord(item)) throw new Error(`${path} contains an unsupported value.`);
    for (const [key, entry] of Object.entries(item)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`${path} contains forbidden key ${key}.`);
      visit(entry, `${path}.${key}`, depth + 1);
    }
  };
  visit(value, label, 0);
  return value;
}

function requireArray(payload, key, label) {
  if (Object.hasOwn(payload, key) && !Array.isArray(payload[key])) {
    throw new Error(`${label}.${key} must be an array.`);
  }
}

function requireRecord(payload, key, label, { nullable = false } = {}) {
  if (!Object.hasOwn(payload, key)) return;
  if (nullable && payload[key] === null) return;
  if (!isRecord(payload[key])) throw new Error(`${label}.${key} must be an object.`);
}

function requireString(record, key, path, { optional = false } = {}) {
  if (optional && !Object.hasOwn(record, key)) return;
  if (typeof record[key] !== "string" || !record[key].trim()) {
    throw new Error(`${path}.${key} must be a nonempty string.`);
  }
}

function validateGroups(groups, label) {
  const ids = new Set();
  for (const [index, group] of groups.entries()) {
    const path = `${label}.groups[${index}]`;
    if (!isRecord(group)) throw new Error(`${path} must be an object.`);
    requireString(group, "group_id", path);
    if (ids.has(group.group_id)) throw new Error(`${label} contains duplicate group_id ${group.group_id}.`);
    ids.add(group.group_id);
    if (!Array.isArray(group.variable_ids)) throw new Error(`${path}.variable_ids must be an array.`);
    if (group.variable_ids.some(id => typeof id !== "string" || !id)) {
      throw new Error(`${path}.variable_ids must contain nonempty strings.`);
    }
    if (new Set(group.variable_ids).size !== group.variable_ids.length) {
      throw new Error(`${path}.variable_ids contains duplicates.`);
    }
  }
  return ids;
}

export function validateProjectPayload(payload) {
  if (!isRecord(payload)) throw new Error("Project payload must be an object.");
  assertSafeJson(payload, "Project payload");
  for (const key of [
    "groups", "links", "decisions", "grouping_imports", "grouping_exports", "carve_outs",
    "rejected_variables", "restored_variable_ids", "undoHistory", "actionLog",
  ]) requireArray(payload, key, "Project payload");
  for (const key of ["filters", "link_decisions", "finding_decisions", "confounder_statuses", "seeds", "definitionDraft"]) {
    requireRecord(payload, key, "Project payload", { nullable: key === "definitionDraft" });
  }
  requireRecord(payload, "publication", "Project payload", { nullable: true });
  validateGroups(payload.groups || [], "Project payload");
  return payload;
}

export function validateGroupingSchema(schema) {
  if (!isRecord(schema)) throw new Error("Variable schema must be an object.");
  assertSafeJson(schema, "Variable schema");
  if (!Array.isArray(schema.groups)) throw new Error("Grouping schema.groups must be an array.");
  validateGroups(schema.groups, "Variable schema");
  const owners = new Map();
  for (const group of schema.groups) for (const variableId of group.variable_ids) {
    const prior = owners.get(variableId);
    if (prior && prior !== group.group_id) {
      throw new Error(`Canonical variable ${variableId} belongs to both ${prior} and ${group.group_id}.`);
    }
    owners.set(variableId, group.group_id);
  }
  if (Object.hasOwn(schema, "rejected_variables") && !Array.isArray(schema.rejected_variables)) {
    throw new Error("Grouping schema.rejected_variables must be an array.");
  }
  if (Object.hasOwn(schema, "link_decisions")) {
    if (!isRecord(schema.link_decisions)) throw new Error("Grouping schema.link_decisions must be an object.");
    for (const [edgeId, decision] of Object.entries(schema.link_decisions)) {
      if (!edgeId || !isRecord(decision)
        || !["excluded", "hidden", "active_by_default"].includes(decision.display_status)) {
        throw new Error(`Invalid link decision for ${edgeId}.`);
      }
      if (Object.hasOwn(decision, "exclude_reason")
        && typeof decision.exclude_reason !== "string") {
        throw new Error(`Invalid exclusion reason for ${edgeId}.`);
      }
    }
  }
  if (Object.hasOwn(schema, "study_estimate")) {
    const estimate = schema.study_estimate;
    if (!isRecord(estimate) || !["paperId", "specification", "ivId", "dvId"].every(key =>
      typeof estimate[key] === "string" && estimate[key].trim()) || estimate.ivId === estimate.dvId
      || !Number.isInteger(estimate.maxPathLength) || estimate.maxPathLength < 1 || estimate.maxPathLength > 99
      || (estimate.conditionedGroupIds !== undefined && (!Array.isArray(estimate.conditionedGroupIds)
        || estimate.conditionedGroupIds.some(id => typeof id !== "string" || !id.trim() || [estimate.ivId, estimate.dvId].includes(id))))
      || (estimate.instrumentId != null && (typeof estimate.instrumentId !== "string"
        || !estimate.instrumentId.trim() || [estimate.ivId, estimate.dvId].includes(estimate.instrumentId)))) {
      throw new Error("Invalid study estimate.");
    }
  }
  for (const field of ["finding_decisions", "study_finding_decisions"]) {
    if (!Object.hasOwn(schema, field)) continue;
    if (!isRecord(schema[field])) throw new Error(`Grouping schema.${field} must be an object.`);
    for (const [rawId, decision] of Object.entries(schema[field])) {
      if (!rawId || !isRecord(decision) || decision.display_status !== "excluded") {
        throw new Error(`Invalid claim decision for ${rawId}.`);
      }
      if (Object.hasOwn(decision, "reason_code")
        && !["not_relevant_to_target_population", "not_relevant_to_focal_contrast", "concept_miscategorized", "other"].includes(decision.reason_code)) {
        throw new Error(`Invalid claim exclusion reason for ${rawId}.`);
      }
      if (Object.hasOwn(decision, "reason_text") && typeof decision.reason_text !== "string") {
        throw new Error(`Invalid claim exclusion text for ${rawId}.`);
      }
      if (Object.hasOwn(decision, "reason_text") && !decision.reason_text.trim()) {
        throw new Error(`Claim exclusion text must not be blank for ${rawId}.`);
      }
    }
  }
  if (Object.hasOwn(schema, "finding_reviews")) {
    if (!isRecord(schema.finding_reviews)) throw new Error("Grouping schema.finding_reviews must be an object.");
    for (const [rawId, review] of Object.entries(schema.finding_reviews)) {
      if (!rawId || !isRecord(review) || review.status !== "retained"
        || typeof review.reason_text !== "string" || !review.reason_text.trim()
        || schema.finding_decisions?.[rawId]?.display_status === "excluded") {
        throw new Error(`Invalid retained claim review for ${rawId}.`);
      }
    }
  }
  for (const [field, noun, allowed] of [
    ["confounder_statuses", "confounder", [...Object.keys(CONFOUNDER_STATUSES), "other"]],
    ["collider_statuses", "collider", ["unaddressed", "not_conditioned_on", "conditioned_by_design", "other"]],
    ["exclusion_statuses", "exclusion restriction", ["unaddressed", "explicitly_controlled", "instrument_only_via_x", "variable_only_via_x", "removed_other"]],
  ]) {
    if (!Object.hasOwn(schema, field)) continue;
    if (!isRecord(schema[field])) throw new Error(`Grouping schema.${field} must be an object.`);
    for (const [key, decision] of Object.entries(schema[field])) {
      if (!isRecord(decision) || !allowed.includes(decision.status)) {
        throw new Error(`Invalid ${noun} status for ${key}.`);
      }
      if (Object.hasOwn(decision, "text") && (typeof decision.text !== "string" || !decision.text.trim())) {
        throw new Error(`Invalid ${noun} status text for ${key}.`);
      }
      for (const list of ["asserted_effects", "rejected_effects"]) if (Object.hasOwn(decision, list)) {
        if (!Array.isArray(decision[list]) || decision[list].some(effect => !isRecord(effect)
          || typeof effect.sourceId !== "string" || !effect.sourceId || typeof effect.targetId !== "string"
          || !effect.targetId || effect.sourceId === effect.targetId)) throw new Error(`Invalid ${noun} graph claim for ${key}.`);
      }
    }
  }
  return schema;
}
