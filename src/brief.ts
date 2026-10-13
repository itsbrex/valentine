// THE FAST PATH, step two: judge and brief. The verdict is a rule over the
// evidence (any real signal → prior_contact — the same rule the system prompt
// gave the agent), so it never depends on a model getting it right. A signal
// only on a candidate (a name, subdomain or loose website match) reads
// ambiguous instead: it may be a different company. A person confirmed by
// an exact key (email, LinkedIn profile, ZoomInfo contact id) and owned by an
// active, named broker is prior contact even with no Account; owned by an
// inactive or placeholder owner, or behind a capped or failed lookup, it reads
// ambiguous, never clean (decided 2026-10-13). The model's
// only job is the one-line summary and one suggested next step, produced in a
// single structured call with a timeout and a template fallback — so a slow or
// flaky local model can cost you a nicer sentence, never the verdict, and never
// the meeting heads-up.

import type { CRMConnector, CRMMatch, CRMContext, Verdict, BriefFacts, RecordLink, ListMembership, PersonFacts, PersonFlags, PersonKey, PersonLookup, PersonRecord } from "./connectors/types.js";
import type { ModelClient } from "./models.js";
import { gather, hasSignal, candidateTie, type Evidence, type TraceFn, type ModelUsage } from "./gather.js";
import { placeholderOwner } from "./connectors/match.js";

export interface Judged {
  verdict: Verdict["verdict"];
  owner?: string;
  lastTouch?: string;
  status?: string;
  citations: string[];
  facts: BriefFacts;
  /** Set when the exact person lookup decided the verdict (see personRule). */
  person?: PersonRule;
}

// The person rule: clearance contract C5 plus the ownership rule of 2026-10-13.

export type PersonRule = "owned" | "unowned" | "unproven";

const KEY_TEXT: Record<PersonKey, string> = { zoominfo: "ZoomInfo contact id", linkedin: "LinkedIn profile", email: "email" };
const FLAG_TEXT: [keyof PersonFlags, string][] = [
  ["doNotCall", "Do Not Call"],
  ["emailOptOut", "opted out of email"],
  ["leftCompany", "left the company"],
  ["bounced", "email bounced"],
];

/** A person record held by a named, active broker: theirs to coordinate. An
 *  inactive owner, a placeholder ("Unassigned …", integration user) or no
 *  owner at all is not. Valentine has no notion of the broker running it, so
 *  a record you own yourself reads the same as anyone else's. */
export function brokerOwned(r: { owner?: string; ownerActive?: boolean }): boolean {
  return !!r.owner?.trim() && !placeholderOwner(r.owner) && r.ownerActive !== false;
}

/** What the exact person lookup alone says. "owned": a broker holds a
 *  confirmed record (prior contact). "unowned": confirmed records, none held
 *  by an active broker (ambiguous). "unproven": the lookup was capped or
 *  failed and found nothing (ambiguous). Undefined: no lookup, or a verified miss. */
export function personRule(p?: Pick<PersonFacts, "status" | "records">): PersonRule | undefined {
  if (!p) return undefined;
  if (p.records.some(brokerOwned)) return "owned";
  if (p.records.length) return "unowned";
  return p.status === "unknown" ? "unproven" : undefined;
}

function personFacts(p: PersonLookup): PersonFacts {
  return {
    status: p.status,
    keys: p.keys,
    ...(p.matchedBy ? { matchedBy: p.matchedBy } : {}),
    records: p.matches.map((m) => ({
      id: m.recordId,
      ...(m.name ? { name: m.name } : {}),
      ...(m.url ? { url: m.url } : {}),
      ...(m.recordType ? { recordType: m.recordType } : {}),
      ...(m.owner ? { owner: m.owner } : {}),
      ...(m.ownerUrl ? { ownerUrl: m.ownerUrl } : {}),
      ...(m.ownerActive !== undefined ? { ownerActive: m.ownerActive } : {}),
    })),
    ...p.flags,
    ...(p.incomplete?.length ? { incomplete: p.incomplete } : {}),
  };
}

const ownerText = (r: PersonRecord): string =>
  !r.owner ? "unset" : placeholderOwner(r.owner) ? `${r.owner} (placeholder)` : r.ownerActive === false ? `${r.owner} (inactive)` : r.owner;
const keysText = (p: PersonFacts): string => p.keys.map((k) => KEY_TEXT[k]).join(" or ");
const missWhy = (p: PersonFacts): string => (p.incomplete?.includes("capped") ? "was capped" : "failed");
const flagsOf = (p?: PersonFacts): string[] => FLAG_TEXT.filter(([k]) => p?.[k]).map(([, t]) => t);

/** "Contact by email · owner Blake Broker · opted out of email", or why a miss
 *  proves nothing. The one rendering the CLI, Slack and the model prompt share.
 *  Worded for Salesforce, the one CRM with an exact person lookup. */
export function personLine(p?: PersonFacts): string | undefined {
  if (!p) return undefined;
  if (!p.records.length)
    return p.status === "unknown" ? `${keysText(p)} lookup ${missWhy(p)}, so a miss proves nothing` : `no Contact or open Lead by ${keysText(p)}`;
  const first = p.records[0];
  const bits = [
    `${first.recordType ?? "Record"}${p.records.length > 1 ? ` +${p.records.length - 1}` : ""}${p.matchedBy ? ` by ${KEY_TEXT[p.matchedBy]}` : ""}`,
    `owner ${[...new Set(p.records.map(ownerText))].join(", ")}`,
    ...flagsOf(p),
  ];
  if (p.status === "review") bits.push(`a search ${missWhy(p)}, there may be more`);
  return bits.join(" · ");
}

/** The person record a person-rule verdict rests on. */
const personRecordOf = (j: Judged): PersonRecord | undefined =>
  j.facts.person?.records.find((r) => r.id === j.citations[0]) ?? j.facts.person?.records[0];

/** Latest of the YYYY-MM-DD-ish dates on a match, labelled by kind. */
function lastTouchOf(m: CRMMatch): string | undefined {
  const cands: { date: string; kind: string }[] = [];
  if (m.lastMeeting) cands.push({ date: m.lastMeeting, kind: "meeting" });
  if (m.lastEmail) cands.push({ date: m.lastEmail, kind: "email" });
  if (m.lastInteraction) {
    const [kind, date] = m.lastInteraction.split(" · ");
    if (date) cands.push({ date, kind });
    else cands.push({ date: m.lastInteraction, kind: "touch" });
  }
  if (!cands.length) return undefined;
  cands.sort((a, b) => (a.date < b.date ? 1 : -1));
  return `${cands[0].date} (${cands[0].kind})`;
}

/** The outcome a partner cares about: pipeline stage first, else a note that
 *  reads like an outcome ("passed", "portfolio", "tracking", "in DD"…). */
function statusOf(ctx?: CRMContext): string | undefined {
  if (!ctx) return undefined;
  const staged = ctx.lists.find((l) => l.stage);
  if (staged) return staged.stage;
  if (ctx.lists.length) return ctx.lists[0].list;
  const outcome = ctx.notes.find((n) => /\b(pass(ed)?|portfolio|tracking|invest|term sheet|dd|diligence|declin|lost|won|signed)\b/i.test(n));
  return outcome ? outcome.replace(/\s+/g, " ").slice(0, 80) : undefined;
}

function linksFor(top: CRMMatch | undefined, crmName: string, target: Evidence["target"]): RecordLink[] {
  const links: RecordLink[] = [];
  if (top?.url) links.push({ label: `Open in ${crmName}`, url: top.url });
  const domain = top?.domain ?? (target.kind === "domain" ? target.value : undefined);
  if (domain) links.push({ label: "Website", url: `https://${domain}` });
  // The company's real page when the CRM holds one, a keyword search only as
  // a fallback. A people match's own `linkedin` is that person's profile, not
  // their employer's, so it never stands in for the company link here —
  // otherLinks uses it for the person button instead.
  const q = top?.name ?? target.value;
  // A LinkedIn page the user handed us stands in when the record has none.
  const given = target.profile?.platform === "linkedin" && target.profile.kind === "company" ? target.profile.url : undefined;
  const page = (top?.object === "companies" ? top.linkedin : undefined) ?? given;
  links.push({
    label: "LinkedIn",
    url: page ?? `https://www.linkedin.com/search/results/companies/?keywords=${encodeURIComponent(q)}`,
  });
  return links;
}

/** Read-only "act" links: prefilled new-record forms on the matched record
 *  (Log call · New task) — the CRM decides whether it has such forms. */
function actionsFor(top: CRMMatch | undefined, crm: CRMConnector): RecordLink[] {
  if (!top || !crm.webUrls?.create) return [];
  const base = { recordId: top.recordId, name: top.name, domain: top.domain };
  const out: RecordLink[] = [];
  const call = crm.webUrls.create("call", base);
  if (call) out.push({ label: "Log call", url: call });
  const task = crm.webUrls.create("task", base);
  if (task) out.push({ label: "New task", url: task });
  return out;
}

/** "Ed STRAZZULLA" → "Ed Strazzulla"; "Maria Jacobson, DCT" → "Maria Jacobson".
 *  CRMs carry shouty surnames and credential suffixes; the card shouldn't. */
export function cleanName(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  // Credential / suffix tokens after a comma: ", DCT", ", MCP, CCIM", ", Jr." stays.
  s = s.replace(/,\s*(?!(jr|sr|ii|iii|iv)\b)[A-Z][A-Za-z.]{1,6}(,\s*[A-Z][A-Za-z.]{1,6})*\s*$/i, "");
  return s
    .split(" ")
    .map((w) => (w.length > 2 && w === w.toUpperCase() && /^[A-Z'-]+$/.test(w) ? w[0] + w.slice(1).toLowerCase() : w))
    .join(" ");
}

/** "2017-06-13" as of `now` → "9y 3m"; "5mo"; "78d"; "2d"; "today". */
export function staleness(date: string | undefined, now = new Date()): string | undefined {
  if (!date) return undefined;
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return undefined;
  const days = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  if (days < 0) return undefined;
  if (days === 0) return "today";
  if (days < 90) return `${days}d`;
  const months = Math.floor(days / 30.44);
  if (months < 12) return `${months}mo`;
  const years = Math.floor(months / 12);
  const rem = months % 12;
  return rem ? `${years}y ${rem}m` : `${years}y`;
}

/** The pipeline object the verdict keys on: an open opportunity first, else
 *  the most recent one. Only CRMs with pipeline objects set `kind`. */
function opportunityOf(lists: ListMembership[]): ListMembership | undefined {
  const opps = lists.filter((l) => l.kind === "opportunity");
  return opps.find((o) => o.open !== false) ?? opps[0];
}

/** The deep link behind "last touched": the newest logged activity when the
 *  CRM gives one, else the record's activity tab. */
function lastTouchUrl(top: CRMMatch, ctx: CRMContext | undefined, lastTouch: string | undefined): string | undefined {
  const date = lastTouch?.slice(0, 10);
  const act = ctx?.activities?.find((a) => a.url && (!date || a.date === date)) ?? ctx?.activities?.find((a) => a.url);
  if (act?.url) return act.url;
  if (lastTouch?.includes("(email)") && top.views?.emails) return top.views.emails;
  return top.views?.activity ?? top.url;
}

export function judge(ev: Evidence, crm: CRMConnector | string): Judged {
  const crmName = typeof crm === "string" ? crm : crm.name;
  const connector = typeof crm === "string" ? undefined : crm;
  const person = ev.person ? personFacts(ev.person) : undefined;
  const personMatches = ev.person?.matches ?? [];
  // A record the exact person lookup found is judged by the person rule, even
  // when a domain or name search turned it up too.
  const personIds = new Set(personMatches.map((m) => m.recordId));
  const flagged = ev.matches.filter((m) => !personIds.has(m.recordId) && hasSignal(m, ev.contexts.get(m.recordId)));
  const confirmed = flagged.filter((m) => !candidateTie(m, ev.target));
  // With no confirmed company-level record, the person decides: a record an
  // active broker holds is prior contact, and a confirmed record no active
  // broker holds still outranks a fuzzy candidate.
  const owned = personMatches.filter(brokerOwned);
  const personTop = confirmed.length ? undefined : owned[0] ?? personMatches[0];
  // Signals only on candidates: someone touched this company, or a different
  // one with a similar name or website. The verdict rests on that candidate
  // and stays ambiguous until a human confirms it is the same.
  const candidate = confirmed.length || personTop ? undefined : flagged[0];
  const rule = personRule(person);
  const byPerson = confirmed.length || (rule === "unproven" && candidate) ? undefined : rule;
  const top =
    personTop ?? candidate ?? (confirmed[0] && personIds.has(ev.matches[0]?.recordId) ? confirmed[0] : ev.matches[0]);
  const ctx = top ? ev.contexts.get(top.recordId) : undefined;
  const lastTouch = top ? lastTouchOf(top) : undefined;
  const lists = (ctx?.lists ?? []).slice(0, 5);
  const people = (ctx?.peopleLinks ?? []).slice(0, 5).map((p) => ({ label: cleanName(p.label), url: p.url }));
  const opportunity = opportunityOf(lists);
  const actions = connector ? actionsFor(top, connector) : [];
  const searchUrl = connector?.webUrls?.search?.(ev.target.value);

  const facts: BriefFacts = {
    matchName: top?.name,
    matchUrl: top?.url,
    matchObject: top?.object,
    parent: top?.parent ? { label: top.parent.label, url: top.parent.url } : undefined,
    domain: top?.domain,
    matches: ev.matches.length,
    matchedBy: candidate ? candidateTie(candidate, ev.target) : undefined,
    ownerUrl: top?.ownerUrl,
    ownerActive: top?.ownerActive,
    contact: top?.contact,
    firmographics: top?.firmographics,
    linkedin: top?.linkedin,
    connectionStrength: top?.connectionStrength,
    firstInteraction: top?.firstInteraction,
    lastEmail: top?.lastEmail,
    lastMeeting: top?.lastMeeting,
    lastTouchUrl: top ? lastTouchUrl(top, ctx, lastTouch) : undefined,
    stale: staleness(lastTouch?.slice(0, 10)),
    views: top?.views,
    people: (ctx?.people ?? []).slice(0, 5).map(cleanName),
    ...(people.length ? { peopleLinks: people } : {}),
    lists,
    ...(opportunity ? { opportunity } : {}),
    ...(ctx?.activities?.length ? { activities: ctx.activities.slice(0, 5) } : {}),
    ...(ctx?.upcoming?.[0] ? { nextActivity: ctx.upcoming[0] } : {}),
    notes: (ctx?.notes ?? []).slice(0, 3).map((n) => n.replace(/\s+/g, " ").trim().slice(0, 240)),
    links: linksFor(top, crmName, ev.target),
    ...(actions.length ? { actions } : {}),
    ...(searchUrl ? { searchUrl } : {}),
    ...(person ? { person } : {}),
  };
  // Drop undefined keys so --json stays tidy and deepEqual tests stay readable.
  for (const k of Object.keys(facts) as (keyof BriefFacts)[]) if (facts[k] === undefined) delete facts[k];

  let verdict: Verdict["verdict"];
  if (confirmed.length > 0 || byPerson === "owned") verdict = "prior_contact";
  else if (candidate || byPerson) verdict = "ambiguous";
  else if (ev.matches.length > 3 && ev.target.kind === "name") verdict = "ambiguous";
  else verdict = "clean";

  const basis = confirmed.length ? confirmed : byPerson === "owned" ? owned : personTop ? personMatches : flagged;
  return {
    verdict,
    owner: top?.owner,
    lastTouch,
    status: statusOf(ctx),
    citations: basis.length ? basis.slice(0, 3).map((m) => m.recordId) : top ? [top.recordId] : [],
    facts,
    ...(byPerson ? { person: byPerson } : {}),
  };
}

/** How a candidate tied to the target, as the template lines say it. */
const TIE: Record<NonNullable<BriefFacts["matchedBy"]>, string> = {
  subdomain: "a subdomain",
  name: "name",
  loose: "a loose website match",
};
const sameWhat = (j: Judged) => (j.facts.matchObject === "people" ? "person" : "company");

/** The no-model summary. Always available, always true. */
export function templateSummary(j: Judged, target: string): string {
  const name = j.facts.matchName ?? target;
  if (j.verdict === "clean") return `No prior contact on record for ${name}.`;
  if (j.verdict === "ambiguous" && j.facts.matchedBy)
    return `Possible match: ${name}${j.owner ? ` (${j.owner})` : ""} ties to ${target} by ${TIE[j.facts.matchedBy]} only. Confirm it is the same ${sameWhat(j)} before the call.`;
  const p = j.facts.person;
  if (j.verdict === "ambiguous" && j.person === "unowned" && p) {
    const r = personRecordOf(j)!;
    const who = !r.owner ? "with no owner on record" : placeholderOwner(r.owner) ? `owned by ${r.owner}, a placeholder owner` : `owned by ${r.owner}, who is inactive`;
    return `${r.name ?? name} is a ${r.recordType ?? "record"}${p.matchedBy ? ` matched by ${KEY_TEXT[p.matchedBy]}` : ""}, ${who}. Confirm who holds the relationship before the call.`;
  }
  if (j.verdict === "ambiguous" && j.person === "unproven" && p)
    return `The ${keysText(p)} lookup for ${target} ${missWhy(p)}, so a miss proves nothing. Check the CRM before the call.`;
  if (j.verdict === "ambiguous")
    return `${j.facts.matches} records match "${target}" — none clearly it. Check the CRM before the call.`;
  const bits: string[] = [];
  const rec = j.person === "owned" ? personRecordOf(j) : undefined;
  if (j.owner)
    bits.push(rec ? `${j.owner} owns the ${rec.recordType ?? "record"}${p?.matchedBy ? ` (matched by ${KEY_TEXT[p.matchedBy]})` : ""}` : `${j.owner} owns the relationship`);
  if (j.lastTouch) bits.push(`last ${j.lastTouch.replace(/^(\S+) \((\w+)\)$/, "$2 $1")}`);
  if (j.status) bits.push(j.status);
  if (j.facts.connectionStrength) bits.push(`${j.facts.connectionStrength.toLowerCase()} connection`);
  // The person's outreach flags, named when the line is about the company.
  const flags = flagsOf(p);
  if (flags.length) {
    const who = rec ? undefined : p?.records[0]?.name;
    if (who) bits.push(`${flags.join(", ")} (${who})`);
    else bits.push(...flags);
  }
  if (!bits.length && j.facts.people.length) bits.push(`${j.facts.people.length} known contact(s)`);
  return `${name}: ${bits.join(" · ") || "prior contact on record"}.`;
}

/** The no-model next step. One imperative sentence from the facts alone. */
export function templateNextStep(j: Judged, crmName: string): string {
  const f = j.facts;
  if (j.verdict === "clean") return `Clear to reach out — create the record in ${crmName} so the next sweep sees it.`;
  if (j.verdict === "ambiguous" && f.matchedBy)
    return `Open ${f.matchName ?? "the record"} in ${crmName} and confirm it is the same ${sameWhat(j)} before treating it as prior contact.`;
  const p = f.person;
  if (j.verdict === "ambiguous" && j.person === "unowned" && p)
    return `Open ${personRecordOf(j)?.name ?? f.matchName ?? "the record"} in ${crmName} and ask who holds the relationship before reaching out.`;
  if (j.verdict === "ambiguous" && j.person === "unproven" && p)
    return `Search ${crmName} for the person by ${keysText(p)} before the call: the lookup ${missWhy(p)}.`;
  if (j.verdict === "ambiguous") return `Open the ${f.matches} matches in ${crmName} and confirm which one is them before the call.`;
  // Outreach flags from the person lookup. Do Not Call outranks everything.
  const pname = (j.person === "owned" ? personRecordOf(j)?.name : p?.records[0]?.name) ?? "this person";
  if (p?.doNotCall) return `Do not call ${pname} (Do Not Call in ${crmName}); check with ${j.owner ?? "the owner"} before any outreach.`;
  if (f.nextActivity?.date) {
    const who = f.nextActivity.owner ?? j.owner;
    return `${who ? `${who} already has` : "There is already"} a ${f.nextActivity.kind} scheduled for ${f.nextActivity.date}${f.nextActivity.subject ? ` (${f.nextActivity.subject})` : ""} — coordinate before reaching out.`;
  }
  if (f.opportunity && f.opportunity.open !== false)
    return `Log this touch to ${f.opportunity.list.replace(/^Opportunity: /, "")} so the stage history stays clean.`;
  if (j.owner && f.ownerActive === false) return `${j.owner} is a placeholder owner in ${crmName} — claim the record before reaching out.`;
  if (!j.owner) return `No owner on record in ${crmName} — claim it, then log the touch.`;
  if (p?.emailOptOut) return `Check with ${j.owner} before reaching out, and do not email ${pname}: they opted out.`;
  const stale = f.stale ?? "";
  if (/y/.test(stale)) return `Cold for ${stale} — confirm ${j.owner} still owns this before reaching out, then log the touch.`;
  return `Check with ${j.owner} before reaching out, then log the touch so the next sweep sees it.`;
}

// --- the one model call ---

export const BRIEF_SYSTEM = `You write one-line pre-meeting briefs from CRM facts.
Reply with a JSON object: {"summary": string, "next_step": string}.
- summary: ONE sentence, at most 22 words, plain text, no markdown, no domain name. Write prose; never copy the field labels below.
- Lead with the most actionable fact: the outcome or deal stage if there is one, who owns the relationship, when it was last touched.
- State facts only. Do not characterize them (no "active", "strong", "recent") unless the word is in the facts, and never say what is missing.
- next_step: ONE imperative sentence, at most 20 words, the single thing to do before the call, using only the facts given.
- Use only the facts given. Never invent people, dates, owners, or outcomes. "Their people" are contacts at the company, not the owner.
- Keep dates exactly as written.`;

export const BRIEF_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "One sentence, max 22 words" },
    next_step: { type: "string", description: "One imperative sentence, max 20 words" },
  },
  required: ["summary", "next_step"],
} as const;

export function briefUserPrompt(j: Judged, target: string, crmName: string): string {
  // Only facts that exist. A line like "Owner: none" is an invitation for a
  // small model to write "has no owner" — or worse, to make one up.
  const f = j.facts;
  const lines = [`Target: ${target}`, `Source: ${crmName}`];
  if (f.matchName) lines.push(`Record: ${f.matchName}`);
  if (j.owner) lines.push(`Owner (our side): ${j.owner}`);
  if (j.status) lines.push(`Outcome / stage: ${j.status}`);
  if (j.lastTouch) lines.push(`Last touch: ${j.lastTouch}`);
  if (f.stale) lines.push(`Time since last touch: ${f.stale}`);
  if (f.lastMeeting && j.lastTouch && !j.lastTouch.startsWith(f.lastMeeting)) lines.push(`Last meeting: ${f.lastMeeting}`);
  if (f.lastEmail && j.lastTouch && !j.lastTouch.startsWith(f.lastEmail)) lines.push(`Last email: ${f.lastEmail}`);
  if (f.firstInteraction) lines.push(`First interaction: ${f.firstInteraction}`);
  if (f.connectionStrength) lines.push(`Connection strength: ${f.connectionStrength}`);
  if (f.lists.length) lines.push(`Lists / pipeline: ${f.lists.map(listLine).join("; ")}`);
  if (f.nextActivity?.date)
    lines.push(`Already scheduled: ${f.nextActivity.kind} on ${f.nextActivity.date}${f.nextActivity.subject ? ` — ${f.nextActivity.subject}` : ""}${f.nextActivity.owner ? ` (${f.nextActivity.owner})` : ""}`);
  if (f.people.length) lines.push(`Their people in the CRM: ${f.people.join(", ")}`);
  if (f.person?.records.length) lines.push(`Person record: ${personLine(f.person)}`);
  if (f.notes.length) lines.push(`Notes: ${f.notes.map((n) => JSON.stringify(n)).join(" ")}`);
  return lines.join("\n");
}

/** "Opportunity: Acme HQ — Negotiation ($1.2M, closes 2026-12-01, 45,000 SF · Office)". */
export function listLine(l: ListMembership): string {
  const extras = [l.amount != null ? money(l.amount) : undefined, l.closeDate ? `closes ${l.closeDate}` : undefined, l.detail, l.owner ? `owner ${l.owner}` : undefined].filter(Boolean);
  return `${l.list}${l.stage ? ` — ${l.stage}` : ""}${extras.length ? ` (${extras.join(", ")})` : ""}`;
}

/** 1234567 → "$1.2M"; 450000 → "$450K"; 900 → "$900". */
export function money(n: number): string {
  const abs = Math.abs(n);
  const s = abs >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : abs >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : abs >= 1e3 ? `${Math.round(n / 1e3)}K` : `${Math.round(n)}`;
  return `$${s.replace(/\.0(?=[MB])/, "")}`;
}

/** Pull a JSON object out of model text that may carry fences or prose. */
export function parseJsonLoose(text: string): Record<string, unknown> | undefined {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const v = JSON.parse(cleaned.slice(start, end + 1));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** One structured call, provider-agnostic: providers with a native fast path
 *  (Ollama) use it; the Anthropic client gets a single forced tool call. */
export async function structured(
  client: ModelClient,
  req: { model: string; system: string; user: string; schema: Record<string, unknown>; max_tokens: number },
): Promise<Record<string, unknown> | undefined> {
  if (client.structured) return client.structured(req);
  const res = await client.messages.create({
    model: req.model,
    max_tokens: req.max_tokens,
    system: req.system,
    tools: [{ name: "write_brief", description: "Return the brief.", input_schema: req.schema }] as never,
    tool_choice: { type: "tool", name: "write_brief" },
    messages: [{ role: "user", content: req.user }],
  });
  const tu = res.content.find((b) => b.type === "tool_use") as { input?: unknown } | undefined;
  if (tu && tu.input && typeof tu.input === "object") return tu.input as Record<string, unknown>;
  const text = res.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join(" ");
  return parseJsonLoose(text);
}

/** A summary the model wrote is only used if it is a plausible one-liner AND
 *  every checkable claim in it is backed by the facts: an owner is only
 *  mentioned when we have one, every date in it appears in the evidence, and
 *  every capitalized name is one the CRM gave us. Small models are fluent
 *  liars; the template is not. The same gate guards the next step. */
export function acceptSummary(s: unknown, j?: Judged): string | undefined {
  if (typeof s !== "string") return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length < 8 || t.length > 280) return undefined;
  if (/^\{|\bnull\b|undefined/.test(t)) return undefined;
  if (!j) return t;
  if (!j.owner && /\b(own(s|ed|er|ership)?|handl(es|ed|ing))\b/i.test(t)) return undefined;
  const next = j.facts.nextActivity;
  const known = [j.owner, j.lastTouch, j.status, j.facts.matchName, j.facts.firstInteraction, j.facts.lastEmail, j.facts.lastMeeting, j.facts.stale, ...j.facts.people, ...j.facts.lists.flatMap((l) => [listLine(l), l.owner]), next?.date, next?.subject, next?.owner, ...j.facts.notes]
    .filter((x): x is string => !!x)
    .join(" ");
  for (const date of t.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []) if (!known.includes(date)) return undefined;
  for (const year of t.match(/\b(19|20)\d{2}\b/g) ?? []) if (!known.includes(year)) return undefined;
  return t;
}

export interface BriefOptions {
  /** Skip the model entirely — template summaries only. */
  noModel?: boolean;
  /** Give up on the model after this long and use the template. */
  timeoutMs?: number;
  /** Receive every step as it happens (search, context, judge, model…). */
  trace?: TraceFn;
}

/** Last usage reported by a provider's structured() call, keyed by model.
 *  Providers that know their token counts set it; the trace reads it once. */
export const lastUsage = new Map<string, ModelUsage>();

/** Sweep one CRM for a target and return a verdict with structured facts. */
export async function brief(
  client: ModelClient,
  model: string,
  crm: CRMConnector,
  target: string,
  opts: BriefOptions = {},
): Promise<Verdict> {
  const t0 = Date.now();
  const trace = opts.trace ?? (() => {});
  const ev = await gather(crm, target, { trace });
  const j = judge(ev, crm);
  trace({ type: "judge", crm: crm.name, verdict: j.verdict, owner: j.owner, lastTouch: j.lastTouch, status: j.status });
  const fallback = templateSummary(j, target);
  const fallbackStep = templateNextStep(j, crm.name);
  let summary = fallback;
  let nextStep = fallbackStep;

  // Clean = nothing to say beyond "nothing found". Don't spend a model call.
  if (opts.noModel) trace({ type: "model.skip", crm: crm.name, reason: "noModel" });
  else if (j.verdict === "clean") trace({ type: "model.skip", crm: crm.name, reason: "clean verdict — nothing to summarize" });
  // A model line could drop the "possible match" caveat; the template keeps it.
  else if (j.facts.matchedBy) trace({ type: "model.skip", crm: crm.name, reason: "unconfirmed match – template keeps the caveat" });
  else if (j.verdict === "ambiguous" && j.person) trace({ type: "model.skip", crm: crm.name, reason: "person check needs a look – template keeps the caveat" });
  else {
    const timeoutMs = opts.timeoutMs ?? 25_000;
    const user = briefUserPrompt(j, target, crm.name);
    trace({ type: "model.start", crm: crm.name, model, prompt: user });
    const m0 = Date.now();
    // A referenced timer, cleared on settle: an unref'd one let Node's test
    // runner exit before the race resolved ("Promise resolution is still
    // pending but the event loop has already resolved") on Linux CI.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        structured(client, {
          model,
          system: BRIEF_SYSTEM,
          user,
          schema: BRIEF_SCHEMA as unknown as Record<string, unknown>,
          max_tokens: 220,
        }),
        new Promise<undefined>((r) => {
          timer = setTimeout(() => r(undefined), timeoutMs);
        }),
      ]);
      const accepted = acceptSummary(out?.summary, j);
      summary = accepted ?? fallback;
      // A model step could drop a Do Not Call; the template step never does.
      nextStep = j.facts.person?.doNotCall ? fallbackStep : acceptSummary(out?.next_step, j) ?? fallbackStep;
      trace({
        type: "model.end", crm: crm.name, model, ms: Date.now() - m0,
        raw: typeof out?.summary === "string" ? out.summary : out === undefined ? undefined : JSON.stringify(out),
        summary, accepted: !!accepted,
        reason: accepted ? undefined : out === undefined ? `no answer within ${timeoutMs} ms (or unparseable)` : "rejected by grounding check — template used",
        usage: lastUsage.get(model),
      });
    } catch (e: any) {
      summary = fallback;
      trace({ type: "model.end", crm: crm.name, model, ms: Date.now() - m0, accepted: false, reason: `error: ${e?.message ?? e}`, summary });
    } finally {
      clearTimeout(timer);
    }
  }
  trace({ type: "source.done", crm: crm.name, verdict: j.verdict, ms: Date.now() - t0, summary });

  return {
    verdict: j.verdict,
    summary,
    nextStep,
    owner: j.owner,
    lastTouch: j.lastTouch,
    status: j.status,
    citations: j.citations,
    facts: j.facts,
    elapsedMs: Date.now() - t0,
  };
}
