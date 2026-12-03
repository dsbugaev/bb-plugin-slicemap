import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import app from "../app";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { decisionStore } from "../lib/decision-store";

type Store = ReturnType<typeof decisionStore>;
const bySend = new Map<ReturnType<typeof vi.fn>, Store>();
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { cleanup(); bySend.clear(); sessionStorage.clear(); await Promise.all(disposers.splice(0).map(f => f())); });

const matrix = {
  lang: "ru", question: "Как собрать отзывы?", criteria: ["Скорость", "Подробность"],
  options: [
    { label: "Опрос", detail: "Короткая форма", scores: [5, 1], pros: ["Быстро"] },
    { label: "Встреча", scores: [1, 5], cons: ["Требует времени"] },
  ],
};

async function mount(card: unknown, send = vi.fn().mockResolvedValue({}), status: "closed" | "streaming" | "unclosed" = "closed") {
  const { codeFenceRenderers } = await loadPluginApp(app);
  const slot = codeFenceRenderers.find(r => r.languages.includes("slicemap-decision"))!;
  if (!bySend.has(send)) {
    const { bb, harness } = createFakePluginHost({ pluginId: "slicemap", sdk: { threads: { send } } });
    bySend.set(send, decisionStore(bb));
    disposers.push(async () => { await harness.lifecycle.dispose(); });
  }
  const store = bySend.get(send)!;
  const view = renderSlot(slot, {
    code: JSON.stringify(card), status, index: 0, language: "slicemap-decision",
    message: { id: "message-a", threadId: "thread-a", turnId: null, projectId: null },
    Original: () => <code>Original</code>,
  }, { rpc: { decision_state: store.read, choose_decision: store.choose } });
  if (status === "closed" && !view.queryByText("Original")) {
    await waitFor(() => {
      const button = view.queryAllByRole("button", { name: /^(Выбрать|Choose) ·/ })[0] as HTMLButtonElement | undefined;
      if (!view.queryByRole("button", { name: /^(Выбрано|Selected) ·/ })) expect(button?.disabled).toBe(false);
    });
  }
  return view;
}

describe("Slicemap decisions in a thread message", () => {
  it("recalculates weights, handles ties and zero weights, and sends only the clicked choice", async () => {
    const send = vi.fn().mockResolvedValue({});
    const view = await mount(matrix, send);
    expect(view.getByText("Поровну: Опрос, Встреча")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Подробность −1" }));
    expect(view.getByText("Лидирует: Опрос")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Скорость −1" }));
    expect(view.getByText(/Задайте вес/)).toBeTruthy();
    expect((view.getByRole("button", { name: "Скорость −1" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Подробность +1" }));
    expect(view.getByText("Лидирует: Встреча")).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    const choose = view.getByRole("button", { name: "Выбрать · Опрос" });
    fireEvent.click(choose);
    fireEvent.click(choose);
    await view.findByRole("button", { name: "Выбрано · Опрос" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ threadId: "thread-a", mode: "queue-if-active",
      input: [{ type: "text", mentions: [], text: "Как собрать отзывы?\nВыбрано: Опрос\nВеса: Скорость = 0, Подробность = 1\nИтоги (0–5): Опрос = 1, Встреча = 5" }] });
    view.lifecycle.unmount();
    sessionStorage.clear(); // A second device has no browser draft.
    const again = await mount(matrix, send);
    expect((again.getByRole("button", { name: "Выбрано · Опрос" }) as HTMLButtonElement).disabled).toBe(true);
    expect(again.getByText("Лидирует: Встреча")).toBeTruthy();
  });

  it("renders both worked examples from the bundled agent skill", async () => {
    const source = readFileSync("skills/slicemap/SKILL.md", "utf8");
    const examples = Array.from(source.matchAll(/^```slicemap-decision\n([^`]+)\n```/gm), m => JSON.parse(m[1]!));
    expect(examples).toHaveLength(2);
    for (const card of examples) {
      const view = await mount(card);
      expect(view.getByRole("region", { name: card.question })).toBeTruthy();
      expect(view.getAllByRole("button", { name: /Choose ·/ })).toHaveLength(card.options.length);
      expect(Boolean(view.queryByRole("table"))).toBe(Boolean(card.criteria));
      view.lifecycle.unmount();
    }
  });

  it("shows a plain choice without scores and allows retry after a failed send", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({});
    const view = await mount({ question: "Where next?", options: [{ label: "Map" }, { label: "Inbox" }] }, send);
    expect(view.queryByRole("table")).toBeNull();
    const button = view.getByRole("button", { name: "Choose · Map" });
    fireEvent.click(button);
    await view.findByRole("alert");
    fireEvent.click(button);
    await view.findByRole("button", { name: "Selected · Map" });
    await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
    expect(send.mock.calls[1][0].input[0].text).toBe("Where next?\nSelected: Map");
  });

  it.each([
    [matrix, "streaming"], [matrix, "unclosed"],
    [{ ...matrix, options: [{ label: "A", scores: [9] }, { label: "B", scores: [0] }] }, "closed"],
    [{ ...matrix, options: [matrix.options[0], matrix.options[0]] }, "closed"],
  ] as const)("keeps incomplete or invalid data as inert code", async (card, status) => {
    const view = await mount(card, vi.fn(), status);
    expect(view.getByText("Original")).toBeTruthy();
    expect(view.queryByRole("button")).toBeNull();
  });
});
