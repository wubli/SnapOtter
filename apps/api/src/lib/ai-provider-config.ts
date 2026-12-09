/**
 * Runtime configuration for the remote (OpenAI-compatible) AI provider.
 *
 * Deployment-level choices stay in the environment: AI_PROVIDER selects the
 * remote provider, and API keys arrive as mounted secret files (AI_KEYS_DIR,
 * plus the legacy OPENAI_API_KEY). The entrypoint reads them as root and hands
 * them to the app as SNAPOTTER_AI_KEY_<NAME> variables, listed in
 * SNAPOTTER_AI_KEY_NAMES. Keys never reach the database or the browser.
 *
 * Admin choices live in the settings table and apply without a restart: the
 * base URL, which mounted key to send, the model per capability, the image
 * quality, Cloud OCR, and which image tools may use the remote image editor.
 * A synchronous snapshot backs the tool-availability checks that run on every
 * request; it is loaded at boot, refreshed after an admin save, and re-read
 * periodically so another replica's save also lands.
 */
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { env } from "../config.js";
import { db, schema } from "../db/index.js";
import { logger } from "./logger.js";
import { upsertSetting } from "./settings-helpers.js";

export const DEFAULT_AI_BASE_URL = "https://api.openai.com/v1";

/**
 * Image tools the remote image editor can serve, opt-in per tool. Privacy-
 * critical tools (Blur Faces & PII, Passport Photo) and animated input
 * (Remove GIF Background) are deliberately absent: a generative redraw cannot
 * guarantee redaction, identity or frame timing.
 */
export const OPENAI_IMAGE_TOOL_CANDIDATES = [
  "remove-background",
  "background-replace",
  "blur-background",
  "erase-object",
  "ai-canvas-expand",
  "colorize",
  "upscale",
  "enhance-faces",
  "noise-removal",
  "red-eye-removal",
  "restore-photo",
  "transparency-fixer",
] as const;
export type OpenAiImageToolId = (typeof OPENAI_IMAGE_TOOL_CANDIDATES)[number];

const imageToolSet = new Set<string>(OPENAI_IMAGE_TOOL_CANDIDATES);

export const AI_IMAGE_QUALITIES = ["low", "medium", "high"] as const;

/** Cloud OCR: off, offered as an extra OCR quality, or used when a request names none. */
export const AI_CLOUD_OCR_MODES = ["off", "optional", "default"] as const;

export const AI_SETTING_KEYS = {
  baseUrl: "aiBaseUrl",
  keyName: "aiKeyName",
  transcriptionModel: "aiTranscriptionModel",
  visionModel: "aiVisionModel",
  imageModel: "aiImageModel",
  imageQuality: "aiImageQuality",
  cloudOcr: "aiCloudOcr",
  imageTools: "aiImageTools",
} as const;

export interface AiProviderConfig {
  baseUrl: string;
  /** Name of the mounted key to send; empty selects "openai", else the first available key. */
  keyName: string;
  transcriptionModel: string;
  visionModel: string;
  imageModel: string;
  imageQuality: (typeof AI_IMAGE_QUALITIES)[number];
  cloudOcr: (typeof AI_CLOUD_OCR_MODES)[number];
  imageTools: OpenAiImageToolId[];
}

export const AI_CONFIG_DEFAULTS: AiProviderConfig = {
  baseUrl: DEFAULT_AI_BASE_URL,
  keyName: "",
  transcriptionModel: "gpt-transcribe",
  visionModel: "gpt-6.2-sol",
  imageModel: "gpt-image-2.6-sunburst",
  imageQuality: "medium",
  cloudOcr: "off",
  imageTools: [],
};

const KEY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** Base URL rule shared by the admin route and stored values: HTTPS, no credentials, query or fragment. */
export function normalizeAiBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.toString().replace(/\/+$/, "");
}

const modelId = z.string().trim().regex(MODEL_ID_PATTERN, "Use a model ID such as gpt-transcribe");

export const aiConfigUpdateSchema = z
  .object({
    baseUrl: z
      .string()
      .max(500)
      .transform((value, ctx) => {
        const normalized = normalizeAiBaseUrl(value);
        if (!normalized) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Use an https:// URL without credentials, query or fragment",
          });
          return z.NEVER;
        }
        return normalized;
      }),
    keyName: z.union([z.literal(""), z.string().regex(KEY_NAME_PATTERN)]),
    transcriptionModel: modelId,
    visionModel: modelId,
    imageModel: modelId,
    imageQuality: z.enum(AI_IMAGE_QUALITIES),
    cloudOcr: z.enum(AI_CLOUD_OCR_MODES),
    imageTools: z
      .array(z.string())
      .max(OPENAI_IMAGE_TOOL_CANDIDATES.length)
      .refine((tools) => tools.every((id) => imageToolSet.has(id)), "Unknown image tool")
      .transform((tools) => [...new Set(tools)] as OpenAiImageToolId[]),
  })
  .strict();

function parseStored(rows: Map<string, string>): AiProviderConfig {
  const read = <K extends keyof AiProviderConfig>(
    key: K,
    parse: (raw: string) => AiProviderConfig[K] | undefined,
  ): AiProviderConfig[K] => {
    const raw = rows.get(AI_SETTING_KEYS[key]);
    if (raw === undefined) return AI_CONFIG_DEFAULTS[key];
    return parse(raw) ?? AI_CONFIG_DEFAULTS[key];
  };
  const model = (raw: string) => (MODEL_ID_PATTERN.test(raw) ? raw : undefined);
  return {
    baseUrl: read("baseUrl", (raw) => normalizeAiBaseUrl(raw) ?? undefined),
    keyName: read("keyName", (raw) => (raw === "" || KEY_NAME_PATTERN.test(raw) ? raw : undefined)),
    transcriptionModel: read("transcriptionModel", model),
    visionModel: read("visionModel", model),
    imageModel: read("imageModel", model),
    imageQuality: read("imageQuality", (raw) =>
      (AI_IMAGE_QUALITIES as readonly string[]).includes(raw)
        ? (raw as AiProviderConfig["imageQuality"])
        : undefined,
    ),
    cloudOcr: read("cloudOcr", (raw) =>
      (AI_CLOUD_OCR_MODES as readonly string[]).includes(raw)
        ? (raw as AiProviderConfig["cloudOcr"])
        : undefined,
    ),
    imageTools: read("imageTools", (raw) => {
      try {
        const value: unknown = JSON.parse(raw);
        if (!Array.isArray(value)) return undefined;
        return value.filter(
          (id): id is OpenAiImageToolId => typeof id === "string" && imageToolSet.has(id),
        );
      } catch {
        return undefined;
      }
    }),
  };
}

let snapshot: AiProviderConfig = { ...AI_CONFIG_DEFAULTS };
let refreshTimer: NodeJS.Timeout | null = null;
const REFRESH_INTERVAL_MS = 30_000;

/** The last loaded configuration. Defaults until loadAiProviderConfig() has run. */
export function getAiProviderConfig(): AiProviderConfig {
  return snapshot;
}

/** Read the stored admin configuration into the synchronous snapshot. */
export async function loadAiProviderConfig(): Promise<AiProviderConfig> {
  const rows = await db
    .select({ key: schema.settings.key, value: schema.settings.value })
    .from(schema.settings)
    .where(inArray(schema.settings.key, Object.values(AI_SETTING_KEYS)));
  snapshot = parseStored(new Map(rows.map((row) => [row.key, row.value])));
  return snapshot;
}

/** Load once and keep the snapshot fresh. Only meaningful for the remote provider. */
export async function startAiProviderConfig(): Promise<void> {
  if (env.AI_PROVIDER !== "openai") return;
  try {
    await loadAiProviderConfig();
  } catch (err) {
    logger.warn({ err }, "Could not load the AI provider settings; using defaults");
  }
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    loadAiProviderConfig().catch((err) =>
      logger.debug({ err }, "AI provider settings refresh failed"),
    );
  }, REFRESH_INTERVAL_MS);
  refreshTimer.unref();
}

export async function saveAiProviderConfig(next: AiProviderConfig): Promise<AiProviderConfig> {
  await upsertSetting(AI_SETTING_KEYS.baseUrl, next.baseUrl);
  await upsertSetting(AI_SETTING_KEYS.keyName, next.keyName);
  await upsertSetting(AI_SETTING_KEYS.transcriptionModel, next.transcriptionModel);
  await upsertSetting(AI_SETTING_KEYS.visionModel, next.visionModel);
  await upsertSetting(AI_SETTING_KEYS.imageModel, next.imageModel);
  await upsertSetting(AI_SETTING_KEYS.imageQuality, next.imageQuality);
  await upsertSetting(AI_SETTING_KEYS.cloudOcr, next.cloudOcr);
  await upsertSetting(AI_SETTING_KEYS.imageTools, JSON.stringify(next.imageTools));
  return loadAiProviderConfig();
}

/** Test seam. */
export function setAiProviderConfigForTests(config: Partial<AiProviderConfig>): void {
  snapshot = { ...AI_CONFIG_DEFAULTS, ...config };
}

// ── Mounted keys ──────────────────────────────────────────────────────

function keyEnvName(name: string): string {
  return `SNAPOTTER_AI_KEY_${name.toUpperCase().replaceAll("-", "_")}`;
}

/** The single-key setup from before named keys: OPENAI_API_KEY(_FILE). */
function legacyKey(source?: NodeJS.ProcessEnv): string | undefined {
  return (source ? source.OPENAI_API_KEY : process.env.OPENAI_API_KEY)?.trim() || undefined;
}

/** Names of the keys mounted into this container, in a stable order. */
export function listAiKeyNames(source?: NodeJS.ProcessEnv): string[] {
  const vars = source ?? process.env;
  const names = new Set<string>();
  for (const raw of (vars.SNAPOTTER_AI_KEY_NAMES ?? "").split(",")) {
    const name = raw.trim();
    if (KEY_NAME_PATTERN.test(name) && vars[keyEnvName(name)]?.trim()) names.add(name);
  }
  if (!names.has("openai") && legacyKey(source)) names.add("openai");
  return [...names].sort();
}

function readKey(name: string, source?: NodeJS.ProcessEnv): string | undefined {
  const named = (source ?? process.env)[keyEnvName(name)]?.trim();
  if (named) return named;
  if (name === "openai") return legacyKey(source);
  return undefined;
}

/** The key the current configuration selects, or null when none is mounted. */
export function resolveSelectedAiKey(
  config: AiProviderConfig = snapshot,
  source?: NodeJS.ProcessEnv,
): { name: string; key: string } | null {
  const available = listAiKeyNames(source);
  // Without a choice, prefer the long-standing OpenAI key over alphabetical order.
  const fallback = available.includes("openai") ? "openai" : available[0];
  const name = config.keyName && available.includes(config.keyName) ? config.keyName : fallback;
  if (!name) return null;
  const key = readKey(name, source);
  return key ? { name, key } : null;
}

export function isOpenAiImageToolCandidate(toolId: string): toolId is OpenAiImageToolId {
  return imageToolSet.has(toolId);
}

// ── Requests ─────────────────────────────────────────────────────────

export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AiProviderError";
  }
}

function selectedEndpoint(): { baseUrl: string; key: string } | null {
  const key = resolveSelectedAiKey(snapshot);
  return key ? { baseUrl: snapshot.baseUrl, key: key.key } : null;
}

/**
 * Call the configured endpoint. Callers gate on AI_PROVIDER themselves. `path` is relative to the base URL. Redirects
 * are refused so a key is never forwarded to another origin.
 */
export async function aiProviderFetch(
  path: string,
  init: {
    method?: string;
    body?: BodyInit;
    json?: unknown;
    signal?: AbortSignal;
    timeoutMs: number;
  },
  override?: { baseUrl: string; key: string },
): Promise<Response> {
  const selected = override ?? selectedEndpoint();
  if (!selected) throw new AiProviderError("No AI provider API key is mounted");

  const timeout = AbortSignal.timeout(init.timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const headers: Record<string, string> = { Authorization: `Bearer ${selected.key}` };
  let body = init.body;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  try {
    return await fetch(`${selected.baseUrl}/${path.replace(/^\/+/, "")}`, {
      method: init.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
      signal,
      redirect: "error",
    });
  } catch {
    init.signal?.throwIfAborted();
    throw new AiProviderError(
      timeout.aborted ? "The AI provider timed out" : "Could not reach the AI provider",
    );
  }
}

/** Model IDs the endpoint lists, sorted. Providers without GET /models answer an error. */
export async function listProviderModels(override?: {
  baseUrl: string;
  key: string;
}): Promise<string[]> {
  const response = await aiProviderFetch("models", { timeoutMs: 15_000 }, override);
  if (!response.ok) {
    await response.body?.cancel();
    throw new AiProviderError(`The AI provider answered HTTP ${response.status}`, response.status);
  }
  const parsed = z
    .object({ data: z.array(z.object({ id: z.string() })) })
    .safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new AiProviderError("The AI provider returned an invalid model list");
  return [...new Set(parsed.data.data.map((m) => m.id))].sort();
}
