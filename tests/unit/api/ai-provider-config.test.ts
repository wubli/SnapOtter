import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../../apps/api/src/config.js";
import {
  AI_CONFIG_DEFAULTS,
  aiConfigUpdateSchema,
  aiProviderFetch,
  captureAiProvider,
  listAiKeyNames,
  listProviderModels,
  normalizeAiBaseUrl,
  resolveSelectedAiKey,
  setAiProviderConfigForTests,
} from "../../../apps/api/src/lib/ai-provider-config.js";
import {
  getDeploymentDisabledTools,
  getOpenAiImageTools,
  isCloudOcrAvailable,
  isCloudOcrDefault,
  isDeploymentToolDisabled,
  isOpenAiImageTool,
  isOpenAiTool,
  resolveStaticallyDisabledTools,
} from "../../../apps/api/src/lib/ai-tool-policy.js";

const provider = env.AI_PROVIDER;

beforeEach(() => {
  env.AI_PROVIDER = "openai";
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "");
  setAiProviderConfigForTests({});
});

afterEach(() => {
  env.AI_PROVIDER = provider;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setAiProviderConfigForTests({});
});

describe("normalizeAiBaseUrl", () => {
  it("accepts HTTPS and trims trailing slashes", () => {
    expect(normalizeAiBaseUrl(" https://api.openai.com/v1/ ")).toBe("https://api.openai.com/v1");
    expect(normalizeAiBaseUrl("https://proxy.example/openai")).toBe("https://proxy.example/openai");
  });

  it.each([
    "http://api.openai.com/v1",
    "https://user:pass@example.com/v1",
    "https://example.com/v1?key=1",
    "https://example.com/v1#frag",
    "https://example.com/v1?",
    "https://example.com/v1#",
    "file:///etc/passwd",
    "not a url",
  ])("rejects %s", (raw) => {
    expect(normalizeAiBaseUrl(raw)).toBeNull();
  });
});

describe("aiConfigUpdateSchema", () => {
  const valid = { ...AI_CONFIG_DEFAULTS, imageTools: ["colorize", "colorize"] };

  it("normalizes and de-duplicates", () => {
    const parsed = aiConfigUpdateSchema.parse({ ...valid, baseUrl: "https://example.com/v1/" });
    expect(parsed.baseUrl).toBe("https://example.com/v1");
    expect(parsed.imageTools).toEqual(["colorize"]);
  });

  it("refuses privacy-critical tools, bad models and unknown fields", () => {
    expect(aiConfigUpdateSchema.safeParse({ ...valid, imageTools: ["blur-faces"] }).success).toBe(
      false,
    );
    expect(aiConfigUpdateSchema.safeParse({ ...valid, imageModel: "bad model" }).success).toBe(
      false,
    );
    expect(aiConfigUpdateSchema.safeParse({ ...valid, apiKey: "sk-x" }).success).toBe(false);
    expect(aiConfigUpdateSchema.safeParse({ ...valid, keyName: "Bad_Name" }).success).toBe(false);
  });

  it("accepts old admin payloads without endpoint options", () => {
    const {
      imagePath,
      imageModelsPath,
      modelsPath,
      visionPath,
      transcriptionPath,
      imageFormat,
      ...legacy
    } = valid;
    expect(aiConfigUpdateSchema.parse(legacy)).toEqual({ ...legacy, imageTools: ["colorize"] });
  });

  it("normalizes relative paths with a leading slash", () => {
    expect(aiConfigUpdateSchema.parse({ ...valid, visionPath: "custom/vision" }).visionPath).toBe(
      "/custom/vision",
    );
  });

  it.each(["", "/"])("enforces the normalized path length limit with prefix %j", (prefix) => {
    const allowed = "a".repeat(499);
    expect(aiConfigUpdateSchema.parse({ ...valid, visionPath: prefix + allowed }).visionPath).toBe(
      `/${allowed}`,
    );
    expect(
      aiConfigUpdateSchema.safeParse({ ...valid, visionPath: `${prefix}${allowed}a` }).success,
    ).toBe(false);
  });

  it.each([
    "//example.com/models",
    "https://example.com/models",
    "/../models",
    "/some/./models",
    "/%2e%2e/models",
    "/some\\models",
    "/models?type=image",
    "/models#image",
  ])("rejects unsafe endpoint path %s", (path) => {
    expect(aiConfigUpdateSchema.safeParse({ ...valid, imageModelsPath: path }).success).toBe(false);
  });
});

describe("mounted keys", () => {
  it("lists named keys and the legacy OPENAI_API_KEY as openai", () => {
    const source = {
      SNAPOTTER_AI_KEY_NAMES: "azure-eu,missing,Bad",
      SNAPOTTER_AI_KEY_AZURE_EU: "az",
      OPENAI_API_KEY: "sk",
    };
    expect(listAiKeyNames(source)).toEqual(["azure-eu", "openai"]);
  });

  it("selects the configured key, else the first available one", () => {
    const source = {
      SNAPOTTER_AI_KEY_NAMES: "b-key,a-key",
      SNAPOTTER_AI_KEY_A_KEY: "first",
      SNAPOTTER_AI_KEY_B_KEY: "second",
    };
    expect(resolveSelectedAiKey({ ...AI_CONFIG_DEFAULTS, keyName: "b-key" }, source)).toEqual({
      name: "b-key",
      key: "second",
    });
    expect(resolveSelectedAiKey({ ...AI_CONFIG_DEFAULTS, keyName: "gone" }, source)).toEqual({
      name: "a-key",
      key: "first",
    });
    expect(resolveSelectedAiKey(AI_CONFIG_DEFAULTS, {})).toBeNull();
    expect(
      resolveSelectedAiKey(AI_CONFIG_DEFAULTS, {
        SNAPOTTER_AI_KEY_NAMES: "alt-eu",
        SNAPOTTER_AI_KEY_ALT_EU: "alt",
        OPENAI_API_KEY: "legacy",
      }),
    ).toEqual({ name: "openai", key: "legacy" });
  });
});

describe("runtime tool policy", () => {
  it("never registers tools that only run on local models", () => {
    const fixed = resolveStaticallyDisabledTools("openai");
    expect(fixed).toEqual(
      expect.arrayContaining(["blur-faces", "passport-photo", "remove-gif-background"]),
    );
    expect(fixed).not.toContain("colorize");
    expect(fixed).not.toContain("transcribe-audio");
    expect(resolveStaticallyDisabledTools("local")).toEqual([]);
  });

  it("follows the key and the opted-in image tools without a restart", () => {
    expect(isDeploymentToolDisabled("transcribe-audio")).toBe(true);
    expect(isDeploymentToolDisabled("colorize")).toBe(true);

    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(isOpenAiTool("transcribe-audio")).toBe(true);
    expect(isDeploymentToolDisabled("colorize")).toBe(true);

    setAiProviderConfigForTests({ imageTools: ["colorize"] });
    expect(isDeploymentToolDisabled("colorize")).toBe(false);
    expect(isOpenAiImageTool("colorize")).toBe(true);
    expect(isOpenAiImageTool("upscale")).toBe(false);
    expect(getOpenAiImageTools()).toEqual(["colorize"]);
    expect(getDeploymentDisabledTools()).toContain("upscale");
    expect(getDeploymentDisabledTools()).not.toContain("ocr");
  });

  it("offers Cloud OCR only with a key and a mode other than off", () => {
    setAiProviderConfigForTests({ cloudOcr: "default" });
    expect(isCloudOcrAvailable()).toBe(false);
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(isCloudOcrDefault()).toBe(true);
    setAiProviderConfigForTests({ cloudOcr: "optional" });
    expect(isCloudOcrAvailable()).toBe(true);
    expect(isCloudOcrDefault()).toBe(false);
    setAiProviderConfigForTests({ cloudOcr: "off" });
    expect(isCloudOcrAvailable()).toBe(false);
  });

  it("keeps everything for local deployments", () => {
    env.AI_PROVIDER = "local";
    setAiProviderConfigForTests({ cloudOcr: "default", imageTools: ["colorize"] });
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(getDeploymentDisabledTools()).toEqual([]);
    expect(isOpenAiTool("colorize")).toBe(false);
    expect(isCloudOcrAvailable()).toBe(false);
  });
});

describe("provider requests", () => {
  it("sends the selected key to the configured base URL and refuses redirects", async () => {
    vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "proxy");
    vi.stubEnv("SNAPOTTER_AI_KEY_PROXY", "proxy-key");
    setAiProviderConfigForTests({
      baseUrl: "https://proxy.example/v1",
      keyName: "proxy",
      modelsPath: "/custom/models",
    });
    const fetchMock = vi.fn(async () => Response.json({ data: [{ id: "b" }, { id: "a" }] }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await listProviderModels()).toEqual(["a", "b"]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://proxy.example/v1/custom/models");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer proxy-key");
  });

  it("does not echo provider error bodies", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("secret upstream detail", { status: 401 })),
    );
    await expect(listProviderModels()).rejects.toThrow(/HTTP 401$/);
  });

  it("fails clearly without a mounted key", async () => {
    await expect(aiProviderFetch("models", { timeoutMs: 1000 })).rejects.toThrow(/No AI provider/);
  });

  it("does not adopt credentials for a job captured without a key", async () => {
    const pinned = captureAiProvider();
    vi.stubEnv("OPENAI_API_KEY", "sk-new");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(pinned.fetch("/models", { timeoutMs: 1000 })).rejects.toThrow(/No AI provider/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["", "missing"])("does not fall back for OpenRouter with key %j", async (keyName) => {
    vi.stubEnv("OPENAI_API_KEY", "sk-fallback");
    setAiProviderConfigForTests({ imageFormat: "openrouter-json", keyName });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(listProviderModels()).rejects.toThrow(/No AI provider/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
