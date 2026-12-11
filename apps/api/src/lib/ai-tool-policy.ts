import { PYTHON_SIDECAR_TOOLS, REFERENCE_IMAGE_UNSUPPORTED_TOOLS } from "@snapotter/shared";
import { env } from "../config.js";
import {
  type AiProviderConfig,
  getAiProviderConfig,
  isOpenAiImageToolCandidate,
  resolveSelectedAiKey,
} from "./ai-provider-config.js";

const OPENAI_AUDIO_TOOLS = new Set(["transcribe-audio", "auto-subtitles"]);
const NATIVE_TOOLS = new Set(["smart-crop", "ocr", "ocr-pdf"]);

/**
 * Tools this deployment cannot run. With the remote provider, every tool that
 * needs local models is off unless the remote provider serves it: speech tools
 * need a mounted key, and image tools also need an admin to opt them in.
 */
export function resolveDeploymentDisabledTools(
  provider: "local" | "openai",
  hasKey: boolean,
  enabledImageTools: readonly string[] = [],
  imageFormat: AiProviderConfig["imageFormat"] = "openai-multipart",
): string[] {
  if (provider !== "openai") return [];
  const enabled = new Set(hasKey ? enabledImageTools : []);
  if (imageFormat === "openrouter-json") {
    for (const id of REFERENCE_IMAGE_UNSUPPORTED_TOOLS) enabled.delete(id);
  }
  const disabled = PYTHON_SIDECAR_TOOLS.filter(
    (id) => !OPENAI_AUDIO_TOOLS.has(id) && !NATIVE_TOOLS.has(id) && !enabled.has(id),
  );
  return hasKey ? disabled : [...disabled, ...OPENAI_AUDIO_TOOLS];
}

/**
 * Tools that can never run on this deployment, whatever an admin chooses at
 * runtime. Their routes are not registered at all.
 */
export function resolveStaticallyDisabledTools(provider: "local" | "openai"): string[] {
  if (provider !== "openai") return [];
  return PYTHON_SIDECAR_TOOLS.filter(
    (id) => !OPENAI_AUDIO_TOOLS.has(id) && !NATIVE_TOOLS.has(id) && !isOpenAiImageToolCandidate(id),
  );
}

function currentDisabled(config: AiProviderConfig = getAiProviderConfig()): string[] {
  return resolveDeploymentDisabledTools(
    env.AI_PROVIDER,
    resolveSelectedAiKey(config) !== null,
    config.imageTools,
    config.imageFormat,
  );
}

/** Current deployment-disabled tools; follows admin changes without a restart. */
export function getDeploymentDisabledTools(): string[] {
  return currentDisabled();
}

export function isDeploymentToolDisabled(toolId: string): boolean {
  return currentDisabled().includes(toolId);
}

/** True when the remote provider serves this tool right now. */
export function isOpenAiTool(toolId: string): boolean {
  if (env.AI_PROVIDER !== "openai") return false;
  if (!OPENAI_AUDIO_TOOLS.has(toolId) && !isOpenAiImageToolCandidate(toolId)) return false;
  return !isDeploymentToolDisabled(toolId);
}

/** True when an admin opted this image tool into the remote image editor and it is usable. */
export function isOpenAiImageTool(toolId: string): boolean {
  return isOpenAiImageToolCandidate(toolId) && isOpenAiTool(toolId);
}

/** True when the Cloud OCR tier is usable right now. */
export function isCloudOcrAvailable(): boolean {
  if (env.AI_PROVIDER !== "openai") return false;
  const config = getAiProviderConfig();
  return config.cloudOcr !== "off" && resolveSelectedAiKey(config) !== null;
}

/** True when an OCR request that names no quality should use Cloud OCR. */
export function isCloudOcrDefault(): boolean {
  return isCloudOcrAvailable() && getAiProviderConfig().cloudOcr === "default";
}

/** Image tools the remote image editor serves right now; the UI marks them as generative. */
export function getOpenAiImageTools(): string[] {
  if (env.AI_PROVIDER !== "openai") return [];
  const disabled = new Set(currentDisabled());
  return getAiProviderConfig().imageTools.filter((id) => !disabled.has(id));
}
