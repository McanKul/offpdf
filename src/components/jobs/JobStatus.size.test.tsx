// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { sizes } = vi.hoisted(() => ({ sizes: new Map<string, number | Error | "pending">() }));

vi.mock("@/lib/tauriCommands", () => ({
  getFileInfo: async (path: string) => {
    const size = sizes.get(path);
    if (size === "pending") return new Promise<never>(() => {});
    if (size === undefined || size instanceof Error) throw size ?? new Error("not found");
    return { path, name: path, sizeBytes: size, pageCount: 1, isValidPdf: true };
  },
  openPath: async () => {},
  imageToPdf: async () => "/tmp/x.pdf",
  officeToPdf: async () => "/tmp/x.pdf",
}));

import { ToastProvider } from "@/components/ui/Toast";
import { JobStatus } from "./JobStatus";
import type { JobController } from "./useJob";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let live: { root: Root; container: HTMLDivElement } | null = null;

afterEach(() => {
  sizes.clear();
  if (!live) return;
  const { root, container } = live;
  live = null;
  act(() => {
    root.unmount();
  });
  container.remove();
});

function completedJob(outputPaths: string[], inputBytes: number): JobController {
  return {
    state: "completed",
    update: { jobId: "job-190", state: "completed", step: "Done", message: null },
    result: { jobId: "job-190", outputPaths, status: "ok" },
    error: null,
    meta: { tool: "compress", label: "Compress 1 file", inputBytes },
    isBusy: false,
    run: async () => {},
    cancel: () => {},
    reset: () => {},
  };
}

async function render(job: JobController): Promise<HTMLDivElement> {
  if (!live) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    live = { root: createRoot(container), container };
  }
  const { root, container } = live;
  await act(async () => {
    root.render(
      <ToastProvider>
        <JobStatus job={job} />
      </ToastProvider>,
    );
  });
  // Let the size lookups settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

describe("JobStatus size readout", () => {
  it("hides the size when the only lookup fails", async () => {
    sizes.set("/tmp/out.pdf", new Error("lookup failed"));
    const container = await render(completedJob(["/tmp/out.pdf"], 2000));
    expect(container.textContent).toContain("Done");
    expect(container.textContent).not.toContain("0 B");
    expect(container.textContent).not.toContain("smaller");
    // The file actions stay available.
    expect(container.textContent).toContain("Open output file");
  });

  it("hides the total when one of several lookups fails", async () => {
    sizes.set("/tmp/a.pdf", 1000);
    sizes.set("/tmp/b.pdf", new Error("lookup failed"));
    const container = await render(completedJob(["/tmp/a.pdf", "/tmp/b.pdf"], 2000));
    expect(container.textContent).toContain("2 files are ready.");
    expect(container.textContent).not.toContain("→");
    expect(container.textContent).not.toContain("smaller");
    expect(container.textContent).toContain("Open containing folder");
  });

  it("shows the savings when every size is known", async () => {
    sizes.set("/tmp/out.pdf", 1000);
    const container = await render(completedJob(["/tmp/out.pdf"], 2000));
    expect(container.textContent).toContain("50% smaller");
  });

  it("does not show the previous job's size while new sizes load", async () => {
    sizes.set("/tmp/first.pdf", 1000);
    sizes.set("/tmp/second.pdf", "pending");
    const first = await render(completedJob(["/tmp/first.pdf"], 2000));
    expect(first.textContent).toContain("50% smaller");
    const second = await render(completedJob(["/tmp/second.pdf"], 2000));
    expect(second.textContent).not.toContain("smaller");
    expect(second.textContent).not.toContain("→");
  });
});
