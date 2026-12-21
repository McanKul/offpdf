// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/Toast";
import type { TextSources } from "@/features/edit-pdf/useTextSources";
import { makeRectObject, makeTextObject } from "@/lib/editor/editReducer";
import type { PageLayout } from "../PageSurface";
import type { EditSession } from "../useEditSession";
import type { SourceTextGuard } from "./SourceTextMode";

const info = { fingerprint: "fp", pageCount: 1, warnings: [] };
const sources: TextSources = {
  sources: { "/a.pdf": { status: "ready", info, error: null, stale: false } },
  ensure: async () => info, release() {}, markStale() {}, markError() {}, reopen: async () => info,
};
const layout: PageLayout = { cssWidth: 600, cssHeight: 400,
  geometry: { box: { x: 10, y: 20, w: 400, h: 600 }, pageIndex: 0, rotate: 90, userUnit: 2 } };
vi.mock("../PageSurface", async () => {
  const { useEffect } = await import("react");
  return { PageSurface: ({ onLayout }: { onLayout: (layout: PageLayout) => void }) => {
    useEffect(() => onLayout(layout), []);
    return <canvas />;
  } };
});
vi.mock("@/lib/tauriCommands", () => ({
  pagePdf: vi.fn(async () => "JVBERg=="), listPdfAnnots: vi.fn(async () => []),
  inspectTextPage: vi.fn(async () => ({ ...info, pageIndex: 0, runs: [], images: [], fonts: [], pageReason: null })),
  previewTextEdits: vi.fn(),
}));
const { PdfEditorCanvas } = await import("../PdfEditorCanvas");
const { useEditSession } = await import("../useEditSession");
const { previewTextEdits } = await import("@/lib/tauriCommands");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const guardRef = { current: null as SourceTextGuard | null };
const first = makeRectObject("a", 0, { x: 110, y: 200, w: 30, h: 20 });
const second = makeTextObject("b", 0, { x: 200, y: 240, w: 65, h: 20 });
let host: HTMLDivElement, root: Root, session: EditSession;
function Harness() {
  session = useEditSession(["a"]);
  return <ToastProvider>
    <PdfEditorCanvas sourcePath="/a.pdf" sourcePage={1} pageIndex={0} pageCount={1} session={session}
      text={{ sources, fileName: "a.pdf", duplicatePage: false, guardRef }} />
  </ToastProvider>;
}
beforeEach(async () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});
const angle = () => host.querySelector<HTMLInputElement>('[aria-label="Rotate selection by degrees clockwise"]')!;
const right = () => host.querySelector<HTMLButtonElement>('[aria-label="Rotate selection right 90°"]')!;
function enter(value: string) {
  act(() => {
    const field = angle();
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function key(key: string, ctrlKey = false) {
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, ctrlKey })); });
}

describe("added selection inspector", () => {
  it("duplicates a rotated group from the toolbar without touching the original", () => {
    const group = { id: "g", members: ["added:a", "added:b"], pageIndex: 0 };
    act(() => session.addMany([first, second], [group]));
    act(() => right().click());
    const original = session.document;
    const duplicate = host.querySelector<HTMLButtonElement>('[aria-label="Duplicate"]')!;
    expect(duplicate.disabled).toBe(false);
    act(() => duplicate.click());
    expect(session.objects.slice(0, 2)).toEqual(original.objects);
    expect(session.objects.slice(2).map((o) => o.objectRotate)).toEqual([90, 90]);
    expect(session.document.groups?.[1].members).toEqual(session.selectedIds.map((id) => "added:" + id));
    expect(session.past).toHaveLength(3);
    key("z", true);
    expect(session.document).toEqual(original);
  });

  it("rotates a manual group in one edit and keeps keyboard Undo/Redo available", () => {
    const group = { id: "g", name: "Header", members: ["added:a", "added:b"], pageIndex: 0 };
    act(() => session.addMany([first, second], [group]));
    const before = session.document;
    act(() => { right().focus(); right().click(); });
    expect(session.objects.map((o) => o.objectRotate)).toEqual([90, 90]);
    expect(session.past).toHaveLength(2);
    expect(session.document.groups).toEqual([group]);
    expect(session.selectedIds).toEqual(["a", "b"]);
    expect(document.activeElement).toBe(host.querySelector(".pdf-editor"));
    key("z", true);
    expect(session.document).toEqual(before);
    key("y", true);
    expect(session.objects.map((o) => o.objectRotate)).toEqual([90, 90]);
    expect(previewTextEdits).not.toHaveBeenCalled();
  });

  it("guards a pending custom turn, supports Escape, Enter and Save, and never mixes it with positioning", async () => {
    act(() => session.addMany([first, second]));
    enter("45");
    expect(guardRef.current!.isEditing()).toBe(true);
    expect(right().disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('[aria-label="X position in points"]')!.disabled).toBe(true);
    key("Escape");
    expect(guardRef.current!.isEditing()).toBe(false);
    expect(session.past).toHaveLength(1);
    enter("-15.5");
    key("Enter");
    expect(session.objects.map((o) => o.objectRotate)).toEqual([-15.5, -15.5]);
    expect(session.past).toHaveLength(2);
    enter("20");
    await act(async () => { expect(await guardRef.current!.tryClose()).toBe(true); });
    expect(guardRef.current!.isEditing()).toBe(false);
    expect(session.objects.map((o) => o.objectRotate)).toEqual([4.5, 4.5]);
    expect(session.past).toHaveLength(3);
  });

  it("rejects overflows and invalid angles without losing the draft or making a partial edit", async () => {
    const pair = [first, second].map((o) => ({ ...o, rect: { ...o.rect, y: 20 } }));
    act(() => session.addMany(pair));
    act(() => right().click());
    expect(host.textContent).toContain("beyond the page");
    expect(guardRef.current!.isEditing()).toBe(false);
    for (const value of ["90", "360", "0"]) {
      enter(value);
      expect(angle().getAttribute("aria-invalid")).toBe("true");
      expect(await guardRef.current!.tryClose()).toBe(false);
      expect(angle().value).toBe(value);
    }
    expect(session.objects).toEqual(pair);
    expect(session.past).toHaveLength(1);
  });

  it("uses existing controls for a single object and never offers partial markup rotation", () => {
    act(() => session.addMany([first]));
    expect(angle()).toBeNull();
    act(() => session.addMany([second, { ...first, id: "note", kind: "note", author: "" }]));
    expect(angle()).toBeNull();
  });
});
