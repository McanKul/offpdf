// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/Toast";
import { diffPages, pickPdfFile } from "@/lib/tauriCommands";
import { ComparePage } from "./ComparePage";

vi.mock("@/lib/tauriCommands", () => ({
  pickPdfFile: vi.fn(),
  getFileInfo: async (path: string) => ({
    path, name: path, sizeBytes: 1000, pageCount: 1, isValidPdf: true,
  }),
  renderThumbnails: async () => [],
  diffPages: vi.fn(),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ComparePage difference caption", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.mocked(pickPdfFile).mockReset();
    vi.mocked(diffPages).mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it.each([
    [0, "No visual difference detected"],
    [0.000001, "<0.01% of the page changed"],
    [0.001, "<0.01% of the page changed"],
    [0.005, "<0.01% of the page changed"],
    [0.009, "<0.01% of the page changed"],
    [0.009999, "<0.01% of the page changed"],
    [0.01, "0.01% of the page changed"],
    [0.011, "0.01% of the page changed"],
    [12.345, "12.35% of the page changed"],
    [100, "100.00% of the page changed"],
  ])("labels %s%% changed pixels accurately", async (changedPercent, expected) => {
    vi.mocked(pickPdfFile).mockResolvedValueOnce("a.pdf").mockResolvedValueOnce("b.pdf");
    vi.mocked(diffPages).mockResolvedValue({ changedPercent, dataUrl: "data:image/png;base64," });
    await act(async () => root.render(
      <MemoryRouter><ToastProvider><ComparePage /></ToastProvider></MemoryRouter>,
    ));
    const picks = host.querySelectorAll<HTMLButtonElement>(".cmp-pick");
    await act(async () => picks[0].click());
    await act(async () => picks[1].click());
    const toggle = [...host.querySelectorAll("button")].find((button) => button.textContent === "Differences");
    expect(toggle).toBeDefined();
    await act(async () => toggle!.click());

    expect(diffPages).toHaveBeenCalledWith("a.pdf", 1, "b.pdf", 1, 1100);
    expect(host.querySelector(".cmp-legend")?.parentElement?.textContent).toContain(expected);
    expect(host.querySelector(".cmp-stage img")).not.toBeNull();
  });
});
