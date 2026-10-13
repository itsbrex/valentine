// The CRM connector contract. The agent and triggers depend ONLY on this —
// never on a specific CRM. Adding a CRM (e.g. HubSpot) = one new file
// implementing this interface, zero changes elsewhere.
//
// Note: there are NO mutating methods here, by design. Valentine's read path
// is read-only, enforced by the absence of any write capability in the
// contract itself. The opt-in Slack write-through lives in a SEPARATE
// contract (src/writers/) that nothing on the read path imports.
// `webUrls` builds links to the CRM's own web app (record tabs, search, a
// prefilled new-record form) — pure string construction, no I/O, and nothing
// is written until a human submits the form in their browser.

export interface CRMMatch {
  recordId: string;
  object: "companies" | "people";
  /** The CRM's own record type when it matters — "Lead" for a Salesforce Lead
   *  (a person + company in one record, not yet a Contact). */
  recordType?: string;
  name?: string;
  domain?: string;
  /** Relationship owner (resolved member name), if any. */
  owner?: string;
  /** Owner's id in the CRM (SF User id, Attio workspace-member id). */
  ownerId?: string;
  /** Deep link to the owner's record, when the CRM has one (SF User). */
  ownerUrl?: string;
  /** False when the CRM says the owner is deactivated / a placeholder. */
  ownerActive?: boolean;
  /** Who actually has the relationship, when the CRM tracks that separately
   *  from the assigned owner (Attio's strongest connection). */
  contact?: string;
  /** "1,200 employees · $340M · Commercial Real Estate", when the org
   *  enriches accounts. Optional everywhere — absent is the normal case. */
  firmographics?: string;
  /** The record's OWN LinkedIn URL as the CRM holds it — a company page for a
   *  companies record, a profile for a people one. Beats the keyword-search
   *  URL the surfaces fall back to when the CRM knows nothing. */
  linkedin?: string;
  /** e.g. "Very strong". */
  connectionStrength?: string;
  /** YYYY-MM-DD of the most recent logged email, if any. */
  lastEmail?: string;
  /** YYYY-MM-DD of the most recent logged meeting, if any. */
  lastMeeting?: string;
  /** "<type> · YYYY-MM-DD" of the single most recent interaction. */
  lastInteraction?: string;
  /** YYYY-MM-DD of the first-ever logged interaction. */
  firstInteraction?: string;
  /** Number of linked people/contacts. */
  linkedPeople?: number;
  /** Deep link to the record in the CRM's web app, when the API exposes one. */
  url?: string;
  /** How a DOMAIN search tied this record to the target, set by connectors
   *  whose search is looser than an exact key. "domain": the record's own
   *  domain (or a person's email domain) is the target. "subdomain", "name"
   *  (a related name on another domain) and "loose" (a lone or capped
   *  substring hit) are candidates: a human confirms them before they count
   *  as prior contact. Absent: the CRM searched by an exact key. */
  matchedBy?: "domain" | "subdomain" | "name" | "loose";
  /** The record this one hangs off (a Contact's Account, a person's company). */
  parent?: RecordLink & { id: string };
  /** Deep links to the record's tabs / related lists, when the web app has them. */
  views?: RecordViews;
}

/** Tabs of a record in the CRM's web app. Every field optional — a CRM
 *  without a tab simply leaves it out and the surfaces fall back to `url`. */
export interface RecordViews {
  /** Activity timeline / Activity History related list. */
  activity?: string;
  /** Logged emails. */
  emails?: string;
  /** Linked people / Contacts related list. */
  people?: string;
}

export interface SearchQuery {
  object: "companies" | "people";
  domain?: string;
  name?: string;
}

/** One logged activity on a record — a Task, Event, email or meeting. */
export interface Activity {
  id?: string;
  /** YYYY-MM-DD. */
  date?: string;
  /** "task" | "event" | "email" | "call" | "meeting" … as the CRM labels it. */
  kind: string;
  subject?: string;
  url?: string;
  /** Who it is assigned to (an upcoming task's owner). */
  owner?: string;
  /** Open activities only: "Not Started", "In Progress"… */
  status?: string;
}

/** A list / pipeline / campaign membership. */
export interface ListMembership {
  list: string;
  stage?: string;
  /** What the "list" is in this CRM — drives the label and the verdict pill. */
  kind?: "list" | "opportunity" | "campaign";
  /** Deep link to the list / opportunity / campaign. */
  url?: string;
  /** Deep link to the membership record itself (SF CampaignMember). */
  memberUrl?: string;
  /** Opportunity only: false once closed (won or lost). */
  open?: boolean;
  id?: string;
  /** Opportunity only: deal size, close date, owner, and any deal-shape
   *  detail the org's custom fields carry ("45,000 SF · Office · 60 mo"). */
  amount?: number;
  closeDate?: string;
  owner?: string;
  detail?: string;
}

/** Everything else attached to a record — the "look across as much as possible" sweep. */
export interface CRMContext {
  /** Note bodies (where "passed, too early" lives). */
  notes: string[];
  /** List memberships, e.g. { list: "Passed" } or { list: "Pipeline", stage: "In DD" }. */
  lists: ListMembership[];
  /** Names of linked people / contacts. */
  people: string[];
  /** The same people with deep links, when the CRM gives record ids. */
  peopleLinks?: RecordLink[];
  /** Most recent logged activities, newest first. */
  activities?: Activity[];
  /** Scheduled / open activities, soonest first — someone is already on it. */
  upcoming?: Activity[];
}

/** Prefill for a new-record form. Only what the CRM can take on its URL. */
export interface CreatePrefill {
  domain?: string;
  name?: string;
  /** Person to attach (Lead / Contact), "First Last". */
  person?: string;
  /** Free text carried into a description/notes field — e.g. the other CRM's record id. */
  note?: string;
}

/** Pure URL builders into the CRM's web app. No I/O; nothing is written by
 *  following them — a form still needs a human to press Save. */
export interface WebUrls {
  /** The CRM's search page for a term, when it has one. */
  search?(term: string): string | undefined;
  /** A prefilled new-record form: a company/account, a lead, or an activity on a record. */
  create?(kind: "company" | "lead" | "call" | "task" | "meeting", prefill: CreatePrefill & { recordId?: string; subject?: string }): string | undefined;
}

/** The exact keys a person lookup confirms on (clearance contract C5),
 *  strongest first. A name is never one of them. */
export type PersonKey = "zoominfo" | "linkedin" | "email";

export interface PersonQuery {
  /** Exact address, compared case-insensitively. */
  email?: string;
  /** A LinkedIn profile URL: only its `/in/<slug>` counts. */
  linkedin?: string;
  /** ZoomInfo contact id: 8 to 12 digits, no leading zero. */
  zoominfoId?: string;
}

/** Outreach flags on the records a person lookup found. true: a record
 *  carries it. false: every record was read and none does. Absent: the field
 *  could not be read (or does not apply), so the flag is unknown, never "no". */
export interface PersonFlags {
  doNotCall?: boolean;
  emailOptOut?: boolean;
  /** Marked as no longer with the company (Contacts). */
  leftCompany?: boolean;
  /** The email address bounced (Contacts). */
  bounced?: boolean;
}

/** What an exact person lookup found. */
export interface PersonLookup {
  /** "matched": records confirmed by an exact key. "none": a complete search
   *  found nothing. "unknown": a query failed or was capped and nothing was
   *  found, so the miss proves nothing. "review": found, but a query was
   *  incomplete, so there may be more. */
  status: "matched" | "review" | "none" | "unknown";
  /** The keys that were searched. */
  keys: PersonKey[];
  /** The strongest key that confirmed a record. */
  matchedBy?: PersonKey;
  /** The confirmed records (Salesforce: Contacts and open Leads), as people
   *  matches carrying their owner. Strongest key first. */
  matches: CRMMatch[];
  flags: PersonFlags;
  /** Why a miss proves nothing: a query filled its LIMIT, or failed. */
  incomplete?: ("capped" | "failed")[];
}

export interface CRMConnector {
  /** Display name, e.g. "Attio". */
  readonly name: string;
  /** Verify credentials; return the workspace identity. */
  whoami(): Promise<{ workspace: string }>;
  /** Read-only search for a company or person, with interaction signals. */
  search(query: SearchQuery): Promise<CRMMatch[]>;
  /** Pull notes, list memberships, and linked people for a record. */
  getContext(object: "companies" | "people", recordId: string): Promise<CRMContext>;
  /** Exact person lookup by ZoomInfo contact id, LinkedIn profile or email,
   *  for CRMs that hold those keys. Optional; read-only like the rest. */
  findPerson?(query: PersonQuery): Promise<PersonLookup>;
  /** Links into the web app. Optional; pure. */
  readonly webUrls?: WebUrls;
}

// --- The verdict: the one thing every run resolves to. ---

export type VerdictKind = "prior_contact" | "clean" | "ambiguous";

export interface Verdict {
  verdict: VerdictKind;
  /** One line a partner reads and acts on. */
  summary: string;
  /** One suggested next step ("Valentine says"), model-written and grounded
   *  the same way as `summary`, else a template line. */
  nextStep?: string;
  owner?: string;
  lastTouch?: string;
  /** Outcome pulled from notes, e.g. "passed, too early". */
  status?: string;
  /** Record IDs the verdict is based on. */
  citations: string[];
  /** Structured evidence behind the verdict — what the rich surfaces (Slack
   *  Block Kit, CLI, --json) render as fields and click-through links. */
  facts?: BriefFacts;
  /** Wall time of this source's sweep, ms. */
  elapsedMs?: number;
}

/** A click-to-act link: the CRM record, the company site, a LinkedIn search. */
export interface RecordLink {
  label: string;
  url: string;
}

/** Everything a deterministic sweep found, laid out for rendering. Every
 *  field is a fact read from the CRM — nothing here comes from a model. */
export interface BriefFacts {
  /** Name of the record the verdict rests on. */
  matchName?: string;
  /** Deep link to that record. */
  matchUrl?: string;
  /** "companies" | "people" — what kind of record the match is. */
  matchObject?: "companies" | "people";
  /** The match's parent record (a Contact's Account). */
  parent?: RecordLink;
  domain?: string;
  /** How many records matched the target. */
  matches: number;
  /** Set when the verdict rests on a candidate rather than a confirmed match:
   *  the record ties to the target by a subdomain, a name, or a loose website
   *  hit only. The verdict is then "ambiguous" until a human confirms it. */
  matchedBy?: "subdomain" | "name" | "loose";
  ownerUrl?: string;
  /** False when the owner is deactivated / an "Unassigned" placeholder. */
  ownerActive?: boolean;
  /** Who has the relationship, when the CRM distinguishes that from the
   *  assigned owner. Attio: strongest_connection_user. */
  contact?: string;
  /** "1,200 employees · $340M · Commercial Real Estate", when available. */
  firmographics?: string;
  /** The matched record's own LinkedIn URL, straight from the CRM. When this
   *  is set the LinkedIn entry in `links` is the real page, not a search. */
  linkedin?: string;
  connectionStrength?: string;
  firstInteraction?: string;
  lastEmail?: string;
  lastMeeting?: string;
  /** Deep link for the last touch (the Task/Event, or the activity tab). */
  lastTouchUrl?: string;
  /** Age of the last touch as of the sweep: "9y 3m", "5mo", "78d", "2d". */
  stale?: string;
  /** Record tabs in the web app. */
  views?: RecordViews;
  /** Linked people already in the CRM (display names, cleaned). */
  people: string[];
  /** The same people with deep links, when available. */
  peopleLinks?: RecordLink[];
  /** List / pipeline / campaign memberships with stage. */
  lists: ListMembership[];
  /** The open opportunity the verdict keys on, when the CRM has pipeline objects. */
  opportunity?: ListMembership;
  /** Most recent logged activities, newest first. */
  activities?: Activity[];
  /** The soonest scheduled activity on the record, if any — a colleague is
   *  already on it; the card and next step say so. */
  nextActivity?: Activity;
  /** Most recent note bodies, trimmed. */
  notes: string[];
  /** Click-to-act: the record, the company site, a LinkedIn search. */
  links: RecordLink[];
  /** Read-only "act" links: prefilled new-record forms in the CRM (Log call,
   *  New task, + Lead…). Following one opens a form; nothing is saved by Valentine. */
  actions?: RecordLink[];
  /** The CRM's search page for the target, when it has one. */
  searchUrl?: string;
  /** The exact person lookup, when the target carried an email or a LinkedIn
   *  profile and the CRM can look one up. */
  person?: PersonFacts;
}

/** One record an exact person lookup found, with its owner. */
export interface PersonRecord {
  id: string;
  name?: string;
  url?: string;
  /** "Contact" | "Lead". */
  recordType?: string;
  owner?: string;
  ownerUrl?: string;
  /** False when the owner is deactivated, a placeholder or a queue. */
  ownerActive?: boolean;
}

/** The person lookup as the surfaces show it: how it matched, the records and
 *  their owners, and the outreach flags (Do Not Call, email opt-out, left the
 *  company, bounced). */
export interface PersonFacts extends PersonFlags {
  status: PersonLookup["status"];
  keys: PersonKey[];
  matchedBy?: PersonKey;
  records: PersonRecord[];
  incomplete?: ("capped" | "failed")[];
}
