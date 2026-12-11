/**
 * Admin configuration of the remote AI provider (AI_PROVIDER=openai only).
 *
 * GET  /api/v1/admin/ai         -- current settings, mounted key names, tool choices
 * PUT  /api/v1/admin/ai         -- save settings; applies without a restart
 * POST /api/v1/admin/ai/models  -- list the endpoint's models, optionally for unsaved
 *                                  base URL and key choices
 *
 * Key values never leave the server: the admin picks a key by its mounted name.
 * No route-level limits: one would replace the global RATE_LIMIT_PER_MIN limiter,
 * and every route here already requires settings:write.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../config.js";
import {
  AI_CONFIG_DEFAULTS,
  AI_IMAGE_FORMATS,
  AiProviderError,
  aiConfigUpdateSchema,
  aiProviderPathSchema,
  getAiProviderConfig,
  listAiKeyNames,
  listProviderModels,
  normalizeAiBaseUrl,
  OPENAI_IMAGE_TOOL_CANDIDATES,
  resolveSelectedAiKey,
  saveAiProviderConfig,
} from "../lib/ai-provider-config.js";
import { auditFromRequest } from "../lib/audit.js";
import { formatZodErrors } from "../lib/errors.js";
import { requirePermission } from "../permissions.js";

const modelsRequestSchema = z
  .object({
    baseUrl: z.string().max(500).optional(),
    keyName: z.string().max(32).optional(),
    kind: z.enum(["general", "image"]).optional(),
    modelsPath: aiProviderPathSchema.optional(),
    imageModelsPath: aiProviderPathSchema.optional(),
    imageFormat: z.enum(AI_IMAGE_FORMATS).optional(),
  })
  .strict();

function describe() {
  const config = getAiProviderConfig();
  return {
    provider: env.AI_PROVIDER,
    config,
    defaults: AI_CONFIG_DEFAULTS,
    keyNames: listAiKeyNames(),
    activeKeyName: resolveSelectedAiKey(config)?.name ?? null,
    imageToolCandidates: OPENAI_IMAGE_TOOL_CANDIDATES,
  };
}

export async function aiProviderRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/admin/ai", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requirePermission("settings:write")(request, reply);
    if (!admin) return reply;
    return describe();
  });

  app.put("/api/v1/admin/ai", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requirePermission("settings:write")(request, reply);
    if (!admin) return reply;
    if (env.AI_PROVIDER !== "openai") {
      return reply.status(409).send({
        error: "AI provider settings apply only when AI_PROVIDER=openai",
        code: "AI_PROVIDER_NOT_REMOTE",
      });
    }
    const parsed = aiConfigUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid AI provider settings",
        code: "VALIDATION_ERROR",
        details: formatZodErrors(parsed.error.issues),
      });
    }
    if (parsed.data.keyName && !listAiKeyNames().includes(parsed.data.keyName)) {
      return reply.status(400).send({
        error: `No key named "${parsed.data.keyName}" is mounted`,
        code: "VALIDATION_ERROR",
      });
    }
    const before = getAiProviderConfig();
    const next = { ...before, ...parsed.data };
    if (next.imageFormat === "openrouter-json" && !next.keyName) {
      return reply.status(400).send({
        error: "Select a mounted key for OpenRouter JSON",
        code: "VALIDATION_ERROR",
      });
    }
    const saved = await saveAiProviderConfig(next);
    await auditFromRequest(request)("SETTINGS_UPDATED", {
      keys: ["aiProvider"],
      changed: Object.keys(saved).filter(
        (key) =>
          JSON.stringify(saved[key as keyof typeof saved]) !==
          JSON.stringify(before[key as keyof typeof before]),
      ),
    });
    return describe();
  });

  app.post("/api/v1/admin/ai/models", async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = await requirePermission("settings:write")(request, reply);
    if (!admin) return reply;
    if (env.AI_PROVIDER !== "openai") {
      return reply.status(409).send({
        error: "AI provider settings apply only when AI_PROVIDER=openai",
        code: "AI_PROVIDER_NOT_REMOTE",
      });
    }
    const parsed = modelsRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid model list request",
        code: "VALIDATION_ERROR",
        details: formatZodErrors(parsed.error.issues),
      });
    }
    const config = getAiProviderConfig();
    const baseUrl =
      parsed.data.baseUrl === undefined ? config.baseUrl : normalizeAiBaseUrl(parsed.data.baseUrl);
    if (!baseUrl) {
      return reply.status(400).send({
        error: "Use an https:// URL without credentials, query or fragment",
        code: "VALIDATION_ERROR",
      });
    }
    const imageFormat = parsed.data.imageFormat ?? config.imageFormat;
    const key = resolveSelectedAiKey({
      ...config,
      keyName: parsed.data.keyName ?? config.keyName,
      imageFormat,
    });
    if (!key || (parsed.data.keyName && key.name !== parsed.data.keyName)) {
      return reply.status(400).send({
        error: "The selected key is not mounted",
        code: "VALIDATION_ERROR",
      });
    }
    try {
      const options =
        parsed.data.kind === "image"
          ? {
              path: parsed.data.imageModelsPath ?? config.imageModelsPath,
              imageFormat,
            }
          : { path: parsed.data.modelsPath ?? config.modelsPath };
      return { models: await listProviderModels({ baseUrl, key: key.key }, options) };
    } catch (err) {
      if (err instanceof AiProviderError) {
        return reply.status(502).send({ error: err.message, code: "AI_PROVIDER_ERROR" });
      }
      throw err;
    }
  });
}
