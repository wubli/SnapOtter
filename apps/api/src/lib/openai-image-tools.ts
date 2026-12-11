import type { SharpFormat } from "@snapotter/image-engine";
import { HEX_COLOR_PATTERN, SafeError, ToolInputError } from "@snapotter/shared";
import sharp, { type Metadata } from "sharp";
import { z } from "zod";
import type { AiJobOutput } from "../jobs/ai-handlers.js";
import type { ToolJobData } from "../jobs/types.js";
import type { ToolProcessCtx } from "../routes/tool-factory.js";
import {
  AiProviderError,
  captureAiProvider,
  type OpenAiImageToolId,
} from "./ai-provider-config.js";
import { assertSingleFrameFor } from "./animated-image.js";
import { autoOrient } from "./auto-orient.js";
import { applyEffects, BG_FORMAT_CONTENT_TYPES, type BgOutputFormat } from "./bg-effects.js";
import { encodeJxl } from "./format-encoders.js";
import { encodeHeic } from "./heic-converter.js";
import { asInputErrorIfUndecodable, imageSizeLimitError } from "./image-error.js";
import {
  getObjectBuffer,
  isStorageServiceFault,
  normalizeS3ReadFault,
  putObject,
} from "./object-storage.js";
import { outputFormatFor, resolveOutputFormat } from "./output-format.js";

const IMAGE_EDIT_TIMEOUT_MS = 4 * 60_000;
const MAX_API_SIDE = 2048;
const MAX_API_PIXELS = MAX_API_SIDE * MAX_API_SIDE;
const MAX_EDIT_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_EDIT_RESPONSE_BYTES = (MAX_EDIT_IMAGE_BYTES * 4) / 3 + 64 * 1024;
const MAX_EDIT_ERROR_BYTES = 64 * 1024;
const MAX_EDIT_RESPONSE_PIXELS = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const hexColor = z
  .string()
  .trim()
  .regex(HEX_COLOR_PATTERN, "Use a hex color such as #FF5500 or #F50");

const removeBackgroundSettingsSchema = z.object({
  backgroundType: z.enum(["transparent", "color", "gradient", "blur", "image"]).optional(),
  backgroundColor: hexColor.optional(),
  gradientColor1: hexColor.optional(),
  gradientColor2: hexColor.optional(),
  gradientAngle: z.number().optional(),
  blurEnabled: z.boolean().optional(),
  blurIntensity: z.number().min(0).max(100).optional(),
  shadowEnabled: z.boolean().optional(),
  shadowOpacity: z.number().min(0).max(100).optional(),
  outputFormat: z.enum(["png", "webp", "avif"]).optional(),
  edgeRefine: z.number().int().min(0).max(3).optional(),
  decontaminate: z.boolean().optional(),
});

const backgroundReplaceSettingsSchema = z.object({
  backgroundType: z.enum(["color", "gradient"]).default("color"),
  color: hexColor.default("#ffffff"),
  gradientColor1: hexColor.optional(),
  gradientColor2: hexColor.optional(),
  gradientAngle: z.number().int().min(0).max(360).default(180),
  feather: z.number().int().min(0).max(20).default(0),
  format: z.enum(["png", "webp"]).default("png"),
});

const blurBackgroundSettingsSchema = z.object({
  intensity: z.number().int().min(1).max(100).default(50),
  feather: z.number().int().min(0).max(20).default(0),
  format: z.enum(["png", "webp"]).default("png"),
});

const eraseObjectSettingsSchema = z.object({
  format: z
    .enum(["auto", "png", "jpg", "jpeg", "webp", "tiff", "gif", "avif", "heic", "heif", "jxl"])
    .default("auto"),
  quality: z.number().int().min(1).max(100).default(95),
  qualityMode: z.enum(["fast", "hq"]).default("fast"),
});

const canvasExpandSettingsSchema = z.object({
  extendTop: z.number().int().min(0).default(0),
  extendRight: z.number().int().min(0).default(0),
  extendBottom: z.number().int().min(0).default(0),
  extendLeft: z.number().int().min(0).default(0),
  tier: z.enum(["fast", "balanced", "high"]).default("balanced"),
  format: z
    .enum(["auto", "png", "jpg", "jpeg", "webp", "tiff", "gif", "avif", "heic", "heif", "jxl"])
    .default("auto"),
  quality: z.number().int().min(1).max(100).default(95),
});

const colorizeSettingsSchema = z.object({
  intensity: z.number().min(0).max(1).default(1.0),
  model: z.enum(["auto", "ddcolor", "opencv"]).default("auto"),
});

const upscaleSettingsSchema = z.object({
  scale: z.union([z.number(), z.string()]).transform(Number).default(2),
  model: z.string().default("auto"),
  faceEnhance: z.boolean().default(false),
  denoise: z.union([z.number(), z.string()]).transform(Number).default(0),
  format: z.string().default("auto"),
  quality: z.union([z.number(), z.string()]).transform(Number).default(95),
});

const enhanceFacesSettingsSchema = z.object({
  model: z.enum(["auto", "gfpgan", "codeformer"]).default("auto"),
  strength: z.number().min(0).max(1).default(0.8),
  onlyCenterFace: z.boolean().default(false),
  sensitivity: z.number().min(0).max(1).default(0.5),
});

const noiseRemovalSettingsSchema = z.object({
  tier: z.enum(["quick", "balanced", "quality", "maximum"]).default("balanced"),
  strength: z.union([z.number(), z.string()]).transform(Number).default(50),
  detailPreservation: z.union([z.number(), z.string()]).transform(Number).default(50),
  colorNoise: z.union([z.number(), z.string()]).transform(Number).default(30),
  format: z.enum(["original", "png", "jpeg", "webp", "avif", "jxl"]).default("original"),
  quality: z.union([z.number(), z.string()]).transform(Number).default(90),
});

const redEyeSettingsSchema = z.object({
  sensitivity: z.number().min(0).max(100).default(50),
  strength: z.number().min(0).max(100).default(70),
  format: z.enum(["original", "png", "jpeg", "jpg", "webp", "avif", "jxl"]).default("original"),
  quality: z.number().min(1).max(100).default(90),
});

const restorePhotoSettingsSchema = z.object({
  scratchRemoval: z.boolean().default(true),
  faceEnhancement: z.boolean().default(true),
  fidelity: z.number().min(0).max(1).default(0.7),
  denoise: z.boolean().default(true),
  denoiseStrength: z.number().min(0).max(100).default(25),
  colorize: z.boolean().default(false),
  colorizeStrength: z.number().min(0).max(100).default(85),
});

const transparencyFixerSettingsSchema = z.object({
  defringe: z.number().min(0).max(100).optional().default(30),
  outputFormat: z.enum(["png", "webp"]).optional().default("png"),
  removeWatermark: z.boolean().optional().default(false),
});

const EXT_MAP: Record<string, string> = {
  jpeg: "jpg",
  jpg: "jpg",
  png: "png",
  webp: "webp",
  tiff: "tiff",
  gif: "gif",
  avif: "avif",
  heic: "heic",
  heif: "heif",
  jxl: "jxl",
};

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  tiff: "image/tiff",
  gif: "image/gif",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  jxl: "image/jxl",
};

const imageEditResponseSchema = z.object({
  data: z.unknown(),
});
const imageEditItemSchema = z.object({ b64_json: z.string().min(1) });

const providerErrorBodySchema = z.object({
  error: z
    .object({
      code: z.union([z.string(), z.number()]).optional(),
      type: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

function baseNameOf(filename: string): string {
  return filename.replace(/\.[^.]+$/, "");
}

function roundTo16(n: number): number {
  return Math.max(16, Math.min(MAX_API_SIDE, Math.round(n / 16) * 16));
}

/**
 * Compute an API request size matching the target aspect ratio, capped at
 * 2048 px per side and MAX_API_PIXELS total pixels, rounded to multiples of 16.
 */
export function computeOpenAiImageSize(
  width: number,
  height: number,
): { width: number; height: number } {
  const scale = Math.min(
    1,
    MAX_API_SIDE / width,
    MAX_API_SIDE / height,
    Math.sqrt(MAX_API_PIXELS / (width * height)),
  );
  let apiW = roundTo16(width * scale);
  let apiH = roundTo16(height * scale);
  while (apiW * apiH > MAX_API_PIXELS) {
    if (apiW >= apiH && apiW > 16) apiW -= 16;
    else if (apiH > 16) apiH -= 16;
    else break;
  }
  return { width: apiW, height: apiH };
}

function isContentPolicyRejection(body: unknown): boolean {
  const parsed = providerErrorBodySchema.safeParse(body);
  if (!parsed.success || !parsed.data.error) return false;
  const { code = "", type = "", message = "" } = parsed.data.error;
  const reason = /^(?:content[_-]policy[_-]violation|moderation[_-]blocked|content[_-]filter)$/i;
  return (
    (typeof code === "string" && reason.test(code)) ||
    reason.test(type) ||
    /\b(?:content[\s_-]+policy[\s_-]+violation|(?:violat(?:e[sd]?|ion of)|block(?:ed)?|reject(?:ed)?|flagged).{0,80}(?:content[\s_-]+policy|safety[\s_-]+system|moderation)|moderation.{0,30}(?:blocked|rejected|flagged))\b/i.test(
      message,
    )
  );
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing image provider response body");
  let done = false;
  try {
    const length = response.headers.get("content-length");
    if (length !== null && Number(length) > maxBytes) {
      throw new Error("Image provider response exceeds byte limit");
    }

    let bytes = Buffer.alloc(0);
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        break;
      }
      const next = size + chunk.value.byteLength;
      if (next > maxBytes) throw new Error("Image provider response exceeds byte limit");
      if (next > bytes.length) {
        const grown = Buffer.allocUnsafe(
          Math.min(maxBytes, Math.max(next, bytes.length * 2, 4096)),
        );
        bytes.copy(grown, 0, 0, size);
        bytes = grown;
      }
      bytes.set(chunk.value, size);
      size = next;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } finally {
    if (!done) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function rasterFormat(result: Buffer): "png" | "jpeg" | "webp" | undefined {
  if (result.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "png";
  if (result[0] === 0xff && result[1] === 0xd8 && result[2] === 0xff) return "jpeg";
  if (
    result.length >= 16 &&
    result.toString("latin1", 0, 4) === "RIFF" &&
    result.toString("latin1", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(result.toString("latin1", 12, 16))
  ) {
    return "webp";
  }
  return undefined;
}

async function requestOpenAiImageEdit(
  params: {
    imagePng: Buffer;
    maskPng?: Buffer;
    prompt: string;
    width: number;
    height: number;
    transparent?: boolean;
  },
  signal: AbortSignal,
  provider: ReturnType<typeof captureAiProvider>,
): Promise<Buffer> {
  const { config, fetch: aiProviderFetch } = provider;
  const isJson = config.imageFormat === "openrouter-json";
  let request: { body: FormData } | { json: unknown };
  if (isJson) {
    if (params.maskPng || params.transparent) {
      throw new SafeError(
        "The configured AI image editor does not support the mask or transparency required by this tool.",
        { kind: "operational", code: "AI_PROVIDER_UNSUPPORTED_IMAGE_EDIT" },
      );
    }
    request = {
      json: {
        model: config.imageModel,
        prompt: params.prompt,
        input_references: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${params.imagePng.toString("base64")}` },
          },
        ],
        response_format: "b64_json",
      },
    };
  } else {
    const form = new FormData();
    form.set(
      "image",
      new Blob([new Uint8Array(params.imagePng)], { type: "image/png" }),
      "image.png",
    );
    if (params.maskPng) {
      form.set(
        "mask",
        new Blob([new Uint8Array(params.maskPng)], { type: "image/png" }),
        "mask.png",
      );
    }
    form.set("model", config.imageModel);
    form.set("prompt", params.prompt);
    form.set("size", `${params.width}x${params.height}`);
    form.set("output_format", "png");
    form.set("quality", config.imageQuality);
    if (params.transparent) {
      form.set("background", "transparent");
    }
    request = { body: form };
  }

  let response: Response;
  try {
    response = await aiProviderFetch(config.imagePath, {
      ...request,
      signal,
      timeoutMs: IMAGE_EDIT_TIMEOUT_MS,
    });
  } catch (err) {
    signal.throwIfAborted();
    const message =
      err instanceof AiProviderError && /timed out/i.test(err.message)
        ? "The AI image editor timed out. Please try again."
        : "Could not reach the AI image editor. Please try again later.";
    throw new SafeError(message, {
      kind: "operational",
      code: "AI_PROVIDER_UNREACHABLE",
      cause: err instanceof Error ? err : undefined,
    });
  }

  if (!response.ok) {
    if (response.status === 400 || response.status === 403) {
      const errBody = await readBoundedJson(response, MAX_EDIT_ERROR_BYTES).catch(() => null);
      signal.throwIfAborted();
      if (isContentPolicyRejection(errBody)) {
        throw new ToolInputError(
          "This image could not be processed because it was rejected by the AI provider's content safety policy.",
          { code: "CONTENT_POLICY_REJECTED" },
        );
      }
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
    throw new SafeError(
      "The AI image editor could not process this request right now. Please try again later.",
      {
        kind: "operational",
        code: `AI_PROVIDER_HTTP_${response.status}`,
      },
    );
  }

  try {
    const body = await readBoundedJson(response, MAX_EDIT_RESPONSE_BYTES);
    const { data } = imageEditResponseSchema.parse(body);
    if (!Array.isArray(data)) throw new Error("Missing image provider result array");
    const { b64_json: encoded } = imageEditItemSchema.parse(data[0]);
    if (
      encoded.length > (MAX_EDIT_IMAGE_BYTES * 4) / 3 ||
      encoded.length % 4 === 1 ||
      (encoded.includes("=") && encoded.length % 4 !== 0) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
      Buffer.byteLength(encoded, "base64") > MAX_EDIT_IMAGE_BYTES
    ) {
      throw new Error("Invalid or oversized base64 image");
    }
    const result = Buffer.from(encoded, "base64");
    const format = rasterFormat(result);
    if (!format) throw new Error("Unsupported image provider raster format");

    const image = sharp(result, { limitInputPixels: MAX_EDIT_RESPONSE_PIXELS });
    const meta = await image.metadata();
    if (
      meta.format !== format ||
      !meta.width ||
      !meta.height ||
      meta.width * meta.height > MAX_EDIT_RESPONSE_PIXELS ||
      (meta.pages ?? 1) !== 1
    ) {
      throw new Error("Invalid or oversized image provider raster");
    }
    // The JSON endpoint does not promise PNG. Normalize before downstream processing.
    return isJson ? await image.png().toBuffer() : result;
  } catch {
    signal.throwIfAborted();
    throw new SafeError("The AI image editor returned an invalid response.", {
      kind: "operational",
      code: "AI_PROVIDER_INVALID_RESPONSE",
    });
  }
}

async function encodeImageBuffer(
  pngBuffer: Buffer,
  format: string,
  quality: number,
  options: { losslessWebp?: boolean } = {},
): Promise<{ buffer: Buffer; ext: string; contentType: string }> {
  const normalized = format === "jpeg" ? "jpg" : format;
  let buffer: Buffer;
  let finalFormat = normalized;

  if (normalized === "heic" || normalized === "heif") {
    buffer = await encodeHeic(pngBuffer, quality);
  } else if (normalized === "jxl") {
    buffer = await encodeJxl(pngBuffer, quality);
  } else if (normalized === "avif") {
    buffer = await sharp(pngBuffer).avif({ quality }).toBuffer();
  } else if (normalized === "jpg") {
    buffer = await sharp(pngBuffer).jpeg({ quality }).toBuffer();
  } else if (normalized === "webp") {
    buffer = await sharp(pngBuffer)
      .webp(options.losslessWebp ? { lossless: true } : { quality })
      .toBuffer();
  } else if (normalized === "tiff") {
    buffer = await sharp(pngBuffer).tiff({ compression: "lzw", quality }).toBuffer();
  } else if (normalized === "gif") {
    buffer = await sharp(pngBuffer).gif({ reuse: false }).toBuffer();
  } else {
    buffer = pngBuffer;
    finalFormat = "png";
  }

  const ext = EXT_MAP[finalFormat] || "png";
  const contentType = CONTENT_TYPES[finalFormat] || "image/png";
  return { buffer, ext, contentType };
}

/**
 * Convert SnapOtter's erase-object mask (white > 127 = erase, black <= 127 = keep)
 * into OpenAI's mask PNG (transparent alpha=0 = edit, opaque white alpha=255 = keep).
 */
async function buildOpenAiEraseMask(
  maskBuffer: Buffer,
  width: number,
  height: number,
): Promise<Buffer> {
  const gray = await sharp(maskBuffer)
    .resize(width, height, { fit: "fill", kernel: "nearest" })
    .grayscale()
    .toColourspace("b-w")
    .raw()
    .toBuffer();
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (gray[i] <= 127) {
      const p = i * 4;
      rgba[p] = 255;
      rgba[p + 1] = 255;
      rgba[p + 2] = 255;
      rgba[p + 3] = 255;
    }
  }
  return sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

/**
 * Restore exact original pixels everywhere outside the erase mask (where mask <= 127).
 */
async function compositeEraseResult(
  originalPng: Buffer,
  editedPng: Buffer,
  maskBuffer: Buffer,
  width: number,
  height: number,
  preserveAlpha: boolean,
): Promise<Buffer> {
  const [origRgba, editedRgba, maskGray] = await Promise.all([
    sharp(originalPng).ensureAlpha().raw().toBuffer(),
    sharp(editedPng).resize(width, height, { fit: "fill" }).ensureAlpha().raw().toBuffer(),
    sharp(maskBuffer)
      .resize(width, height, { fit: "fill", kernel: "nearest" })
      .grayscale()
      .toColourspace("b-w")
      .raw()
      .toBuffer(),
  ]);

  const out = Buffer.from(editedRgba);
  for (let i = 0; i < width * height; i++) {
    if (maskGray[i] <= 127) {
      const p = i * 4;
      out[p] = origRgba[p];
      out[p + 1] = origRgba[p + 1];
      out[p + 2] = origRgba[p + 2];
      out[p + 3] = origRgba[p + 3];
    }
  }

  let pipeline = sharp(out, { raw: { width, height, channels: 4 } });
  if (!preserveAlpha) {
    pipeline = pipeline.removeAlpha();
  }
  return pipeline.png().toBuffer();
}

/**
 * Build the downscaled expanded canvas and mask for ai-canvas-expand.
 * The original region is opaque white (keep); extended borders are transparent (edit).
 */
async function buildCanvasExpandInputs(
  originalPng: Buffer,
  origW: number,
  origH: number,
  extents: { top: number; right: number; bottom: number; left: number },
  apiW: number,
  apiH: number,
): Promise<{ canvasPng: Buffer; maskPng: Buffer }> {
  const targetW = origW + extents.left + extents.right;
  const targetH = origH + extents.top + extents.bottom;
  const scaleX = apiW / targetW;
  const scaleY = apiH / targetH;

  const placedW = Math.max(1, Math.min(apiW, Math.round(origW * scaleX)));
  const placedH = Math.max(1, Math.min(apiH, Math.round(origH * scaleY)));
  const placedLeft = Math.max(0, Math.min(apiW - placedW, Math.round(extents.left * scaleX)));
  const placedTop = Math.max(0, Math.min(apiH - placedH, Math.round(extents.top * scaleY)));

  const scaledOrig = await sharp(originalPng)
    .resize(placedW, placedH, { fit: "fill" })
    .png()
    .toBuffer();

  const canvasPng = await sharp({
    create: {
      width: apiW,
      height: apiH,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: scaledOrig, left: placedLeft, top: placedTop }])
    .png()
    .toBuffer();

  const maskRgba = Buffer.alloc(apiW * apiH * 4);
  for (let y = placedTop; y < placedTop + placedH; y++) {
    for (let x = placedLeft; x < placedLeft + placedW; x++) {
      const p = (y * apiW + x) * 4;
      maskRgba[p] = 255;
      maskRgba[p + 1] = 255;
      maskRgba[p + 2] = 255;
      maskRgba[p + 3] = 255;
    }
  }
  const maskPng = await sharp(maskRgba, { raw: { width: apiW, height: apiH, channels: 4 } })
    .png()
    .toBuffer();

  return { canvasPng, maskPng };
}

function buildBlurDescription(intensity: number): string {
  if (intensity <= 25) return "subtle";
  if (intensity <= 60) return "moderate";
  return "strong";
}

function buildStrengthDescription(percent: number): string {
  if (percent <= 30) return "subtle";
  if (percent <= 70) return "moderate";
  return "strong";
}

export async function runOpenAiImageTool(
  toolId: OpenAiImageToolId | string,
  input: Buffer,
  data: ToolJobData,
  ctx: ToolProcessCtx,
): Promise<AiJobOutput> {
  ctx.signal.throwIfAborted();
  const provider = captureAiProvider();
  const { config } = provider;
  const callOpenAiImageEdit = (
    params: Parameters<typeof requestOpenAiImageEdit>[0],
    signal: AbortSignal,
  ) => requestOpenAiImageEdit(params, signal, provider);
  ctx.report(5, "Preparing image");

  const base = baseNameOf(data.filename);

  // Auto-orient and read single-frame metadata.
  const oriented = await autoOrient(input);
  let meta: Metadata;
  try {
    meta = await sharp(oriented).metadata();
  } catch (err) {
    throw await asInputErrorIfUndecodable(input, err);
  }
  if (!meta.width || !meta.height) {
    throw await asInputErrorIfUndecodable(input, new Error("Cannot read image dimensions"));
  }
  const origW = meta.width;
  const origH = meta.height;
  const hasAlpha = Boolean(meta.hasAlpha);
  if (
    config.imageFormat === "openrouter-json" &&
    toolId !== "background-replace" &&
    hasAlpha &&
    !(await sharp(oriented).stats()).isOpaque
  ) {
    throw new ToolInputError("The configured AI image editor cannot preserve input transparency.", {
      code: "AI_PROVIDER_UNSUPPORTED_IMAGE_EDIT",
    });
  }

  // Flatten single frame (frame 0) to PNG for API upload / compositing.
  const singleFramePng = await sharp(oriented).png().toBuffer();

  try {
    switch (toolId) {
      case "remove-background": {
        const standalone = data.kind === "ai-tool";
        const settings = removeBackgroundSettingsSchema.parse(data.settings ?? {});
        const targetFormat = standalone ? "png" : (settings.outputFormat ?? "png");
        await assertSingleFrameFor(oriented, targetFormat);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const edgeNote =
          settings.edgeRefine && settings.edgeRefine > 0
            ? ` Apply careful edge refinement (level ${settings.edgeRefine}/3) around hair and fine details.`
            : "";
        const decontamNote = settings.decontaminate
          ? " Remove background color spill from subject edges."
          : "";
        const prompt = `Remove the background completely and isolate the foreground subject on a fully transparent PNG background.${edgeNote}${decontamNote} Preserve the foreground subject's exact position, scale, colors, lighting, and every detail unchanged.`;

        ctx.report(20, "Removing background");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
            transparent: true,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const transparentResult = await sharp(edited)
          .resize(origW, origH, { fit: "fill" })
          .ensureAlpha()
          .png()
          .toBuffer();

        if (!standalone) {
          const fmt = (settings.outputFormat ?? "png") as BgOutputFormat;
          const composited = await applyEffects(transparentResult, singleFramePng, {
            backgroundType: settings.backgroundType,
            backgroundColor: settings.backgroundColor,
            gradientColor1: settings.gradientColor1,
            gradientColor2: settings.gradientColor2,
            gradientAngle: settings.gradientAngle,
            blurEnabled: settings.blurEnabled,
            blurIntensity: settings.blurIntensity,
            shadowEnabled: settings.shadowEnabled,
            shadowOpacity: settings.shadowOpacity,
            outputFormat: fmt,
          });
          return {
            buffer: composited,
            filename: `${base}_nobg.${fmt}`,
            contentType: BG_FORMAT_CONTENT_TYPES[fmt],
            resultPayload: {
              provider: "openai",
              generative: true,
            },
          };
        }

        // Cache original under uploads/<jobId>/<base>_original.png so Phase 2
        // (/remove-background/effects) can composite over it without re-running AI.
        const maskFilename = `${base}_mask.png`;
        await putObject(`uploads/${data.jobId}/${base}_original.png`, singleFramePng);
        const maskUrl = `/api/v1/download/${data.jobId}/${encodeURIComponent(maskFilename)}`;

        return {
          buffer: transparentResult,
          filename: maskFilename,
          contentType: "image/png",
          resultPayload: {
            maskUrl,
            filename: data.filename,
            model: config.imageModel,
            provider: "openai",
            generative: true,
          },
        };
      }

      case "background-replace": {
        const settings = backgroundReplaceSettingsSchema.parse(data.settings ?? {});
        await assertSingleFrameFor(oriented, settings.format);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const bgDesc =
          settings.backgroundType === "gradient" &&
          settings.gradientColor1 &&
          settings.gradientColor2
            ? `a smooth linear gradient from ${settings.gradientColor1} to ${settings.gradientColor2} at ${settings.gradientAngle} degrees`
            : `a solid uniform ${settings.color} color`;
        const featherNote =
          settings.feather > 0
            ? ` Softly feather the subject boundary edges (feather ${settings.feather}px) for a natural transition.`
            : "";
        const prompt = `Replace only the background with ${bgDesc}.${featherNote} Preserve the foreground subject, its exact position, size, lighting, colors, and all fine details completely unchanged.`;

        ctx.report(20, "Replacing background");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        const encoded = await encodeImageBuffer(resized, settings.format, 95, {
          losslessWebp: true,
        });
        return {
          buffer: encoded.buffer,
          filename: `${base}_bg.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            provider: "openai",
            generative: true,
          },
        };
      }

      case "blur-background": {
        const settings = blurBackgroundSettingsSchema.parse(data.settings ?? {});
        await assertSingleFrameFor(oriented, settings.format);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const strengthWord = buildBlurDescription(settings.intensity);
        const featherNote =
          settings.feather > 0
            ? ` Use a soft edge transition (feather ${settings.feather}px) around the subject.`
            : "";
        const prompt = `Apply a ${strengthWord} photographic Gaussian blur (intensity ${settings.intensity}/100) to the background only.${featherNote} Keep the foreground subject completely sharp, in focus, and unchanged in position, colors, and detail.`;

        ctx.report(20, "Blurring background");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        const encoded = await encodeImageBuffer(resized, settings.format, 95, {
          losslessWebp: true,
        });
        return {
          buffer: encoded.buffer,
          filename: `${base}_blurbg.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            provider: "openai",
            generative: true,
          },
        };
      }

      case "erase-object": {
        const settings = eraseObjectSettingsSchema.parse(data.settings ?? {});
        let targetFormat = settings.format as string;
        let quality = settings.quality;
        if (targetFormat === "auto") {
          const detected = await resolveOutputFormat(oriented, data.filename);
          targetFormat = detected.format === "jpeg" ? "jpg" : detected.format;
          quality = detected.quality ?? quality;
        }
        await assertSingleFrameFor(oriented, targetFormat);

        let maskBuffer: Buffer;
        try {
          maskBuffer = await getObjectBuffer(data.inputRefs[1]);
        } catch (err) {
          if (isStorageServiceFault(err)) throw normalizeS3ReadFault(err);
          throw err;
        }

        const apiSize = computeOpenAiImageSize(origW, origH);
        const [preparedPng, apiMaskPng] = await Promise.all([
          sharp(singleFramePng)
            .resize(apiSize.width, apiSize.height, { fit: "fill" })
            .png()
            .toBuffer(),
          buildOpenAiEraseMask(maskBuffer, apiSize.width, apiSize.height),
        ]);

        const qualityHint =
          settings.qualityMode === "hq"
            ? " Pay extra attention to seamless texture, lighting, and structural continuity."
            : "";
        const prompt = `Remove the object or blemish inside the transparent masked region and naturally fill the area with the surrounding background texture, lighting, and perspective.${qualityHint} Preserve every pixel outside the mask completely unchanged.`;

        ctx.report(20, "Erasing object");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            maskPng: apiMaskPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const composited = await compositeEraseResult(
          singleFramePng,
          edited,
          maskBuffer,
          origW,
          origH,
          hasAlpha,
        );
        const encoded = await encodeImageBuffer(composited, targetFormat, quality);
        return {
          buffer: encoded.buffer,
          filename: `${base}_erased.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            provider: "openai",
            generative: true,
          },
        };
      }

      case "ai-canvas-expand": {
        const settings = canvasExpandSettingsSchema.parse(data.settings ?? {});
        let targetFormat = settings.format as string;
        let quality = settings.quality;
        if (targetFormat === "auto") {
          const detected = await resolveOutputFormat(oriented, data.filename);
          targetFormat = detected.format === "jpeg" ? "jpg" : detected.format;
          quality = detected.quality ?? quality;
        }
        await assertSingleFrameFor(oriented, targetFormat);

        const targetW = origW + settings.extendLeft + settings.extendRight;
        const targetH = origH + settings.extendTop + settings.extendBottom;
        const apiSize = computeOpenAiImageSize(targetW, targetH);

        const { canvasPng, maskPng } = await buildCanvasExpandInputs(
          singleFramePng,
          origW,
          origH,
          {
            top: settings.extendTop,
            right: settings.extendRight,
            bottom: settings.extendBottom,
            left: settings.extendLeft,
          },
          apiSize.width,
          apiSize.height,
        );

        const directions: string[] = [];
        if (settings.extendTop > 0) directions.push(`${settings.extendTop}px to the top`);
        if (settings.extendRight > 0) directions.push(`${settings.extendRight}px to the right`);
        if (settings.extendBottom > 0) directions.push(`${settings.extendBottom}px to the bottom`);
        if (settings.extendLeft > 0) directions.push(`${settings.extendLeft}px to the left`);
        const dirText = directions.length > 0 ? directions.join(", ") : "around the edges";

        const prompt = `Outpaint and seamlessly expand the canvas by ${dirText} (target size ${targetW}x${targetH}). Fill only the transparent extended regions by naturally continuing the scene, lighting, textures, and perspective. Keep the original image region completely unchanged in its exact position.`;

        ctx.report(20, "Expanding canvas");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: canvasPng,
            maskPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        // Resize API result to exact target canvas size and composite original pixels back.
        const composited = await sharp(edited)
          .resize(targetW, targetH, { fit: "fill" })
          .composite([
            {
              input: singleFramePng,
              left: settings.extendLeft,
              top: settings.extendTop,
            },
          ])
          .png()
          .toBuffer();

        const encoded = await encodeImageBuffer(composited, targetFormat, quality);
        return {
          buffer: encoded.buffer,
          filename: `${base}_extended.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            provider: "openai",
            generative: true,
          },
        };
      }

      case "colorize": {
        const settings = colorizeSettingsSchema.parse(data.settings ?? {});
        const outputFormat = await resolveOutputFormat(oriented, data.filename);
        await assertSingleFrameFor(oriented, outputFormat.format);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const pct = Math.round(settings.intensity * 100);
        const satDesc =
          pct <= 40 ? "subtle, muted" : pct <= 75 ? "natural, balanced" : "rich, realistic";
        const prompt = `Colorize this black-and-white or grayscale photograph with ${satDesc} colors (colorization intensity ${pct}%). Preserve all original geometry, fine textures, typography, framing, and luminance completely unchanged.`;

        ctx.report(20, "Colorizing photo");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        let outputBuffer = resized;
        if (outputFormat.format !== "png") {
          outputBuffer = await sharp(resized)
            .toFormat(outputFormat.format, outputFormat.encoderOptions)
            .toBuffer();
        }
        const ext = outputFormat.format === "jpeg" ? "jpg" : outputFormat.format;
        return {
          buffer: outputBuffer,
          filename: `${base}_colorized.${ext}`,
          contentType: outputFormat.contentType,
          resultPayload: {
            width: origW,
            height: origH,
            method: config.imageModel,
            provider: "openai",
            generative: true,
          },
        };
      }

      case "upscale": {
        const settings = upscaleSettingsSchema.parse(data.settings ?? {});
        const scale = settings.scale;
        let targetFormat = settings.format;
        if (targetFormat === "auto") {
          const detected = await resolveOutputFormat(oriented, data.filename);
          targetFormat = detected.format === "jpeg" ? "jpg" : detected.format;
        }
        await assertSingleFrameFor(oriented, targetFormat);

        const targetW = Math.max(1, Math.round(origW * scale));
        const targetH = Math.max(1, Math.round(origH * scale));
        const inputSize = computeOpenAiImageSize(origW, origH);
        const apiSize = computeOpenAiImageSize(targetW, targetH);

        const preparedPng = await sharp(singleFramePng)
          .resize(inputSize.width, inputSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const faceNote = settings.faceEnhance
          ? " Enhance and sharpen facial details naturally while preserving identity."
          : "";
        const denoiseNote =
          settings.denoise > 0
            ? ` Reduce noise and compression artifacts (level ${settings.denoise}).`
            : "";
        const styleNote =
          settings.model && settings.model !== "auto"
            ? ` Optimize super-resolution for ${settings.model} imagery.`
            : "";
        const prompt = `Upscale this image by ${scale}x using detail-preserving super-resolution.${styleNote}${faceNote}${denoiseNote} Preserve all original composition, framing, colors, typography, and subject details faithfully without inventing new elements.`;

        ctx.report(20, "Upscaling image");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited)
          .resize(targetW, targetH, { fit: "fill", kernel: "lanczos3" })
          .png()
          .toBuffer();
        const encoded = await encodeImageBuffer(resized, targetFormat, settings.quality);
        return {
          buffer: encoded.buffer,
          filename: `${base}_${scale}x.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            width: targetW,
            height: targetH,
            method: config.imageModel,
            provider: "openai",
            generative: true,
          },
        };
      }

      case "enhance-faces": {
        const settings = enhanceFacesSettingsSchema.parse(data.settings ?? {});
        await assertSingleFrameFor(oriented, "png");

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const pct = Math.round(settings.strength * 100);
        const scope = settings.onlyCenterFace
          ? "only the primary central face"
          : "all visible faces";
        const prompt = `Restore and enhance facial clarity, sharpness, and natural skin texture on ${scope} with ${buildStrengthDescription(pct)} enhancement (strength ${pct}%). Preserve each person's exact identity, expression, pose, lighting, and age. Leave the background, clothing, hair framing, text, and everything outside the faces completely unchanged.`;

        ctx.report(20, "Enhancing faces");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        return {
          buffer: resized,
          filename: `${base}_enhanced.png`,
          contentType: "image/png",
          resultPayload: {
            facesDetected: 0,
            faces: [],
            model: config.imageModel,
            provider: "openai",
            generative: true,
          },
        };
      }

      case "noise-removal": {
        const settings = noiseRemovalSettingsSchema.parse(data.settings ?? {});
        const resolvedFormat =
          settings.format === "original"
            ? (await resolveOutputFormat(oriented, "")).format
            : settings.format;
        await assertSingleFrameFor(oriented, resolvedFormat);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const prompt = `Remove digital noise and film grain from this image (denoising strength ${settings.strength}/100, color noise reduction ${settings.colorNoise}/100, detail preservation ${settings.detailPreservation}/100). Preserve sharp edges, fine textures, text, colors, lighting, and all image content completely unchanged.`;

        ctx.report(20, "Removing noise");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        const encoded = await encodeImageBuffer(resized, resolvedFormat, settings.quality);
        return {
          buffer: encoded.buffer,
          filename: `${base}_denoised.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            provider: "openai",
            generative: true,
          },
        };
      }

      case "red-eye-removal": {
        const settings = redEyeSettingsSchema.parse(data.settings ?? {});
        let targetFormat: SharpFormat;
        if (settings.format === "jpg") {
          targetFormat = "jpeg";
        } else if (settings.format === "original") {
          targetFormat = (await resolveOutputFormat(oriented, "")).format;
        } else {
          targetFormat = settings.format;
        }
        await assertSingleFrameFor(oriented, targetFormat);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const prompt = `Detect and remove flash red-eye reflections from pupils (sensitivity ${settings.sensitivity}/100, correction strength ${settings.strength}/100), replacing red pupils with natural dark pupils while keeping natural eye catchlights. Do not alter anything else in the image; preserve faces, irises, skin, lighting, and background completely unchanged.`;

        ctx.report(20, "Removing red-eye");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        const output = outputFormatFor(targetFormat, settings.quality);
        let outBuffer: Buffer;
        if (targetFormat === "jxl") {
          outBuffer = await encodeJxl(resized, settings.quality);
        } else if (targetFormat === "png") {
          outBuffer = resized;
        } else {
          outBuffer = await sharp(resized).toFormat(targetFormat, output.encoderOptions).toBuffer();
        }
        return {
          buffer: outBuffer,
          filename: `${base}_redeye_fixed.${output.extension}`,
          contentType: output.contentType,
          resultPayload: {
            facesDetected: 0,
            eyesCorrected: 0,
            provider: "openai",
            generative: true,
          },
        };
      }

      case "restore-photo": {
        const settings = restorePhotoSettingsSchema.parse(data.settings ?? {});
        const outputFormat = await resolveOutputFormat(oriented, data.filename);
        await assertSingleFrameFor(oriented, outputFormat.format);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const tasks: string[] = [];
        const steps: string[] = [];
        if (settings.scratchRemoval) {
          tasks.push("repair scratches, dust specks, creases, tears, and surface stains");
          steps.push("scratch-removal");
        }
        if (settings.faceEnhancement) {
          tasks.push(
            `restore facial clarity and natural detail while preserving identity (fidelity ${Math.round(settings.fidelity * 100)}%)`,
          );
          steps.push("face-enhancement");
        }
        if (settings.denoise) {
          tasks.push(`reduce film grain and noise (strength ${settings.denoiseStrength}/100)`);
          steps.push("denoise");
        }
        if (settings.colorize) {
          tasks.push(
            `colorize the photograph with realistic natural colors (strength ${settings.colorizeStrength}/100)`,
          );
          steps.push("colorize");
        } else {
          tasks.push("preserve the original color tone or monochrome palette without recoloring");
        }
        const taskList = tasks.join("; ");
        const prompt = `Restore this photograph: ${taskList}. Preserve the original composition, framing, identities, text, and all undamaged areas faithfully.`;

        ctx.report(20, "Restoring photo");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited).resize(origW, origH, { fit: "fill" }).png().toBuffer();
        let outputBuffer = resized;
        if (outputFormat.format !== "png") {
          outputBuffer = await sharp(resized)
            .toFormat(outputFormat.format, outputFormat.encoderOptions)
            .toBuffer();
        }
        const ext = outputFormat.format === "jpeg" ? "jpg" : outputFormat.format;
        return {
          buffer: outputBuffer,
          filename: `${base}_restored.${ext}`,
          contentType: outputFormat.contentType,
          resultPayload: {
            width: origW,
            height: origH,
            steps,
            colorized: settings.colorize,
            provider: "openai",
            generative: true,
          },
        };
      }

      case "transparency-fixer": {
        const settings = transparencyFixerSettingsSchema.parse(data.settings ?? {});
        await assertSingleFrameFor(oriented, settings.outputFormat);

        const apiSize = computeOpenAiImageSize(origW, origH);
        const preparedPng = await sharp(singleFramePng)
          .resize(apiSize.width, apiSize.height, { fit: "fill" })
          .png()
          .toBuffer();

        const defringeNote =
          settings.defringe > 0
            ? ` Cleanly remove background halo and color fringe around subject edges (defringe ${settings.defringe}/100).`
            : "";
        const watermarkNote = settings.removeWatermark
          ? " Also cleanly remove any faint background watermark pattern."
          : "";
        const prompt = `Remove the fake checkerboard or solid transparency background completely and replace it with true PNG alpha transparency.${defringeNote}${watermarkNote} Keep the foreground subject, its colors, details, and exact coordinates completely unchanged.`;

        ctx.report(20, "Fixing transparency");
        const edited = await callOpenAiImageEdit(
          {
            imagePng: preparedPng,
            prompt,
            width: apiSize.width,
            height: apiSize.height,
            transparent: true,
          },
          ctx.signal,
        );

        ctx.report(85, "Finalizing image");
        const resized = await sharp(edited)
          .resize(origW, origH, { fit: "fill" })
          .ensureAlpha()
          .png()
          .toBuffer();
        const encoded = await encodeImageBuffer(resized, settings.outputFormat, 95, {
          losslessWebp: true,
        });
        return {
          buffer: encoded.buffer,
          filename: `${base}_fixed.${encoded.ext}`,
          contentType: encoded.contentType,
          resultPayload: {
            filename: data.filename,
            provider: "openai",
            generative: true,
          },
        };
      }

      default:
        throw new SafeError(`Unsupported OpenAI image tool: ${toolId}`, {
          kind: "bug",
          code: "UNSUPPORTED_OPENAI_IMAGE_TOOL",
        });
    }
  } catch (err) {
    const sizeErr = imageSizeLimitError(err);
    if (sizeErr) throw sizeErr;
    throw err;
  }
}
