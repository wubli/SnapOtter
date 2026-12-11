import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSafeMessageError } from "@snapotter/shared";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  preparePdfOcrPages: vi.fn(),
}));

vi.mock("@snapotter/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@snapotter/ai")>();
  return {
    ...actual,
    preparePdfOcrPages: mocks.preparePdfOcrPages,
  };
});

import { setAiProviderConfigForTests } from "../../../apps/api/src/lib/ai-provider-config.js";
import {
  extractCloudImageText,
  extractCloudPdfText,
  recognizeImageText,
} from "../../../apps/api/src/lib/openai-ocr.js";

async function solidPng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 240, g: 240, b: 240 },
    },
  })
    .png()
    .toBuffer();
}

function completedResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      status: "completed",
      output: [{ content: [{ type: "output_text", text }] }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("openai-ocr", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    mocks.preparePdfOcrPages.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "openai");
    vi.stubEnv("SNAPOTTER_AI_KEY_OPENAI", "sk-secret-cloud-ocr-key");
    setAiProviderConfigForTests({
      baseUrl: "https://provider.example/v1",
      keyName: "openai",
      visionModel: "gpt-6.2-sol",
      cloudOcr: "optional",
    });
  });

  afterEach(() => {
    setAiProviderConfigForTests({});
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends a Responses API request with baseUrl, Authorization, model, store:false, and high-detail PNG", async () => {
    fetchMock.mockResolvedValueOnce(completedResponse("Invoice 93017\nTotal: EUR 217.53"));
    const png = await solidPng(120, 80);

    const text = await recognizeImageText(png, {
      language: "en",
      signal: new AbortController().signal,
    });

    expect(text).toBe("Invoice 93017\nTotal: EUR 217.53");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://provider.example/v1/responses");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer sk-secret-cloud-ocr-key",
      "Content-Type": "application/json",
    });

    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("gpt-6.2-sol");
    expect(body.store).toBe(false);
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body.max_output_tokens).toBeGreaterThan(0);
    expect(body.max_output_tokens).toBeLessThanOrEqual(8_192);
    expect(body.input).toHaveLength(1);
    expect(body.input[0].role).toBe("user");
    const content = body.input[0].content;
    expect(content[0]).toMatchObject({ type: "input_text" });
    expect(content[0].text).toContain("[EMPTY]");
    expect(content[0].text).toContain("English");
    expect(content[1]).toMatchObject({
      type: "input_image",
      detail: "high",
    });
    expect(content[1].image_url).toMatch(/^data:image\/png;base64,/);
  });

  it("omits reasoning effort for non-gpt-6.2 models and supports OPENAI_API_KEY", async () => {
    vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "");
    vi.stubEnv("SNAPOTTER_AI_KEY_OPENAI", "");
    vi.stubEnv("OPENAI_API_KEY", "sk-legacy-env-key");
    setAiProviderConfigForTests({
      baseUrl: "https://api.openai.com/v1",
      keyName: "",
      visionModel: "gpt-4o",
      visionPath: "/custom/vision",
      cloudOcr: "optional",
    });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "completed", output_text: "Hello" }), { status: 200 }),
    );

    const text = await recognizeImageText(await solidPng(32, 32), {
      signal: new AbortController().signal,
    });

    expect(text).toBe("Hello");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/custom/vision");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer sk-legacy-env-key" });
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("gpt-4o");
    expect(body.store).toBe(false);
    expect(body.reasoning).toBeUndefined();
  });

  it("downscales images exceeding 2048 px on either side before uploading", async () => {
    fetchMock.mockResolvedValueOnce(completedResponse("Large scan"));
    const wide = await solidPng(3_000, 1_500);

    await recognizeImageText(wide, { signal: new AbortController().signal });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const dataUrl = body.input[0].content[1].image_url as string;
    const encoded = dataUrl.replace(/^data:image\/png;base64,/, "");
    const meta = await sharp(Buffer.from(encoded, "base64")).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(2_048);
    expect(meta.height).toBe(1_024);
  });

  it("maps [EMPTY] responses to an empty string", async () => {
    fetchMock.mockResolvedValueOnce(completedResponse("  [EMPTY]\n"));

    const text = await recognizeImageText(await solidPng(64, 64), {
      signal: new AbortController().signal,
    });

    expect(text).toBe("");
  });

  it("maps HTTP errors to operational SafeError without echoing provider body or key", async () => {
    const secretProviderBody =
      '{"error":{"message":"internal upstream trace sk-secret-cloud-ocr-key /srv/secret"}}';
    fetchMock.mockResolvedValueOnce(new Response(secretProviderBody, { status: 500 }));

    let caught: unknown;
    try {
      await recognizeImageText(await solidPng(64, 64), {
        signal: new AbortController().signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(isSafeMessageError(caught)).toBe(true);
    expect(caught).toMatchObject({
      kind: "operational",
      code: "CLOUD_OCR_HTTP_500",
      statusCode: 502,
    });
    const message = (caught as Error).message;
    expect(message).not.toContain("upstream trace");
    expect(message).not.toContain("sk-secret-cloud-ocr-key");
    expect(message).not.toContain("/srv/secret");
  });

  it("maps incomplete provider status to an operational SafeError", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "incomplete", output: [] }), { status: 200 }),
    );

    await expect(
      recognizeImageText(await solidPng(32, 32), { signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      isSafeMessage: true,
      kind: "operational",
      code: "CLOUD_OCR_INCOMPLETE",
    });
  });

  it("respects an already-aborted signal without calling fetch", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Canceled", "AbortError"));

    await expect(
      recognizeImageText(await solidPng(32, 32), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates mid-flight abort instead of wrapping it as a provider error", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_input, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        });
        controller.abort(new DOMException("User canceled", "AbortError"));
      });
    });

    await expect(
      recognizeImageText(await solidPng(32, 32), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("returns the cloud image result payload contract", async () => {
    fetchMock.mockResolvedValueOnce(completedResponse("Hello cloud"));

    const result = await extractCloudImageText(await solidPng(40, 40), {
      language: "auto",
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      text: "Hello cloud",
      engine: "cloud",
      quality: "cloud",
      requestedQuality: "cloud",
      actualQuality: "cloud",
      device: "cloud",
      provider: "openai",
      degraded: false,
      warnings: [],
      modelVersion: "gpt-6.2-sol",
    });
  });

  it("rasterizes only selected PDF pages locally and sends page images (never input_file)", async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), "openai-ocr-pdf-test-"));
    const page2Path = join(scratchDir, "page-2.png");
    const page4Path = join(scratchDir, "page-4.png");
    const cleanup = vi.fn(async () => {
      await rm(scratchDir, { recursive: true, force: true });
    });

    try {
      await writeFile(page2Path, await solidPng(64, 64));
      await writeFile(page4Path, await solidPng(64, 64));
      mocks.preparePdfOcrPages.mockResolvedValueOnce({
        pages: [
          { page: 2, path: page2Path },
          { page: 4, path: page4Path },
        ],
        totalPages: 5,
        remainingTimeoutMs: () => 600_000,
        cleanup,
      });
      fetchMock
        .mockImplementationOnce(async () => {
          vi.stubEnv("SNAPOTTER_AI_KEY_NAMES", "different");
          vi.stubEnv("SNAPOTTER_AI_KEY_DIFFERENT", "new-key");
          setAiProviderConfigForTests({
            baseUrl: "https://new.example/v2",
            keyName: "different",
            visionPath: "/new/vision",
            visionModel: "new-model",
          });
          return completedResponse("Second page text");
        })
        .mockResolvedValueOnce(completedResponse("[EMPTY]"));

      const onTimeBudget = vi.fn();
      const result = await extractCloudPdfText(
        join(scratchDir, "doc.pdf"),
        {
          pages: "2,4",
          language: "auto",
          maxPages: 10,
          signal: new AbortController().signal,
          onTimeBudget,
        },
        vi.fn(),
      );

      expect(mocks.preparePdfOcrPages).toHaveBeenCalledWith(
        join(scratchDir, "doc.pdf"),
        scratchDir,
        expect.objectContaining({ pages: "2,4", maxPages: 10 }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [url, init] of fetchMock.mock.calls) {
        expect(url).toBe("https://provider.example/v1/responses");
        expect(init?.headers).toMatchObject({ Authorization: "Bearer sk-secret-cloud-ocr-key" });
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("gpt-6.2-sol");
        const contentTypes = body.input[0].content.map((c: { type: string }) => c.type);
        expect(contentTypes).toEqual(["input_text", "input_image"]);
      }
      expect(onTimeBudget).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        text: "--- Page 2 ---\n\nSecond page text\n\n--- Page 4 ---\n\n",
        pages: 2,
        engine: "cloud",
        quality: "cloud",
        requestedQuality: "cloud",
        actualQuality: "cloud",
        device: "cloud",
        provider: "openai",
        degraded: false,
        warnings: [],
        runtimeVersion: undefined,
        modelVersion: "gpt-6.2-sol",
      });
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
