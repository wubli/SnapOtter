import { REFERENCE_IMAGE_UNSUPPORTED_TOOLS, TOOLS } from "@snapotter/shared";
import { AlertTriangle, Loader2, RefreshCw, RotateCcw, X } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "@/contexts/i18n-context";
import { ApiError, apiErrorMessage, apiGet, apiPost, apiPut, parseApiError } from "@/lib/api";
import { getToolName } from "@/lib/tool-i18n";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settings-store";

export type AiImageQuality = "low" | "medium" | "high";
export type AiCloudOcrMode = "off" | "optional" | "default";

export interface AiProviderConfig {
  imageFormat: "openai-multipart" | "openrouter-json";
  imagePath: string;
  imageModelsPath: string;
  modelsPath: string;
  visionPath: string;
  transcriptionPath: string;
  baseUrl: string;
  keyName: string;
  transcriptionModel: string;
  visionModel: string;
  imageModel: string;
  imageQuality: AiImageQuality;
  cloudOcr: AiCloudOcrMode;
  imageTools: string[];
}

export interface AdminAiResponse {
  provider: "local" | "openai";
  config: AiProviderConfig;
  defaults: AiProviderConfig;
  keyNames: string[];
  activeKeyName: string | null;
  imageToolCandidates: string[];
}

export interface AiProviderSectionProps {
  onDirtyChange?: (dirty: boolean) => void;
  saveHandlerRef?: RefObject<(() => Promise<boolean>) | null>;
}

const CUSTOM_MODEL_SENTINEL = "__custom__";

const PATH_FIELDS = [
  "imagePath",
  "imageModelsPath",
  "modelsPath",
  "visionPath",
  "transcriptionPath",
] as const;

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

function configsEqual(a: AiProviderConfig, b: AiProviderConfig): boolean {
  return (
    a.baseUrl === b.baseUrl &&
    a.imageFormat === b.imageFormat &&
    PATH_FIELDS.every((field) => a[field] === b[field]) &&
    a.keyName === b.keyName &&
    a.transcriptionModel === b.transcriptionModel &&
    a.visionModel === b.visionModel &&
    a.imageModel === b.imageModel &&
    a.imageQuality === b.imageQuality &&
    a.cloudOcr === b.cloudOcr &&
    sameStringSet(a.imageTools, b.imageTools)
  );
}

function extractBaseUrlError(body: Record<string, unknown>): string | null {
  const details = body.details;
  if (Array.isArray(details)) {
    for (const item of details) {
      if (typeof item === "string" && item.toLowerCase().includes("baseurl")) {
        return item;
      }
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        const path = Array.isArray(record.path)
          ? record.path.join(".")
          : typeof record.path === "string"
            ? record.path
            : "";
        if (path === "baseUrl" && typeof record.message === "string" && record.message) {
          return record.message;
        }
      }
    }
  }
  if (typeof body.error === "string" && body.error.toLowerCase().includes("https://")) {
    return body.error;
  }
  return null;
}

function ModelField({
  id,
  label,
  value,
  models,
  customOptionLabel,
  modelsHeading,
  hint,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  models: string[];
  customOptionLabel: string;
  modelsHeading: string;
  hint?: ReactNode;
  onChange: (next: string) => void;
}) {
  const selectValue = models.includes(value) ? value : CUSTOM_MODEL_SENTINEL;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium text-foreground">
        {label}
      </label>
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-2">
        {models.length > 0 && (
          <select
            data-testid={`${id}-select`}
            aria-label={`${label} (${modelsHeading})`}
            value={selectValue}
            onChange={(e) => {
              if (e.target.value !== CUSTOM_MODEL_SENTINEL) {
                onChange(e.target.value);
              }
            }}
            className="sm:w-1/2 px-3 py-1.5 rounded-lg border border-border bg-background text-sm text-foreground"
          >
            <option value={CUSTOM_MODEL_SENTINEL}>{customOptionLabel}</option>
            {models.map((modelId) => (
              <option key={modelId} value={modelId}>
                {modelId}
              </option>
            ))}
          </select>
        )}
        <input
          id={id}
          aria-describedby={hint ? `${id}-hint` : undefined}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="flex-1 px-3 py-1.5 rounded-lg border border-border bg-background text-sm text-foreground font-mono"
        />
      </div>
    </div>
  );
}

function ModelCatalog({
  draft,
  kind,
  disabled,
  children,
}: {
  draft: AiProviderConfig;
  kind: "general" | "image";
  disabled: boolean;
  children: (models: string[]) => ReactNode;
}) {
  const tp = useTranslation().t.settings.aiProvider;
  const [models, setModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const image = kind === "image";
  const refreshLabel = image ? tp.refreshImageModels : tp.refreshModels;
  async function refresh() {
    if (disabled) return;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const res = await apiPost<{ models: string[] }>("/v1/admin/ai/models", {
        baseUrl: draft.baseUrl,
        keyName: draft.keyName,
        kind,
        imageFormat: draft.imageFormat,
        ...(image ? { imageModelsPath: draft.imageModelsPath } : { modelsPath: draft.modelsPath }),
      });
      setModels(Array.isArray(res.models) ? res.models : []);
    } catch (err) {
      const msg =
        err instanceof ApiError && err.code === "VALIDATION_ERROR"
          ? parseApiError(err.body, err.status, tp.modelsLoadFailed)
          : null;
      setModelsError(typeof msg === "string" ? msg : tp.modelsLoadFailed);
    } finally {
      setModelsLoading(false);
    }
  }
  return (
    <div className="space-y-3 pt-2 border-t border-border">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{image ? tp.imageModels : tp.modelsHeading}</h4>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={disabled || modelsLoading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium text-foreground hover:bg-muted transition-colors disabled:opacity-50"
        >
          {modelsLoading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {modelsLoading ? tp.refreshingModels : refreshLabel}
        </button>
      </div>
      {modelsError && (
        <p role="alert" className="text-xs text-amber-800 dark:text-amber-300">
          {modelsError}
        </p>
      )}
      {children(models)}
    </div>
  );
}

export function AiProviderSection({ onDirtyChange, saveHandlerRef }: AiProviderSectionProps = {}) {
  const { t } = useTranslation();
  const tp = t.settings.aiProvider;
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState<AiProviderConfig | null>(null);
  const originalRef = useRef<AiProviderConfig | null>(null);
  const [defaults, setDefaults] = useState<AiProviderConfig | null>(null);
  const [keyNames, setKeyNames] = useState<string[]>([]);
  const [imageToolCandidates, setImageToolCandidates] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [baseUrlError, setBaseUrlError] = useState<string | null>(null);

  const applyResponse = useCallback((data: AdminAiResponse) => {
    const nextConfig: AiProviderConfig = {
      ...data.config,
      imageTools: [...data.config.imageTools],
    };
    setDraft(nextConfig);
    originalRef.current = nextConfig;
    setDefaults({
      ...data.defaults,
      imageTools: [...data.defaults.imageTools],
    });
    setKeyNames(data.keyNames);
    setImageToolCandidates(data.imageToolCandidates);
    setLoadFailed(false);
  }, []);

  const loadConfig = useCallback(() => {
    setLoading(true);
    setLoadFailed(false);
    apiGet<AdminAiResponse>("/v1/admin/ai")
      .then((data) => {
        applyResponse(data);
      })
      .catch(() => {
        setLoadFailed(true);
      })
      .finally(() => {
        setLoading(false);
      });
  }, [applyResponse]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  const updateDraft = useCallback(
    <K extends keyof AiProviderConfig>(key: K, value: AiProviderConfig[K]) => {
      setSaveMsg((prev) => (prev?.type === "success" ? null : prev));
      if (key === "baseUrl") setBaseUrlError(null);
      setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
    },
    [],
  );

  const toggleImageTool = useCallback((toolId: string) => {
    setSaveMsg((prev) => (prev?.type === "success" ? null : prev));
    setDraft((prev) => {
      if (!prev) return prev;
      const next = prev.imageTools.includes(toolId)
        ? prev.imageTools.filter((id) => id !== toolId)
        : [...prev.imageTools, toolId];
      return { ...prev, imageTools: next };
    });
  }, []);

  const isJson = draft?.imageFormat === "openrouter-json";
  const missingKey = isJson && !keyNames.includes(draft.keyName);

  const handleResetDefaults = useCallback(() => {
    if (!defaults) return;
    setSaveMsg(null);
    setBaseUrlError(null);
    setDraft({
      ...defaults,
      imageTools: [...defaults.imageTools],
    });
  }, [defaults]);

  const handleSave = useCallback(async () => {
    if (!draft || missingKey) return false;
    setSaving(true);
    setSaveMsg(null);
    setBaseUrlError(null);
    try {
      const data = await apiPut<AdminAiResponse>("/v1/admin/ai", draft);
      applyResponse(data);
      setSaveMsg({ type: "success", text: tp.saveSuccess });
      await useSettingsStore.getState().refetch();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === "VALIDATION_ERROR") {
        const urlErr = extractBaseUrlError(err.body);
        if (urlErr) setBaseUrlError(urlErr);
        const parsed = parseApiError(err.body, err.status, tp.saveFailed);
        setSaveMsg({
          type: "error",
          text: typeof parsed === "string" ? parsed : tp.saveFailed,
        });
      } else {
        setSaveMsg({
          type: "error",
          text: apiErrorMessage(t, err, {}, tp.saveFailed),
        });
      }
      return false;
    } finally {
      setSaving(false);
    }
  }, [applyResponse, draft, missingKey, t, tp.saveFailed, tp.saveSuccess]);

  const dirty = Boolean(draft && originalRef.current && !configsEqual(originalRef.current, draft));

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  useEffect(() => {
    if (!saveHandlerRef) return;
    saveHandlerRef.current = handleSave;
    return () => {
      if (saveHandlerRef.current === handleSave) saveHandlerRef.current = null;
    };
  }, [handleSave, saveHandlerRef]);

  const toolNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const tool of TOOLS) {
      map.set(tool.id, tool.name);
    }
    return map;
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (loadFailed || !draft) {
    return (
      <div role="alert" className="px-4 py-8 text-center space-y-3">
        <p className="text-sm text-destructive">{tp.loadFailed}</p>
        <button
          type="button"
          onClick={loadConfig}
          className="px-3 py-1.5 rounded-lg border border-border text-sm text-foreground hover:bg-muted transition-colors"
        >
          {t.common.retry}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold text-foreground">{tp.heading}</h3>
        <p className="text-sm text-muted-foreground mt-1">{tp.description}</p>
      </div>

      {keyNames.length === 0 && (
        <div
          role="alert"
          className="flex items-start gap-2.5 px-4 py-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-sm text-amber-800 dark:text-amber-300"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{tp.noKeysWarning}</span>
        </div>
      )}

      <div className="space-y-1.5">
        <button
          type="button"
          className="rounded-lg border border-border px-3 py-2 text-sm font-medium hover:bg-muted"
          disabled={saving || !defaults}
          onClick={() => {
            if (!defaults) return;
            setBaseUrlError(null);
            setSaveMsg(null);
            setDraft({
              ...draft,
              baseUrl: "https://openrouter.ai/api/v1",
              keyName: keyNames.includes("openrouter") ? "openrouter" : "",
              imageFormat: "openrouter-json",
              imageModel: "openai/gpt-image-2",
              transcriptionModel:
                !draft.transcriptionModel.trim() ||
                draft.transcriptionModel === defaults.transcriptionModel
                  ? "openai/gpt-transcribe"
                  : draft.transcriptionModel,
              imagePath: "/images",
              imageModelsPath: "/images/models",
              modelsPath: defaults.modelsPath,
              visionPath: defaults.visionPath,
              transcriptionPath: defaults.transcriptionPath,
            });
          }}
        >
          {tp.openRouterPreset}
        </button>
        <p className="text-xs text-muted-foreground">{tp.sharedEndpointHint}</p>
      </div>

      {/* Base URL */}
      <div className="space-y-1.5">
        <label htmlFor="ai-base-url" className="block text-sm font-medium text-foreground">
          {tp.baseUrlLabel}
        </label>
        <p className="text-xs text-muted-foreground">{tp.baseUrlDescription}</p>
        <input
          id="ai-base-url"
          type="url"
          value={draft.baseUrl}
          placeholder={tp.baseUrlPlaceholder}
          aria-invalid={Boolean(baseUrlError)}
          onChange={(e) => updateDraft("baseUrl", e.target.value)}
          className={cn(
            "w-full px-3 py-1.5 rounded-lg border bg-background text-sm text-foreground font-mono",
            baseUrlError ? "border-destructive" : "border-border",
          )}
        />
        {baseUrlError && (
          <p role="alert" className="text-xs text-destructive">
            {baseUrlError}
          </p>
        )}
      </div>

      {/* API Key */}
      <div className="space-y-1.5">
        <label htmlFor="ai-key-name" className="block text-sm font-medium text-foreground">
          {tp.apiKeyLabel}
        </label>
        <p id="ai-key-help" className="text-xs text-muted-foreground">
          {missingKey ? tp.keyRequired : tp.apiKeyDescription}
        </p>
        <select
          id="ai-key-name"
          aria-describedby="ai-key-help"
          required={isJson}
          value={draft.keyName}
          onChange={(e) => updateDraft("keyName", e.target.value)}
          className="w-full sm:w-auto min-w-[220px] px-3 py-1.5 rounded-lg border border-border bg-background text-sm text-foreground"
        >
          <option value="">{isJson ? tp.selectKey : tp.apiKeyDefault}</option>
          {keyNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>

      <div className="space-y-1.5">
        <label htmlFor="ai-image-format" className="block text-sm font-medium">
          {tp.imageFormat}
        </label>
        <select
          id="ai-image-format"
          value={draft.imageFormat}
          className="rounded-lg border border-border bg-background px-3 py-1.5 text-sm"
          onChange={(e) =>
            updateDraft(
              "imageFormat",
              e.target.value === "openrouter-json" ? "openrouter-json" : "openai-multipart",
            )
          }
        >
          <option value="openai-multipart">OpenAI (multipart)</option>
          <option value="openrouter-json">OpenRouter (JSON)</option>
        </select>
        {isJson && <p className="text-xs text-muted-foreground">{tp.jsonLimits}</p>}
      </div>
      <details className="rounded-lg border border-border px-4 py-3">
        <summary className="cursor-pointer text-sm font-medium">{tp.endpoints}</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {PATH_FIELDS.map((field) => (
            <div key={field} className="space-y-1.5">
              <label htmlFor={`ai-${field}`} className="block text-sm font-medium">
                {tp[field]}
              </label>
              <input
                id={`ai-${field}`}
                name={field}
                value={draft[field]}
                dir="ltr"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="none"
                onChange={(e) => updateDraft(field, e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm font-mono"
              />
            </div>
          ))}
        </div>
      </details>

      <ModelCatalog
        key={JSON.stringify([draft.baseUrl, draft.keyName, draft.imageFormat, draft.modelsPath])}
        draft={draft}
        kind="general"
        disabled={missingKey}
      >
        {(models) => (
          <>
            <ModelField
              id="ai-transcription-model"
              label={tp.transcriptionModelLabel}
              value={draft.transcriptionModel}
              models={isJson ? [] : models}
              hint={
                isJson && (
                  <a
                    className="underline underline-offset-2"
                    href="https://openrouter.ai/api/v1/audio/transcriptions/models"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {tp.transcriptionCatalogHint}
                  </a>
                )
              }
              customOptionLabel={tp.customModelOption}
              modelsHeading={tp.modelsHeading}
              onChange={(next) => updateDraft("transcriptionModel", next)}
            />
            <ModelField
              id="ai-vision-model"
              label={tp.visionModelLabel}
              value={draft.visionModel}
              models={models}
              customOptionLabel={tp.customModelOption}
              modelsHeading={tp.modelsHeading}
              onChange={(next) => updateDraft("visionModel", next)}
            />
          </>
        )}
      </ModelCatalog>
      <ModelCatalog
        key={JSON.stringify([
          "image",
          draft.baseUrl,
          draft.keyName,
          draft.imageFormat,
          draft.imageModelsPath,
        ])}
        draft={draft}
        kind="image"
        disabled={missingKey}
      >
        {(models) => (
          <ModelField
            id="ai-image-model"
            label={tp.imageModelLabel}
            value={draft.imageModel}
            models={models}
            customOptionLabel={tp.customModelOption}
            modelsHeading={tp.modelsHeading}
            onChange={(next) => updateDraft("imageModel", next)}
          />
        )}
      </ModelCatalog>

      {/* Image quality & Cloud OCR */}
      <div className="space-y-4 pt-2 border-t border-border">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <label htmlFor="ai-image-quality" className="block text-sm font-medium text-foreground">
              {tp.imageQualityLabel}
            </label>
            <p className="text-xs text-muted-foreground">
              {isJson ? tp.jsonQuality : tp.imageQualityDescription}
            </p>
          </div>
          <select
            id="ai-image-quality"
            disabled={isJson}
            value={draft.imageQuality}
            onChange={(e) => {
              const val = e.target.value;
              if (val === "low" || val === "medium" || val === "high") {
                updateDraft("imageQuality", val);
              }
            }}
            className="px-3 py-1.5 rounded-lg border border-border bg-background text-sm text-foreground shrink-0"
          >
            <option value="low">{tp.imageQualityLow}</option>
            <option value="medium">{tp.imageQualityMedium}</option>
            <option value="high">{tp.imageQualityHigh}</option>
          </select>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <label htmlFor="ai-cloud-ocr" className="block text-sm font-medium text-foreground">
              {tp.cloudOcrLabel}
            </label>
            <p className="text-xs text-muted-foreground">{tp.cloudOcrDescription}</p>
          </div>
          <select
            id="ai-cloud-ocr"
            value={draft.cloudOcr}
            onChange={(e) => {
              const val = e.target.value;
              if (val === "off" || val === "optional" || val === "default") {
                updateDraft("cloudOcr", val);
              }
            }}
            className="px-3 py-1.5 rounded-lg border border-border bg-background text-sm text-foreground shrink-0"
          >
            <option value="off">{tp.cloudOcrOff}</option>
            <option value="optional">{tp.cloudOcrOptional}</option>
            <option value="default">{tp.cloudOcrDefault}</option>
          </select>
        </div>
      </div>

      {/* Generative image tools */}
      <div className="space-y-3 pt-2 border-t border-border">
        <h4 className="text-sm font-semibold text-foreground">{tp.imageToolsHeading}</h4>
        <div className="flex items-start gap-2.5 px-4 py-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{tp.imageToolsWarning}</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {imageToolCandidates.map((toolId) => {
            const label = getToolName(t, toolId, toolNames.get(toolId) ?? toolId);
            const unsupported = isJson && REFERENCE_IMAGE_UNSUPPORTED_TOOLS.has(toolId);
            const checked = !unsupported && draft.imageTools.includes(toolId);
            return (
              <label
                key={toolId}
                className="has-disabled:opacity-60 flex items-center gap-2.5 px-3 py-2 rounded-lg border border-border/60 hover:bg-muted/30 cursor-pointer text-sm text-foreground"
              >
                <input
                  type="checkbox"
                  disabled={unsupported}
                  checked={checked}
                  onChange={() => toggleImageTool(toolId)}
                  className="rounded border-border accent-primary"
                />
                <span className="truncate">{label}</span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Actions */}
      <div className="flex flex-wrap items-center gap-3 pt-2">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || missingKey}
          className="flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
          {tp.saveButton}
        </button>
        <button
          type="button"
          onClick={handleResetDefaults}
          disabled={saving || !defaults}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-sm text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          {tp.resetDefaults}
        </button>
        {saveMsg && (
          <span
            role={saveMsg.type === "error" ? "alert" : "status"}
            className={cn(
              "text-sm inline-flex items-center gap-1.5",
              saveMsg.type === "error" ? "text-destructive" : "text-success-ink",
            )}
          >
            {saveMsg.text}
            {saveMsg.type === "error" && (
              <button
                type="button"
                onClick={() => setSaveMsg(null)}
                aria-label={t.common.close}
                className="p-0.5 rounded hover:bg-destructive/10 text-destructive shrink-0"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </span>
        )}
      </div>
    </div>
  );
}
