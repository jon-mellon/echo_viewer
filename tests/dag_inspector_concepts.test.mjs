import test from "node:test";
import assert from "node:assert/strict";
import { createDagInspectorController, STUDY_DESIGN_EDGE_ID, STUDY_INSTRUMENT_EDGE_ID } from "../site/dag_inspector_controller.mjs";

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.ownText = "";
  }

  set textContent(value) { this.ownText = String(value); this.children = []; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent || "").join(""); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.ownText = ""; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
  click() { this.listeners.get("click")?.(); }
  focus() { globalThis.document.activeElement = this; }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const match = selector.match(/^\[data-([\w-]+)(?:='([^']+)')?\]$/);
    if (!match) return [];
    const key = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const matches = [];
    for (const child of this.children) {
      if (!(child instanceof Element)) continue;
      if (Object.hasOwn(child.dataset, key) && (match[2] === undefined || child.dataset[key] === match[2])) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
  findAll(tagName) {
    return this.children.flatMap(child => child instanceof Element
      ? [...(child.tagName === tagName ? [child] : []), ...child.findAll(tagName)] : []);
  }
}

test("group definition renders before concepts and paginates ten at a time", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const ids = Array.from({ length: 23 }, (_, index) => `v${index + 1}`);
    const group = { group_id: "g1", label: "Variable", description: "Existing definition", variable_ids: ids };
    const state = { project: { groups: [group] }, selectedEvidenceGroupId: "g1", variableById: new Map() };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const requests = [];
    const controller = createDagInspectorController({ state, elements, loadConceptLabels: requested => {
      requests.push(requested);
      return Promise.resolve(requested.map(variable_id => ({ variable_id, concept_label: `Concept ${variable_id}` })));
    } });

    assert.equal(controller.renderGroupDefinition(), true);
    assert.match(elements.edgeInspector.textContent, /Existing definition/);
    assert.equal(elements.edgeInspector.querySelectorAll("[data-exclude-concept-id]").length, 0,
      "exclude controls wait for concept labels");
    assert.equal(requests.length, 0, "concept retrieval starts after the definition is rendered");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests[0], ids.slice(0, 10));
    assert.equal(elements.edgeInspector.findAll("li").length, 10);
    assert.match(elements.edgeInspector.textContent, /Concept v1/);
    assert.equal(elements.edgeInspector.querySelectorAll("[data-exclude-concept-id]").length, 10);

    elements.edgeInspector.querySelector("[data-concept-page='next']").click();
    assert.match(elements.edgeInspector.textContent, /Existing definition/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests[1], ids.slice(10, 20));
    assert.equal(elements.edgeInspector.findAll("li").length, 10);

    elements.edgeInspector.querySelector("[data-concept-page='next']").click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests[2], ids.slice(20));
    assert.equal(elements.edgeInspector.findAll("li").length, 3);

    elements.edgeInspector.querySelector("[data-concept-page='previous']").click();
    assert.equal(requests.length, 3, "previously loaded pages are cached");
  } finally {
    globalThis.document = previousDocument;
  }
});

test("evidence shows complete study details and keeps focus within the paged direction", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName),
    createTextNode: text => ({ textContent: text }) };
  try {
    const title = "A full paper title that is deliberately longer than forty-four characters for readers";
    const population = "A population description that is deliberately longer than sixty characters and remains important";
    const ids = Array.from({ length: 6 }, (_, i) => `r${i}`);
    const edge = { edge_id: "a__b", group_a: "a", group_b: "b", a_to_b_raw_link_ids: ids, b_to_a_raw_link_ids: [] };
    const state = { project: { groups: [{ group_id: "a", label: "Exposure", variable_ids: ["v1"] },
      { group_id: "b", label: "Outcome", variable_ids: ["v2"] }], links: [edge], finding_decisions: {}, link_decisions: {} },
    selectedEdgeId: edge.edge_id, rawLinksById: new Map(ids.map(id => [id, { raw_causal_link_id: id,
      paper_id: "10.1234/example", paper_title: title, target_population: population,
      source_variable_id: "v1", target_variable_id: "v2" }])),
    variableById: new Map([["v1", { concept_label: "Source" }], ["v2", { concept_label: "Target" }]]) };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"), provenancePanel: new Element("div") };
    const controller = createDagInspectorController({ state, elements });
    controller.renderProvenance();
    assert.match(elements.provenancePanel.textContent, new RegExp(title));
    assert.match(elements.provenancePanel.textContent, new RegExp(population));
    const next = elements.provenancePanel.findAll("button").find(button => button.textContent === "Next");
    assert.equal(next["aria-label"], "Next evidence for Exposure to Outcome");
    next.click();
    assert.match(elements.provenancePanel.textContent, /6–6 of 6/);
    assert.equal(globalThis.document.activeElement["aria-label"], "Previous evidence for Exposure to Outcome");
  } finally { globalThis.document = previousDocument; }
});

test("paper checks appear on matched rows and require an exit confirmation", async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.document = { createElement: tagName => new Element(tagName), createTextNode: text => ({ textContent: text }) };
  const opened = [];
  let confirmed = false;
  let warning = "";
  globalThis.window = { confirm: message => { warning = message; return confirmed; }, open: (...args) => opened.push(args) };
  try {
    const edge = { edge_id: "a__b", group_a: "a", group_b: "b", a_to_b_raw_link_ids: ["r1", "r2"], b_to_a_raw_link_ids: [] };
    const state = { project: { groups: [{ group_id: "a", label: "A", variable_ids: ["v1"] },
      { group_id: "b", label: "B", variable_ids: ["v2"] }], links: [edge], finding_decisions: {}, link_decisions: {} },
    selectedEdgeId: edge.edge_id, rawLinksById: new Map(["r1", "r2"].map((id, i) => [id, { raw_causal_link_id: id,
      paper_id: `10.1234/${i}`, source_variable_id: "v1", target_variable_id: "v2" }])),
    variableById: new Map([["v1", { concept_label: "Source" }], ["v2", { concept_label: "Target" }]]) };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"), provenancePanel: new Element("div") };
    const controller = createDagInspectorController({ state, elements, lookupChecks: async dois => {
      assert.deepEqual(dois, ["10.1234/0", "10.1234/1"]); return new Set([dois[0]]);
    } });
    controller.renderProvenance();
    await new Promise(resolve => setImmediate(resolve));
    const links = elements.provenancePanel.findAll("button").filter(b => b.textContent.includes("Paper check available"));
    assert.equal(links.length, 1);
    assert.match(links[0]["aria-label"], /does not imply.*problems or errors/);
    links[0].click();
    assert.match(warning, /does not imply.*problems or errors/);
    assert.match(warning, /external site.*unvetted.*not responsible/s);
    assert.equal(opened.length, 0);
    confirmed = true;
    links[0].click();
    assert.equal(new URL(opened[0][0]).searchParams.get("value"), "10.1234/0");
    assert.equal(opened[0][2], "noopener,noreferrer");
  } finally { globalThis.document = previousDocument; globalThis.window = previousWindow; }
});

test("tall panels load a bounded larger page and reuse cached labels", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const ids = Array.from({ length: 80 }, (_, index) => `v${index + 1}`);
    const state = { project: { groups: [{ group_id: "g1", variable_ids: ids }] },
      selectedEvidenceGroupId: "g1", variableById: new Map() };
    const edgeInspector = new Element("div");
    edgeInspector.parentElement = { clientHeight: 2000, closest: () => null };
    const elements = { edgeInspector, closeEvidencePane: new Element("button"), provenancePanel: new Element("div") };
    const requests = [];
    const controller = createDagInspectorController({ state, elements, loadConceptLabels: async requested => {
      requests.push(requested);
      return requested.map(variable_id => ({ variable_id, concept_label: variable_id }));
    } });
    controller.renderGroupDefinition();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests[0].length, 30);
    assert.equal(edgeInspector.findAll("li").length, 30);
    edgeInspector.querySelector("[data-concept-page='next']").click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests[1], ids.slice(30, 60));
    edgeInspector.querySelector("[data-concept-page='previous']").click();
    assert.equal(requests.length, 2);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("a concept without a loaded label has no exclude control", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const state = { project: { groups: [{ group_id: "g1", label: "Variable", variable_ids: ["v1"] }] },
      selectedEvidenceGroupId: "g1", variableById: new Map() };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const controller = createDagInspectorController({ state, elements, loadConceptLabels: async () => [] });
    controller.renderGroupDefinition();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(elements.edgeInspector.textContent, /v1/);
    assert.equal(elements.edgeInspector.querySelectorAll("[data-exclude-concept-id]").length, 0);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("a claim's exclude control waits for both concept labels", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName),
    createTextNode: text => ({ textContent: text }) };
  try {
    const raw = { raw_causal_link_id: "r1", paper_id: "paper", source_variable_id: "v1",
      target_variable_id: "v2", causal_link_existence: "present" };
    const edge = { edge_id: "a__b", group_a: "a", group_b: "b", edge_source: "mapping_derived",
      a_to_b_raw_link_ids: ["r1"], b_to_a_raw_link_ids: [] };
    const state = { project: { groups: [{ group_id: "a", variable_ids: ["v1"] },
      { group_id: "b", variable_ids: ["v2"] }], links: [edge], link_decisions: {}, finding_decisions: {} },
    selectedEdgeId: "a__b", rawLinksById: new Map([["r1", raw]]), variableById: new Map(),
    pendingEdgeEvidence: true };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const controller = createDagInspectorController({ state, elements, truncate: text => text,
      takeSnapshot: () => "before", nowIso: () => "2026-10-10T00:00:00Z",
      applyProjectOperation: next => { state.project = next; },
      addDecision() {}, addToUndoHistory() {}, rebuildLinkDecision() {}, renderAll() {} });
    controller.renderProvenance();
    assert.equal(elements.provenancePanel.findAll("button").length, 0);
    state.variableById.set("v1", { concept_label: "Source" });
    controller.renderProvenance();
    assert.equal(elements.provenancePanel.findAll("button").length, 0);
    state.variableById.set("v2", { concept_label: "Target" });
    controller.renderProvenance();
    const exclude = elements.provenancePanel.findAll("button")[0];
    assert.equal(exclude.textContent, "×");
    assert.equal(exclude["aria-label"], "Exclude claim r1");
    assert.match(exclude.className, /finding-decision-button--exclude/);
    exclude.click();
    assert.equal(globalThis.document.activeElement["aria-label"], "Claim exclusion reason");
    elements.provenancePanel.findAll("button").find(button => button.textContent === "Cancel").click();
    assert.equal(globalThis.document.activeElement["aria-label"], "Exclude claim r1");
    globalThis.document.activeElement.click();
    assert.ok(elements.provenancePanel.findAll("option")
      .some(option => option.textContent === "Concept miscategorized"));
    const reasonSelect = elements.provenancePanel.findAll("select")[0];
    reasonSelect.value = "other";
    reasonSelect.listeners.get("change")();
    elements.provenancePanel.findAll("textarea")[0].value = "";
    elements.provenancePanel.findAll("button").find(button => button.textContent === "Confirm exclusion").click();
    const reasonDetail = elements.provenancePanel.findAll("textarea")[0];
    const error = elements.provenancePanel.findAll("p").find(item => item.id === "finding-reason-error");
    assert.equal(error.hidden, false);
    assert.equal(reasonDetail["aria-invalid"], "true");
    assert.equal(globalThis.document.activeElement, reasonDetail);
    reasonDetail.value = "Relevant detail";
    reasonDetail.listeners.get("input")();
    assert.equal(error.hidden, true);
    assert.equal(reasonDetail["aria-invalid"], undefined);
    elements.provenancePanel.findAll("select")[0].value = "concept_miscategorized";
    elements.provenancePanel.findAll("textarea")[0].value = "";
    elements.provenancePanel.findAll("button")
      .find(button => button.textContent === "Confirm exclusion").click();
    assert.equal(state.project.finding_decisions.r1.reason_code, "concept_miscategorized");
    assert.equal(state.project.finding_decisions.r1.reason_text, undefined);
    controller.renderEdge();
    controller.renderProvenance();
    assert.match(elements.edgeInspector.textContent, /1 rejected/);
    assert.match(elements.provenancePanel.findAll("section")[0].textContent, /1 record · 1 rejected/);
    assert.doesNotMatch(elements.provenancePanel.findAll("section")[1].textContent, /rejected/);
    elements.provenancePanel.findAll("button").find(button => button.textContent === "Restore").click();
    controller.renderEdge();
    controller.renderProvenance();
    assert.doesNotMatch(elements.edgeInspector.textContent, /rejected/);
    assert.doesNotMatch(elements.provenancePanel.textContent, /rejected/);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("concepts used by visible DAG links appear before other group concepts", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const ids = Array.from({ length: 13 }, (_, index) => `v${index + 1}`);
    const state = {
      project: { groups: [{ group_id: "g1", label: "Variable", description: "Existing definition", variable_ids: ids }] },
      selectedEvidenceGroupId: "g1", variableById: new Map(), rawLinksById: new Map(),
      visibleLinks: [{ group_a: "g1", group_b: "g2", a_to_b_raw_link_ids: ["r1", "r2", "r3"] }],
    };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const labelRequests = [];
    const endpointRequests = [];
    const controller = createDagInspectorController({ state, elements,
      loadVisibleLinkEndpoints: requested => {
        endpointRequests.push(requested);
        return [
          { raw_causal_link_id: "r1", source_variable_id: "v12", target_variable_id: "v20" },
          { raw_causal_link_id: "r2", source_variable_id: "v12", target_variable_id: "v21" },
          { raw_causal_link_id: "r3", source_variable_id: "v11", target_variable_id: "v22" },
        ];
      },
      loadConceptLabels: requested => {
        labelRequests.push(requested);
        return requested.map(variable_id => ({ variable_id, concept_label: `Concept ${variable_id}` }));
      },
    });

    controller.renderGroupDefinition();
    assert.match(elements.edgeInspector.textContent, /Existing definition/);
    assert.equal(endpointRequests.length, 0);
    assert.equal(labelRequests.length, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(endpointRequests[0], ["r1", "r2", "r3"]);
    assert.deepEqual(labelRequests[0], ["v12", "v11", ...ids.slice(0, 8)]);
    assert.match(elements.edgeInspector.textContent, /Concept v12/);
    assert.equal(elements.edgeInspector.findAll("li").length, 10);
    assert.equal(elements.edgeInspector.findAll("li")[2].className, "group-concept-boundary",
      "the dashed divider follows concepts used by visible links");

    state.visibleLinks = [{ group_a: "g1", group_b: "g2", a_to_b_raw_link_ids: ["r3"] }];
    controller.renderGroupDefinition();
    assert.match(elements.edgeInspector.textContent, /Existing definition/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(endpointRequests.length, 1, "known raw link endpoints are reused");
    assert.equal(elements.edgeInspector.findAll("li")[0].findAll("span")[0].textContent, "Concept v11");
    assert.equal(elements.edgeInspector.findAll("li")[1].className, "group-concept-boundary");
  } finally {
    globalThis.document = previousDocument;
  }
});

test("visible concept boundary appears at the start of the next page", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const ids = Array.from({ length: 11 }, (_, index) => `v${index + 1}`);
    const state = {
      project: { groups: [{ group_id: "g1", label: "Variable", variable_ids: ids }] },
      selectedEvidenceGroupId: "g1",
      variableById: new Map(ids.map(id => [id, { concept_label: id }])),
      rawLinksById: new Map(ids.slice(0, 10).map(id => [id,
        { raw_causal_link_id: id, source_variable_id: id, target_variable_id: "other" }])),
      visibleLinks: [{ group_a: "g1", group_b: "g2", a_to_b_raw_link_ids: ids.slice(0, 10) }],
    };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const controller = createDagInspectorController({ state, elements });
    controller.renderGroupDefinition();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(elements.edgeInspector.findAll("ol")[0].className, "");
    elements.edgeInspector.querySelector("[data-concept-page='next']").click();
    assert.equal(elements.edgeInspector.findAll("ol")[0].className,
      "group-concept-boundary-at-page-start");
  } finally {
    globalThis.document = previousDocument;
  }
});

test("concept exclude control passes the selected concept to the group update path", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const state = {
      project: { groups: [{ group_id: "g1", label: "Variable", description: "Definition", variable_ids: ["v1"] }] },
      selectedEvidenceGroupId: "g1", variableById: new Map([["v1", { concept_label: "Concept one" }]]),
    };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const exclusions = [];
    createDagInspectorController({ state, elements,
      excludeConcept: (...args) => exclusions.push(args),
    }).renderGroupDefinition();
    const button = elements.edgeInspector.querySelector("[data-exclude-concept-id]");
    assert.equal(button.textContent, "Exclude");
    assert.match(elements.edgeInspector.textContent, /Exclude removes a concept from this variable/);
    button.click();
    assert.deepEqual(exclusions, [["g1", "v1", "Concept one"]]);
  } finally {
    globalThis.document = previousDocument;
  }
});

test("excluded concepts are listed with a Restore control until restored", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  try {
    const decision = (type, variable_id) => ({ type, payload: { group_id: "g1", variable_id, label: `Concept ${variable_id}` } });
    const state = {
      project: { groups: [{ group_id: "g1", label: "Variable", description: "Definition", variable_ids: ["v1"] }],
        decisions: [decision("concept_excluded", "v2"), decision("concept_excluded", "v3"), decision("concept_restored", "v3")] },
      selectedEvidenceGroupId: "g1", variableById: new Map([["v1", { concept_label: "Concept one" }]]),
    };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const restores = [];
    createDagInspectorController({ state, elements,
      restoreConcept: (...args) => restores.push(args),
    }).renderGroupDefinition();
    const buttons = elements.edgeInspector.querySelectorAll("[data-restore-concept-id]");
    assert.deepEqual(buttons.map(button => button.dataset.restoreConceptId), ["v2"]);
    buttons[0].click();
    assert.deepEqual(restores, [["g1", "v2", "Concept v2"]]);
  } finally {
    globalThis.document = previousDocument;
  }
});


test("focal study tie shows the target relationship's evidence in both directions", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName),
    createTextNode: text => ({ textContent: text }) };
  try {
    const edge = { edge_id: "a__b", group_a: "a", group_b: "b", is_target_relation: true,
      a_to_b_raw_link_ids: ["r1"], b_to_a_raw_link_ids: ["r2"] };
    const raw = (id, source, target) => ({ raw_causal_link_id: id, paper_id: id,
      source_variable_id: source, target_variable_id: target });
    const state = { project: { groups: [{ group_id: "a", label: "Exposure", variable_ids: ["v1"] },
      { group_id: "b", label: "Outcome", variable_ids: ["v2"] }], links: [edge],
      iv_group_id: "a", dv_group_id: "b", link_decisions: {}, finding_decisions: {} },
      selectedEdgeId: STUDY_DESIGN_EDGE_ID, rawLinksById: new Map([["r1", raw("r1", "v1", "v2")],
        ["r2", raw("r2", "v2", "v1")]]), variableById: new Map([["v1", { concept_label: "Source" }],
        ["v2", { concept_label: "Target" }]]) };
    const elements = { edgeInspector: new Element("div"), closeEvidencePane: new Element("button"),
      provenancePanel: new Element("div") };
    const controller = createDagInspectorController({ state, elements, truncate: text => text });
    assert.equal(controller.selectedEdge(), edge);
    controller.renderEdge();
    controller.renderProvenance();
    assert.equal(elements.provenancePanel.findAll("section").length, 2);
    assert.match(elements.provenancePanel.textContent, /r1/);
    assert.match(elements.provenancePanel.textContent, /r2/);
    state.selectedEdgeId = STUDY_INSTRUMENT_EDGE_ID;
    controller.renderProvenance();
    assert.equal(elements.provenancePanel.hidden, true);
  } finally { globalThis.document = previousDocument; }
});
