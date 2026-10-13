// Connector request/response contracts against a mocked global fetch.
// Each block asserts (a) the request the connector actually makes and
// (b) the CRMMatch/CRMContext shapes it maps out of a canned API payload.
// Fixture payloads mirror the real API response shapes each connector parses.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttioConnector } from "../src/connectors/attio.js";
import { AffinityConnector } from "../src/connectors/affinity.js";
import { SalesforceConnector } from "../src/connectors/salesforce.js";
import { brief } from "../src/brief.js";
import { exitCodeFor } from "../src/output.js";
import type { ModelClient } from "../src/models.js";

type Handler = (url: string, init?: RequestInit) => unknown;

const realFetch = globalThis.fetch;
let calls: { url: string; init?: RequestInit }[] = [];

function mockFetch(handler: Handler) {
  calls = [];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const body = handler(String(url), init);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

// ─── Attio ───────────────────────────────────────────────────────────────────

const attioCompany = {
  id: { record_id: "rec_1" },
  values: {
    name: [{ value: "Acme" }],
    domains: [{ domain: "acme.com" }],
    strongest_connection_user: [{ referenced_actor_id: "wm_1" }],
    strongest_connection_strength: [{ option: { title: "Very strong" } }],
    last_email_interaction: [{ interaction_type: "email", interacted_at: "2026-05-12T10:00:00Z" }],
    last_calendar_interaction: [{ interaction_type: "meeting", interacted_at: "2026-04-01T09:00:00Z" }],
    last_interaction: [{ interaction_type: "email", interacted_at: "2026-05-12T10:00:00Z" }],
    first_interaction: [{ interaction_type: "email", interacted_at: "2025-01-02T08:00:00Z" }],
    team: [{ target_record_id: "p_1" }, { target_record_id: "p_2" }],
  },
};

test("Attio: whoami parses the flat /self token-introspection shape (live-verified)", async () => {
  // Captured from a real workspace 2026-08: /self has NO `data` wrapper.
  mockFetch(() => ({
    active: true,
    workspace_id: "443d54fb-0000-0000-0000-000000000000",
    workspace_name: "team-roach",
    workspace_slug: "roach-dev",
  }));
  const who = await new AttioConnector("key").whoami();
  assert.deepEqual(who, { workspace: "team-roach" });
});

test("Attio: domain search filters on `domains` and maps the standard signals", async () => {
  mockFetch((url) => {
    if (url.includes("/records/query")) return { data: [attioCompany] };
    if (url.includes("/workspace_members"))
      return { data: [{ id: { workspace_member_id: "wm_1" }, first_name: "Sarah", last_name: "Lee" }] };
    return { data: [] };
  });

  const [m] = await new AttioConnector("key").search({ object: "companies", domain: "acme.com" });

  const query = calls.find((c) => c.url.includes("/records/query"))!;
  assert.equal(query.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(query.init?.body)), { filter: { domains: "acme.com" }, limit: 10 });
  assert.match(String(query.init?.headers && (query.init.headers as Record<string, string>).Authorization), /^Bearer key$/);

  assert.deepEqual(m, {
    recordId: "rec_1",
    object: "companies",
    name: "Acme",
    domain: "acme.com",
    owner: "Sarah Lee",
    ownerId: "wm_1",
    connectionStrength: "Very strong",
    lastEmail: "2026-05-12",
    lastMeeting: "2026-04-01",
    lastInteraction: "email · 2026-05-12",
    firstInteraction: "2025-01-02",
    linkedPeople: 2,
  });
});

test("Attio: name search uses $contains", async () => {
  mockFetch((url) => (url.includes("/records/query") ? { data: [] } : { data: [] }));
  await new AttioConnector("key").search({ object: "people", name: "Sarah" });
  const query = calls.find((c) => c.url.includes("/records/query"))!;
  assert.deepEqual(JSON.parse(String(query.init?.body)).filter, { name: { $contains: "Sarah" } });
});

test("Attio: API errors degrade to no matches, never a crash", async () => {
  mockFetch(() => new Response("boom", { status: 500 }));
  const out = await new AttioConnector("key").search({ object: "companies", domain: "acme.com" });
  assert.deepEqual(out, []);
});

test("Attio: getContext pulls notes, named lists with stage, and linked people", async () => {
  mockFetch((url) => {
    if (url.includes("/notes")) return { data: [{ content_plaintext: "passed, too early" }, { title: "Intro call" }] };
    if (url.endsWith("/entries"))
      return { data: [{ list_id: "l_1", entry_values: { stage: [{ option: { title: "In DD" } }] } }] };
    if (url.endsWith("/lists")) return { data: [{ id: { list_id: "l_1" }, name: "Pipeline" }] };
    if (url.includes("/objects/companies/records/rec_1"))
      return { data: { values: { team: [{ target_record_id: "p_1" }] } } };
    if (url.includes("/objects/people/records/p_1")) return { data: { values: { name: [{ full_name: "Jane Founder" }] } } };
    return { data: [] };
  });

  const ctx = await new AttioConnector("key").getContext("companies", "rec_1");

  // No web_url seen yet → no workspace slug → list/people links stay absent.
  assert.deepEqual(ctx, {
    notes: ["passed, too early", "Intro call"],
    lists: [{ list: "Pipeline", stage: "In DD", kind: "list", id: "l_1" }],
    people: ["Jane Founder"],
  });
});

test("Attio: web_url gives the record + tab links and teaches the workspace slug for list/people links (live-verified paths)", async () => {
  // Captured 2026-09-18: web_url = https://app.attio.com/{slug}/company/{id}; tabs /activity /emails /team;
  // lists live at /collection/{list_id}; people at /person/{id}. No /search route exists.
  mockFetch((url) => {
    if (url.includes("/records/query"))
      return { data: [{ ...attioCompany, web_url: "https://app.attio.com/roach-dev/company/rec_1" }] };
    if (url.endsWith("/entries")) return { data: [{ list_id: "l_1", list_api_slug: "pipeline", entry_values: {} }] };
    if (url.endsWith("/lists")) return { data: [{ id: { list_id: "l_1" }, name: "Pipeline" }] };
    if (url.includes("/objects/companies/records/rec_1"))
      return { data: { web_url: "https://app.attio.com/roach-dev/company/rec_1", values: { team: [{ target_record_id: "p_1" }] } } };
    if (url.includes("/objects/people/records/p_1"))
      return { data: { web_url: "https://app.attio.com/roach-dev/person/p_1", values: { name: [{ full_name: "Ed STRAZZULLA" }] } } };
    return { data: [] };
  });
  const conn = new AttioConnector("key");
  const [m] = await conn.search({ object: "companies", domain: "acme.com" });
  assert.equal(m.url, "https://app.attio.com/roach-dev/company/rec_1");
  assert.deepEqual(m.views, {
    activity: "https://app.attio.com/roach-dev/company/rec_1/activity",
    emails: "https://app.attio.com/roach-dev/company/rec_1/emails",
    people: "https://app.attio.com/roach-dev/company/rec_1/team",
  });
  assert.equal(conn.webUrls?.search?.("acme.com"), "https://app.attio.com/roach-dev/companies");

  const ctx = await conn.getContext("companies", "rec_1");
  assert.deepEqual(ctx.lists, [{ list: "Pipeline", stage: undefined, kind: "list", id: "l_1", url: "https://app.attio.com/roach-dev/collection/l_1" }]);
  assert.deepEqual(ctx.peopleLinks, [{ label: "Ed STRAZZULLA", url: "https://app.attio.com/roach-dev/person/p_1" }]);
});

// ─── Salesforce ──────────────────────────────────────────────────────────────

const soqlOf = (url: string) => decodeURIComponent(url.split("?q=")[1] ?? "");

test("Salesforce: company search queries Account by Website and maps fields", async () => {
  mockFetch((url) => {
    if (soqlOf(url).startsWith("SELECT Id, Name, Website"))
      return {
        records: [
          {
            Id: "001A",
            Name: "Acme",
            Website: "https://www.acme.com",
            OwnerId: "005S",
            Owner: { Name: "Sarah Lee", IsActive: true },
            LastActivityDate: "2026-05-12",
            Contacts: { records: [{}, {}] },
          },
        ],
      };
    return { records: [] };
  });

  const [m] = await new SalesforceConnector("tok", "https://org.my.salesforce.com/").search({
    object: "companies",
    domain: "acme.com",
  });

  const q = soqlOf(calls[0].url);
  assert.match(q, /SELECT Id, Name, Website, OwnerId, Owner\.Name, Owner\.IsActive, LastActivityDate/);
  assert.match(q, /FROM Account WHERE Website LIKE '%acme\.com%' LIMIT 10/);
  assert.ok(calls[0].url.startsWith("https://org.my.salesforce.com/services/data/"), "trailing slash stripped");

  const SF = "https://org.my.salesforce.com/lightning";
  assert.deepEqual(m, {
    recordId: "001A",
    object: "companies",
    name: "Acme",
    domain: "acme.com", // www. stripped from Website
    matchedBy: "domain", // the account's own host IS the target: confirmed
    owner: "Sarah Lee",
    ownerId: "005S",
    ownerUrl: `${SF}/r/User/005S/view`,
    ownerActive: true,
    lastInteraction: "activity · 2026-05-12",
    linkedPeople: 2,
    url: `${SF}/r/Account/001A/view`, // click-through
    views: { activity: `${SF}/r/Account/001A/related/ActivityHistories/view`, people: `${SF}/r/Account/001A/related/Contacts/view` },
  });
});

test("Salesforce: people search by domain matches Contact email suffix and carries the Account", async () => {
  mockFetch(() => ({
    records: [{ Id: "003B", Name: "Jane Founder", Email: "jane@acme.com", AccountId: "001A", Account: { Name: "Acme" }, OwnerId: "005R", Owner: { Name: "Ravi" } }],
  }));

  const [m] = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({
    object: "people",
    domain: "acme.com",
  });

  assert.match(soqlOf(calls[0].url), /SELECT Id, Name, Email, AccountId, Account\.Name, OwnerId, Owner\.Name, Owner\.IsActive, LastActivityDate FROM Contact WHERE Email LIKE '%@acme\.com' LIMIT 10/);
  assert.equal(m.domain, "acme.com");
  assert.equal(m.owner, "Ravi");
  assert.deepEqual(m.parent, { id: "001A", label: "Acme", url: "https://org.my.salesforce.com/lightning/r/Account/001A/view" });
  assert.equal(m.views?.activity, "https://org.my.salesforce.com/lightning/r/Contact/003B/related/ActivityHistories/view");
});

test("Salesforce: a placeholder owner ('Unassigned …') reads as an owner gap", async () => {
  mockFetch(() => ({ records: [{ Id: "001H", Name: "Hines Atlanta", OwnerId: "005U", Owner: { Name: "Unassigned Atlanta", IsActive: true } }] }));
  const [m] = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "companies", name: "Hines" });
  assert.equal(m.owner, "Unassigned Atlanta");
  assert.equal(m.ownerActive, false);
});

test("Salesforce: webUrls.create builds prefilled Lightning forms, values URL-encoded, nothing fetched", async () => {
  mockFetch(() => { throw new Error("must not fetch"); });
  const conn = new SalesforceConnector("tok", "https://org.my.salesforce.com");
  const c = conn.webUrls!.create!;
  assert.equal(
    c("call", { recordId: "003B", name: "Jane Founder" }),
    "https://org.my.salesforce.com/lightning/o/Task/new?defaultFieldValues=WhoId=003B,Subject=Call%20Jane%20Founder",
  );
  assert.equal(
    c("meeting", { recordId: "001A", subject: "Avid / Hines — Bi-Weekly" }),
    "https://org.my.salesforce.com/lightning/o/Event/new?defaultFieldValues=WhatId=001A,Subject=Avid%20%2F%20Hines%20%E2%80%94%20Bi-Weekly",
  );
  assert.equal(
    c("lead", { domain: "eksretirement.com", name: "EKS Group, LLC", person: "Ed Strazzulla", note: "Attio: https://app.attio.com/x/company/1" }),
    "https://org.my.salesforce.com/lightning/o/Lead/new?defaultFieldValues=Company=EKS%20Group%2C%20LLC,Website=https%3A%2F%2Feksretirement.com,FirstName=Ed,LastName=Strazzulla,Description=Attio%3A%20https%3A%2F%2Fapp.attio.com%2Fx%2Fcompany%2F1",
  );
  assert.match(c("company", { domain: "acme.com" })!, /\/lightning\/o\/Account\/new\?defaultFieldValues=Name=acme\.com,Website=https%3A%2F%2Facme\.com$/);
  assert.equal(c("task", {}), undefined);
  assert.equal(calls.length, 0);
});

test("Salesforce: quotes in names are SOQL-escaped", async () => {
  mockFetch(() => ({ records: [] }));
  await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({
    object: "people",
    name: "O'Brien",
  });
  assert.match(soqlOf(calls[0].url), /Name LIKE '%O\\'Brien%'/);
});

test("Salesforce: restricted objects degrade to empty context, never a crash", async () => {
  mockFetch(() => new Response("INVALID_TYPE", { status: 400 }));
  const conn = new SalesforceConnector("tok", "https://org.my.salesforce.com");
  assert.deepEqual(await conn.search({ object: "companies", domain: "acme.com" }), []);
  assert.deepEqual(await conn.getContext("companies", "001A"), { notes: [], lists: [], people: [] });
});

test("Salesforce: whoami falls back to the hostname when Organization is restricted (live-verified)", async () => {
  // Captured live 2026-08: orgs can return INVALID_TYPE for Organization even
  // when Account queries work for the same user.
  mockFetch(
    () =>
      new Response('[{"message":"sObject type \'Organization\' is not supported.","errorCode":"INVALID_TYPE"}]', {
        status: 400,
      }),
  );
  const who = await new SalesforceConnector("tok", "https://cresa.my.salesforce.com").whoami();
  assert.deepEqual(who, { workspace: "cresa.my.salesforce.com" });
});

test("Salesforce: getContext folds Notes + Task subjects, Opportunities, Contacts", async () => {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (q.startsWith("SELECT Title, Body FROM Note"))
      return { records: [{ Title: "Verdict", Body: "passed, too early" }] };
    if (q.startsWith("SELECT Subject, Description FROM Task"))
      return { records: [{ Subject: "Call w/ founder", Description: "not now" }] };
    if (q.includes("FROM Opportunity"))
      return { records: [{ Id: "006A", Name: "Acme Seed", StageName: "Closed Lost", IsClosed: true }] };
    if (q.startsWith("SELECT Id, Name FROM Contact"))
      return { records: [{ Id: "003J", Name: "Jane Founder" }] };
    if (q.includes("FROM ActivityHistories"))
      return { records: [{ Id: "001A", ActivityHistories: { records: [{ Id: "00T1", Subject: "Email: intro", ActivityDate: "2026-05-12", ActivityType: "Email", IsTask: true }] } }] };
    return { records: [] };
  });

  const ctx = await new SalesforceConnector("tok", "https://org.my.salesforce.com").getContext(
    "companies",
    "001A",
  );

  const SF = "https://org.my.salesforce.com/lightning/r";
  assert.deepEqual(ctx, {
    notes: ["Verdict: passed, too early", "Call w/ founder: not now"],
    lists: [{ list: "Opportunity: Acme Seed", stage: "Closed Lost", kind: "opportunity", id: "006A", url: `${SF}/Opportunity/006A/view`, open: false }],
    people: ["Jane Founder"],
    peopleLinks: [{ label: "Jane Founder", url: `${SF}/Contact/003J/view` }],
    activities: [{ id: "00T1", date: "2026-05-12", kind: "email", subject: "Email: intro", url: `${SF}/Task/00T1/view` }],
  });
  const soqls = calls.map((c) => soqlOf(c.url));
  // the exact ORDER BY non-admin users are allowed (live-verified: `NULLS LAST` is a MALFORMED_QUERY)
  assert.ok(soqls.some((q) => /FROM Account WHERE Id = '001A'/.test(q) && /SELECT Id, Subject, ActivityDate, ActivityType, IsTask FROM ActivityHistories ORDER BY ActivityDate DESC, LastModifiedDate DESC LIMIT 5/.test(q)));
  // the first opportunity query probes the CRE deal-shape fields
  assert.ok(soqls.some((q) => /Amount, CloseDate, Probability, Type, Owner\.Name, Size__c, Size_Type__c, Term_Months__c, Lease_Type__c FROM Opportunity/.test(q)));
});

test("Salesforce: opportunity fields probe — INVALID_FIELD drops the custom set, then the standard one; amount/close/detail ride along; the tier is remembered", async () => {
  let n = 0;
  mockFetch((url) => {
    const q = soqlOf(url);
    if (q.includes("FROM Opportunity")) {
      n++;
      if (/Size__c/.test(q)) return new Response(JSON.stringify([{ errorCode: "INVALID_FIELD", message: "No such column 'Size__c' on entity 'Opportunity'" }]), { status: 400 });
      return { records: [{ Id: "006B", Name: "Cyth Expansion", StageName: "Negotiation", IsClosed: false, Amount: 1250000, CloseDate: "2026-12-01", Type: "Renewal", Owner: { Name: "Brian Roach" } }] };
    }
    return { records: [] };
  });
  const conn = new SalesforceConnector("tok", "https://org.my.salesforce.com");
  const ctx = await conn.getContext("companies", "001B");
  assert.deepEqual(ctx.lists, [{
    list: "Opportunity: Cyth Expansion", stage: "Negotiation", kind: "opportunity", id: "006B",
    url: "https://org.my.salesforce.com/lightning/r/Opportunity/006B/view", open: true,
    amount: 1250000, closeDate: "2026-12-01", owner: "Brian Roach", detail: "Renewal",
  }]);
  assert.equal(n, 2); // custom probe failed once, standard succeeded
  await conn.getContext("companies", "001B");
  assert.equal(n, 3); // second call goes straight to the standard tier
});

test("Salesforce: the deal-shape custom fields become a detail line when the org has them", async () => {
  mockFetch((url) => (soqlOf(url).includes("FROM Opportunity")
    ? { records: [{ Id: "006C", Name: "HQ Lease", StageName: "Proposal", IsClosed: false, Size__c: 45000, Size_Type__c: "SF", Term_Months__c: 60, Lease_Type__c: "Office", Type: "New Business" }] }
    : { records: [] }));
  const ctx = await new SalesforceConnector("tok", "https://org.my.salesforce.com").getContext("companies", "001C");
  assert.equal(ctx.lists[0].detail, "45,000 SF · Office · 60 mo · New Business");
});

test("Salesforce: OpenActivities come back as `upcoming`, soonest first, with owner and status", async () => {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (q.includes("FROM ActivityHistories"))
      return { records: [{ Id: "001A", ActivityHistories: { records: [] }, OpenActivities: { records: [
        { Id: "00T9", Subject: "Call re: renewal", ActivityDate: "2026-10-01", ActivityType: "Call", IsTask: true, Status: "Not Started", Owner: { Name: "Glenn Friedrich" } },
        { Id: "00U2", Subject: "Site tour", ActivityDate: "2026-10-15", IsTask: false },
      ] } }] };
    return { records: [] };
  });
  const ctx = await new SalesforceConnector("tok", "https://org.my.salesforce.com").getContext("companies", "001A");
  assert.equal(ctx.activities, undefined);
  assert.deepEqual(ctx.upcoming, [
    { id: "00T9", date: "2026-10-01", kind: "call", subject: "Call re: renewal", url: "https://org.my.salesforce.com/lightning/r/Task/00T9/view", owner: "Glenn Friedrich", status: "Not Started" },
    { id: "00U2", date: "2026-10-15", kind: "event", subject: "Site tour", url: "https://org.my.salesforce.com/lightning/r/Event/00U2/view" },
  ]);
  assert.ok(calls.some((c) => /FROM OpenActivities ORDER BY ActivityDate ASC, LastModifiedDate DESC LIMIT 5/.test(soqlOf(c.url))));
});

test("Salesforce: people search also returns unconverted Leads, marked as such, with Lead deep links", async () => {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (q.startsWith("SELECT Id, Name, Email, AccountId")) return { records: [] };
    if (q.includes("FROM Lead"))
      return { records: [{ Id: "00Q1", Name: "Pat Prospect", Company: "Acme", Email: "pat@acme.com", Website: "acme.com", Status: "Open", OwnerId: "005X", Owner: { Name: "Sam Rep", IsActive: true }, LastActivityDate: "2026-08-01" }] };
    return { records: [] };
  });
  const out = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "people", domain: "acme.com" });
  assert.equal(out.length, 1);
  assert.equal(out[0].recordType, "Lead");
  assert.equal(out[0].url, "https://org.my.salesforce.com/lightning/r/Lead/00Q1/view");
  assert.equal(out[0].domain, "acme.com");
  assert.equal(out[0].owner, "Sam Rep");
  assert.equal(out[0].matchedBy, "domain");
  const lead = calls.map((c) => soqlOf(c.url)).find((q) => q.includes("FROM Lead"))!;
  assert.match(lead, /IsConverted = false AND \(Email LIKE '%@acme\.com' OR Website LIKE '%acme\.com%'\)/);
});

test("Salesforce: a Lead found only by a Website substring is a loose candidate, not a confirmed match", async () => {
  mockFetch((url) => (soqlOf(url).includes("FROM Lead")
    ? { records: [{ Id: "00Q2", Name: "Max Lookalike", Company: "Machines", Email: "max@machines.com", Website: "machines.com", OwnerId: "005X", Owner: { Name: "Sam Rep", IsActive: true } }] }
    : { records: [] }));
  const out = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "people", domain: "hines.com" });
  assert.deepEqual(out.map((m) => [m.recordId, m.matchedBy]), [["00Q2", "loose"]]);
});

test("Salesforce: a restricted Lead object costs nothing — Contacts still come back", async () => {
  mockFetch((url) => (soqlOf(url).includes("FROM Lead")
    ? new Response(JSON.stringify([{ errorCode: "INVALID_TYPE", message: "sObject type 'Lead' is not supported." }]), { status: 400 })
    : { records: [{ Id: "003Z", Name: "Zed Contact", Email: "z@acme.com" }] }));
  const out = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "people", domain: "acme.com" });
  assert.deepEqual(out.map((m) => m.recordId), ["003Z"]);
});

test("Salesforce: getContext on a Contact links each CampaignMember to its Campaign", async () => {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (q.startsWith("SELECT Id, CampaignId, Campaign.Name, Status FROM CampaignMember"))
      return { records: [{ Id: "00v1", CampaignId: "7011", Campaign: { Name: "SD – Monthly Newsletter" }, Status: "Sent" }] };
    return { records: [] };
  });
  const ctx = await new SalesforceConnector("tok", "https://org.my.salesforce.com").getContext("people", "003B");
  assert.deepEqual(ctx.lists, [{
    list: "SD – Monthly Newsletter", stage: "Sent", kind: "campaign", id: "7011",
    url: "https://org.my.salesforce.com/lightning/r/Campaign/7011/view",
    memberUrl: "https://org.my.salesforce.com/lightning/r/CampaignMember/00v1/view",
  }]);
});

test("Salesforce: an expired session that survives the retry THROWS — never a silent 'clean'", async () => {
  mockFetch(() => new Response('[{"message":"Session expired or invalid","errorCode":"INVALID_SESSION_ID"}]', { status: 401 }));
  const conn = new SalesforceConnector("stale", "https://org.my.salesforce.com");
  await assert.rejects(conn.search({ object: "companies", domain: "acme.com" }), (e: any) => e.code === "SALESFORCE_AUTH" && /log in again/.test(e.message));
  await assert.rejects(conn.whoami(), (e: any) => e.code === "SALESFORCE_AUTH");
});

// A sid command with an on-disk counter: prints tok1, tok2, … per invocation.
function countingSidCommand() {
  const file = join(mkdtempSync(join(tmpdir(), "valentine-sid-")), "count");
  const cmd = `n=$(($(cat "${file}" 2>/dev/null || echo 0)+1)); echo $n > "${file}"; printf tok$n`;
  return { cmd, runs: () => Number(readFileSync(file, "utf8").trim()) };
}

test("Salesforce: sid command mints the token lazily and reuses it across calls", async () => {
  const sid = countingSidCommand();
  mockFetch(() => ({ records: [] }));
  const conn = new SalesforceConnector({ command: sid.cmd }, "https://org.my.salesforce.com");
  await conn.search({ object: "companies", name: "Ann" });
  await conn.search({ object: "companies", name: "Bob" });
  const auths = calls.map((c) => (c.init?.headers as Record<string, string>).Authorization);
  assert.deepEqual(auths, ["Bearer tok1", "Bearer tok1"]); // one mint, reused
  assert.equal(sid.runs(), 1);
});

test("Salesforce: a 401 re-runs the sid command once and retries the query", async () => {
  const sid = countingSidCommand();
  let hits = 0;
  mockFetch((url) => (++hits === 1
    ? new Response("Session expired or invalid", { status: 401 })
    : soqlOf(url).includes("FROM Lead") ? { records: [] } : { records: [{ Id: "003X", Name: "Jane Founder" }] }));
  const conn = new SalesforceConnector({ command: sid.cmd }, "https://org.my.salesforce.com");
  const out = await conn.search({ object: "people", name: "Jane" });
  assert.equal(out.length, 1); // retry succeeded — no degrade-to-empty
  const auths = calls.map((c) => (c.init?.headers as Record<string, string>).Authorization);
  assert.deepEqual(auths.slice(0, 2), ["Bearer tok1", "Bearer tok2"]); // fresh token on retry
  assert.equal(sid.runs(), 2);
});

// ─── Affinity ────────────────────────────────────────────────────────────────

test("Affinity: search hits organizations with interaction dates and maps them", async () => {
  mockFetch((url) => {
    if (url.includes("/organizations?"))
      return {
        organizations: [
          {
            id: 7,
            name: "Acme",
            domain: "acme.com",
            person_ids: [1, 2, 3],
            interaction_dates: {
              last_email_date: "2026-05-12T10:00:00Z",
              last_event_date: "2026-04-01T09:00:00Z",
              last_interaction_date: "2026-05-12T10:00:00Z",
              first_email_date: "2025-01-02T08:00:00Z",
            },
          },
        ],
      };
    return {};
  });

  const [m] = await new AffinityConnector("key").search({ object: "companies", domain: "acme.com" });

  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/organizations");
  assert.equal(url.searchParams.get("term"), "acme.com");
  assert.equal(url.searchParams.get("with_interaction_dates"), "true");
  // V1 auth: Basic with empty username, key as password.
  const auth = (calls[0].init?.headers as Record<string, string>).Authorization;
  assert.equal(auth, `Basic ${Buffer.from(":key").toString("base64")}`);

  assert.deepEqual(m, {
    recordId: "7",
    object: "companies",
    matchedBy: "domain",
    name: "Acme",
    domain: "acme.com",
    lastEmail: "2026-05-12",
    lastMeeting: "2026-04-01",
    lastInteraction: "email · 2026-05-12",
    firstInteraction: "2025-01-02",
    linkedPeople: 3,
  });
});

test("Affinity: term search is fuzzy, so only a record's own domains confirm a domain target", async () => {
  mockFetch(() => ({
    organizations: [
      { id: 1, name: "Acme Holdings", domain: "acmeholdings.com", domains: ["acmeholdings.com", "acme.com"] },
      { id: 2, name: "Acme EU", domain: "eu.acme.com" },
      { id: 3, name: "Acme Mills", domain: "acmemills.com" },
    ],
  }));
  const ms = await new AffinityConnector("key").search({ object: "companies", domain: "acme.com" });
  assert.deepEqual(ms.map((m) => m.matchedBy), ["domain", "subdomain", "loose"]);
  // A person ties by email domain.
  mockFetch(() => ({ persons: [{ id: 9, first_name: "Jane", last_name: "Founder", primary_email: "jane@acme.com", emails: ["jane@acme.com"] }] }));
  const [p] = await new AffinityConnector("key").search({ object: "people", domain: "acme.com" });
  assert.equal(p.matchedBy, "domain");
});

test("Affinity: getContext strips note HTML and dedupes list entries", async () => {
  mockFetch((url) => {
    if (url.includes("/notes?organization_id=7"))
      return { notes: [{ content: "<p>passed, <b>too early</b></p>" }] };
    if (url.endsWith("/lists")) return [{ id: 11, name: "Pipeline" }];
    if (url.includes("/organizations/7"))
      return { list_entries: [{ list_id: 11 }, { list_id: 11 }], person_ids: [21] };
    if (url.includes("/persons/21")) return { first_name: "Jane", last_name: "Founder" };
    return {};
  });

  const ctx = await new AffinityConnector("key").getContext("companies", "7");

  assert.deepEqual(ctx, {
    notes: ["passed, too early"],
    lists: [{ list: "Pipeline" }],
    people: ["Jane Founder"],
  });
});

// ─── Salesforce: loose Website match, tightened (f01) ────────────────────────

test("Salesforce: the Website substring match is post-filtered to the real domain", async () => {
  // `Website LIKE '%hines.com%'` also matches machines.com. Only the accounts
  // whose host IS the domain (or a subdomain), or whose name relates to it,
  // survive — so the card can say "1 match" honestly instead of "1 of 3".
  mockFetch(() => ({
    records: [
      { Id: "001M", Name: "Machines Inc", Website: "https://www.machines.com" },
      { Id: "001H", Name: "Hines Atlanta", Website: "https://www.hines.com" },
      { Id: "001S", Name: "Hines EMEA", Website: "https://emea.hines.com" },
      { Id: "001X", Name: "Unrelated Holdings", Website: "https://sunshines.com" },
    ],
  }));

  const ms = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({
    object: "companies",
    domain: "hines.com",
  });

  assert.deepEqual(ms.map((m) => m.recordId), ["001H", "001S"], "machines.com and sunshines.com dropped");
  // Only the exact host confirms; the subdomain is a candidate to verify.
  assert.deepEqual(ms.map((m) => m.matchedBy), ["domain", "subdomain"]);
});

test("Salesforce: a name-related account survives even on a different domain, as a candidate", async () => {
  mockFetch(() => ({ records: [{ Id: "001H", Name: "Hines Interests", Website: "https://hines-interests.co.uk" }] }));
  const ms = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "companies", domain: "hines.com" });
  assert.deepEqual(ms.map((m) => [m.recordId, m.matchedBy]), [["001H", "name"]]);
});

test("Salesforce: a single loose hit is kept rather than returning nothing", async () => {
  mockFetch(() => ({ records: [{ Id: "001Z", Name: "Totally Different", Website: "https://notit.example" }] }));
  const ms = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "companies", domain: "hines.com" });
  assert.equal(ms.length, 1, "one weak match beats pretending there is none");
  assert.equal(ms[0].matchedBy, "loose");
});

test("Salesforce: a capped Website search with nothing precise keeps its hits as loose candidates, never a clean miss", async () => {
  // LIMIT 10 came back full: the real account may sit past the cap.
  const records = Array.from({ length: 10 }, (_, i) => ({ Id: `001L${i}`, Name: `Lookalike ${i}`, Website: `https://www.machines${i}.com` }));
  mockFetch(() => ({ records }));
  const conn = new SalesforceConnector("tok", "https://org.my.salesforce.com");
  const capped = await conn.search({ object: "companies", domain: "hines.com" });
  assert.equal(capped.length, 10);
  assert.ok(capped.every((m) => m.matchedBy === "loose"));
  // Under the cap the whole result set was seen, so the lookalikes drop out.
  mockFetch(() => ({ records: records.slice(0, 3) }));
  assert.deepEqual(await conn.search({ object: "companies", domain: "hines.com" }), []);
});

// ─── Salesforce: firmographics probe (f04) ──────────────────────────────────

test("Salesforce: firmographics come from the org's own fields, ZoomInfo fills the gaps", async () => {
  mockFetch(() => ({
    records: [
      {
        Id: "001A",
        Name: "Acme",
        Website: "https://acme.com",
        NumberOfEmployees: 1200,
        AnnualRevenue: 0, // 0 means "not filled in", never a $0 company
        Industry: "",
        ZoomInfo_Annual_Revenue__c: 340_000_000,
        ZoomInfo_Primary_Industry__c: "Commercial Real Estate",
      },
    ],
  }));

  const [m] = await new SalesforceConnector("tok", "https://org.my.salesforce.com").search({ object: "companies", domain: "acme.com" });
  assert.equal(m.firmographics, "1,200 employees · $340M · Commercial Real Estate");
  assert.match(soqlOf(calls[0].url), /ZoomInfo_Employees__c/, "probes the enrichment tier first");
});

test("Salesforce: an org without the ZoomInfo package drops to the standard field set", async () => {
  let attempt = 0;
  mockFetch((url) => {
    if (!soqlOf(url).startsWith("SELECT Id, Name, Website")) return { records: [] };
    attempt++;
    if (soqlOf(url).includes("ZoomInfo_Employees__c"))
      return new Response(JSON.stringify([{ errorCode: "INVALID_FIELD", message: "No such column 'ZoomInfo_Employees__c'" }]), { status: 400 });
    return { records: [{ Id: "001A", Name: "Acme", Website: "https://acme.com", NumberOfEmployees: 40 }] };
  });

  const sf = new SalesforceConnector("tok", "https://org.my.salesforce.com");
  const [m] = await sf.search({ object: "companies", domain: "acme.com" });
  assert.equal(attempt, 2, "one failed probe, then the standard set");
  assert.equal(m.firmographics, "40 employees");

  // …and the tier is remembered, so the next sweep never pays for the probe.
  const before = calls.length;
  await sf.search({ object: "companies", domain: "acme.com" });
  assert.equal(calls.length - before, 1, "second search makes a single query");
});

// ─── Attio: assigned owner vs strongest connection (a01) ────────────────────

test("Attio: a workspace owner attribute wins over the strongest connection, which becomes `contact`", async () => {
  // Attio ships no standard owner field. A workspace that tracks assignment
  // rolls its own (here a select mirrored from Salesforce); the strongest
  // connection only says who emails them most. The card shows both.
  mockFetch((url) => {
    if (url.endsWith("/workspace_members")) return { data: [{ id: { workspace_member_id: "wm_1" }, first_name: "Ravi", last_name: "Patel" }] };
    if (url.endsWith("/records/query"))
      return {
        data: [
          {
            id: { record_id: "rec_1" },
            web_url: "https://app.attio.com/ws/company/rec_1",
            values: {
              name: [{ value: "Acme" }],
              domains: [{ domain: "acme.com" }],
              strongest_connection_user: [{ referenced_actor_id: "wm_1" }],
              account_owner: [{ option: { title: "Sarah Lee" } }],
              account_owner_s_email: [{ value: "sarah@example.com" }],
            },
          },
        ],
      };
    return { data: [] };
  });

  const [m] = await new AttioConnector("k").search({ object: "companies", domain: "acme.com" });
  assert.equal(m.owner, "Sarah Lee", "the assignment, not the connection");
  assert.equal(m.contact, "Ravi Patel", "who is actually in touch");
  assert.equal(m.ownerId, undefined, "a select owner is a name, not a member id");
});

test("Attio: with no owner attribute the strongest connection is still the owner, and `contact` stays absent", async () => {
  mockFetch((url) => {
    if (url.endsWith("/workspace_members")) return { data: [{ id: { workspace_member_id: "wm_1" }, first_name: "Ravi", last_name: "Patel" }] };
    if (url.endsWith("/records/query"))
      return { data: [{ id: { record_id: "rec_1" }, values: { name: [{ value: "Acme" }], strongest_connection_user: [{ referenced_actor_id: "wm_1" }] } }] };
    return { data: [] };
  });

  const [m] = await new AttioConnector("k").search({ object: "companies", domain: "acme.com" });
  assert.equal(m.owner, "Ravi Patel");
  assert.equal(m.contact, undefined, "no second name to show — unchanged behaviour");
  assert.equal(m.ownerId, "wm_1");
});

// ─── Attio: the record's own LinkedIn beats a keyword search ────────────────

test("Attio: the company's LinkedIn comes off the record, not a generated search", async () => {
  mockFetch((url) => {
    if (url.endsWith("/workspace_members")) return { data: [] };
    if (url.endsWith("/records/query"))
      return {
        data: [
          {
            id: { record_id: "rec_1" },
            values: {
              name: [{ value: "Willdan" }],
              domains: [{ domain: "willdan.com" }],
              linkedin: [{ value: "https://linkedin.com/company/willdan", attribute_type: "text" }],
              // A workspace carries dozens of other linkedin_* attributes; the
              // exact slug is read on purpose so none of these can win.
              linkedin_company_id: [{ value: "12345" }],
              linkedin_tagline_1749270681: [{ value: "Engineering services" }],
            },
          },
        ],
      };
    return { data: [] };
  });

  const [m] = await new AttioConnector("k").search({ object: "companies", domain: "willdan.com" });
  assert.equal(m.linkedin, "https://linkedin.com/company/willdan");
});

test("Attio: a bare LinkedIn path is expanded, and a non-LinkedIn URL is ignored", async () => {
  const cases: [unknown, string | undefined][] = [
    [[{ value: "company/acme" }], "https://www.linkedin.com/company/acme"],
    [[{ value: "/in/jane-doe" }], "https://www.linkedin.com/in/jane-doe"],
    [[{ value: "https://www.linkedin.com/company/acme" }], "https://www.linkedin.com/company/acme"],
    [[{ value: "https://notlinkedin.com/company/acme" }], undefined], // must not be mistaken for the real host
    [[{ value: "   " }], undefined],
    [[], undefined],
    [undefined, undefined],
  ];
  for (const [raw, want] of cases) {
    mockFetch((url) => {
      if (url.endsWith("/workspace_members")) return { data: [] };
      if (url.endsWith("/records/query")) return { data: [{ id: { record_id: "r" }, values: { name: [{ value: "Acme" }], linkedin: raw } }] };
      return { data: [] };
    });
    const [m] = await new AttioConnector("k").search({ object: "companies", domain: "acme.com" });
    assert.equal(m.linkedin, want, `for ${JSON.stringify(raw)}`);
  }
});

// ─── Salesforce: person checks (clearance contract C5) ─────────────────────
// Synthetic people and ids only. Precedence: ZoomInfo contact id, then the
// LinkedIn profile, then the exact email. Every pass confirms in code; a
// failed or capped query leaves the person unknown, never "none".

const PSF = "https://org.my.salesforce.com";
const psf = () => new SalesforceConnector("tok", PSF);
const contactRow = (over: Record<string, unknown> = {}) => ({
  Id: "003000000000001AAA",
  Name: "Avery Example",
  Email: "avery@example.invalid",
  AccountId: null,
  OwnerId: "005000000000001AAA",
  Owner: { Name: "Blake Broker", IsActive: true },
  DoNotCall: false,
  HasOptedOutOfEmail: false,
  IsEmailBounced: false,
  DOZISF__ZoomInfo_Id__c: null,
  LinkedIn_Profile__c: null,
  Owner_s_Full_Name__c: "Blake Broker",
  Contact_Owner_Active__c: true,
  Status__c: null,
  LID__No_longer_at_Company__c: null,
  LastActivityDate: null,
  ...over,
});
const leadRow = (over: Record<string, unknown> = {}) => ({
  Id: "00Q000000000001AAA",
  Name: "Avery Example",
  Company: "Synthetic Co",
  Email: "avery@example.invalid",
  Status: "Open",
  IsConverted: false,
  OwnerId: "005000000000002AAA",
  Owner: { Name: "Casey Broker", IsActive: true },
  Lead_Owner__c: "Casey Broker",
  DOZISF__ZoomInfo_Id__c: null,
  DoNotCall: false,
  HasOptedOutOfEmail: false,
  LastActivityDate: null,
  ...over,
});
const invalidField = () =>
  new Response(JSON.stringify([{ errorCode: "INVALID_FIELD", message: "No such column 'Synthetic__c' on entity 'Contact'" }]), { status: 400 });

test("Salesforce person: an exact email finds the Contact and reports its email opt-out", async () => {
  mockFetch((url) => (/FROM Contact WHERE Email IN/.test(soqlOf(url)) ? { records: [contactRow({ HasOptedOutOfEmail: true })] } : { records: [] }));
  const p = await psf().findPerson({ email: "Avery@Example.invalid" });

  const soqls = calls.map((c) => soqlOf(c.url));
  assert.equal(soqls.length, 2, "one Contact and one Lead query, nothing else");
  const contact = soqls.find((q) => q.includes("FROM Contact"))!;
  assert.match(contact, /^SELECT Id, Name, Email, .*DoNotCall, HasOptedOutOfEmail, IsEmailBounced.* FROM Contact WHERE Email IN \('avery@example\.invalid'\) LIMIT \d+$/);
  assert.match(soqls.find((q) => q.includes("FROM Lead"))!, /FROM Lead WHERE IsConverted = false AND Email IN \('avery@example\.invalid'\) LIMIT \d+$/);

  assert.equal(p.status, "matched");
  assert.equal(p.matchedBy, "email");
  assert.deepEqual(p.keys, ["email"]);
  assert.deepEqual(
    p.matches.map((m) => [m.recordId, m.object, m.recordType, m.owner, m.ownerActive, m.url]),
    [["003000000000001AAA", "people", "Contact", "Blake Broker", true, `${PSF}/lightning/r/Contact/003000000000001AAA/view`]],
  );
  assert.deepEqual(p.flags, { doNotCall: false, emailOptOut: true, leftCompany: false, bounced: false });
  assert.equal(p.incomplete, undefined);
});

test("Salesforce person: the LinkedIn LIKE is only a pre-filter; the exact /in/ slug confirms and a look-alike is rejected", async () => {
  const lookalike = contactRow({ Id: "003000000000002AAA", Name: "Avery Example II", LinkedIn_Profile__c: "https://www.linkedin.com/in/avery-example-2" });
  const real = contactRow({ LinkedIn_Profile__c: "linkedin.com/in/Avery-Example/" });
  mockFetch((url) => (/LinkedIn_Profile__c LIKE/.test(soqlOf(url)) ? { records: [lookalike, real] } : { records: [] }));
  const p = await psf().findPerson({ linkedin: "https://www.linkedin.com/in/avery-example?trk=public" });

  const soqls = calls.map((c) => soqlOf(c.url));
  assert.match(soqls[0], /FROM Contact WHERE LinkedIn_Profile__c LIKE '%\/in\/avery-example%' LIMIT \d+$/);
  assert.ok(soqls[0].includes("LinkedIn_Profile__c, ") || /LinkedIn_Profile__c FROM/.test(soqls[0]), "the profile is selected so the slug can be compared");
  assert.ok(soqls.every((q) => !q.includes("FROM Lead")), "Lead has no LinkedIn profile field");
  assert.equal(p.status, "matched");
  assert.equal(p.matchedBy, "linkedin");
  assert.deepEqual(p.matches.map((m) => m.recordId), ["003000000000001AAA"]);

  // Only the look-alike comes back: a verified miss, not a match.
  mockFetch((url) => (/LinkedIn_Profile__c LIKE/.test(soqlOf(url)) ? { records: [lookalike] } : { records: [] }));
  const miss = await psf().findPerson({ linkedin: "https://www.linkedin.com/in/avery-example" });
  assert.equal(miss.status, "none");
  assert.deepEqual(miss.matches, []);
});

test("Salesforce person: precedence is ZoomInfo contact id, then LinkedIn, then email; ids outside 8 to 12 positive digits are never sent", async () => {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (/FROM Contact WHERE DOZISF__ZoomInfo_Id__c IN \('123456789'\)/.test(q)) return { records: [contactRow({ Id: "003000000000003AAA", DOZISF__ZoomInfo_Id__c: "123456789" })] };
    if (/LinkedIn_Profile__c LIKE/.test(q)) return { records: [contactRow({ Id: "003000000000002AAA", LinkedIn_Profile__c: "https://www.linkedin.com/in/avery-example" })] };
    if (/FROM Contact WHERE Email IN/.test(q)) return { records: [contactRow()] };
    return { records: [] };
  });
  const keys = { email: "avery@example.invalid", linkedin: "https://www.linkedin.com/in/avery-example" };
  const both = await psf().findPerson(keys);
  assert.equal(both.matchedBy, "linkedin", "LinkedIn outranks email");
  assert.deepEqual(both.matches.map((m) => m.recordId), ["003000000000002AAA", "003000000000001AAA"]);

  const all = await psf().findPerson({ ...keys, zoominfoId: "123456789" });
  assert.equal(all.matchedBy, "zoominfo");
  assert.deepEqual(all.keys, ["zoominfo", "linkedin", "email"]);
  assert.deepEqual(all.matches.map((m) => m.recordId), ["003000000000003AAA", "003000000000002AAA", "003000000000001AAA"]);
  assert.ok(calls.some((c) => /FROM Lead WHERE IsConverted = false AND DOZISF__ZoomInfo_Id__c IN \('123456789'\)/.test(soqlOf(c.url))), "open Leads by ZoomInfo id too");

  for (const bad of ["1234567", "0123456789", "1234567890123", "12345678a"]) {
    mockFetch(() => ({ records: [] }));
    const p = await psf().findPerson({ zoominfoId: bad });
    assert.equal(calls.length, 0, bad);
    assert.deepEqual(p.keys, [], bad);
  }
});

test("Salesforce person: an open Lead alone is found by email, its Do Not Call reported; a converted Lead never counts", async () => {
  mockFetch((url) =>
    soqlOf(url).includes("FROM Lead")
      ? {
          records: [
            // CSV-shaped booleans read as booleans.
            leadRow({ DoNotCall: "true", HasOptedOutOfEmail: "false" }),
            leadRow({ Id: "00Q000000000002AAA", IsConverted: "true" }),
          ],
        }
      : { records: [] },
  );
  const p = await psf().findPerson({ email: "avery@example.invalid" });
  assert.match(calls.map((c) => soqlOf(c.url)).find((q) => q.includes("FROM Lead"))!, /WHERE IsConverted = false AND Email IN/);
  assert.equal(p.status, "matched");
  assert.deepEqual(
    p.matches.map((m) => [m.recordId, m.recordType, m.owner, m.url]),
    [["00Q000000000001AAA", "Lead", "Casey Broker", `${PSF}/lightning/r/Lead/00Q000000000001AAA/view`]],
  );
  // Left-company and bounced live on Contacts: with no Contact they are not known.
  assert.deepEqual(p.flags, { doNotCall: true, emailOptOut: false });
});

test("Salesforce person: left-company and bounced flags come off the Contact", async () => {
  const run = async (over: Record<string, unknown>) => {
    mockFetch((url) => (/FROM Contact WHERE Email IN/.test(soqlOf(url)) ? { records: [contactRow(over)] } : { records: [] }));
    return (await psf().findPerson({ email: "avery@example.invalid" })).flags;
  };
  assert.deepEqual(await run({ Status__c: "No Longer with Company", IsEmailBounced: true }), { doNotCall: false, emailOptOut: false, leftCompany: true, bounced: true });
  assert.equal((await run({ LID__No_longer_at_Company__c: "Yes" })).leftCompany, true);
  assert.equal((await run({ LID__No_longer_at_Company__c: "No" })).leftCompany, false);
  assert.equal((await run({ IsEmailBounced: "TRUE" })).bounced, true);
});

test("Salesforce person: a verified miss is 'none'; a failed or capped search is unknown, never 'none'", async () => {
  mockFetch(() => ({ records: [] }));
  const miss = await psf().findPerson({ email: "avery@example.invalid", linkedin: "https://www.linkedin.com/in/avery-example" });
  assert.deepEqual([miss.status, miss.matches.length, miss.incomplete], ["none", 0, undefined]);
  assert.deepEqual(miss.keys, ["linkedin", "email"]);

  mockFetch((url) => (soqlOf(url).includes("FROM Contact") ? new Response("boom", { status: 500 }) : { records: [] }));
  const failed = await psf().findPerson({ email: "avery@example.invalid" });
  assert.deepEqual([failed.status, failed.incomplete], ["unknown", ["failed"]]);

  // The LIKE pre-filter fills its LIMIT with look-alikes: the real one may sit past the cap.
  mockFetch((url) => {
    const q = soqlOf(url);
    if (!/LinkedIn_Profile__c LIKE/.test(q)) return { records: [] };
    const limit = Number(/LIMIT (\d+)$/.exec(q)![1]);
    return { records: Array.from({ length: limit }, (_, i) => contactRow({ Id: `0030000000000${String(i).padStart(2, "0")}XAAA`, LinkedIn_Profile__c: `https://www.linkedin.com/in/avery-example-${i}` })) };
  });
  const capped = await psf().findPerson({ linkedin: "https://www.linkedin.com/in/avery-example" });
  assert.deepEqual([capped.status, capped.incomplete], ["unknown", ["capped"]]);

  // Found by one pass while another failed: review, not matched.
  mockFetch((url) => {
    const q = soqlOf(url);
    if (q.includes("FROM Lead")) return new Response("boom", { status: 500 });
    return /FROM Contact WHERE Email IN/.test(q) ? { records: [contactRow()] } : { records: [] };
  });
  const review = await psf().findPerson({ email: "avery@example.invalid" });
  assert.deepEqual([review.status, review.matches.length, review.incomplete], ["review", 1, ["failed"]]);
});

test("Salesforce person: an org without the custom fields drops to standard ones for email; a LinkedIn check it cannot run reads unknown", async () => {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (/__c/.test(q)) return invalidField();
    return /FROM Contact WHERE Email IN/.test(q)
      ? { records: [{ Id: "003000000000001AAA", Name: "Avery Example", Email: "avery@example.invalid", OwnerId: "005000000000001AAA", Owner: { Name: "Blake Broker", IsActive: true }, DoNotCall: false, HasOptedOutOfEmail: false, IsEmailBounced: false }] }
      : { records: [] };
  });
  const sf = psf();
  const p = await sf.findPerson({ email: "avery@example.invalid" });
  assert.equal(p.status, "matched");
  // Standard flags were read; the left-company fields were not, so that flag is unknown.
  assert.deepEqual(p.flags, { doNotCall: false, emailOptOut: false, bounced: false });

  const li = await sf.findPerson({ linkedin: "https://www.linkedin.com/in/avery-example" });
  assert.deepEqual([li.status, li.incomplete], ["unknown", ["failed"]]);
});

test("Salesforce person: SOQL literals are escaped in the email IN list and the LinkedIn LIKE", async () => {
  mockFetch(() => ({ records: [] }));
  await psf().findPerson({ email: "o'avery@example.invalid", linkedin: "https://www.linkedin.com/in/o'avery_100%25" });
  const soqls = calls.map((c) => soqlOf(c.url));
  assert.ok(soqls.some((q) => q.includes("Email IN ('o\\'avery@example.invalid')")), soqls.join("\n"));
  assert.ok(soqls.some((q) => q.includes("LinkedIn_Profile__c LIKE '%/in/o\\'avery\\_100\\%%'")), soqls.join("\n"));
});

test("Salesforce person: the record owner reads inactive or placeholder from the org's own fields too", async () => {
  const ownerOf = async (over: Record<string, unknown>) => {
    mockFetch((url) => (/FROM Contact WHERE Email IN/.test(soqlOf(url)) ? { records: [contactRow(over)] } : { records: [] }));
    const [m] = (await psf().findPerson({ email: "avery@example.invalid" })).matches;
    return [m.owner, m.ownerActive];
  };
  assert.deepEqual(await ownerOf({ Contact_Owner_Active__c: false }), ["Blake Broker", false]);
  assert.deepEqual(await ownerOf({ Contact_Owner_Active__c: "false" }), ["Blake Broker", false]);
  // No Owner relationship in the row: the org's own owner fields fill in.
  assert.deepEqual(await ownerOf({ Owner: null, Owner_s_Full_Name__c: "Blake Broker" }), ["Blake Broker", true]);
  assert.deepEqual(await ownerOf({ Owner: null, Owner_s_Full_Name__c: "Blake Broker", Contact_Owner_Active__c: false }), ["Blake Broker", false]);
  assert.deepEqual(await ownerOf({ Owner: { Name: "Unassigned Example", IsActive: true }, Owner_s_Full_Name__c: "Unassigned Example" }), ["Unassigned Example", false]);
  assert.deepEqual(await ownerOf({ OwnerId: "00G000000000001AAA", Owner: { Name: "Synthetic Queue" } }), ["Synthetic Queue", false]);
});

// ─── the ownership rule, end to end (decided 2026-10-13) ────────────────────

const quiet: ModelClient = { messages: { create: async () => ({ content: [] }) } };

/** Sweep an email target against a mocked org with no Account for its domain.
 *  `contact` answers every Contact query, as Salesforce would: the domain
 *  people search sees the same record the exact email lookup does. */
async function sweepPerson(contact: () => unknown, target = "avery@example.invalid") {
  mockFetch((url) => {
    const q = soqlOf(url);
    if (/FROM Contact WHERE (Email IN|Email LIKE|LinkedIn_Profile__c LIKE|Name LIKE)/.test(q)) return contact();
    return { records: [] };
  });
  return brief(quiet, "m", psf(), target, { noModel: true });
}

test("rule: another active broker's Contact, confirmed by email, is prior contact (exit 10) naming the owner, with no Account", async () => {
  const v = await sweepPerson(() => ({ records: [contactRow({ HasOptedOutOfEmail: true })] }));
  assert.equal(v.verdict, "prior_contact");
  assert.equal(exitCodeFor(v), 10);
  assert.equal(v.owner, "Blake Broker");
  assert.deepEqual(v.citations, ["003000000000001AAA"]);
  assert.match(v.summary, /Blake Broker/);
  assert.equal(v.facts?.matchObject, "people");
  assert.equal(v.facts?.person?.matchedBy, "email");
  assert.equal(v.facts?.person?.emailOptOut, true);
  assert.deepEqual(v.facts?.person?.records.map((r) => [r.id, r.recordType, r.owner, r.ownerActive]), [["003000000000001AAA", "Contact", "Blake Broker", true]]);
});

test("rule: an inactive or placeholder person owner reads ambiguous (exit 20), never clean or prior contact", async () => {
  for (const over of [
    { Contact_Owner_Active__c: false },
    { Owner: { Name: "Blake Broker", IsActive: false } },
    { Owner: { Name: "Unassigned Example", IsActive: true }, Owner_s_Full_Name__c: "Unassigned Example" },
    { Owner: null, Owner_s_Full_Name__c: null, OwnerId: null },
  ]) {
    const v = await sweepPerson(() => ({ records: [contactRow(over)] }));
    assert.equal(v.verdict, "ambiguous", JSON.stringify(over));
    assert.equal(exitCodeFor(v), 20, JSON.stringify(over));
  }
});

test("rule: a failed or capped person search is ambiguous (exit 20); a verified miss stays clean (exit 0)", async () => {
  const failed = await sweepPerson(() => new Response("boom", { status: 500 }));
  assert.equal(exitCodeFor(failed), 20);
  assert.equal(failed.facts?.person?.status, "unknown");
  assert.match(failed.summary, /proves nothing/);

  const clean = await sweepPerson(() => ({ records: [] }));
  assert.equal(exitCodeFor(clean), 0);
  assert.equal(clean.facts?.person?.status, "none");
});

test("rule: a LinkedIn profile target confirmed by slug is prior contact; a name-only hit on the same name stays ambiguous", async () => {
  const owned = await sweepPerson(
    () => ({ records: [contactRow({ LinkedIn_Profile__c: "https://www.linkedin.com/in/avery-example" })] }),
    "https://www.linkedin.com/in/avery-example",
  );
  assert.equal(exitCodeFor(owned), 10);
  assert.equal(owned.facts?.person?.matchedBy, "linkedin");
  // The profile on the record is someone else's: only the name ties, so ambiguous.
  const nameOnly = await sweepPerson(
    () => ({ records: [contactRow({ LinkedIn_Profile__c: "https://www.linkedin.com/in/avery-example-2" })] }),
    "https://www.linkedin.com/in/avery-example",
  );
  assert.equal(exitCodeFor(nameOnly), 20);
  assert.equal(nameOnly.facts?.matchedBy, "name");
});
