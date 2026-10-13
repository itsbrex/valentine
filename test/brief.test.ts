// The fast path: target parsing, match ranking, the rule-based verdict, the
// template summary, and brief() against a fake CRM + fake model — including
// the promises that make it safe for an unattended watch daemon: a model that
// hangs, throws, or returns junk can never change the verdict or lose the line.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTarget, rankMatches, hasSignal, gather } from "../src/gather.js";
import { judge, templateSummary, templateNextStep, brief, parseJsonLoose, acceptSummary, structured, staleness, cleanName, money, listLine, personLine } from "../src/brief.js";
import { exitCodeFor, renderVerdict } from "../src/output.js";
import type { CRMConnector, CRMMatch, CRMContext, PersonLookup, PersonQuery } from "../src/connectors/types.js";
import type { ModelClient } from "../src/models.js";

const match = (over: Partial<CRMMatch> = {}): CRMMatch => ({
  recordId: "rec_1",
  object: "companies",
  name: "Acme",
  domain: "acme.com",
  ...over,
});

function fakeCrm(matches: CRMMatch[], ctx: CRMContext = { notes: [], lists: [], people: [] }) {
  const calls: unknown[] = [];
  const crm: CRMConnector = {
    name: "Fake",
    whoami: async () => ({ workspace: "t" }),
    search: async (q) => {
      calls.push(q);
      return q.name || q.object === "companies" ? matches : [];
    },
    getContext: async () => ctx,
  };
  return { crm, calls };
}

const noModel: ModelClient = {
  messages: { create: async () => ({ content: [] }) },
};

test("parseTarget: domains from bare, URL, and email forms; else a name", () => {
  assert.deepEqual(parseTarget("Acme.com").kind, "domain");
  assert.equal(parseTarget("https://www.Acme.com/about?x=1").value, "acme.com");
  assert.equal(parseTarget("jane@acme.com").value, "acme.com");
  assert.deepEqual(parseTarget("Jane Founder"), { kind: "name", value: "Jane Founder", raw: "Jane Founder" });
});

test("parseTarget: a LinkedIn or Crunchbase page names the company or person, never the platform", () => {
  assert.deepEqual(parseTarget("https://www.linkedin.com/company/acme-robotics/"), {
    kind: "name",
    value: "Acme Robotics",
    raw: "https://www.linkedin.com/company/acme-robotics/",
    profile: { platform: "linkedin", kind: "company", url: "https://www.linkedin.com/company/acme-robotics" },
  });
  // Country subdomains, tracking params, legal suffixes and a scheme-less paste.
  assert.equal(parseTarget("https://uk.linkedin.com/company/acme-inc?trk=public").value, "Acme");
  assert.equal(parseTarget("linkedin.com/showcase/acme-labs").value, "Acme Labs");
  // A personal profile's generated id is not part of the name.
  const person = parseTarget("linkedin.com/in/jane-doe-4b2a1c9");
  assert.equal(person.value, "Jane Doe");
  assert.equal(person.profile?.kind, "person");
  assert.equal(person.profile?.url, "https://www.linkedin.com/in/jane-doe-4b2a1c9");
  const cb = parseTarget("https://www.crunchbase.com/organization/rocket-lab-usa");
  assert.deepEqual([cb.kind, cb.value, cb.profile?.platform], ["name", "Rocket Lab", "crunchbase"]);
  assert.equal(parseTarget("crunchbase.com/person/peter-beck").profile?.kind, "person");
  // The platforms themselves stay ordinary domain targets.
  assert.deepEqual([parseTarget("linkedin.com").kind, parseTarget("https://www.crunchbase.com/").value], ["domain", "crunchbase.com"]);
  assert.equal(parseTarget("https://www.linkedin.com/feed/").kind, "domain");
});

test("gather: a LinkedIn company URL searches by the company's name, not linkedin.com", async () => {
  const { crm, calls } = fakeCrm([]);
  await gather(crm, "https://www.linkedin.com/company/acme-robotics");
  assert.deepEqual(calls, [
    { object: "companies", name: "Acme Robotics" },
    { object: "people", name: "Acme Robotics" },
  ]);
});

test("links: a LinkedIn target links its own page when the record has none", async () => {
  const j = judge(await gather(fakeCrm([match({ owner: "JP", linkedin: undefined })]).crm, "https://www.linkedin.com/company/acme"), "Attio");
  assert.equal(j.facts.links.find((l) => l.label === "LinkedIn")!.url, "https://www.linkedin.com/company/acme");
});

test("rankMatches: the record that IS the target beats a lookalike sharing its website", () => {
  const sub = match({ recordId: "sub", name: "Urban Oaks Builders", owner: "X", lastInteraction: "activity · 2018-02-07" });
  const hq = match({ recordId: "hq", name: "Hines", domain: "hines.com", lastInteraction: "activity · 2026-01-01" });
  const ranked = rankMatches([sub, { ...hq, domain: "hines.com" }], parseTarget("hines.com"));
  assert.equal(ranked[0].recordId, "hq");
});

test("rankMatches: ties break on recency", () => {
  const old = match({ recordId: "old", lastEmail: "2020-01-01" });
  const fresh = match({ recordId: "fresh", lastEmail: "2026-05-01" });
  assert.equal(rankMatches([old, fresh], parseTarget("acme.com"))[0].recordId, "fresh");
});

test("hasSignal: any interaction/owner/linked-person or context counts; a bare record does not", () => {
  assert.equal(hasSignal(match()), false);
  assert.equal(hasSignal(match({ owner: "Sarah" })), true);
  assert.equal(hasSignal(match({ linkedPeople: 2 })), true);
  assert.equal(hasSignal(match(), { notes: ["passed"], lists: [], people: [] }), true);
});

test("judge: signal → prior_contact with owner, last touch, stage, links; no signal → clean", async () => {
  const { crm } = fakeCrm(
    [match({ owner: "JP Roach", lastEmail: "2026-08-17", lastMeeting: "2026-09-15", connectionStrength: "Very strong", url: "https://app.attio.com/x/company/rec_1" })],
    { notes: ["Intro call — passed, too early"], lists: [{ list: "Pipeline", stage: "Negotiation" }], people: ["Drew", "Amy"] },
  );
  const j = judge(await gather(crm, "acme.com"), "Attio");
  assert.equal(j.verdict, "prior_contact");
  assert.equal(j.owner, "JP Roach");
  assert.equal(j.lastTouch, "2026-09-15 (meeting)");
  assert.equal(j.status, "Negotiation");
  assert.deepEqual(j.citations, ["rec_1"]);
  assert.deepEqual(j.facts.people, ["Drew", "Amy"]);
  assert.deepEqual(
    j.facts.links.map((l) => l.label),
    ["Open in Attio", "Website", "LinkedIn"],
  );
  assert.equal(j.facts.links[0].url, "https://app.attio.com/x/company/rec_1");

  const clean = judge(await gather(fakeCrm([]).crm, "nobody.io"), "Attio");
  assert.equal(clean.verdict, "clean");
  assert.deepEqual(clean.citations, []);
});

test("judge: an outcome-shaped note becomes the status when there is no stage", async () => {
  const { crm } = fakeCrm([match({ owner: "Sarah" })], { notes: ["Chatted at demo day", "Passed — too early, revisit Q3"], lists: [], people: [] });
  const j = judge(await gather(crm, "acme.com"), "Attio");
  assert.equal(j.status, "Passed — too early, revisit Q3");
});

test("judge: many weak name matches → ambiguous", async () => {
  const many = Array.from({ length: 5 }, (_, i) => match({ recordId: `r${i}`, name: `Acme ${i}` }));
  const j = judge(await gather(fakeCrm(many).crm, "Acme"), "Attio");
  assert.equal(j.verdict, "ambiguous");
});

// Clearance contract C3: only the record's own domain confirms it. A signal
// on a subdomain, related-name or loose website hit may belong to a
// different company, so it reads ambiguous until a human confirms it.
test("judge: a signal only on a candidate → ambiguous, never prior_contact", async () => {
  for (const matchedBy of ["subdomain", "name", "loose"] as const) {
    const { crm } = fakeCrm([match({ name: "Acme Mills", domain: "acmemills.com", owner: "Glenn", lastEmail: "2026-09-01", matchedBy })]);
    const j = judge(await gather(crm, "acme.com"), "Salesforce");
    assert.equal(j.verdict, "ambiguous", matchedBy);
    assert.equal(j.facts.matchedBy, matchedBy);
    assert.deepEqual(j.citations, ["rec_1"]);
  }
  const j = judge(await gather(fakeCrm([match({ name: "Acme Mills", owner: "Glenn", matchedBy: "name" })]).crm, "acme.com"), "Salesforce");
  assert.equal(templateSummary(j, "acme.com"), "Possible match: Acme Mills (Glenn) ties to acme.com by name only. Confirm it is the same company before the call.");
  assert.equal(templateNextStep(j, "Salesforce"), "Open Acme Mills in Salesforce and confirm it is the same company before treating it as prior contact.");
});

test("judge: the exact-domain record decides; a candidate beside it is not cited", async () => {
  const exact = match({ recordId: "exact", owner: "JP", lastEmail: "2026-09-16", matchedBy: "domain" });
  const sub = match({ recordId: "sub", name: "Acme EU", domain: "eu.acme.com", owner: "Glenn", matchedBy: "subdomain" });
  const j = judge(await gather(fakeCrm([exact, sub]).crm, "acme.com"), "Salesforce");
  assert.equal(j.verdict, "prior_contact");
  assert.equal(j.owner, "JP");
  assert.deepEqual(j.citations, ["exact"]);
  assert.equal(j.facts.matchedBy, undefined);
  // The exact record has no signal, the subdomain one does: ambiguous, resting on the candidate.
  const k = judge(await gather(fakeCrm([match({ recordId: "exact", matchedBy: "domain" }), sub]).crm, "acme.com"), "Salesforce");
  assert.equal(k.verdict, "ambiguous");
  assert.equal(k.facts.matchName, "Acme EU");
  assert.equal(k.facts.matchedBy, "subdomain");
  assert.equal(k.owner, "Glenn");
});

test("judge: a name target never confirms on its own ('Scitec' is not always SciTec)", async () => {
  const { crm } = fakeCrm([match({ name: "Scitec", owner: "Unassigned NewJersey", ownerActive: false })]);
  const j = judge(await gather(crm, "SciTec"), "Salesforce");
  assert.equal(j.verdict, "ambiguous");
  assert.equal(j.facts.matchedBy, "name");
  assert.match(templateSummary(j, "SciTec"), /^Possible match: Scitec \(Unassigned NewJersey\) ties to SciTec by name only\./);
});

test("brief: an unconfirmed match skips the model so the caveat survives", async () => {
  let asked = 0;
  const model: ModelClient = {
    ...noModel,
    structured: async () => {
      asked++;
      return { summary: "Glenn owns Acme Mills.", next_step: "Call Glenn." };
    },
  };
  const v = await brief(model, "m", fakeCrm([match({ name: "Acme Mills", owner: "Glenn", matchedBy: "loose" })]).crm, "acme.com");
  assert.equal(asked, 0);
  assert.equal(v.verdict, "ambiguous");
  assert.match(v.summary, /^Possible match: Acme Mills \(Glenn\) ties to acme\.com by a loose website match only\./);
});

test("templateSummary reads like the partner line, from facts only", async () => {
  const { crm } = fakeCrm([match({ owner: "JP Roach", lastMeeting: "2026-09-15", connectionStrength: "Very strong" })], {
    notes: [], lists: [{ list: "Pipeline", stage: "Negotiation" }], people: [],
  });
  const j = judge(await gather(crm, "acme.com"), "Attio");
  assert.equal(templateSummary(j, "acme.com"), "Acme: JP Roach owns the relationship · last meeting 2026-09-15 · Negotiation · very strong connection.");
  const clean = judge(await gather(fakeCrm([]).crm, "nobody.io"), "Attio");
  assert.equal(templateSummary(clean, "nobody.io"), "No prior contact on record for nobody.io.");
});

test("gather: a domain searches companies first, people only when nothing matched", async () => {
  const hit = fakeCrm([match()]);
  await gather(hit.crm, "acme.com");
  assert.deepEqual(hit.calls, [{ object: "companies", domain: "acme.com" }]);

  const miss = fakeCrm([]);
  await gather(miss.crm, "acme.com");
  assert.deepEqual(miss.calls.map((c: any) => c.object), ["companies", "people"]);

  // A personal-mail domain never identifies a company: people only.
  const free = fakeCrm([]);
  await gather(free.crm, "someone@gmail.com");
  assert.deepEqual(free.calls, [{ object: "people", domain: "gmail.com" }]);
});

test("brief: clean verdicts never call the model", async () => {
  let called = 0;
  const client: ModelClient = { messages: { create: async () => ({ content: [] }) }, structured: async () => (called++, { summary: "x" }) };
  const v = await brief(client, "m", fakeCrm([]).crm, "nobody.io");
  assert.equal(v.verdict, "clean");
  assert.equal(called, 0);
  assert.ok(typeof v.elapsedMs === "number");
});

test("brief: the model's one-liner is used when plausible, the template otherwise", async () => {
  const { crm } = fakeCrm([match({ owner: "JP" })]);
  const good: ModelClient = { ...noModel, structured: async () => ({ summary: "JP owns Acme, last touched in May." }) };
  assert.equal((await brief(good, "m", crm, "acme.com")).summary, "JP owns Acme, last touched in May.");

  const junk: ModelClient = { ...noModel, structured: async () => ({ summary: "{" }) };
  assert.equal((await brief(junk, "m", crm, "acme.com")).summary, "Acme: JP owns the relationship.");

  const throws: ModelClient = { ...noModel, structured: async () => { throw new Error("Ollama 500"); } };
  const v = await brief(throws, "m", crm, "acme.com");
  assert.equal(v.verdict, "prior_contact", "a model failure never touches the verdict");
  assert.equal(v.summary, "Acme: JP owns the relationship.");
});

test("brief: a hung model is abandoned after timeoutMs, verdict intact", async () => {
  const { crm } = fakeCrm([match({ owner: "JP" })]);
  const hung: ModelClient = { ...noModel, structured: () => new Promise(() => {}) };
  const t0 = Date.now();
  const v = await brief(hung, "m", crm, "acme.com", { timeoutMs: 50 });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(v.verdict, "prior_contact");
  assert.equal(v.summary, "Acme: JP owns the relationship.");
});

test("brief: noModel skips the call entirely", async () => {
  const { crm } = fakeCrm([match({ owner: "JP" })]);
  let called = 0;
  const client: ModelClient = { ...noModel, structured: async () => (called++, { summary: "no" }) };
  await brief(client, "m", crm, "acme.com", { noModel: true });
  assert.equal(called, 0);
});

test("structured: clients without a fast path get one forced tool call", async () => {
  let req: any;
  const client: ModelClient = {
    messages: {
      create: async (r) => {
        req = r;
        return { content: [{ type: "tool_use", id: "t", name: "write_brief", input: { summary: "ok" } } as never] };
      },
    },
  };
  const out = await structured(client, { model: "m", system: "s", user: "u", schema: { type: "object" }, max_tokens: 50 });
  assert.deepEqual(out, { summary: "ok" });
  assert.deepEqual(req.tool_choice, { type: "tool", name: "write_brief" });
  assert.equal(req.tools[0].name, "write_brief");
});

test("parseJsonLoose tolerates think blocks, fences, and prose around the object", () => {
  assert.deepEqual(parseJsonLoose('<think>\n</think>\n```json\n{"summary":"a"}\n```'), { summary: "a" });
  assert.deepEqual(parseJsonLoose('Sure: {"summary":"b"} done'), { summary: "b" });
  assert.equal(parseJsonLoose("nope"), undefined);
});

test("acceptSummary rejects non-strings, stubs, and walls of text", () => {
  assert.equal(acceptSummary("JP owns it, last touched May 5."), "JP owns it, last touched May 5.");
  assert.equal(acceptSummary(42), undefined);
  assert.equal(acceptSummary("null"), undefined);
  assert.equal(acceptSummary("x".repeat(300)), undefined);
});

test("acceptSummary grounds claims in the facts: no invented owner, no invented dates", async () => {
  const { crm } = fakeCrm([match({ lastEmail: "2024-02-13" })], { notes: [], lists: [], people: ["Ed Strazzulla"] });
  const j = judge(await gather(crm, "acme.com"), "Attio");
  // A contact promoted to owner — the classic small-model slip.
  assert.equal(acceptSummary("Relationship owned by Ed Strazzulla, last email 2024-02-13.", j), undefined);
  assert.equal(acceptSummary("Ed Strazzulla handling the relationship since 2024.", j), undefined);
  // A date that appears nowhere in the evidence.
  assert.equal(acceptSummary("Last email 2024-02-13, last meeting 2023-01-05.", j), undefined);
  // Facts only → accepted.
  assert.equal(acceptSummary("Last email 2024-02-13; Ed Strazzulla is a known contact.", j), "Last email 2024-02-13; Ed Strazzulla is a known contact.");
});

// ─── the desired-card additions: staleness, name cleaning, next step, act links ───

test("staleness: years+months, months, days, today; never negative", () => {
  const now = new Date("2026-09-18T12:00:00Z");
  assert.equal(staleness("2017-06-13", now), "9y 3m");
  assert.equal(staleness("2024-02-13", now), "2y 7m");
  assert.equal(staleness("2026-04-15", now), "5mo");
  assert.equal(staleness("2026-07-02", now), "78d");
  assert.equal(staleness("2026-09-16", now), "2d");
  assert.equal(staleness("2026-09-18", now), "today");
  assert.equal(staleness("2027-01-01", now), undefined);
  assert.equal(staleness(undefined, now), undefined);
});

test("cleanName: shouty surnames and credential suffixes go, real suffixes stay", () => {
  assert.equal(cleanName("Ed STRAZZULLA"), "Ed Strazzulla");
  assert.equal(cleanName("Maria Jacobson, DCT"), "Maria Jacobson");
  assert.equal(cleanName("Tobin Sloane, MCP, CCIM"), "Tobin Sloane");
  assert.equal(cleanName("Martin Luther King, Jr."), "Martin Luther King, Jr.");
  assert.equal(cleanName("JP Roach"), "JP Roach");
});

test("judge: facts carry the deep links the card needs — parent, owner, last touch, tabs, people, lists, act links", async () => {
  const crmLike: CRMConnector = {
    ...fakeCrm([]).crm,
    name: "Salesforce",
    search: async (q) =>
      q.object === "companies" ? [] : [match({
        recordId: "003C1", object: "people", name: "Ted Bruenich", domain: "fpbarch.com",
        owner: "Glenn Friedrich", ownerId: "005G", ownerUrl: "https://sf/User/005G", ownerActive: true,
        lastInteraction: "activity · 2017-06-13", url: "https://sf/Contact/003C1",
        parent: { id: "001F", label: "FPBA", url: "https://sf/Account/001F" },
        views: { activity: "https://sf/Contact/003C1/related/ActivityHistories/view" },
      })],
    getContext: async () => ({
      notes: [], people: ["Maria Jacobson, DCT"], peopleLinks: [{ label: "Maria Jacobson, DCT", url: "https://sf/Contact/1" }],
      lists: [{ list: "SD – Monthly Newsletter", stage: "Sent", kind: "campaign", url: "https://sf/Campaign/1", memberUrl: "https://sf/CampaignMember/1" }],
      activities: [{ id: "00T1", date: "2017-06-13", kind: "email", url: "https://sf/Task/00T1" }],
    }),
    webUrls: { create: (kind, p) => `https://sf/new/${kind}/${p.recordId}` },
  };
  const j = judge(await gather(crmLike, "fpbarch.com"), crmLike);
  assert.equal(j.verdict, "prior_contact");
  assert.equal(j.facts.matchUrl, "https://sf/Contact/003C1");
  assert.equal(j.facts.matchObject, "people");
  assert.deepEqual(j.facts.parent, { label: "FPBA", url: "https://sf/Account/001F" });
  assert.equal(j.facts.ownerUrl, "https://sf/User/005G");
  assert.equal(j.facts.lastTouchUrl, "https://sf/Task/00T1", "the Task behind the last touch, not the tab");
  assert.match(j.facts.stale!, /^\d+y \d+m$/);
  assert.deepEqual(j.facts.people, ["Maria Jacobson"]);
  assert.deepEqual(j.facts.peopleLinks, [{ label: "Maria Jacobson", url: "https://sf/Contact/1" }]);
  assert.equal(j.facts.lists[0].memberUrl, "https://sf/CampaignMember/1");
  assert.deepEqual(j.facts.actions, [{ label: "Log call", url: "https://sf/new/call/003C1" }, { label: "New task", url: "https://sf/new/task/003C1" }]);
  assert.ok(!("opportunity" in j.facts));
  // a plain string crm name still works (older callers)
  assert.equal(judge(await gather(crmLike, "fpbarch.com"), "Salesforce").facts.actions, undefined);
});

test("judge: an open Opportunity becomes facts.opportunity; a closed one does not win over an open one", async () => {
  const { crm } = fakeCrm([match({ owner: "Brian" })], {
    notes: [], people: [],
    lists: [
      { list: "Opportunity: Old", stage: "Closed Lost", kind: "opportunity", open: false },
      { list: "Opportunity: Cyth Expansion", stage: "Negotiation", kind: "opportunity", open: true },
    ],
  });
  const j = judge(await gather(crm, "cyth.com"), "Salesforce");
  assert.equal(j.facts.opportunity?.list, "Opportunity: Cyth Expansion");
  assert.equal(templateNextStep(j, "Salesforce"), "Log this touch to Cyth Expansion so the stage history stays clean.");
});

test("templateNextStep: one imperative line per situation, facts only", async () => {
  const clean = judge(await gather(fakeCrm([]).crm, "nobody.io"), "Attio");
  assert.equal(templateNextStep(clean, "Attio"), "Clear to reach out — create the record in Attio so the next sweep sees it.");
  const unowned = judge(await gather(fakeCrm([match({ lastEmail: "2024-02-13" })]).crm, "acme.com"), "Attio");
  assert.equal(templateNextStep(unowned, "Attio"), "No owner on record in Attio — claim it, then log the touch.");
  const placeholder = judge(await gather(fakeCrm([match({ owner: "Unassigned Atlanta", ownerActive: false, lastEmail: "2026-09-15" })]).crm, "hines.com"), "Salesforce");
  assert.equal(templateNextStep(placeholder, "Salesforce"), "Unassigned Atlanta is a placeholder owner in Salesforce — claim the record before reaching out.");
  const cold = judge(await gather(fakeCrm([match({ owner: "Glenn", lastInteraction: "activity · 2017-06-13" })]).crm, "fpbarch.com"), "Salesforce");
  assert.match(templateNextStep(cold, "Salesforce"), /^Cold for \d+y \d+m — confirm Glenn still owns this before reaching out, then log the touch\.$/);
  const warm = judge(await gather(fakeCrm([match({ owner: "JP", lastEmail: "2026-09-16" })]).crm, "acme.com"), "Attio");
  assert.equal(templateNextStep(warm, "Attio"), "Check with JP before reaching out, then log the touch so the next sweep sees it.");
  // Something already on the calendar in the CRM beats every other line.
  const booked = judge(await gather(fakeCrm([match({ owner: "JP", lastEmail: "2026-09-16" })], { notes: [], lists: [], people: [], upcoming: [{ kind: "call", date: "2026-10-01", subject: "Renewal call", owner: "Glenn", url: "https://x/00T9" }] }).crm, "acme.com"), "Salesforce");
  assert.equal(templateNextStep(booked, "Salesforce"), "Glenn already has a call scheduled for 2026-10-01 (Renewal call) — coordinate before reaching out.");
  assert.deepEqual(booked.facts.nextActivity, { kind: "call", date: "2026-10-01", subject: "Renewal call", owner: "Glenn", url: "https://x/00T9" });
});

test("money / listLine: deal size, close date and shape ride along with the stage", () => {
  assert.equal(money(1250000), "$1.3M");
  assert.equal(money(1000000), "$1M");
  assert.equal(money(450000), "$450K");
  assert.equal(money(900), "$900");
  assert.equal(listLine({ list: "Opportunity: HQ", stage: "Negotiation", amount: 1250000, closeDate: "2026-12-01", detail: "45,000 SF · Office", owner: "Brian" }), "Opportunity: HQ — Negotiation ($1.3M, closes 2026-12-01, 45,000 SF · Office, owner Brian)");
  assert.equal(listLine({ list: "Passed" }), "Passed");
});

test("brief: the model's next_step rides the same grounding gate as the summary", async () => {
  const { crm } = fakeCrm([match({ owner: "JP", lastEmail: "2026-09-16" })]);
  const good: ModelClient = { ...noModel, structured: async () => ({ summary: "JP owns Acme, last email 2026-09-16.", next_step: "Ask JP for the thread before the call." }) };
  const v = await brief(good, "m", crm, "acme.com");
  assert.equal(v.nextStep, "Ask JP for the thread before the call.");
  // An invented date in the next step → template next step, summary untouched.
  const liar: ModelClient = { ...noModel, structured: async () => ({ summary: "JP owns Acme, last email 2026-09-16.", next_step: "Reference the 2025-01-01 meeting." }) };
  const w = await brief(liar, "m", crm, "acme.com");
  assert.equal(w.summary, "JP owns Acme, last email 2026-09-16.");
  assert.equal(w.nextStep, "Check with JP before reaching out, then log the touch so the next sweep sees it.");
  // Clean: template next step, no model call.
  const c = await brief(good, "m", fakeCrm([]).crm, "nobody.io");
  assert.equal(c.nextStep, "Clear to reach out — create the record in Fake so the next sweep sees it.");
});

test("links: the LinkedIn entry is the company's real page when the CRM has one, a search when it does not", async () => {
  const { judge } = await import("../src/brief.js");
  const base = { recordId: "r", object: "companies" as const, name: "Willdan", domain: "willdan.com" };
  const ev = (over: Partial<typeof base> & { linkedin?: string }) => ({
    target: { kind: "domain" as const, value: "willdan.com" },
    matches: [{ ...base, ...over }],
    contexts: new Map(),
  });

  const real = judge(ev({ linkedin: "https://linkedin.com/company/willdan" }) as any, "Attio");
  assert.equal(real.facts.links.find((l) => l.label === "LinkedIn")!.url, "https://linkedin.com/company/willdan");
  assert.equal(real.facts.linkedin, "https://linkedin.com/company/willdan");

  const search = judge(ev({}) as any, "Attio");
  assert.match(search.facts.links.find((l) => l.label === "LinkedIn")!.url, /\/search\/results\/companies\/\?keywords=Willdan/);
  assert.equal(search.facts.linkedin, undefined);

  // A person's own profile is NOT their employer's page, so it never stands
  // in for the company link.
  const person = judge(ev({ object: "people" as any, name: "Jane Doe", linkedin: "https://linkedin.com/in/jane-doe" }) as any, "Attio");
  assert.match(person.facts.links.find((l) => l.label === "LinkedIn")!.url, /\/search\/results\/companies\//);
  assert.equal(person.facts.linkedin, "https://linkedin.com/in/jane-doe");
});

// ─── person checks (clearance contract C5) and the 2026-10-13 ownership rule ───
// Synthetic people and ids only.

const looked = (over: Partial<PersonLookup> = {}): PersonLookup => ({ status: "none", keys: ["email"], matches: [], flags: {}, ...over });
const personMatch = (over: Partial<CRMMatch> = {}): CRMMatch => ({
  recordId: "003000000000001AAA",
  object: "people",
  recordType: "Contact",
  name: "Avery Example",
  domain: "example.invalid",
  owner: "Blake Broker",
  ownerActive: true,
  url: "https://sf.invalid/Contact/003000000000001AAA",
  ...over,
});
const found = (over: Partial<CRMMatch> = {}, extra: Partial<PersonLookup> = {}): PersonLookup =>
  looked({ status: "matched", matchedBy: "email", matches: [personMatch(over)], ...extra });

function personCrm(lookup: PersonLookup, matches: CRMMatch[] = [], ctx?: CRMContext) {
  const base = fakeCrm(matches, ctx);
  const asked: PersonQuery[] = [];
  base.crm.findPerson = async (q) => (asked.push(q), lookup);
  return { ...base, asked };
}

test("parseTarget: an email keeps the exact address beside its domain", () => {
  assert.deepEqual(parseTarget("Avery@Example.invalid"), { kind: "domain", value: "example.invalid", raw: "Avery@Example.invalid", email: "avery@example.invalid" });
  assert.equal(parseTarget("mailto:avery@example.invalid").email, "avery@example.invalid");
  assert.equal(parseTarget("example.invalid").email, undefined);
  assert.equal(parseTarget("https://user@example.invalid/path").email, undefined);
});

test("gather: an email drives the exact person lookup and still the company domain check", async () => {
  const { crm, calls, asked } = personCrm(looked());
  const ev = await gather(crm, "Avery@Example.invalid");
  assert.deepEqual(asked, [{ email: "avery@example.invalid" }]);
  assert.deepEqual(calls, [{ object: "companies", domain: "example.invalid" }, { object: "people", domain: "example.invalid" }]);
  assert.equal(ev.person?.status, "none");

  // A LinkedIn person page looks the profile up; a company page and a bare domain do not.
  const li = personCrm(looked({ keys: ["linkedin"] }));
  await gather(li.crm, "https://www.linkedin.com/in/avery-example");
  assert.deepEqual(li.asked, [{ linkedin: "https://www.linkedin.com/in/avery-example" }]);
  const co = personCrm(looked());
  await gather(co.crm, "https://www.linkedin.com/company/synthetic-co");
  const dom = personCrm(looked());
  await gather(dom.crm, "example.invalid");
  assert.deepEqual([co.asked, dom.asked], [[], []]);

  // A personal-mail address: the exact lookup replaces the meaningless gmail.com people sweep.
  const free = personCrm(looked());
  await gather(free.crm, "avery@gmail.com");
  assert.deepEqual(free.calls, []);
  assert.deepEqual(free.asked, [{ email: "avery@gmail.com" }]);
});

test("judge: another active broker's Contact, confirmed by email, is prior contact naming them, with no Account", async () => {
  const { crm } = personCrm(found({}, { flags: { doNotCall: true, emailOptOut: true } }));
  const j = judge(await gather(crm, "avery@example.invalid"), "Salesforce");
  assert.equal(j.verdict, "prior_contact");
  assert.equal(exitCodeFor({ verdict: j.verdict, summary: "", citations: [] }), 10);
  assert.equal(j.owner, "Blake Broker");
  assert.deepEqual(j.citations, ["003000000000001AAA"]);
  assert.equal(j.facts.matchName, "Avery Example");
  assert.equal(j.facts.matchObject, "people");
  assert.deepEqual(j.facts.person, {
    status: "matched",
    keys: ["email"],
    matchedBy: "email",
    records: [{ id: "003000000000001AAA", name: "Avery Example", url: "https://sf.invalid/Contact/003000000000001AAA", recordType: "Contact", owner: "Blake Broker", ownerActive: true }],
    doNotCall: true,
    emailOptOut: true,
  });
  assert.equal(templateSummary(j, "avery@example.invalid"), "Avery Example: Blake Broker owns the Contact (matched by email) · Do Not Call · opted out of email.");
  assert.equal(templateNextStep(j, "Salesforce"), "Do not call Avery Example (Do Not Call in Salesforce); check with Blake Broker before any outreach.");
});

test("judge: an inactive, placeholder or missing person owner reads ambiguous, never clean", async () => {
  const cases: [Partial<CRMMatch>, string][] = [
    [{ ownerActive: false }, "Avery Example is a Contact matched by email, owned by Blake Broker, who is inactive. Confirm who holds the relationship before the call."],
    [{ owner: "Unassigned Example", ownerActive: false }, "Avery Example is a Contact matched by email, owned by Unassigned Example, a placeholder owner. Confirm who holds the relationship before the call."],
    [{ owner: undefined, ownerActive: undefined }, "Avery Example is a Contact matched by email, with no owner on record. Confirm who holds the relationship before the call."],
  ];
  for (const [over, line] of cases) {
    const j = judge(await gather(personCrm(found(over)).crm, "avery@example.invalid"), "Salesforce");
    assert.equal(j.verdict, "ambiguous", JSON.stringify(over));
    assert.equal(templateSummary(j, "avery@example.invalid"), line);
    assert.equal(templateNextStep(j, "Salesforce"), "Open Avery Example in Salesforce and ask who holds the relationship before reaching out.");
  }
  // Several records: one active broker is enough for prior contact, and it is the one named.
  const two = looked({ status: "matched", matchedBy: "email", matches: [personMatch({ ownerActive: false }), personMatch({ recordId: "00Q000000000001AAA", recordType: "Lead", owner: "Casey Broker" })] });
  const j = judge(await gather(personCrm(two).crm, "avery@example.invalid"), "Salesforce");
  assert.deepEqual([j.verdict, j.owner, j.citations], ["prior_contact", "Casey Broker", ["00Q000000000001AAA"]]);
});

test("judge: a failed or capped person lookup is ambiguous, never clean; a verified miss is clean", async () => {
  const capped = judge(await gather(personCrm(looked({ status: "unknown", incomplete: ["capped"] })).crm, "avery@example.invalid"), "Salesforce");
  assert.equal(capped.verdict, "ambiguous");
  assert.equal(templateSummary(capped, "avery@example.invalid"), "The email lookup for avery@example.invalid was capped, so a miss proves nothing. Check the CRM before the call.");
  assert.equal(templateNextStep(capped, "Salesforce"), "Search Salesforce for the person by email before the call: the lookup was capped.");
  const miss = judge(await gather(personCrm(looked()).crm, "avery@example.invalid"), "Salesforce");
  assert.equal(miss.verdict, "clean");
  assert.deepEqual(miss.facts.person, { status: "none", keys: ["email"], records: [] });
});

test("judge: the person rule governs its own record even when the domain sweep found it too", async () => {
  const rec = personMatch({ ownerActive: false });
  const { crm } = personCrm(found({ ownerActive: false }));
  crm.search = async (q) => (q.object === "people" ? [rec] : []);
  const j = judge(await gather(crm, "avery@example.invalid"), "Salesforce");
  assert.equal(j.verdict, "ambiguous");
});

test("judge: a company the firm knows still decides; the person's facts ride along", async () => {
  const company = match({ name: "Synthetic Co", domain: "example.invalid", owner: "Drew Owner", lastEmail: "2026-09-16" });
  const { crm } = personCrm(found({ ownerActive: false }, { flags: { emailOptOut: true } }), [company]);
  const j = judge(await gather(crm, "avery@example.invalid"), "Salesforce");
  assert.equal(j.verdict, "prior_contact");
  assert.equal(j.owner, "Drew Owner");
  assert.equal(j.facts.matchName, "Synthetic Co");
  assert.equal(j.facts.person?.emailOptOut, true);
  assert.equal(templateSummary(j, "avery@example.invalid"), "Synthetic Co: Drew Owner owns the relationship · last email 2026-09-16 · opted out of email (Avery Example).");
});

test("brief: a person-rule ambiguity skips the model so the caveat survives", async () => {
  let asked = 0;
  const model: ModelClient = { ...noModel, structured: async () => (asked++, { summary: "Blake Broker owns Avery Example.", next_step: "Call Blake." }) };
  for (const lookup of [looked({ status: "unknown", incomplete: ["failed"] }), found({ ownerActive: false })]) {
    const v = await brief(model, "m", personCrm(lookup).crm, "avery@example.invalid");
    assert.equal(v.verdict, "ambiguous");
  }
  assert.equal(asked, 0);
});

test("brief: a Do Not Call person keeps the template next step, whatever the model writes", async () => {
  const model: ModelClient = { ...noModel, structured: async () => ({ summary: "Blake Broker owns Avery Example.", next_step: "Call Avery Example today." }) };
  const v = await brief(model, "m", personCrm(found({}, { flags: { doNotCall: true } })).crm, "avery@example.invalid");
  assert.equal(v.summary, "Blake Broker owns Avery Example.");
  assert.equal(v.nextStep, "Do not call Avery Example (Do Not Call in Fake); check with Blake Broker before any outreach.");
});

test("personLine: how the person matched, the owner and the flags, or why a miss proves nothing", () => {
  assert.equal(
    personLine({ status: "matched", keys: ["email"], matchedBy: "email", records: [{ id: "x", recordType: "Contact", owner: "Blake Broker", ownerActive: true }], doNotCall: false, emailOptOut: true, leftCompany: true, bounced: true }),
    "Contact by email · owner Blake Broker · opted out of email · left the company · email bounced",
  );
  assert.equal(
    personLine({ status: "review", keys: ["zoominfo", "email"], matchedBy: "zoominfo", records: [{ id: "a", recordType: "Contact", owner: "Unassigned Example", ownerActive: false }, { id: "b", recordType: "Lead", owner: "Blake Broker", ownerActive: false }], doNotCall: true, incomplete: ["failed"] }),
    "Contact +1 by ZoomInfo contact id · owner Unassigned Example (placeholder), Blake Broker (inactive) · Do Not Call · a search failed, there may be more",
  );
  assert.equal(personLine({ status: "none", keys: ["linkedin", "email"], records: [] }), "no Contact or open Lead by LinkedIn profile or email");
  assert.equal(personLine({ status: "unknown", keys: ["email"], records: [], incomplete: ["failed"] }), "email lookup failed, so a miss proves nothing");
  assert.equal(personLine(undefined), undefined);
});

test("renderVerdict: the CLI shows the person line under the facts", async () => {
  const v = await brief(noModel, "m", personCrm(found({}, { flags: { emailOptOut: true } })).crm, "avery@example.invalid", { noModel: true });
  assert.match(renderVerdict(v), /Person: Contact by email · owner Blake Broker · opted out of email/);
});
