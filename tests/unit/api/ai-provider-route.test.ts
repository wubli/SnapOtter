import { inArray } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../../apps/api/src/config.js";
import { db, schema } from "../../../apps/api/src/db/index.js";
import {
  AI_CONFIG_DEFAULTS,
  AI_SETTING_KEYS,
  loadAiProviderConfig,
  setAiProviderConfigForTests,
} from "../../../apps/api/src/lib/ai-provider-config.js";
import { aiProviderRoutes } from "../../../apps/api/src/routes/ai-provider.js";

vi.mock("../../../apps/api/src/lib/audit.js", () => ({
  auditFromRequest: () => async () => {},
}));
vi.mock("../../../apps/api/src/permissions.js", () => ({
  requirePermission: () => async () => ({ id: "admin" }),
}));

const provider = env.AI_PROVIDER;
const fetchMock = vi.fn<typeof fetch>();
let app: FastifyInstance;

beforeEach(async () => {
  env.AI_PROVIDER = "openai";
  vi.stubEnv("OPENAI_API_KEY", "legacy");
  vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "router");
  vi.stubEnv("SNAPOTTER_AI_KEY_ROUTER", "router-key");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  app = Fastify();
  await app.register(aiProviderRoutes);
});

afterEach(async () => {
  await app.close();
  env.AI_PROVIDER = provider;
  setAiProviderConfigForTests({});
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const modelsUrl = "/api/v1/admin/ai/models";

describe("provider discovery", () => {
  it("uses the draft image endpoint and requires support for exactly one reference", async () => {
    const architecture = { input_modalities: ["text", "image"], output_modalities: ["image"] };
    // Wire shapes verified against OpenRouter's public GET /api/v1/images/models.
    const model = (id: string, min: number, max: number, outputFormats?: string[]) => ({
      id,
      architecture,
      supported_parameters: {
        input_references: { type: "range", min, max },
        ...(outputFormats && { output_format: { type: "enum", values: outputFormats } }),
      },
    });
    fetchMock.mockResolvedValue(
      Response.json({
        data: [
          model("accepts-one", 0, 3),
          model("accepts-raster", 1, 1, ["svg", "png"]),
          model("openai/gpt-image-2", 0, 16, ["png", "jpeg", "webp"]),
          model("svg-only", 0, 3, ["svg"]),
          model("needs-two", 2, 4),
          model("accepts-none", 0, 0),
          { id: "undocumented", architecture },
        ],
      }),
    );
    const result = await app.inject({
      method: "POST",
      url: modelsUrl,
      payload: {
        baseUrl: "https://proxy.example/api/v1",
        keyName: "router",
        kind: "image",
        imageModelsPath: "/images/models",
        imageFormat: "openrouter-json",
      },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      models: ["accepts-one", "accepts-raster", "openai/gpt-image-2"],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proxy.example/api/v1/images/models",
      expect.objectContaining({ headers: { Authorization: "Bearer router-key" } }),
    );
  });

  it("supports general discovery with a custom path and legacy key selection", async () => {
    fetchMock.mockResolvedValue(Response.json({ data: [{ id: "general-model" }] }));
    const result = await app.inject({
      method: "POST",
      url: modelsUrl,
      payload: { modelsPath: "/custom/models" },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ models: ["general-model"] });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/custom/models",
      expect.objectContaining({ headers: { Authorization: "Bearer legacy" } }),
    );
  });

  it.each(["", "missing"])("refuses draft OpenRouter discovery with key %j", async (keyName) => {
    const result = await app.inject({
      method: "POST",
      url: modelsUrl,
      payload: { kind: "image", imageFormat: "openrouter-json", keyName },
    });
    expect(result.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to save OpenRouter without an explicit key", async () => {
    const result = await app.inject({
      method: "PUT",
      url: "/api/v1/admin/ai",
      payload: { ...AI_CONFIG_DEFAULTS, imageFormat: "openrouter-json", keyName: "" },
    });
    expect(result.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("round-trips saved endpoint options and preserves them after a legacy PUT", async () => {
  const url = "/api/v1/admin/ai";
  const body = {
    ...AI_CONFIG_DEFAULTS,
    baseUrl: "https://proxy.example/api/v1",
    keyName: "router",
    imageFormat: "openrouter-json",
    imagePath: "/images/new",
    imageModelsPath: "/images/models",
    modelsPath: "/my/models",
    visionPath: `/${"a".repeat(499)}`,
    transcriptionPath: "/my/transcription",
  };
  const saved = await app.inject({
    method: "PUT",
    url,
    payload: { ...body, visionPath: body.visionPath.slice(1) },
  });
  try {
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toEqual(body);

    const legacy = {
      baseUrl: body.baseUrl,
      keyName: body.keyName,
      transcriptionModel: body.transcriptionModel,
      visionModel: body.visionModel,
      imageModel: body.imageModel,
      imageQuality: "high",
      cloudOcr: body.cloudOcr,
      imageTools: body.imageTools,
    };
    const edited = await app.inject({ method: "PUT", url, payload: legacy });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().config).toEqual({ ...body, imageQuality: "high" });

    setAiProviderConfigForTests({});
    expect(await loadAiProviderConfig()).toEqual({ ...body, imageQuality: "high" });
  } finally {
    await db
      .delete(schema.settings)
      .where(inArray(schema.settings.key, Object.values(AI_SETTING_KEYS)));
  }
});
