// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { en } from "@snapotter/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiGet = vi.hoisted(() => vi.fn());
const apiPost = vi.hoisted(() => vi.fn());
const apiPut = vi.hoisted(() => vi.fn());
const useAuth = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", async (importOriginal) => {
  const actual: Record<string, unknown> = await importOriginal();
  return { ...actual, apiGet, apiPost, apiPut };
});

vi.mock("@/hooks/use-auth", () => ({ useAuth }));

vi.mock("@/components/settings/two-factor-settings", () => ({
  TwoFactorSettings: () => null,
}));

import { type AdminAiResponse, AiProviderSection } from "@/components/settings/ai-provider-section";
import { SettingsDialog } from "@/components/settings/settings-dialog";
import { ApiError } from "@/lib/api";
import { useSettingsStore } from "@/stores/settings-store";

const BASE_RESPONSE: AdminAiResponse = {
  provider: "openai",
  config: {
    baseUrl: "https://api.openai.com/v1",
    keyName: "primary",
    transcriptionModel: "gpt-transcribe",
    visionModel: "gpt-6.2-sol",
    imageModel: "gpt-image-2.6-sunburst",
    imageQuality: "medium",
    cloudOcr: "optional",
    imageTools: ["remove-background"],
  },
  defaults: {
    baseUrl: "https://api.openai.com/v1",
    keyName: "",
    transcriptionModel: "gpt-transcribe",
    visionModel: "gpt-6.2-sol",
    imageModel: "gpt-image-2.6-sunburst",
    imageQuality: "medium",
    cloudOcr: "off",
    imageTools: [],
  },
  keyNames: ["primary", "backup"],
  activeKeyName: "primary",
  imageToolCandidates: ["remove-background", "upscale"],
};

function mockAuth(permissions: string[]) {
  const set = new Set(permissions);
  useAuth.mockReturnValue({
    loading: false,
    authEnabled: true,
    isAuthenticated: true,
    mustChangePassword: false,
    username: "admin",
    role: "admin",
    permissions,
    hasPermission: (p: string) => set.has(p),
    hasLocalPassword: true,
    totpEnabled: false,
  });
}

beforeEach(() => {
  useSettingsStore.setState({
    aiProvider: "openai",
    cloudOcrAvailable: false,
    cloudOcrDefault: false,
    openAiImageTools: [],
    loaded: true,
    loadError: false,
  });
  mockAuth(["settings:read", "settings:write", "features:manage"]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  apiGet.mockReset();
  apiPost.mockReset();
  apiPut.mockReset();
  useAuth.mockReset();
});

describe("SettingsDialog AI Provider nav gating", () => {
  it("shows AI Provider and hides AI Features when aiProvider is openai and user has settings:write", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/auth/session")) {
        return { user: { id: 1, username: "alice", role: "admin" } };
      }
      if (path.startsWith("/v1/preferences")) return { preferences: {} };
      return {};
    });

    render(<SettingsDialog open onClose={() => {}} />);
    await screen.findByText("alice");

    expect(screen.getByRole("button", { name: en.settings.nav.aiProvider })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.settings.nav.aiFeatures })).toBeNull();
  });

  it("hides AI Provider when user lacks settings:write or aiProvider is local", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/auth/session")) {
        return { user: { id: 1, username: "viewer", role: "user" } };
      }
      if (path.startsWith("/v1/preferences")) return { preferences: {} };
      return {};
    });

    mockAuth(["settings:read"]);
    const { unmount } = render(<SettingsDialog open onClose={() => {}} />);
    await screen.findByText("viewer");
    expect(screen.queryByRole("button", { name: en.settings.nav.aiProvider })).toBeNull();
    unmount();

    useSettingsStore.setState({ aiProvider: "local" });
    mockAuth(["settings:read", "settings:write", "features:manage"]);
    render(<SettingsDialog open onClose={() => {}} />);
    await screen.findByText("viewer");
    expect(screen.queryByRole("button", { name: en.settings.nav.aiProvider })).toBeNull();
    expect(screen.getByRole("button", { name: en.settings.nav.aiFeatures })).toBeInTheDocument();
  });
});

describe("AiProviderSection", () => {
  it("loads config and shows a warning when no keys are mounted", async () => {
    apiGet.mockResolvedValue({
      ...BASE_RESPONSE,
      keyNames: [],
      activeKeyName: null,
      config: { ...BASE_RESPONSE.config, keyName: "" },
    });

    render(<AiProviderSection />);

    expect(await screen.findByDisplayValue("https://api.openai.com/v1")).toBeInTheDocument();
    expect(screen.getByText(en.settings.aiProvider.noKeysWarning)).toBeInTheDocument();
    expect(screen.getByText(en.settings.aiProvider.imageToolsWarning)).toBeInTheDocument();
    expect(screen.getByLabelText(en.tools["remove-background"].name)).toBeChecked();
    expect(screen.getByLabelText(en.tools.upscale.name)).not.toBeChecked();
  });

  it("refreshes models using unsaved baseUrl and keyName and populates model selects", async () => {
    apiGet.mockResolvedValue(BASE_RESPONSE);
    apiPost.mockResolvedValue({ models: ["gpt-transcribe", "custom-vision-v2", "img-edit-1"] });

    render(<AiProviderSection />);
    const baseUrlInput = await screen.findByLabelText(en.settings.aiProvider.baseUrlLabel);
    fireEvent.change(baseUrlInput, { target: { value: "https://proxy.example.com/v1" } });

    const keySelect = screen.getByLabelText(en.settings.aiProvider.apiKeyLabel);
    fireEvent.change(keySelect, { target: { value: "backup" } });

    fireEvent.click(screen.getByRole("button", { name: en.settings.aiProvider.refreshModels }));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/v1/admin/ai/models", {
        baseUrl: "https://proxy.example.com/v1",
        keyName: "backup",
      });
    });

    const visionSelect = await screen.findByTestId("ai-vision-model-select");
    fireEvent.change(visionSelect, { target: { value: "custom-vision-v2" } });
    expect(screen.getByLabelText(en.settings.aiProvider.visionModelLabel)).toHaveValue(
      "custom-vision-v2",
    );
  });

  it("keeps free-text model inputs working when model listing fails", async () => {
    apiGet.mockResolvedValue(BASE_RESPONSE);
    apiPost.mockRejectedValue(
      new ApiError("Provider error", 502, "AI_PROVIDER_ERROR", {
        error: "HTTP 404",
        code: "AI_PROVIDER_ERROR",
      }),
    );

    render(<AiProviderSection />);
    await screen.findByLabelText(en.settings.aiProvider.baseUrlLabel);

    fireEvent.click(screen.getByRole("button", { name: en.settings.aiProvider.refreshModels }));

    expect(await screen.findByText(en.settings.aiProvider.modelsLoadFailed)).toBeInTheDocument();

    const imageInput = screen.getByLabelText(en.settings.aiProvider.imageModelLabel);
    fireEvent.change(imageInput, { target: { value: "my-custom-image-model" } });
    expect(imageInput).toHaveValue("my-custom-image-model");
  });

  it("saves the full config payload and refetches settings store", async () => {
    apiGet.mockResolvedValue(BASE_RESPONSE);
    const savedResponse: AdminAiResponse = {
      ...BASE_RESPONSE,
      config: {
        ...BASE_RESPONSE.config,
        imageQuality: "high",
        cloudOcr: "default",
        imageTools: ["remove-background", "upscale"],
      },
    };
    apiPut.mockResolvedValue(savedResponse);
    const refetchSpy = vi.spyOn(useSettingsStore.getState(), "refetch").mockResolvedValue();

    render(<AiProviderSection />);
    await screen.findByLabelText(en.settings.aiProvider.baseUrlLabel);

    fireEvent.change(screen.getByLabelText(en.settings.aiProvider.imageQualityLabel), {
      target: { value: "high" },
    });
    fireEvent.change(screen.getByLabelText(en.settings.aiProvider.cloudOcrLabel), {
      target: { value: "default" },
    });
    fireEvent.click(screen.getByLabelText(en.tools.upscale.name));

    fireEvent.click(screen.getByRole("button", { name: en.settings.aiProvider.saveButton }));

    await waitFor(() => {
      expect(apiPut).toHaveBeenCalledWith("/v1/admin/ai", savedResponse.config);
    });
    expect(await screen.findByText(en.settings.aiProvider.saveSuccess)).toBeInTheDocument();
    expect(refetchSpy).toHaveBeenCalledTimes(1);
  });

  it("shows server validation error on 400 VALIDATION_ERROR and supports reset to defaults", async () => {
    apiGet.mockResolvedValue(BASE_RESPONSE);
    apiPut.mockRejectedValue(
      new ApiError("Validation failed", 400, "VALIDATION_ERROR", {
        error: "Invalid AI provider settings",
        code: "VALIDATION_ERROR",
        details: [
          {
            path: ["baseUrl"],
            message: "Use an https:// URL without credentials, query or fragment",
          },
        ],
      }),
    );

    const onDirtyChange = vi.fn();
    render(<AiProviderSection onDirtyChange={onDirtyChange} />);
    const baseUrlInput = await screen.findByLabelText(en.settings.aiProvider.baseUrlLabel);

    fireEvent.change(baseUrlInput, { target: { value: "http://insecure.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: en.settings.aiProvider.saveButton }));

    expect(
      await screen.findByText("Use an https:// URL without credentials, query or fragment"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: en.settings.aiProvider.resetDefaults }));
    expect(baseUrlInput).toHaveValue("https://api.openai.com/v1");
    expect(screen.getByLabelText(en.settings.aiProvider.cloudOcrLabel)).toHaveValue("off");
    expect(screen.getByLabelText(en.tools["remove-background"].name)).not.toBeChecked();
    expect(onDirtyChange).toHaveBeenCalledWith(true);
  });
});
