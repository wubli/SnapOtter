import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  MAX_OCR_INPUT_DIMENSION,
  MAX_OCR_INPUT_PIXELS,
  MAX_OCR_OUTPUT_BYTES,
  MAX_PDF_OCR_PAGES,
  preparePdfOcrPages,
} from "@snapotter/ai";
import { pixelLimitImageError, SafeError, ToolInputError } from "@snapotter/shared";
import sharp from "sharp";
import { z } from "zod";
import { isPixelSafetyError } from "../modality/image-input.js";
import { AiProviderError, captureAiProvider } from "./ai-provider-config.js";
import { asDecoderOutOfMemory, DecoderOutOfMemoryError } from "./format-decoders.js";
import { UNDECODABLE_IMAGE_MESSAGE } from "./image-error.js";

const MAX_CLOUD_OCR_DIMENSION = 2_048;
const MAX_OUTPUT_TOKENS = 4_096;
const REQUEST_TIMEOUT_MS = 3 * 60_000;
const PDF_BUDGET_SETTLE_MS = 60_000;

const BASE_OCR_PROMPT =
  "Transcribe only visible text verbatim in reading order. Preserve spelling, punctuation, digits and Unicode. If there is no text, return the literal string [EMPTY].";

const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English",
  de: "German",
  fr: "French",
  es: "Spanish",
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  ar: "Arabic",
};

const responsesApiSchema = z.object({
  status: z.string().optional(),
  output_text: z.string().optional(),
  output: z
    .array(
      z.object({
        content: z
          .array(
            z.object({
              type: z.string(),
              text: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

export interface CloudOcrResult {
  text: string;
  engine: "cloud";
  quality: "cloud";
  requestedQuality: "cloud";
  actualQuality: "cloud";
  device: "cloud";
  provider: "openai";
  degraded: false;
  warnings: string[];
  modelVersion: string;
}

export interface CloudPdfOcrResult extends CloudOcrResult {
  pages: number;
  runtimeVersion?: undefined;
}

function buildInstructions(language?: string): string {
  if (!language || language === "auto") return BASE_OCR_PROMPT;
  const label = LANGUAGE_NAMES[language] ?? language;
  return `${BASE_OCR_PROMPT} Primary language hint: ${label}.`;
}

async function prepareCloudOcrPng(input: Buffer): Promise<Buffer> {
  return sharp(input)
    .rotate()
    .resize({
      width: MAX_CLOUD_OCR_DIMENSION,
      height: MAX_CLOUD_OCR_DIMENSION,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
}

function extractResponseText(data: z.infer<typeof responsesApiSchema>): string | null {
  if (data.status !== "completed") return null;
  if (data.output) {
    const parts = data.output
      .flatMap((item) => item.content ?? [])
      .filter((item): item is { type: string; text: string } => {
        return item.type === "output_text" && typeof item.text === "string";
      })
      .map((item) => item.text);
    if (parts.length > 0) return parts.join("");
  }
  if (typeof data.output_text === "string") return data.output_text;
  return null;
}

/**
 * Transcribe visible text from a single image via the remote OpenAI-compatible
 * Responses API. Downscales so neither side exceeds 2048 px before sending.
 */
export async function recognizeImageText(
  png: Buffer,
  opts: { language?: string; signal: AbortSignal },
): Promise<string> {
  return recognizeImageTextWithProvider(png, opts, captureAiProvider());
}

async function recognizeImageTextWithProvider(
  png: Buffer,
  opts: { language?: string; signal: AbortSignal },
  provider: ReturnType<typeof captureAiProvider>,
): Promise<string> {
  opts.signal.throwIfAborted();
  const prepared = await prepareCloudOcrPng(png);
  opts.signal.throwIfAborted();

  const { visionModel: model, visionPath } = provider.config;
  const payload = {
    model,
    store: false,
    ...(model.startsWith("gpt-6.2-") && { reasoning: { effort: "low" } }),
    max_output_tokens: MAX_OUTPUT_TOKENS,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: buildInstructions(opts.language) },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${prepared.toString("base64")}`,
            detail: "high",
          },
        ],
      },
    ],
  };

  let response: Response;
  try {
    response = await provider.fetch(visionPath, {
      json: payload,
      signal: opts.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    opts.signal.throwIfAborted();
    if (err instanceof AiProviderError) {
      if (/timed out/i.test(err.message)) {
        throw new SafeError("Cloud OCR request timed out.", {
          kind: "operational",
          code: "CLOUD_OCR_TIMEOUT",
          statusCode: 504,
        });
      }
      if (/API key/i.test(err.message)) {
        throw new SafeError("Cloud OCR is not configured with an API key.", {
          kind: "operational",
          code: "CLOUD_OCR_UNAVAILABLE",
          statusCode: 503,
        });
      }
      throw new SafeError("Could not reach the Cloud OCR provider.", {
        kind: "operational",
        code: "CLOUD_OCR_UNREACHABLE",
        statusCode: 502,
      });
    }
    throw new SafeError("Cloud OCR request failed.", {
      kind: "operational",
      code: "CLOUD_OCR_FAILED",
      statusCode: 502,
    });
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new SafeError("Cloud OCR provider request failed.", {
      kind: "operational",
      code: `CLOUD_OCR_HTTP_${response.status}`,
      statusCode: response.status === 429 ? 429 : 502,
    });
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    opts.signal.throwIfAborted();
    throw new SafeError("Cloud OCR returned an invalid response.", {
      kind: "operational",
      code: "CLOUD_OCR_INVALID_RESPONSE",
      statusCode: 502,
    });
  }

  const parsed = responsesApiSchema.safeParse(body);
  if (!parsed.success) {
    throw new SafeError("Cloud OCR returned an invalid response.", {
      kind: "operational",
      code: "CLOUD_OCR_INVALID_RESPONSE",
      statusCode: 502,
    });
  }

  const rawText = extractResponseText(parsed.data);
  if (rawText === null) {
    throw new SafeError("Cloud OCR did not return a complete result.", {
      kind: "operational",
      code: "CLOUD_OCR_INCOMPLETE",
      statusCode: 502,
    });
  }

  const trimmed = rawText.trim();
  const text = trimmed === "[EMPTY]" ? "" : trimmed;
  if (Buffer.byteLength(text, "utf8") > MAX_OCR_OUTPUT_BYTES) {
    throw new SafeError(
      `OCR output exceeds the ${MAX_OCR_OUTPUT_BYTES.toLocaleString("en-US")} byte safety limit`,
      { kind: "operational", code: "OCR_OUTPUT_TOO_LARGE", statusCode: 500 },
    );
  }
  return text;
}

export async function extractCloudImageText(
  buffer: Buffer,
  opts: { language?: string; signal: AbortSignal },
  onProgress?: (percent: number, stage?: string) => void,
): Promise<CloudOcrResult> {
  const provider = captureAiProvider();
  const modelVersion = provider.config.visionModel;
  onProgress?.(10, "Running Cloud OCR");
  const text = await recognizeImageTextWithProvider(buffer, opts, provider);
  onProgress?.(100, "Cloud OCR complete");
  return {
    text,
    engine: "cloud",
    quality: "cloud",
    requestedQuality: "cloud",
    actualQuality: "cloud",
    device: "cloud",
    provider: "openai",
    degraded: false,
    warnings: [],
    modelVersion,
  };
}

async function renderTiffPageForCloud(
  buffer: Buffer,
  page: number,
  opts: { maxPixels?: number; maxDimension?: number },
): Promise<Buffer> {
  try {
    const maxPixels = opts.maxPixels ?? MAX_OCR_INPUT_PIXELS;
    const maxDimension = opts.maxDimension ?? MAX_OCR_INPUT_DIMENSION;
    const handle = sharp(buffer, {
      page,
      ...(maxPixels > 0 && { limitInputPixels: maxPixels }),
    });
    const { width = 0, height = 0 } = await handle.metadata();
    if (maxDimension > 0 && (width > maxDimension || height > maxDimension)) {
      throw new ToolInputError(
        `Page ${page + 1} exceeds the ${maxDimension.toLocaleString("en-US")} pixel dimension safety limit (${width.toLocaleString("en-US")}x${height.toLocaleString("en-US")})`,
        { code: "IMAGE_TOO_LARGE" },
      );
    }
    if (maxPixels > 0 && width * height > maxPixels) throw pixelLimitImageError();
    return await handle.rotate().png().toBuffer();
  } catch (err) {
    if (err instanceof ToolInputError) throw err;
    const oom = asDecoderOutOfMemory(err);
    if (oom instanceof DecoderOutOfMemoryError) throw oom;
    if (isPixelSafetyError(err)) throw pixelLimitImageError(err);
    throw new ToolInputError(UNDECODABLE_IMAGE_MESSAGE, { cause: err, code: "IMAGE_UNDECODABLE" });
  }
}

export async function extractCloudTiffPages(
  buffer: Buffer,
  pageCount: number,
  opts: {
    language?: string;
    maxPixels?: number;
    maxDimension?: number;
    signal: AbortSignal;
  },
  ctx: {
    signal: AbortSignal;
    report: (percent: number, stage?: string) => void;
  },
): Promise<CloudOcrResult> {
  const provider = captureAiProvider();
  const modelVersion = provider.config.visionModel;
  const pagesToRead = Math.min(pageCount, MAX_PDF_OCR_PAGES);
  const share = 90 / pagesToRead;
  const pageTexts: string[] = [];
  const warnings: string[] = [];
  let outputBytes = 0;

  for (let page = 0; page < pagesToRead; page++) {
    ctx.signal.throwIfAborted();
    const pageStart = 10 + share * page;
    ctx.report(pageStart, `Running Cloud OCR (page ${page + 1} of ${pagesToRead})`);
    const pageBuffer = await renderTiffPageForCloud(buffer, page, opts);
    const recognized = await recognizeImageTextWithProvider(
      pageBuffer,
      { language: opts.language, signal: opts.signal },
      provider,
    );
    const pageText = `${pageTexts.length === 0 ? "" : "\n\n"}--- Page ${page + 1} ---\n\n${recognized.trim()}`;
    outputBytes += Buffer.byteLength(pageText, "utf8");
    if (outputBytes > MAX_OCR_OUTPUT_BYTES) {
      throw new SafeError(
        `OCR output exceeds the ${MAX_OCR_OUTPUT_BYTES.toLocaleString("en-US")} byte safety limit`,
        { kind: "operational", code: "OCR_OUTPUT_TOO_LARGE", statusCode: 500 },
      );
    }
    pageTexts.push(pageText);
    ctx.report(
      Math.min(100, pageStart + share),
      `Running Cloud OCR (page ${page + 1} of ${pagesToRead})`,
    );
  }

  if (pageCount > pagesToRead) {
    warnings.push(`Only the first ${pagesToRead} of ${pageCount} pages were read.`);
  }

  return {
    text: pageTexts.join(""),
    engine: "cloud",
    quality: "cloud",
    requestedQuality: "cloud",
    actualQuality: "cloud",
    device: "cloud",
    provider: "openai",
    degraded: false,
    warnings,
    modelVersion,
  };
}

/**
 * Rasterize only the selected PDF pages locally with Ghostscript (via
 * preparePdfOcrPages) and transcribe each page image individually via
 * recognizeImageText. Unselected pages are never rasterized or uploaded.
 */
export async function extractCloudPdfText(
  inputPath: string,
  opts: {
    language?: string;
    pages?: string;
    maxPages?: number;
    signal: AbortSignal;
    onTimeBudget?: (ms: number) => void;
  },
  onProgress?: (percent: number, stage?: string) => void,
): Promise<CloudPdfOcrResult> {
  const provider = captureAiProvider();
  const modelVersion = provider.config.visionModel;
  const prepared = await preparePdfOcrPages(inputPath, dirname(inputPath), {
    pages: opts.pages ?? "all",
    maxPages: opts.maxPages,
    signal: opts.signal,
    onProgress: (percent, stage) => {
      const clamped = Math.max(0, Math.min(100, percent));
      onProgress?.(10 + Math.floor((clamped / 100) * 35), stage);
    },
  });

  try {
    opts.onTimeBudget?.(prepared.pages.length * REQUEST_TIMEOUT_MS + PDF_BUDGET_SETTLE_MS);
    const pageTexts: string[] = [];
    let retainedOutputBytes = 0;

    for (const [index, { page, path }] of prepared.pages.entries()) {
      opts.signal.throwIfAborted();
      const progress = 45 + Math.floor((index / prepared.pages.length) * 50);
      onProgress?.(progress, `Running Cloud PDF OCR (page ${page})`);
      const pagePng = await readFile(path);
      await rm(path, { force: true }).catch(() => {});

      const text = await recognizeImageTextWithProvider(
        pagePng,
        { language: opts.language, signal: opts.signal },
        provider,
      );

      const separator = pageTexts.length === 0 ? "" : "\n\n";
      const pageText = `--- Page ${page} ---\n\n${text.trim()}`;
      const addedBytes = Buffer.byteLength(separator, "utf8") + Buffer.byteLength(pageText, "utf8");
      if (retainedOutputBytes + addedBytes > MAX_OCR_OUTPUT_BYTES) {
        throw new SafeError(
          `OCR output exceeds the ${MAX_OCR_OUTPUT_BYTES.toLocaleString("en-US")} byte safety limit`,
          { kind: "operational", code: "OCR_OUTPUT_TOO_LARGE", statusCode: 500 },
        );
      }
      pageTexts.push(pageText);
      retainedOutputBytes += addedBytes;
    }

    onProgress?.(100, "Cloud PDF OCR complete");
    return {
      text: pageTexts.join("\n\n"),
      pages: prepared.pages.length,
      engine: "cloud",
      quality: "cloud",
      requestedQuality: "cloud",
      actualQuality: "cloud",
      device: "cloud",
      provider: "openai",
      degraded: false,
      warnings: [],
      runtimeVersion: undefined,
      modelVersion,
    };
  } finally {
    await prepared.cleanup();
  }
}
