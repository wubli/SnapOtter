import { isSafeMessageError, isToolInputError } from "@snapotter/shared";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../../apps/api/src/config.js";
import { registerAiJobHandler, runAiToolJob } from "../../../apps/api/src/jobs/ai-handlers.js";
import type { ToolJobData } from "../../../apps/api/src/jobs/types.js";
import { setAiProviderConfigForTests } from "../../../apps/api/src/lib/ai-provider-config.js";
import {
  computeOpenAiImageSize,
  runOpenAiImageTool,
} from "../../../apps/api/src/lib/openai-image-tools.js";
import type { ToolProcessCtx } from "../../../apps/api/src/routes/tool-factory.js";

const mockObjects = new Map<string, Buffer>();

vi.mock("../../../apps/api/src/lib/object-storage.js", () => ({
  getObjectBuffer: vi.fn(async (key: string) => {
    const buf = mockObjects.get(key);
    if (!buf) throw new Error(`Missing mock object: ${key}`);
    return buf;
  }),
  putObject: vi.fn(async (key: string, body: Buffer) => {
    mockObjects.set(key, body);
  }),
  isStorageServiceFault: () => false,
  normalizeS3ReadFault: (err: unknown) => err,
}));

async function solidPng(
  width: number,
  height: number,
  color: { r: number; g: number; b: number; alpha?: number },
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: color.r, g: color.g, b: color.b, alpha: color.alpha ?? 1 },
    },
  })
    .png()
    .toBuffer();
}

function makeCtx(): ToolProcessCtx {
  return {
    scratchDir: "/tmp",
    signal: new AbortController().signal,
    report: vi.fn(),
  };
}

function makeJobData(overrides: Partial<ToolJobData> = {}): ToolJobData {
  return {
    jobId: "job-123",
    toolId: "background-replace",
    userId: "user-1",
    pool: "ai",
    inputRefs: ["uploads/job-123/photo.png"],
    filename: "photo.png",
    settings: {},
    kind: "ai-tool",
    ...overrides,
  };
}

function mockOpenAiEditResponse(resultPng: Buffer) {
  const captured: Array<{ url: string; form: FormData; headers: Record<string, string> }> = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    captured.push({
      url,
      form: init?.body as FormData,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(
      JSON.stringify({
        data: [{ b64_json: resultPng.toString("base64") }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, captured };
}

describe("computeOpenAiImageSize", () => {
  it("rounds dimensions to multiples of 16 and caps at 2048", () => {
    expect(computeOpenAiImageSize(37, 23)).toEqual({ width: 32, height: 16 });
    expect(computeOpenAiImageSize(4000, 2000)).toEqual({ width: 2048, height: 1024 });
    expect(computeOpenAiImageSize(3000, 3000)).toEqual({ width: 2048, height: 2048 });
    expect(computeOpenAiImageSize(8, 8)).toEqual({ width: 16, height: 16 });
  });
});

describe("runOpenAiImageTool", () => {
  const originalProvider = env.AI_PROVIDER;

  beforeEach(() => {
    mockObjects.clear();
    env.AI_PROVIDER = "openai";
    vi.stubEnv("OPENAI_API_KEY", "sk-test-key");
    setAiProviderConfigForTests({
      baseUrl: "https://api.example.test/v1",
      imageModel: "gpt-image-test",
      imageQuality: "high",
      imageTools: [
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
      ],
    });
  });

  afterEach(() => {
    env.AI_PROVIDER = originalProvider;
    setAiProviderConfigForTests({});
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("sends multipart fields (model, quality, size, prompt with settings) and restores output dimensions", async () => {
    const input = await solidPng(37, 23, { r: 20, g: 40, b: 60 });
    const apiOut = await solidPng(32, 16, { r: 0, g: 255, b: 0 });
    const { captured } = mockOpenAiEditResponse(apiOut);

    const ctx = makeCtx();
    const res = await runOpenAiImageTool(
      "background-replace",
      input,
      makeJobData({
        toolId: "background-replace",
        filename: "portrait.jpg",
        settings: {
          backgroundType: "gradient",
          gradientColor1: "#112233",
          gradientColor2: "#445566",
          gradientAngle: 90,
          feather: 4,
          format: "png",
        },
      }),
      ctx,
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("https://api.example.test/v1/images/edits");
    const form = captured[0].form;
    expect(form.get("model")).toBe("gpt-image-test");
    expect(form.get("quality")).toBe("high");
    expect(form.get("size")).toBe("32x16");
    expect(form.get("output_format")).toBe("png");
    const prompt = String(form.get("prompt"));
    expect(prompt).toContain("#112233");
    expect(prompt).toContain("#445566");
    expect(prompt).toContain("90 degrees");
    expect(prompt).toContain("4px");

    const meta = await sharp(res.buffer).metadata();
    expect(meta.width).toBe(37);
    expect(meta.height).toBe(23);
    expect(res.filename).toBe("portrait_bg.png");
    expect(res.contentType).toBe("image/png");
    expect(res.resultPayload).toMatchObject({ provider: "openai", generative: true });
    expect(ctx.report).toHaveBeenCalled();
  });

  it("pins alpha handling, model, route, and credentials across a settings change", async () => {
    const input = await solidPng(32, 32, { r: 20, g: 40, b: 60, alpha: 0.5 });
    const { captured } = mockOpenAiEditResponse(input);
    const ctx = makeCtx();
    vi.mocked(ctx.report).mockImplementation((progress) => {
      if (progress === 20) {
        vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "router");
        vi.stubEnv("SNAPOTTER_AI_KEY_ROUTER", "router-key");
        setAiProviderConfigForTests({
          baseUrl: "https://new.example/v2",
          keyName: "router",
          imageFormat: "openrouter-json",
          imagePath: "/new/edit",
          imageModel: "new-model",
        });
      }
    });

    await runOpenAiImageTool("colorize", input, makeJobData({ toolId: "colorize" }), ctx);

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("https://api.example.test/v1/images/edits");
    expect(captured[0].headers.Authorization).toBe("Bearer sk-test-key");
    expect(captured[0].form.get("model")).toBe("gpt-image-test");
    expect(captured[0].form.get("quality")).toBe("high");
  });

  describe("OpenRouter JSON image edits", () => {
    beforeEach(() => {
      vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "openrouter");
      vi.stubEnv("SNAPOTTER_AI_KEY_OPENROUTER", "sk-openrouter-test-key");
      setAiProviderConfigForTests({
        baseUrl: "https://openrouter.ai/api/v1",
        keyName: "openrouter",
        imageModel: "provider/image-test",
        imagePath: "/images",
        imageFormat: "openrouter-json",
        imageQuality: "high",
      });
    });

    it("sends PNG references and blur settings, then encodes at the original dimensions", async () => {
      const input = await solidPng(37, 23, { r: 20, g: 40, b: 60 });
      const apiOut = await sharp(await solidPng(32, 16, { r: 0, g: 255, b: 0 }))
        .jpeg()
        .toBuffer();
      const { fetchMock } = mockOpenAiEditResponse(apiOut);
      const ctx = makeCtx();
      const result = await runOpenAiImageTool(
        "blur-background",
        input,
        makeJobData({
          toolId: "blur-background",
          settings: { intensity: 80, feather: 4, format: "webp" },
        }),
        ctx,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://openrouter.ai/api/v1/images");
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: "Bearer sk-openrouter-test-key",
          "Content-Type": "application/json",
        },
      });
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        model: "provider/image-test",
        prompt: expect.stringContaining("strong photographic Gaussian blur (intensity 80/100)"),
        input_references: [
          {
            type: "image_url",
            image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) },
          },
        ],
        response_format: "b64_json",
      });
      expect(body.prompt).toContain("feather 4px");
      const reference = Buffer.from(body.input_references[0].image_url.url.split(",")[1], "base64");
      expect(await sharp(reference).metadata()).toMatchObject({
        format: "png",
        width: 32,
        height: 16,
      });
      expect(await sharp(result.buffer).metadata()).toMatchObject({
        format: "webp",
        width: 37,
        height: 23,
      });
      expect(result).toMatchObject({
        filename: "photo_blurbg.webp",
        contentType: "image/webp",
        resultPayload: { generative: true },
      });
      expect(ctx.report).toHaveBeenCalledWith(20, "Blurring background");
    });

    it.each([
      [429, { error: { message: "provider details" } }, "AI_PROVIDER_HTTP_429"],
      [400, { error: { code: "content_policy_violation" } }, "CONTENT_POLICY_REJECTED"],
      [
        403,
        { error: { code: 403, message: "Request rejected by the safety system." } },
        "CONTENT_POLICY_REJECTED",
      ],
      [403, { error: { code: 403, message: "Not authorized" } }, "AI_PROVIDER_HTTP_403"],
      [
        403,
        { error: { code: 403, message: "Moderation service unavailable" } },
        "AI_PROVIDER_HTTP_403",
      ],
      [
        200,
        { data: [{ url: "https://api.example.test/image.png" }] },
        "AI_PROVIDER_INVALID_RESPONSE",
      ],
      [200, { data: [{ b64_json: "bm90IGFuIGltYWdl" }] }, "AI_PROVIDER_INVALID_RESPONSE"],
    ])("maps status %s and body %j to %s", async (status, body, code) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(body, { status })),
      );
      const input = await solidPng(32, 32, { r: 20, g: 40, b: 60 });
      await expect(
        runOpenAiImageTool(
          "blur-background",
          input,
          makeJobData({ toolId: "blur-background" }),
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code });
    });

    it.each([
      [200, 1024 * 1024, 33, "AI_PROVIDER_INVALID_RESPONSE"],
      [403, 32 * 1024, 3, "AI_PROVIDER_HTTP_403"],
    ])("caps and cancels oversized HTTP %s response streams", async (status, size, limit, code) => {
      const cancel = vi.fn();
      const chunk = new Uint8Array(size);
      let chunks = 0;
      const stream = new ReadableStream(
        {
          pull(controller) {
            if (++chunks > limit) controller.close();
            else controller.enqueue(chunk);
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(stream, { status })),
      );
      const input = await solidPng(32, 32, { r: 20, g: 40, b: 60 });
      await expect(
        runOpenAiImageTool("blur-background", input, makeJobData(), makeCtx()),
      ).rejects.toMatchObject({ code });
      expect(cancel).toHaveBeenCalledOnce();
    });

    it("rejects a valid raster that exceeds the provider pixel limit", async () => {
      const oversized = await solidPng(4097, 4096, { r: 0, g: 0, b: 0 });
      mockOpenAiEditResponse(oversized);
      const input = await solidPng(32, 32, { r: 20, g: 40, b: 60 });
      await expect(
        runOpenAiImageTool("blur-background", input, makeJobData(), makeCtx()),
      ).rejects.toMatchObject({ code: "AI_PROVIDER_INVALID_RESPONSE" });
    });

    it.each(["ai-canvas-expand", "remove-background", "transparency-fixer"])(
      "refuses unsupported capabilities for %s without sending the image",
      async (toolId) => {
        const input = await solidPng(32, 32, { r: 20, g: 40, b: 60 });
        const { fetchMock } = mockOpenAiEditResponse(input);
        await expect(
          runOpenAiImageTool(toolId, input, makeJobData(), makeCtx()),
        ).rejects.toMatchObject({ code: "AI_PROVIDER_UNSUPPORTED_IMAGE_EDIT" });
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("does not silently flatten a transparent blur-background input", async () => {
      const input = await solidPng(32, 32, { r: 20, g: 40, b: 60, alpha: 0.5 });
      const { fetchMock } = mockOpenAiEditResponse(input);
      await expect(
        runOpenAiImageTool(
          "blur-background",
          input,
          makeJobData({ toolId: "blur-background" }),
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "AI_PROVIDER_UNSUPPORTED_IMAGE_EDIT" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("converts erase-object mask to OpenAI convention and preserves exact pixels outside the mask", async () => {
    // 32x32 red image; mask has a white (erase) 8x8 square at (8,8..16,16) and black (keep) elsewhere.
    const input = await solidPng(32, 32, { r: 200, g: 30, b: 40 });
    const maskRaw = Buffer.alloc(32 * 32, 0);
    for (let y = 8; y < 16; y++) {
      for (let x = 8; x < 16; x++) {
        maskRaw[y * 32 + x] = 255;
      }
    }
    const maskPng = await sharp(maskRaw, { raw: { width: 32, height: 32, channels: 1 } })
      .png()
      .toBuffer();
    mockObjects.set("uploads/job-123/mask.png", maskPng);

    // Mock API returns solid blue across the whole image.
    const apiOut = await solidPng(32, 32, { r: 10, g: 20, b: 240 });
    const { captured } = mockOpenAiEditResponse(apiOut);

    const res = await runOpenAiImageTool(
      "erase-object",
      input,
      makeJobData({
        toolId: "erase-object",
        filename: "scene.png",
        inputRefs: ["uploads/job-123/scene.png", "uploads/job-123/mask.png"],
        settings: { format: "png", quality: 95, qualityMode: "hq" },
      }),
      makeCtx(),
    );

    // Verify uploaded mask follows OpenAI convention: alpha=0 inside erase rect, opaque white outside.
    const maskBlob = captured[0].form.get("mask") as Blob;
    expect(maskBlob).toBeTruthy();
    const sentMaskBuf = Buffer.from(await maskBlob.arrayBuffer());
    const sentMaskRgba = await sharp(sentMaskBuf).ensureAlpha().raw().toBuffer();
    // Pixel (0, 0) is outside erase region -> opaque white (255,255,255,255)
    expect([...sentMaskRgba.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
    // Pixel (10, 10) is inside erase region -> transparent (0,0,0,0)
    const insideIdx = (10 * 32 + 10) * 4;
    expect([...sentMaskRgba.subarray(insideIdx, insideIdx + 4)]).toEqual([0, 0, 0, 0]);

    // Verify output preserves exact original red pixel outside mask and uses blue inside mask.
    const outRgba = await sharp(res.buffer).ensureAlpha().raw().toBuffer();
    expect([...outRgba.subarray(0, 4)]).toEqual([200, 30, 40, 255]);
    expect([...outRgba.subarray(insideIdx, insideIdx + 4)]).toEqual([10, 20, 240, 255]);
    expect(res.filename).toBe("scene_erased.png");
    expect(res.resultPayload).toMatchObject({ provider: "openai", generative: true });
  });

  it("expands canvas to exact target dimensions and preserves original region pixels", async () => {
    const input = await solidPng(20, 16, { r: 123, g: 45, b: 67 });
    // Mock API returns solid green over the whole expanded canvas.
    const apiOut = await solidPng(32, 16, { r: 0, g: 220, b: 0 });
    const { captured } = mockOpenAiEditResponse(apiOut);

    const res = await runOpenAiImageTool(
      "ai-canvas-expand",
      input,
      makeJobData({
        toolId: "ai-canvas-expand",
        filename: "landscape.png",
        settings: {
          extendTop: 4,
          extendRight: 10,
          extendBottom: 0,
          extendLeft: 2,
          format: "png",
          quality: 95,
        },
      }),
      makeCtx(),
    );

    const prompt = String(captured[0].form.get("prompt"));
    expect(prompt).toContain("4px to the top");
    expect(prompt).toContain("10px to the right");
    expect(prompt).toContain("2px to the left");
    expect(captured[0].form.get("mask")).toBeTruthy();

    const meta = await sharp(res.buffer).metadata();
    expect(meta.width).toBe(32);
    expect(meta.height).toBe(20);

    const outRgba = await sharp(res.buffer).ensureAlpha().raw().toBuffer();
    // Top extended region (0, 0) -> green from API
    expect([...outRgba.subarray(0, 3)]).toEqual([0, 220, 0]);
    // Original region starts at (left=2, top=4) -> exact original color (123, 45, 67)
    const origIdx = (4 * 32 + 2) * 4;
    expect([...outRgba.subarray(origIdx, origIdx + 3)]).toEqual([123, 45, 67]);
    expect(res.filename).toBe("landscape_extended.png");
    expect(res.resultPayload).toMatchObject({ provider: "openai", generative: true });
  });

  it("requests transparent PNG for remove-background and caches original for /effects", async () => {
    const input = await solidPng(24, 24, { r: 80, g: 90, b: 100 });
    const transparentOut = await solidPng(32, 32, { r: 0, g: 0, b: 0, alpha: 0 });
    const { captured } = mockOpenAiEditResponse(transparentOut);

    const res = await runOpenAiImageTool(
      "remove-background",
      input,
      makeJobData({
        jobId: "bg-job-42",
        toolId: "remove-background",
        filename: "product.jpg",
        kind: "ai-tool",
        settings: { edgeRefine: 2, decontaminate: true },
      }),
      makeCtx(),
    );

    expect(captured[0].form.get("background")).toBe("transparent");
    expect(captured[0].form.get("output_format")).toBe("png");
    expect(res.filename).toBe("product_mask.png");
    expect(res.contentType).toBe("image/png");
    expect(res.resultPayload).toMatchObject({
      maskUrl: "/api/v1/download/bg-job-42/product_mask.png",
      filename: "product.jpg",
      model: "gpt-image-test",
      provider: "openai",
      generative: true,
    });
    // Phase 1 caches original for /remove-background/effects
    expect(mockObjects.has("uploads/bg-job-42/product_original.png")).toBe(true);

    const rgba = await sharp(res.buffer).ensureAlpha().raw().toBuffer();
    expect(rgba[3]).toBe(0);
  });

  it("upscales to exact scale*input dimensions", async () => {
    const input = await solidPng(20, 12, { r: 50, g: 100, b: 150 });
    const apiOut = await solidPng(32, 16, { r: 50, g: 100, b: 150 });
    const { captured } = mockOpenAiEditResponse(apiOut);

    const res = await runOpenAiImageTool(
      "upscale",
      input,
      makeJobData({
        toolId: "upscale",
        filename: "small.png",
        settings: { scale: 2, faceEnhance: true, denoise: 20, format: "png" },
      }),
      makeCtx(),
    );

    const prompt = String(captured[0].form.get("prompt"));
    expect(prompt).toContain("2x");
    expect(prompt).toContain("facial");
    const meta = await sharp(res.buffer).metadata();
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(24);
    expect(res.filename).toBe("small_2x.png");
    expect(res.resultPayload).toMatchObject({
      width: 40,
      height: 24,
      provider: "openai",
      generative: true,
    });
  });

  it("maps 400 content-policy rejections to ToolInputError and other HTTP errors to SafeError without echoing body", async () => {
    const input = await solidPng(16, 16, { r: 10, g: 20, b: 30 });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "content_policy_violation",
                message: "SECRET_INTERNAL_POLICY_DETAIL",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );

    await expect(
      runOpenAiImageTool("colorize", input, makeJobData({ toolId: "colorize" }), makeCtx()),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        isToolInputError(err) &&
        err.message.includes("content safety policy") &&
        !err.message.includes("SECRET_INTERNAL_POLICY_DETAIL")
      );
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("UPSTREAM_SECRET_TRACE_999", {
            status: 502,
          }),
      ),
    );

    await expect(
      runOpenAiImageTool("colorize", input, makeJobData({ toolId: "colorize" }), makeCtx()),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        isSafeMessageError(err) &&
        !isToolInputError(err) &&
        !err.message.includes("UPSTREAM_SECRET_TRACE_999")
      );
    });
  });
});

describe("runAiToolJob OpenAI seam", () => {
  const originalProvider = env.AI_PROVIDER;

  afterEach(() => {
    env.AI_PROVIDER = originalProvider;
    setAiProviderConfigForTests({});
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("routes to OpenAI only when AI_PROVIDER=openai, key is mounted, and tool is opted in", async () => {
    const localHandler = vi.fn(async () => ({
      buffer: Buffer.from("local"),
      filename: "local.png",
      contentType: "image/png",
      resultPayload: { provider: "local" },
    }));
    registerAiJobHandler("blur-background", localHandler);

    const input = await solidPng(16, 16, { r: 100, g: 100, b: 100 });
    const apiOut = await solidPng(16, 16, { r: 90, g: 90, b: 90 });
    const { fetchMock } = mockOpenAiEditResponse(apiOut);

    const jobData = makeJobData({
      toolId: "blur-background",
      settings: { intensity: 60, format: "png" },
    });

    // 1. Local mode -> local handler
    env.AI_PROVIDER = "local";
    setAiProviderConfigForTests({ imageTools: ["blur-background"] });
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const localRes = await runAiToolJob(jobData, input, makeCtx());
    expect(localHandler).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localRes.resultPayload?.provider).toBe("local");

    // 2. OpenAI mode, but tool NOT opted in -> local handler
    env.AI_PROVIDER = "openai";
    setAiProviderConfigForTests({ imageTools: [] });
    await runAiToolJob(jobData, input, makeCtx());
    expect(localHandler).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. OpenAI mode, opted in, key mounted -> OpenAI image editor
    setAiProviderConfigForTests({ imageTools: ["blur-background"] });
    const openAiRes = await runAiToolJob(jobData, input, makeCtx());
    expect(localHandler).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(openAiRes.resultPayload).toMatchObject({ provider: "openai", generative: true });
  });
});
