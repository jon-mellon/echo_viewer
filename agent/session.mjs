import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import * as projectOps from "../site/dag_project.mjs";
import * as visibility from "../site/variable_visibility.mjs";
import { CONFOUNDER_STATUSES, EXCLUSION_STATUSES, confounderKey, diagnosticKey, scopedDecisions } from "../site/confounder_status.mjs";
import { checkAdjustmentClaim, checkOnlyViaClaim, findConditionedColliderRoute } from "../site/causal_neighborhood.mjs";
import { fullCompileDag } from "../site/compiled_dag.mjs";
import { deriveDagView } from "../site/dag_view.mjs";
import { effectiveStudyGraph } from "../site/study_graph.mjs";
import { buildCandidateQueue } from "../site/dag_candidates.mjs";
import { groupNeighborSuggestions } from "../site/dag_search.mjs";
import { validateGroupingSchema } from "../site/data_validation.mjs";
import { canonicalizeWorkingSchema, publishWorkingSchema } from "../site/dag_publication_core.mjs";
import { agentDataSelection } from "./default_data.mjs";
import { publicationPermalink } from "../site/published_schema_loader.mjs";
import { browsePublishedSplits, listOwnPublishedSplits, loadPublishedSplitMembership } from "../site/published_split_browser.mjs";
import { filterSavedSplits } from "../site/previous_split_candidates.mjs";
import { JEV_BATCH_SIZE, JEV_TEST_SIZE, cappedKeyStatus, randomSampleIds,
  jevRecords, jevRequest, jevResults, openRouterJson, parseJevPricing,
  jevRequestSizes, estimatedJevCharge } from "../site/definition_jev_core.mjs";
import { DIRECT_PATH, MAX_ARM_LENGTH, checkAdjustmentEnabled, checkOnlyViaEnabled } from "./diagnostic_checks.mjs";
import { agentHome, clonePublication, openLocalPublication, localEvidence } from "./local_data.mjs";
import { decisionChanges, estimateKey, reviewFingerprint, validateReview } from "./estimate_review.mjs";

function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value, (_, item) => item instanceof Set ? [...item] : item instanceof Map ? Object.fromEntries(item) : item));
}
function ownGroup(schema, id) { return schema.groups.find(group => group.group_id === id); }
function projectFromSchema(schema, anchors = {}) {
  const project = projectOps.createProject({ projectId: randomUUID(), groupingSetId: schema.grouping_set_id });
  const typeId = type => schema.groups.find(group => group.type === type)?.group_id || "";
  return { ...project, groups: structuredClone(schema.groups),
    iv_group_id: anchors.ivId || typeId("iv"), dv_group_id: anchors.dvId || typeId("dv"),
    instrument_group_id: Object.hasOwn(anchors, "instrumentId") ? anchors.instrumentId : typeId("instrument") || null,
    link_decisions: structuredClone(schema.link_decisions || {}),
    finding_decisions: structuredClone(schema.finding_decisions || {}),
    confounder_statuses: structuredClone(schema.confounder_statuses || {}),
    exclusion_statuses: structuredClone(schema.exclusion_statuses || {}),
    collider_statuses: structuredClone(schema.collider_statuses || {}),
    rejected_variables: structuredClone(schema.rejected_variables || []) };
}

/** The catch-all group is not a concept, so it can never be a confounder or lie on a path. */
export const CATCH_ALL_GROUP_IDS = new Set(["category-other"]);

function isStudyGroup(group) {
  return !CATCH_ALL_GROUP_IDS.has(group.group_id) &&
    !(group.provenance?.source_group_ids_retained_as_residuals &&
      group.provenance.source_group_ids?.includes(group.group_id));
}

export class EchoAgentSession {
  constructor(record, home = agentHome()) {
    this.record = record;
    this.home = home;
    this.evidence = localEvidence(join(home, "snapshots", record.snapshotId));
  }

  static async start(options = {}) {
    const { home = agentHome(), sync = true, onProgress } = options;
    const { publicationId, snapshotId } = agentDataSelection(options);
    const source = sync
      ? await clonePublication({ publicationId, snapshotId, home, onProgress })
      : await openLocalPublication(publicationId, home);
    if (snapshotId && source.snapshotId !== snapshotId) throw new Error("Local snapshot does not match selection.");
    const record = { id: randomUUID(), status: "editing", revision: 0,
      sourcePublication: source.publication, snapshotId: source.snapshotId,
      baseSchema: source.schema, schema: structuredClone(source.schema),
      anchors: {}, operations: [], createdAt: new Date().toISOString() };
    const session = new EchoAgentSession(record, home);
    await session.save();
    return session;
  }

  static async open(id, home = agentHome()) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid session ID.");
    return new EchoAgentSession(JSON.parse(await readFile(join(home, "sessions", `${id}.json`), "utf8")), home);
  }

  get schema() { return this.record.schema; }
  get estimateReview() {
    const { estimate, anchors, estimateReviews } = this.record;
    return estimate ? estimateReviews?.[estimateKey(estimate, anchors)] : null;
  }
  get project() {
    const project = projectFromSchema(this.schema, this.record.anchors);
    const review = this.estimateReview;
    if (!review) return project;
    Object.assign(project.finding_decisions, review.findingDecisions);
    project.conditionedGroupIds = review.conditionedGroupIds || [];
    const fingerprint = reviewFingerprint(project);
    const reviewed = decisions => Object.fromEntries(Object.entries(decisions).flatMap(([key, decision]) =>
      decision.fingerprint === fingerprint ? [[key, { status: decision.status, text: decision.text }]] : []));
    return { ...project, confounder_statuses: reviewed(review.confounders), exclusion_statuses: reviewed(review.exclusions) };
  }
  get publicationSchema() {
    const review = this.estimateReview;
    if (!review) return this.schema;
    const project = this.project;
    return { ...this.schema, study_estimate: { ...this.record.estimate, ...this.record.anchors,
      conditionedGroupIds: project.conditionedGroupIds },
      confounder_statuses: project.confounder_statuses, exclusion_statuses: project.exclusion_statuses,
      study_finding_decisions: review.findingDecisions };
  }
  get status() { return this.record.status; }
  ownerStorage() {
    return {
      getItem: key => key === "echo-owner-token" ? process.env.ECHO_OWNER_TOKEN || null
        : this.record.pendingPublication?.key === key ? JSON.stringify(this.record.pendingPublication.value) : null,
      removeItem: key => { if (this.record.pendingPublication?.key === key) delete this.record.pendingPublication; },
    };
  }
  async browseSplits({ sourceGroupIds }) {
    const ids = [...new Set(sourceGroupIds || [])];
    if (!ids.length || ids.some(id => !ownGroup(this.schema, id))) {
      throw new Error("Choose existing source groups before browsing published splits.");
    }
    return browsePublishedSplits(ids, null, { storage: this.ownerStorage(),
      ...(this.publishedSplitFetch ? { fetchImpl: this.publishedSplitFetch } : {}) });
  }
  async searchSavedSplits({ query = "", sourceGroupIds = [] }) {
    if ((!query.trim() && !sourceGroupIds.length) || sourceGroupIds.some(id => !ownGroup(this.schema, id))) {
      throw new Error("Search by text or select existing source groups.");
    }
    const rows = await listOwnPublishedSplits({ storage: this.ownerStorage(), fetchImpl: this.publishedSplitFetch });
    const current = new Set(this.schema.groups.map(group => group.group_id));
    return filterSavedSplits(rows, { query, sourceGroupIds })
      .filter(row => row.source_group_ids.every(id => current.has(id)))
      .map(({ publication_id, group_id, split_id, name, description, source_group_ids, source_labels }) =>
        ({ publication_id, group_id, split_id, name, description, source_group_ids, source_labels }));
  }
  async applyPublishedSplit({ sourceGroupIds, publicationId, groupId, newGroupId, residualLabels,
    role = "candidate", edit = false, requiredVariableIds = [], candidateEvidence = [] }) {
    if (!publicationId || !groupId) throw new Error("Choose a published split by publication and group ID.");
    const rows = await this.browseSplits({ sourceGroupIds });
    const row = rows.find(candidate => candidate.publication_id === publicationId && candidate.group_id === groupId);
    if (!row) throw new Error("The selected approved split is not available for these source groups.");
    const ids = await loadPublishedSplitMembership(row, null, this.publishedSplitFetch || fetch);
    const sources = sourceGroupIds.map(id => ownGroup(this.schema, id));
    const eligible = new Set(sources.flatMap(group => group.variable_ids));
    if (!ids.length || ids.some(id => !eligible.has(id))
      || sources.some(group => group.variable_ids.every(id => ids.includes(id)))) {
      throw new Error("This published split does not fit the current source assignments.");
    }
    if (requiredVariableIds.length && !requiredVariableIds.some(id => ids.includes(id))) {
      throw new Error("This published split omits the focal variable. Keep its current group or choose a split that includes it.");
    }
    return this.split({ sourceGroupIds, newGroupId, newLabel: row.name,
      newDescription: row.description, residualLabels, newVariableIds: ids,
      role, edit, splitId: row.split_id, candidateEvidence });
  }
  async save(record = this.record) {
    const path = join(this.home, "sessions", `${record.id}.json`);
    await mkdir(join(this.home, "sessions"), { recursive: true });
    const temporary = `${path}.part-${process.pid}`;
    await writeFile(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, path);
  }
  summary() {
    return { sessionId: this.record.id, status: this.status, revision: this.record.revision,
      sourcePublicationId: this.record.sourcePublication.id, snapshotId: this.record.snapshotId,
      groups: this.schema.groups.length, operations: this.record.operations.length,
      anchors: this.record.anchors, estimate: this.record.estimate || null, publication: this.record.published || null };
  }
  async mutate(name, args, operation) {
    if (this.status !== "editing") throw new Error(`Session is ${this.status}; start a new session to edit.`);
    const original = this.record.schema;
    const next = structuredClone(original);
    const record = { ...this.record };
    await operation(next, record);
    // Project operations can leave optional properties undefined. Echo's
    // persisted schema is JSON, so remove those before schema validation.
    const canonicalNext = JSON.parse(JSON.stringify(next));
    validateGroupingSchema(canonicalNext);
    record.schema = canonicalNext;
    record.revision += 1;
    record.operations = [...record.operations, { name, args, at: new Date().toISOString() }];
    await this.save(record);
    this.record = record;
    return this.summary();
  }
  async upsertGroup({ groupId, label, description = "", type = "candidate" }) {
    if (!groupId || !String(label || "").trim()) throw new Error("Group ID and label are required.");
    return this.mutate("upsert_group", { groupId, label, description, type }, schema => {
      const project = projectFromSchema(schema, this.record.anchors);
      const existing = ownGroup(schema, groupId);
      const group = { ...(existing || { group_id: groupId, variable_ids: [], source: "agent" }),
        label: label.trim(), description: description.trim(), type };
      schema.groups = projectOps.upsertGroup(project, group, new Date().toISOString()).groups;
    });
  }
  async assignVariables({ groupId, variableIds }) {
    if (!ownGroup(this.schema, groupId)) throw new Error("Unknown group.");
    const ids = [...new Set(variableIds || [])];
    const rows = await this.evidence.variables(ids);
    if (rows.length !== ids.length) throw new Error("One or more variable IDs are absent from the pinned evidence snapshot.");
    const canonicalIds = [...new Set(rows.map(row => row.canonical_variable_id || row.variable_id))];
    return this.mutate("assign_variables", { groupId, variableIds: ids }, schema => {
      const project = projectFromSchema(schema, this.record.anchors);
      schema.groups = projectOps.addMembers(project, groupId, canonicalIds, new Date().toISOString()).groups;
    });
  }
  async removeVariables({ groupId, variableIds }) {
    if (!ownGroup(this.schema, groupId)) throw new Error("Unknown group.");
    return this.mutate("remove_variables", { groupId, variableIds }, schema => {
      schema.groups = projectOps.removeMembers(projectFromSchema(schema), groupId, variableIds, new Date().toISOString()).groups;
    });
  }
  async split({ sourceGroupIds, newGroupId, newLabel, newDescription = "", residualLabels,
    newVariableIds, role = "candidate", splitId = null, edit = false, candidateEvidence = [] }) {
    if ([...String(newDescription).trim()].length < 20) {
      throw new Error("Split descriptions must be at least 20 characters.");
    }
    if (role === "candidate" && candidateEvidence.length) {
      const selected = new Set(newVariableIds);
      for (const { sourceGroupId, variableIds } of candidateEvidence) {
        const moved = variableIds.filter(id => selected.has(id)).length;
        const issue = moved === 0 ? "move none of the retained findings"
          : moved === variableIds.length ? "move the entire retained fork together" : null;
        if (issue) {
          throw new Error(`This split would ${issue} for ${sourceGroupId}. Keep the current status and finish, or choose a split that separates its retained evidence.`);
        }
      }
    }
    return this.mutate(edit ? "edit_split" : "split", { sourceGroupIds, newGroupId, newLabel, newDescription,
      residualLabels, newVariableIds, role, splitId }, (schema, record) => {
      const operation = edit ? projectOps.updateSplitCategories : projectOps.splitCategories;
      const next = operation(projectFromSchema(schema, this.record.anchors), {
        sourceGroupIds, newGroupId, newLabel, newDescription, residualLabels,
        newVariableIds, role, splitId, timestamp: new Date().toISOString(),
      });
      schema.groups = next.groups;
      const nextAnchors = { ...record.anchors };
      if (next.iv_group_id === newGroupId) nextAnchors.ivId = newGroupId;
      if (next.dv_group_id === newGroupId) nextAnchors.dvId = newGroupId;
      if (next.instrument_group_id === newGroupId) nextAnchors.instrumentId = newGroupId;
      if (Object.keys(nextAnchors).some(key => nextAnchors[key] !== record.anchors[key])) delete record.estimate;
      record.anchors = nextAnchors;
    });
  }
  async rejectVariables({ variableIds, reason = "low_quality" }) {
    const ids = [...new Set(variableIds || [])];
    const rows = await this.evidence.variables(ids);
    if (rows.length !== ids.length) throw new Error("One or more variable IDs are absent from the pinned evidence snapshot.");
    const canonicalIds = [...new Set(rows.map(row => row.canonical_variable_id || row.variable_id))];
    const labelById = new Map(rows.map(row => [row.canonical_variable_id || row.variable_id,
      row.display_label || row.concept_label || ""]));
    return this.mutate("reject_variables", { variableIds: ids, reason }, schema => {
      const project = projectFromSchema(schema);
      const alreadyRejected = visibility.rejectedIds(project.rejected_variables, new Map(), new Map());
      const entries = canonicalIds.filter(id => !alreadyRejected.has(id)).map(id => ({
        variable_id: id, member_variable_ids: [id], label: labelById.get(id),
        reason, flagged_at: new Date().toISOString(), previous_group_ids: schema.groups
          .filter(group => group.variable_ids.includes(id)).map(group => group.group_id) }));
      const next = visibility.rejectVariables(project, entries, new Map(), new Map());
      schema.rejected_variables = next.rejected_variables;
      schema.groups = projectOps.removeMembersEverywhere(next, canonicalIds).project.groups;
      schema.hidden_variable_ids = [...new Set([...(schema.hidden_variable_ids || []), ...canonicalIds])].sort();
    });
  }
  async restoreVariables({ variableIds }) {
    const ids = [...new Set(variableIds || [])];
    const resolvedIds = [...new Set([...ids, ...(await this.evidence.variables(ids))
      .map(row => row.canonical_variable_id || row.variable_id)])];
    return this.mutate("restore_variables", { variableIds: ids }, schema => {
      let project = projectFromSchema(schema);
      const previousRejections = project.rejected_variables;
      const restored = new Set();
      for (const id of resolvedIds) project = visibility.restoreRejection(project, id, new Map(), new Map());
      for (const entry of previousRejections) {
        if (project.rejected_variables.includes(entry)) continue;
        const memberIds = entry.member_variable_ids?.length ? entry.member_variable_ids : [entry.variable_id];
        for (const id of memberIds) restored.add(id);
        restored.add(entry.variable_id);
        const previousGroup = entry.previous_group_ids?.find(groupId => ownGroup(schema, groupId));
        const unassigned = memberIds.filter(id => !project.groups.some(group => group.variable_ids.includes(id)));
        if (previousGroup && unassigned.length) project = projectOps.addMembers(project, previousGroup, unassigned, new Date().toISOString());
      }
      schema.rejected_variables = project.rejected_variables;
      schema.groups = project.groups;
      schema.hidden_variable_ids = (schema.hidden_variable_ids || []).filter(id => !restored.has(id) && !resolvedIds.includes(id));
    });
  }
  async setAnchors({ ivId, dvId, instrumentId = null }) {
    const ids = [ivId, dvId, instrumentId].filter(Boolean);
    if (ids.some(id => !ownGroup(this.schema, id)) || !ivId || !dvId || ivId === dvId) {
      throw new Error("Choose distinct existing IV and DV groups and an optional distinct instrument.");
    }
    if (instrumentId && (instrumentId === ivId || instrumentId === dvId)) throw new Error("Instrument must be distinct.");
    return this.mutate("set_anchors", { ivId, dvId, instrumentId }, (schema, record) => {
      let project = projectFromSchema(schema, this.record.anchors);
      const timestamp = new Date().toISOString();
      project = projectOps.promoteAnchor(project, "iv", ivId, timestamp);
      project = projectOps.promoteAnchor(project, "dv", dvId, timestamp);
      schema.groups = project.groups;
      if (ivId !== record.anchors.ivId || dvId !== record.anchors.dvId || instrumentId !== (record.anchors.instrumentId ?? null)) {
        delete record.estimate;
      }
      record.anchors = { ivId, dvId, instrumentId };
    });
  }
  async setEstimate({ paperId, specification, maxPathLength, conditionedGroupIds }) {
    const { ivId, dvId } = this.record.anchors;
    if (!ivId || !dvId) throw new Error("Set the exposure and outcome anchors before selecting an estimate.");
    if (typeof paperId !== "string" || !paperId.trim() || typeof specification !== "string" || !specification.trim()) {
      throw new Error("Supply a paper ID and an exact estimate specification, including the model and sample when applicable.");
    }
    const identity = { paperId: paperId.trim(), specification: specification.trim() };
    const key = estimateKey(identity, this.record.anchors);
    const previous = this.record.estimateReviews?.[key];
    const depth = maxPathLength ?? previous?.maxPathLength ?? 1;
    if (!Number.isInteger(depth) || depth < 1 || depth > 99) {
      throw new Error("Review path length must be an integer from 1 to 99.");
    }
    if (conditionedGroupIds !== undefined && (!Array.isArray(conditionedGroupIds)
      || conditionedGroupIds.some(id => !ownGroup(this.schema, id) || [ivId, dvId].includes(id) || CATCH_ALL_GROUP_IDS.has(id)))) {
      throw new Error("Conditioning groups must be existing groups distinct from the exposure and outcome.");
    }
    const estimate = { ...identity, maxPathLength: depth };
    return this.mutate("set_estimate", { ...estimate, ...(conditionedGroupIds === undefined ? {} : { conditionedGroupIds }) }, (_schema, record) => {
      record.estimate = estimate;
      record.estimateReviews = { ...record.estimateReviews, [key]: {
        confounders: {}, exclusions: {}, findingDecisions: {}, findingReviews: {}, ...previous,
        maxPathLength: depth,
        conditionedGroupIds: conditionedGroupIds === undefined ? previous?.conditionedGroupIds || []
          : [...new Set(conditionedGroupIds)].sort(),
      } };
    });
  }
  updateEstimateReview(record, changes) {
    const key = estimateKey(record.estimate, record.anchors);
    record.estimateReviews = { ...record.estimateReviews, [key]: { ...record.estimateReviews[key], ...changes } };
  }
  async setEdgeDecision({ edgeId, excluded, reason = "" }) {
    const graph = await this.graph();
    if (!graph.dag.edges.some(edge => edge.edge_id === edgeId)) throw new Error("Unknown graph edge.");
    return this.mutate("set_edge_decision", { edgeId, excluded, reason }, schema => {
      const project = projectFromSchema(schema);
      schema.link_decisions = projectOps.setLinkDecision(project, edgeId,
        excluded ? { display_status: "excluded", ...(reason ? { exclude_reason: reason } : {}) } : null).link_decisions;
    });
  }
  async setFindingDecision({ rawLinkId, excluded, reasonCode = "", reasonText = "" }) {
    if (!(await this.evidence.rawLinks([rawLinkId])).length) throw new Error("Unknown finding ID.");
    if (!excluded && reasonCode) throw new Error("Reason codes apply only to excluded findings.");
    const review = this.estimateReview;
    if (reasonCode === "not_relevant_to_focal_contrast" && !review) {
      throw new Error("Select the estimate before excluding a finding for the focal contrast.");
    }
    const decision = excluded ? { display_status: "excluded", ...(reasonCode ? { reason_code: reasonCode } : {}),
      ...(reasonText ? { reason_text: reasonText } : {}) } : null;
    const retained = !excluded && reasonText.trim() ? { status: "retained", reason_text: reasonText } : null;
    return this.mutate("set_finding_decision", { rawLinkId, excluded, reasonCode, reasonText }, (schema, record) => {
      if (review) {
        const findingDecisions = { ...review.findingDecisions };
        const findingReviews = { ...review.findingReviews };
        if (decision) findingDecisions[rawLinkId] = decision;
        else delete findingDecisions[rawLinkId];
        if (retained) findingReviews[rawLinkId] = retained;
        else delete findingReviews[rawLinkId];
        // Use the same decision validation as the working schema.
        validateGroupingSchema({ ...schema, finding_decisions: findingDecisions, finding_reviews: findingReviews });
        this.updateEstimateReview(record, { findingDecisions, findingReviews });
        return;
      }
      const project = projectFromSchema(schema);
      schema.finding_decisions = projectOps.setFindingDecision(project, rawLinkId, decision).finding_decisions;
      schema.finding_reviews ||= {};
      if (retained) schema.finding_reviews[rawLinkId] = retained;
      else delete schema.finding_reviews[rawLinkId];
    });
  }
  async setConfounderStatus({ groupId, status, text = "", rejectedPaths = [], evidence }) {
    const { ivId, dvId } = this.record.anchors;
    if (!ivId || !dvId || !ownGroup(this.schema, groupId) || [ivId, dvId].includes(groupId) || CATCH_ALL_GROUP_IDS.has(groupId)) {
      throw new Error("Choose anchors and an existing candidate group first.");
    }
    // "other" is still accepted: older confounder decisions use it and the schema validator allows it.
    if (!Object.hasOwn(CONFOUNDER_STATUSES, status) && status !== "other") {
      throw new Error(`Unknown confounder status "${status}". Use one of: ${[...Object.keys(CONFOUNDER_STATUSES), "other"].join(", ")}.`);
    }
    const review = this.estimateReview;
    if (!review && evidence) throw new Error("Select an estimate before recording a structured evidence review.");
    const project = this.project;
    const checked = review ? await validateReview({ evidence, status, text, groupId,
      project: { ...project, groups: project.groups.filter(isStudyGroup) },
      rawLinks: ids => this.evidence.rawLinks(ids) }) : null;
    if (status === "causes_y_only_via_x" && (review || checkOnlyViaEnabled())) await this.requireOnlyViaRejections(groupId, rejectedPaths, text);
    if (status === "not_in_minimal_adjustment_set" && (review || checkAdjustmentEnabled())) {
      await this.requireAdjustmentExplanation(groupId, review ? "" : text);
    }
    const key = confounderKey(ivId, dvId, groupId);
    return this.mutate("set_confounder_status", { groupId, status, text, ...(rejectedPaths.length ? { rejectedPaths } : {}),
      ...(checked ? { evidence: checked } : {}) }, (schema, record) => {
      if (review) {
        const confounders = { ...review.confounders, [key]: {
          status, text, evidence: checked, rejectedPaths, fingerprint: reviewFingerprint(project),
        } };
        this.updateEstimateReview(record, { confounders });
        return;
      }
      schema.confounder_statuses ||= {};
      schema.confounder_statuses[key] = { status, ...(text ? { text } : {}) };
    });
  }
  /** With ECHO_CHECK_ONLY_VIA on, the agent must reject each other route to the outcome and say why. */
  async requireOnlyViaRejections(groupId, rejectedPaths, text) {
    const { ivId, dvId } = this.record.anchors;
    const { dag } = await this.graph();
    const { direct, otherPaths } = checkOnlyViaClaim({ links: dag.edges, confounderId: groupId, mediatorId: ivId, outcomeId: dvId });
    const found = [...(direct ? [DIRECT_PATH] : []), ...otherPaths.map(route => route.viaId)];
    if (!found.length) {
      if (rejectedPaths.length) throw new Error(`rejectedPaths lists routes the graph does not hold: ${rejectedPaths.map(id => JSON.stringify(id)).join(", ")}. No other route from "${groupId}" to "${dvId}" up to two links was found, so leave rejectedPaths out.`);
      return;
    }
    const describe = id => id === DIRECT_PATH ? `${groupId} → ${dvId} (direct)` : `${groupId} → ${id} → ${dvId}`;
    const unknown = rejectedPaths.filter(id => !found.includes(id));
    if (unknown.length) throw new Error(`rejectedPaths lists routes the graph does not hold: ${unknown.map(id => JSON.stringify(id)).join(", ")}. The routes found are: ${found.map(describe).join("; ")}.`);
    const missing = found.filter(id => !rejectedPaths.includes(id));
    if (missing.length) {
      throw new Error(`"causes_y_only_via_x" claims "${groupId}" reaches "${dvId}" only through "${ivId}", but the graph has other routes: ${missing.map(describe).join("; ")}. `
        + `Repeat the call with rejectedPaths including ${missing.map(id => JSON.stringify(id)).join(", ")} and with text explaining, for each, which link is not a real causal effect and why; or choose another status.`);
    }
    if (!text.trim()) throw new Error(`rejectedPaths covers every route, but text is empty. Explain, for each of ${found.map(describe).join("; ")}, which link is not a real causal effect and why.`);
  }
  /** With ECHO_CHECK_ADJUSTMENT on, the agent must say what blocks each open backdoor route through the confounder. */
  async requireAdjustmentExplanation(groupId, text, dag) {
    const { ivId, dvId } = this.record.anchors;
    dag ??= (await this.graph()).dag;
    const project = this.project;
    const decisions = scopedDecisions(project, "confounders").filter(row => row.groupId !== groupId);
    const conditionedIds = [...new Set([...(project.conditionedGroupIds || []).filter(id => id !== groupId),
      ...decisions.filter(row => row.status === "explicitly_controlled").map(row => row.groupId)])];
    const controlledIds = [...new Set([...conditionedIds,
      ...decisions.filter(row => row.status === "accounted_for_by_design").map(row => row.groupId)])];
    const { openRoutes, totalRoutes } = checkAdjustmentClaim({ links: dag.edges, confounderId: groupId, ivId, dvId,
      controlledIds, maxArmLength: MAX_ARM_LENGTH });
    if (this.estimateReview && !totalRoutes) {
      const route = findConditionedColliderRoute({ links: dag.edges, confounderId: groupId, ivId, dvId, controlledIds: conditionedIds,
        maxLength: 2 * MAX_ARM_LENGTH });
      if (route) throw new Error(`Conditioning in this estimate can open a backdoor route through "${groupId}": ${route}. Reassess the conditioning decisions and evidence for this route.`);
    }
    if (!totalRoutes || text.trim()) return;
    const shown = openRoutes.map(route => route.display).join("; ");
    throw new Error(`"not_in_minimal_adjustment_set" claims adjusting for "${groupId}" is unnecessary, but ${totalRoutes} open backdoor route${totalRoutes === 1 ? "" : "s"} run through it that no adjusted-for group blocks`
      + `${totalRoutes > openRoutes.length ? ` (showing ${openRoutes.length})` : ""}: ${shown}. `
      + `Adjusted for now: ${controlledIds.length ? controlledIds.join(", ") : "none"}. `
      + (this.estimateReview
        ? "Record the estimate-specific adjustment decision for the blocking group or exclude the inapplicable supporting findings for this estimate. Then reassess the candidate."
        : "Repeat the call with text saying, for each route, which group blocks it (and set that group to explicitly_controlled or accounted_for_by_design) or which link is not a real causal effect and why; or choose another status."));
  }
  async setExclusionStatus({ groupId, status, text = "" }) {
    const { iv_group_id: ivId, dv_group_id: dvId, instrument_group_id: instrumentId } = this.project;
    if (!ivId || !dvId || !instrumentId || !ownGroup(this.schema, groupId)) {
      throw new Error("Choose an IV, DV and instrument and an existing group first.");
    }
    if (!Object.hasOwn(EXCLUSION_STATUSES, status)) {
      throw new Error(`Unknown exclusion status "${status}". Use one of: ${Object.keys(EXCLUSION_STATUSES).join(", ")}.`);
    }
    const review = this.estimateReview;
    const key = diagnosticKey(this.project, "exclusion", groupId);
    return this.mutate("set_exclusion_status", { groupId, status, text }, (schema, record) => {
      if (review) {
        if (!text.trim()) throw new Error("Explain the exclusion restriction decision for this estimate.");
        this.updateEstimateReview(record, { exclusions: { ...review.exclusions,
          [key]: { status, text, fingerprint: reviewFingerprint(this.project) } } });
        return;
      }
      schema.exclusion_statuses ||= {};
      schema.exclusion_statuses[key] = { status, ...(text ? { text } : {}) };
    });
  }
  async jevClassify(phase, { sourceGroupIds, description, useAIWhenPublishedAvailable = false }) {
    if (this.status !== "editing") throw new Error("Session is not editable.");
    const sourceIds = [...new Set(sourceGroupIds || [])];
    const groups = sourceIds.map(id => ownGroup(this.schema, id));
    if (!sourceIds.length || groups.some(group => !group)) throw new Error("Choose existing source groups.");
    const eligible = [...new Set(groups.flatMap(group => group.variable_ids))];
    if (!eligible.length || !String(description || "").trim()) throw new Error("Source variables and a target definition are required.");
    let publishedSplitLookup = null;
    if (phase === "test") {
      try {
        const candidates = await this.browseSplits({ sourceGroupIds: sourceIds });
        publishedSplitLookup = { status: "ok", candidates };
        if (candidates.length && !useAIWhenPublishedAvailable) {
          return { phase: "published_lookup", candidates,
            next: "Review these approved splits. Apply one with echo_apply_published_split, or call echo_jev_test with useAIWhenPublishedAvailable: true if none fits the intended definition." };
        }
      } catch (error) {
        publishedSplitLookup = { status: "unavailable", error: String(error?.message || error) };
      }
    }
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) throw new Error("Set OPENROUTER_API_KEY outside the repository.");
    const problem = cappedKeyStatus((await openRouterJson("/api/v1/key", key)).data);
    if (problem) throw new Error(problem);
    const previous = this.record.jev;
    const sameSource = previous && JSON.stringify(previous.sourceGroupIds) === JSON.stringify(sourceIds)
      && JSON.stringify(previous.eligible) === JSON.stringify(eligible);
    if (phase === "full" && (!sameSource || previous.description !== description || !previous.testComplete)) {
      throw new Error("Run the Jev test on this definition first.");
    }
    if (phase === "test" && (!sameSource || previous.description !== description)) {
      this.record.jev = { sourceGroupIds: sourceIds, eligible, description,
        sample: sameSource ? previous.sample : randomSampleIds(eligible, JEV_TEST_SIZE),
        test: [], full: [], testComplete: false, fullComplete: false };
      await this.save();
    }
    const run = this.record.jev;
    const sample = new Set(run.sample);
    const ids = phase === "test" ? run.sample : eligible.filter(id => !sample.has(id));
    const done = new Map((run[phase] || []).map(row => [row.id, row]));
    for (let offset = 0; offset < ids.length; offset += JEV_BATCH_SIZE) {
      const batchIds = ids.slice(offset, offset + JEV_BATCH_SIZE);
      if (batchIds.every(id => done.has(id))) continue;
      const variables = await this.evidence.variables(batchIds);
      const byId = new Map(variables.map(variable => [variable.variable_id, variable]));
      const records = jevRecords(batchIds, id => byId.get(id));
      const response = await openRouterJson("/api/alpha/decisions", key, {
        method: "POST", body: JSON.stringify(jevRequest(records, description)),
      });
      const results = jevResults(response, records);
      for (const row of results) done.set(row.id, row);
      run[phase] = ids.filter(id => done.has(id)).map(id => done.get(id));
      await this.save();
    }
    run[`${phase}Complete`] = true;
    await this.save();
    return { phase, results: run[phase], fullCount: eligible.length, completed: run[phase].length,
      ...(publishedSplitLookup ? { publishedSplitLookup } : {}) };
  }
  async jevOverride({ variableId, side }) {
    const run = this.record.jev;
    if (!run?.fullComplete || !["new", "leftover"].includes(side)) throw new Error("Run the full split before reviewing choices.");
    const row = [...run.test, ...run.full].find(item => item.id === variableId);
    if (!row) throw new Error("Variable is not in this Jev run.");
    row.side = side;
    await this.save();
    return { variableId, side };
  }
  async jevEstimate({ sourceGroupIds, description, useAIWhenPublishedAvailable = false }) {
    if (this.status !== "editing") throw new Error("Session is not editable.");
    const sourceIds = [...new Set(sourceGroupIds || [])];
    const groups = sourceIds.map(id => ownGroup(this.schema, id));
    if (!groups.length || groups.some(group => !group)) throw new Error("Choose existing source groups.");
    if (!String(description || "").trim()) throw new Error("Provide a target definition.");
    let publishedSplitLookup;
    try {
      const candidates = await this.browseSplits({ sourceGroupIds: sourceIds });
      publishedSplitLookup = { status: "ok", candidates };
      if (candidates.length && !useAIWhenPublishedAvailable) {
        return { phase: "published_lookup", candidates,
          next: "Review these approved splits. Apply one with echo_apply_published_split, or repeat with useAIWhenPublishedAvailable: true if none fits." };
      }
    } catch (error) {
      publishedSplitLookup = { status: "unavailable", error: String(error?.message || error) };
    }
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) throw new Error("Set OPENROUTER_API_KEY outside the repository.");
    const problem = cappedKeyStatus((await openRouterJson("/api/v1/key", key)).data);
    if (problem) throw new Error(problem);
    const model = await openRouterJson("/api/v1/model/typesafe/jev-1.13", key);
    const pricing = parseJevPricing(model.data?.pricing);
    if (!pricing) throw new Error("Jev pricing is unavailable.");
    const ids = [...new Set(groups.flatMap(group => group.variable_ids))];
    const variables = await this.evidence.variables(ids);
    const byId = new Map(variables.map(variable => [variable.variable_id, variable]));
    const prior = this.record.jev;
    const sampleIds = prior && JSON.stringify(prior.eligible) === JSON.stringify(ids)
      ? prior.sample : randomSampleIds(ids, JEV_TEST_SIZE);
    if (!prior || JSON.stringify(prior.eligible) !== JSON.stringify(ids) || prior.description !== description) {
      this.record.jev = { sourceGroupIds: [...new Set(sourceGroupIds)], eligible: ids, description,
        sample: sampleIds, test: [], full: [], testComplete: false, fullComplete: false };
      await this.save();
    }
    const records = jevRecords(ids, id => byId.get(id));
    const sample = jevRecords(sampleIds, id => byId.get(id));
    const test = jevRequestSizes(sample, description);
    const full = jevRequestSizes(records, description);
    return { variables: records.length, testVariables: sample.length,
      estimatedTestUsd: estimatedJevCharge(test, pricing), estimatedFullUsd: estimatedJevCharge(full, pricing),
      model: "typesafe/jev-1.13", publishedSplitLookup };
  }
  async jevApplySplit({ newGroupId, newLabel, newDescription = "", residualLabels,
    role = "candidate", edit = false, splitId = null, candidateEvidence = [] }) {
    const run = this.record.jev;
    if (!run?.fullComplete) throw new Error("Run and review the full Jev split first.");
    const chosen = [...run.test, ...run.full].filter(row => row.side === "new").map(row => row.id);
    const result = await this.split({ sourceGroupIds: run.sourceGroupIds, newGroupId, newLabel, newDescription,
      residualLabels, newVariableIds: chosen, role, edit, splitId, candidateEvidence });
    this.record.jev = null;
    await this.save();
    return result;
  }
  async graph(options = {}) {
    const rawLinks = await this.evidence.rawLinks();
    const project = this.project;
    const compiled = fullCompileDag({ schema: { ...this.schema, finding_decisions: project.finding_decisions }, project, rawLinks });
    const groups = this.schema.groups.filter(group => this.estimateReview
      ? isStudyGroup(group) : !CATCH_ALL_GROUP_IDS.has(group.group_id));
    const visible = new Set(groups.map(group => group.group_id));
    const dag = { ...compiled,
      nodes: compiled.nodes.filter(node => visible.has(node.group_id)),
      edges: compiled.edges.filter(edge => visible.has(edge.group_a) && visible.has(edge.group_b)) };
    const effective = effectiveStudyGraph({ ...project, links: dag.edges, groups });
    const view = deriveDagView({ groups: effective.groups,
      links: effective.links, ivId: project.iv_group_id, dvId: project.dv_group_id,
      instrumentId: project.instrument_group_id, maxPathLength: this.record.estimate?.maxPathLength, ...options });
    return jsonSafe({ dag: { ...dag, nodes: dag.nodes.filter(node => !effective.removed.has(node.group_id)), edges: effective.links }, baselineDag: dag, view });
  }
  async candidates() {
    const project = this.project;
    return buildCandidateQueue({ ...project, groups: project.groups.filter(group => !CATCH_ALL_GROUP_IDS.has(group.group_id)) },
      await this.evidence.candidateInputs());
  }
  async groupNeighbors({ groupId, limit = 40 }) {
    const group = ownGroup(this.schema, groupId);
    if (!group) throw new Error("Unknown group.");
    const neighbors = await this.evidence.neighbors(group.variable_ids);
    const ids = [...new Set([...group.variable_ids, ...neighbors.map(row => row.neighbor_variable_id)])];
    const variableById = new Map((await this.evidence.variables(ids)).map(row => [row.variable_id, row]));
    for (const id of group.variable_ids) {
      const variable = variableById.get(id);
      if (variable) variable.similarity_neighbors = neighbors.filter(row => row.variable_id === id)
        .map(row => ({ variable_id: row.neighbor_variable_id, llm_rank: row.llm_rank,
          cosine_similarity: row.cosine_similarity }));
    }
    const blockedIds = new Set(this.schema.groups.filter(candidate => candidate.group_id !== groupId)
      .flatMap(candidate => candidate.variable_ids));
    return groupNeighborSuggestions(group, { variableById, blockedIds, clusterMemberIds: id => [id],
      rejectedIds: new Set(this.schema.hidden_variable_ids || []), selectedUoa: null,
      uoaFilterEnabled: false, uoaMatches: () => true }, Math.max(1, Math.min(200, Number(limit) || 40)));
  }
  async reviewReport() {
    const review = this.estimateReview;
    if (!review) return null;
    const project = this.project;
    const fingerprint = reviewFingerprint(project);
    const { view } = await this.graph();
    const rows = (kind, candidates, decisions) => {
      const candidateKeys = new Map(candidates.map(groupId => [diagnosticKey(project, kind, groupId), groupId]));
      const allKeys = new Set([...candidateKeys.keys(), ...Object.keys(decisions)]);
      return [...allKeys].map(key => {
        const groupId = candidateKeys.get(key) || JSON.parse(key).at(-1);
        const decision = decisions[key];
        const state = !decision ? "unreviewed" : decision.fingerprint === fingerprint ? "reviewed" : "stale";
        const { fingerprint: _fingerprint, ...details } = decision || {};
        return { groupId, label: ownGroup(this.schema, groupId)?.label || groupId, candidate: candidateKeys.has(key), state, ...details };
      }).sort((a, b) => a.groupId.localeCompare(b.groupId));
    };
    return { estimate: this.record.estimate, conditionedGroupIds: review.conditionedGroupIds || [],
      confounders: rows("confounders", view.confounders.confounderIds, review.confounders),
      exclusions: rows("exclusion", view.exclusionViolations.violationIds, review.exclusions),
      findingDecisions: review.findingDecisions, findingReviews: review.findingReviews };
  }
  async diff() {
    const before = new Map(this.record.baseSchema.groups.map(group => [group.group_id, group]));
    const after = new Map(this.schema.groups.map(group => [group.group_id, group]));
    const changedGroups = [...after].filter(([id, group]) => JSON.stringify(group) !== JSON.stringify(before.get(id)))
      .map(([id]) => id);
    const canonical = await canonicalizeWorkingSchema(this.publicationSchema);
    const decisionFields = ["confounder_statuses", "collider_statuses", "exclusion_statuses",
      "link_decisions", "finding_decisions", "finding_reviews"];
    const decisions = Object.fromEntries(decisionFields.map(field =>
      [field, decisionChanges(this.record.baseSchema[field], this.schema[field])]));
    return { ...this.summary(), contentHash: canonical.contentHash,
      changedGroups, removedGroups: [...before.keys()].filter(id => !after.has(id)),
      findingDecisions: Object.keys(this.schema.finding_decisions || {}).length,
      edgeDecisions: Object.keys(this.schema.link_decisions || {}).length,
      rejectedVariables: (this.schema.rejected_variables || []).length,
      decisions, review: await this.reviewReport() };
  }
  async ready() {
    if (this.status !== "editing") throw new Error("Session is not editable.");
    validateGroupingSchema(this.publicationSchema);
    const emptyGroups = this.schema.groups.filter(group => !group.variable_ids.length).map(group => group.group_id);
    if (emptyGroups.length) throw new Error(`Remove empty groups before publication: ${emptyGroups.join(", ")}`);
    const diff = await this.diff();
    if (diff.review) {
      const pending = [...diff.review.confounders, ...diff.review.exclusions].filter(row => row.candidate && row.state !== "reviewed");
      if (pending.length) throw new Error(`Finish the estimate review before marking it ready. Pending: ${pending.map(row => `${row.groupId} (${row.state})`).join(", ")}.`);
      const adjustmentClaims = diff.review.confounders.filter(row => row.state === "reviewed" && row.status === "not_in_minimal_adjustment_set");
      if (adjustmentClaims.length) {
        const { dag } = await this.graph();
        for (const { groupId } of adjustmentClaims) await this.requireAdjustmentExplanation(groupId, "", dag);
      }
    } else {
      const rawLinks = await this.evidence.rawLinks();
      fullCompileDag({ schema: this.schema, project: this.project, rawLinks });
    }
    if (diff.contentHash === this.record.sourcePublication.content_hash) {
      throw new Error("Working schema already matches the starting publication.");
    }
    const record = { ...this.record, readyHash: diff.contentHash, status: "ready" };
    await this.save(record);
    this.record = record;
    return { ...diff, status: "ready" };
  }
  async publish({ maxPathLength = this.record.estimate?.maxPathLength ?? 1, showConfoundersOnly = true } = {}) {
    if (this.publishing) throw new Error("Publication is already in progress.");
    if (!["ready", "publishing", "publish_failed"].includes(this.status) || !this.record.readyHash) {
      throw new Error("Review and mark this session ready before publishing.");
    }
    if (!Number.isInteger(maxPathLength) || maxPathLength < 1 || maxPathLength > 99) {
      throw new Error("Permalink path length must be an integer from 1 to 99.");
    }
    if (typeof showConfoundersOnly !== "boolean") throw new Error("Invalid permalink confounder view option.");
    this.publishing = true;
    try {
      return await this.publishReviewedSchema({ maxPathLength, showConfoundersOnly });
    } finally {
      this.publishing = false;
    }
  }
  async publishReviewedSchema({ maxPathLength, showConfoundersOnly }) {
    const schema = this.publicationSchema;
    const current = await canonicalizeWorkingSchema(schema);
    if (current.contentHash !== this.record.readyHash) throw new Error("Schema changed after review.");
    const variableLayoutSource = await this.evidence.layoutSource();
    if (!process.env.ECHO_OWNER_TOKEN) throw new Error("Set ECHO_OWNER_TOKEN to a Cloudflare publication owner token before publishing from the agent.");
    const rawLinks = await this.evidence.rawLinks();
    this.record.status = "publishing";
    await this.save();
    try {
      const result = await publishWorkingSchema({ schema,
        previousPublication: { publication_id: this.record.sourcePublication.id,
          storage_prefix: this.record.sourcePublication.storage_prefix },
        cloudflare: { storage: this.ownerStorage(),
          persistPending: async (key, value) => {
            this.record.pendingPublication = { key, value };
            await this.save();
          },
          ...(this.publicationFetch ? { fetchImpl: this.publicationFetch } : {}),
          solve: async () => { throw new Error("ECHO_OWNER_TOKEN is invalid."); } },
        compileInput: { project: projectFromSchema(this.schema, this.record.anchors), rawLinks } });
      this.record.status = "published";
      delete this.record.publishError;
      const state = { project: this.project, data: { snapshot: { snapshot_id: this.record.snapshotId } },
        workflowMode: "dag", variableLayoutSource,
        confounderMaxPathLength: maxPathLength, showConfoundersOnly };
      this.record.published = { publicationId: result.publicationId, contentHash: result.contentHash,
        permalink: publicationPermalink(result.publicationId, undefined, state), reused: result.reused };
      await this.save();
      return this.record.published;
    } catch (error) {
      this.record.status = "publish_failed";
      this.record.publishError = String(error?.message || error);
      await this.save();
      throw error;
    }
  }
}
