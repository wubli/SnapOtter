// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { en, TOOLS } from "@snapotter/shared";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useAuth = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-auth", () => ({ useAuth }));
vi.mock("@/components/layout/app-layout", () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { ToolCard } from "@/components/common/tool-card";
import { PrivacyPolicyPage } from "@/pages/privacy-policy-page";
import { ToolPage } from "@/pages/tool-page";
import { useSettingsStore } from "@/stores/settings-store";

function requireTool(id: string) {
  const tool = TOOLS.find((t) => t.id === id);
  if (!tool) throw new Error(`Missing tool ${id}`);
  return tool;
}

const removeBgTool = requireTool("remove-background");
const resizeTool = requireTool("resize");

beforeEach(() => {
  useAuth.mockReturnValue({
    loading: false,
    authEnabled: false,
    isAuthenticated: true,
    hasPermission: () => true,
  });
  useSettingsStore.setState({
    aiProvider: "openai",
    cloudOcrAvailable: false,
    cloudOcrDefault: false,
    openAiImageTools: ["remove-background"],
    deploymentDisabledTools: [],
    disabledTools: [],
    loaded: true,
    loadError: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Generative AI badge on ToolCard", () => {
  it("shows badge and tooltip for tools in openAiImageTools in openai mode", () => {
    render(
      <MemoryRouter>
        <ToolCard tool={removeBgTool} variant="descriptive" />
        <ToolCard tool={resizeTool} variant="compact" />
      </MemoryRouter>,
    );

    const badge = screen.getByTestId("generative-ai-badge-remove-background");
    expect(badge).toHaveTextContent(en.toolCard.generativeAiBadge);
    expect(badge).toHaveAttribute("title", en.toolCard.generativeAiTooltip);
    expect(screen.queryByTestId("generative-ai-badge-resize")).toBeNull();
  });

  it("hides badge in local mode even if openAiImageTools is populated", () => {
    useSettingsStore.setState({ aiProvider: "local" });
    render(
      <MemoryRouter>
        <ToolCard tool={removeBgTool} variant="descriptive" />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("generative-ai-badge-remove-background")).toBeNull();
  });
});

describe("Generative AI badge and notice on ToolPage", () => {
  it("shows badge and provider data-transfer notice on opted-in image tool pages", () => {
    render(
      <MemoryRouter initialEntries={["/image/remove-background"]}>
        <Routes>
          <Route path="/:section/:toolId" element={<ToolPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const badge = screen.getByTestId("generative-ai-badge");
    expect(badge).toHaveTextContent(en.toolCard.generativeAiBadge);
    expect(badge).toHaveAttribute("title", en.toolCard.generativeAiTooltip);
    expect(screen.getByTestId("ai-provider-notice")).toHaveTextContent(
      en.toolSettings.ocr.providerDataNotice,
    );
  });

  it("does not show badge or notice on non-generative tool pages", () => {
    render(
      <MemoryRouter initialEntries={["/image/resize"]}>
        <Routes>
          <Route path="/:section/:toolId" element={<ToolPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("generative-ai-badge")).toBeNull();
    expect(screen.queryByTestId("ai-provider-notice")).toBeNull();
  });
});

describe("PrivacyPolicyPage remote provider disclosures", () => {
  it("discloses Cloud OCR and opted-in image tools when enabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          aiProvider: "openai",
          cloudOcrAvailable: true,
          openAiImageTools: ["remove-background"],
        }),
      }),
    );

    render(
      <MemoryRouter>
        <PrivacyPolicyPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(en.privacyPolicy.openAiTranscription)).toBeInTheDocument();
    expect(screen.queryByText(/send audio to OpenAI/i)).not.toBeInTheDocument();
    expect(screen.getByText(en.privacyPolicy.openAiTranscription)).toHaveTextContent(
      /configured AI provider/,
    );
    expect(screen.getByText(en.privacyPolicy.openAiCloudOcr)).toBeInTheDocument();
    expect(screen.getByText(en.privacyPolicy.openAiImageTools)).toBeInTheDocument();
  });

  it("omits Cloud OCR and image tool disclosures when disabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          aiProvider: "openai",
          cloudOcrAvailable: false,
          openAiImageTools: [],
        }),
      }),
    );

    render(
      <MemoryRouter>
        <PrivacyPolicyPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(en.privacyPolicy.openAiTranscription)).toBeInTheDocument();
    expect(screen.queryByText(en.privacyPolicy.openAiCloudOcr)).toBeNull();
    expect(screen.queryByText(en.privacyPolicy.openAiImageTools)).toBeNull();
  });
});

describe("useSettingsStore AI provider fields and refetch", () => {
  it("loads cloudOcrAvailable, cloudOcrDefault, openAiImageTools and supports refetch", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          settings: {},
          aiProvider: "openai",
          deploymentDisabledTools: ["upscale"],
          cloudOcrAvailable: true,
          cloudOcrDefault: false,
          openAiImageTools: ["remove-background"],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          settings: {},
          aiProvider: "openai",
          deploymentDisabledTools: [],
          cloudOcrAvailable: true,
          cloudOcrDefault: true,
          openAiImageTools: ["remove-background", "upscale"],
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    useSettingsStore.setState({ loaded: false, loadError: false });
    await useSettingsStore.getState().fetch();

    expect(useSettingsStore.getState().cloudOcrAvailable).toBe(true);
    expect(useSettingsStore.getState().cloudOcrDefault).toBe(false);
    expect(useSettingsStore.getState().openAiImageTools).toEqual(["remove-background"]);

    await useSettingsStore.getState().refetch();

    await waitFor(() => {
      expect(useSettingsStore.getState().cloudOcrDefault).toBe(true);
      expect(useSettingsStore.getState().openAiImageTools).toEqual([
        "remove-background",
        "upscale",
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
