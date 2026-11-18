// Per-user config at ~/.valentine/config.json. Secrets may also come from env
// (ATTIO_API_KEY — the supported Attio source, wins over config.json's
// deprecated attioKey; supply it with `op run`; VALENTINE_ATTIO_KEY, VALENTINE_ATTIO_WRITE_KEY, VALENTINE_AFFINITY_KEY,
// VALENTINE_SALESFORCE_KEY + VALENTINE_SALESFORCE_INSTANCE_URL, ANTHROPIC_API_KEY,
// OLLAMA_HOST, VALENTINE_SLACK_SIGNING_SECRET). VALENTINE_MODEL overrides the
// model; VALENTINE_WRITES=1 switches the opt-in Slack write-through on.
// Env-sourced values are never written back to disk, and the file itself is
// kept at 0600 inside a 0700 directory — it holds live credentials.

import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";

const DIR = join(homedir(), ".valentine");
const FILE = join(DIR, "config.json");

/** Repo checkout directory (src/ or dist/ sits one level below it). */
const CHECKOUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Root for paths valentine derives from the repo (review-local/ …).
 *  VALENTINE_DIR wins; default is this checkout. */
export function valentineDir(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.VALENTINE_DIR?.trim();
  return v ? resolve(v) : CHECKOUT_DIR;
}

/** Gitignored local review exports: $VALENTINE_DIR/review-local. */
export function reviewLocalDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(valentineDir(env), "review-local");
}

export type CrmId = "attio" | "affinity" | "salesforce";
export const CRM_IDS: readonly CrmId[] = ["attio", "affinity", "salesforce"];

/** Quantizations published in LiquidAI/LFM3-1.7B-ONNX (and the earlier LFM2.5 ONNX builds). */
export type OnnxDtype = "q4" | "q4f16" | "fp16" | "q8";
/** Pinned Hub revision for LiquidAI/LFM3-1.7B-ONNX. */
export const ONNX_MODEL_REVISION = "57c125dfa29f2d39157e280b1d1f7480b8736d8d";

export interface Config {
  crm: CrmId;
  /** Ordered list of CRMs to sweep — first is primary. Absent → just `crm`.
   *  Lets one run check the company org AND a personal CRM (e.g. Salesforce
   *  company-wide with personal Attio results underneath). */
  crms?: CrmId[];
  attioKey?: string;
  affinityKey?: string;
  salesforceKey?: string;
  salesforceInstanceUrl?: string;
  /** Shell command that prints a fresh Salesforce access token (e.g. a browser
   *  sid extractor). Used instead of a static key; re-run on 401. Not a secret. */
  salesforceSidCommand?: string;
  provider: "anthropic" | "ollama" | "onnx";
  model: string;
  authMethod: "api_key" | "subscription";
  anthropicKey?: string;
  ollamaHost?: string;
  /** ONNX quantization — q4 (~1.9 GB) unless overridden. */
  onnxDtype?: OnnxDtype;
  slackSigningSecret?: string;
  /** OPT-IN write-through from the Slack card (Create in Attio, Claim owner,
   *  Link IDs, Log meeting…). Off by default; VALENTINE_WRITES=1 also turns it
   *  on. Every write sits behind a confirm dialog in Slack. */
  writes?: boolean;
  /** Attio token used for writes, so the read token can stay read-only.
   *  Falls back to `attioKey` when writes are on and this is unset. */
  attioWriteKey?: string;
  /** What "Claim owner" writes into a workspace's own owner attribute.
   *  Defaults to the token holder's Attio workspace-member name and email.
   *  Override when the workspace's owner field mirrors another system and
   *  expects a different identity there — e.g. an Attio login of
   *  name@personal.dev whose Account Owner option reads "Jane Doe" with a
   *  work address. A select option must match an EXISTING option title: the
   *  read token cannot create options. */
  attioOwnerName?: string;
  attioOwnerEmail?: string;
  /** How a sweep runs. "brief" (default): deterministic CRM reads + one
   *  structured model call for the summary. "agent": the original tool-calling
   *  loop where the model decides what to read. VALENTINE_STRATEGY overrides. */
  strategy?: SweepStrategy;
}

export type SweepStrategy = "brief" | "agent";

/** Resolve the sweep strategy: env wins, then config, then brief. */
export function sweepStrategy(cfg: Config): SweepStrategy {
  const env = process.env.VALENTINE_STRATEGY?.trim().toLowerCase();
  if (env === "agent" || env === "brief") return env;
  return cfg.strategy === "agent" ? "agent" : "brief";
}

/** Writes are off unless the config or VALENTINE_WRITES says so. Env wins,
 *  so a sandbox can force them off (`VALENTINE_WRITES=0`) whatever the file says. */
export function writesEnabled(cfg: Config): boolean {
  const env = process.env.VALENTINE_WRITES?.trim().toLowerCase();
  if (env != null && env !== "") return env === "1" || env === "true" || env === "yes" || env === "on";
  return cfg.writes === true;
}

// Values that came from the environment at load time, per config object.
// saveConfig() skips them so `valentine init` never copies env secrets into
// the file — a user who keeps keys in the environment stays file-clean.
const envSourced = new WeakMap<Config, Partial<Record<keyof Config, string>>>();

export function loadConfig(): Config {
  const base: Config = {
    crm: "attio",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    authMethod: "api_key",
  };
  if (existsSync(FILE)) Object.assign(base, JSON.parse(readFileSync(FILE, "utf8")));
  const fileHadAttioKey = typeof base.attioKey === "string" && base.attioKey !== "";

  const fromEnv: Partial<Record<keyof Config, string>> = {};
  const fill = (key: keyof Config, value: string | undefined) => {
    if (base[key] == null && value != null) {
      (base as Record<keyof Config, unknown>)[key] = value;
      fromEnv[key] = value;
    }
  };
  // ATTIO_API_KEY (e.g. injected by `op run`) wins over config.json's attioKey.
  const attioEnv = process.env.ATTIO_API_KEY?.trim();
  if (attioEnv) {
    base.attioKey = attioEnv;
    fromEnv.attioKey = attioEnv;
  } else if (fileHadAttioKey) {
    process.stderr.write(
      "valentine: attioKey in ~/.valentine/config.json is deprecated; set ATTIO_API_KEY (see README: op run).\n",
    );
  }
  fill("attioKey", process.env.VALENTINE_ATTIO_KEY);
  fill("attioWriteKey", process.env.VALENTINE_ATTIO_WRITE_KEY);
  fill("attioOwnerName", process.env.VALENTINE_ATTIO_OWNER_NAME);
  fill("attioOwnerEmail", process.env.VALENTINE_ATTIO_OWNER_EMAIL);
  fill("affinityKey", process.env.VALENTINE_AFFINITY_KEY);
  fill("salesforceKey", process.env.VALENTINE_SALESFORCE_KEY);
  fill("salesforceInstanceUrl", process.env.VALENTINE_SALESFORCE_INSTANCE_URL);
  fill("salesforceSidCommand", process.env.VALENTINE_SALESFORCE_SID_COMMAND);
  fill("anthropicKey", process.env.ANTHROPIC_API_KEY);
  fill("ollamaHost", process.env.VALENTINE_OLLAMA_HOST ?? process.env.OLLAMA_HOST);
  fill(
    "slackSigningSecret",
    process.env.VALENTINE_SLACK_SIGNING_SECRET ?? process.env.SLACK_SIGNING_SECRET,
  );
  if (process.env.VALENTINE_MODEL) base.model = process.env.VALENTINE_MODEL;
  // VALENTINE_CRMS="salesforce,attio" — ordered, first is primary. The one
  // choice that's env-overridable, so an MCP host (Claude Desktop…) can run
  // multi-CRM with no config file at all.
  if (process.env.VALENTINE_CRMS) {
    const list = parseCrms(process.env.VALENTINE_CRMS);
    if (list.length) {
      base.crms = list;
      base.crm = list[0];
    }
  }

  envSourced.set(base, fromEnv);
  return base;
}

/** Parse a comma-separated CRM list, dropping unknowns and duplicates. */
export function parseCrms(raw: string): CrmId[] {
  const out: CrmId[] = [];
  for (const part of raw.split(",").map((s) => s.trim().toLowerCase())) {
    if ((CRM_IDS as readonly string[]).includes(part) && !out.includes(part as CrmId))
      out.push(part as CrmId);
  }
  return out;
}

/** The CRMs a sweep runs against, in order — primary first, deduped. */
export function activeCrms(cfg: Config): CrmId[] {
  const list = cfg.crms?.length ? cfg.crms : [cfg.crm];
  return [...new Set(list)];
}

export function saveConfig(cfg: Config) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const fromEnv = envSourced.get(cfg) ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cfg)) {
    if (value === undefined) continue;
    // Still the untouched env value → leave it in the environment. An explicit
    // value entered in init (even if identical-by-coincidence keys differ) persists.
    if (fromEnv[key as keyof Config] === value) continue;
    out[key] = value;
  }
  writeFileSync(FILE, JSON.stringify(out, null, 2), { mode: 0o600 });
  // mode above only applies on create — repair perms for pre-existing installs.
  chmodSync(FILE, 0o600);
  chmodSync(DIR, 0o700);
}
