import { useMemo, useRef, useState } from "react";
import { useSdk, type ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { Button } from "./ui/button";

const label = z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/);
const line = z.string().trim().min(1).max(500);
const unique = (values: string[]) => new Set(values).size === values.length;
const schema = z.object({
  lang: z.enum(["en", "ru"]).default("en"),
  question: z.string().trim().min(1).max(250),
  criteria: z.array(label).min(1).max(5).refine(unique).optional(),
  options: z.array(z.object({
    label,
    detail: line.optional(),
    scores: z.array(z.number().int().min(0).max(5)).max(5).optional(),
    pros: z.array(line).max(4).optional(),
    cons: z.array(line).max(4).optional(),
  }).strict()).min(2).max(5),
}).strict().refine(card => unique(card.options.map(option => option.label))
  && card.options.every(option => card.criteria ? option.scores?.length === card.criteria.length : !option.scores));

type Card = z.infer<typeof schema>;

const strings = {
  en: { criterion: "Criterion", weight: "Weight", total: "Weighted score", leading: "Leading", tied: "Tied", noWeights: "Give a criterion some weight to compare the options.", choose: "Choose", chosen: "Selected", waiting: "Sending…", failed: "Couldn’t send. Choose again to retry.", pros: "Advantages", cons: "Drawbacks", details: "Advantages and drawbacks", range: "Scores 0–5. Adjust the weights to compare options.", weights: "Weights" },
  ru: { criterion: "Критерий", weight: "Вес", total: "Итог с учётом весов", leading: "Лидирует", tied: "Поровну", noWeights: "Задайте вес хотя бы одному критерию для сравнения.", choose: "Выбрать", chosen: "Выбрано", waiting: "Отправляем…", failed: "Не удалось отправить. Нажмите на вариант ещё раз.", pros: "Плюсы", cons: "Минусы", details: "Плюсы и минусы", range: "Оценки от 0 до 5. Меняйте веса, чтобы сравнить варианты.", weights: "Веса" },
} as const;

export function SlicemapDecision({ code, status, message, index, Original }: ExperimentalCodeFenceRendererProps) {
  const card = useMemo(() => {
    if (status !== "closed" || code.length > 20000) return null;
    try {
      const result = schema.safeParse(JSON.parse(code));
      return result.success ? result.data : null;
    } catch { return null; }
  }, [code, status]);
  if (!card || !message.threadId) return <Original />;
  const key = `slicemap:decision:${message.threadId}:${message.id}:${index}`;
  return <Decision key={key} card={card} storageKey={key} threadId={message.threadId} />;
}

// Keep the response and weights when the transcript scrolls out of view. Store
// only indexes and numbers in this browser tab, never the text of the decision.
function readState(key: string, count: number, options: number) {
  const fallback = { selected: null as number | null, weights: Array<number>(count).fill(1) };
  try {
    const data = JSON.parse(sessionStorage.getItem(key) || "null");
    if (Array.isArray(data?.weights) && data.weights.length === count
      && data.weights.every((n: number) => Number.isInteger(n) && n >= 0 && n <= 5)) fallback.weights = data.weights;
    if (Number.isInteger(data?.selected) && data.selected >= 0 && data.selected < options) fallback.selected = data.selected;
  } catch { /* Storage is optional in private sessions. */ }
  return fallback;
}

function Decision({ card, storageKey, threadId }: { card: Card; storageKey: string; threadId: string }) {
  const sdk = useSdk();
  const t = strings[card.lang];
  const criteria = card.criteria ?? [];
  const [state, setState] = useState(() => readState(storageKey, criteria.length, card.options.length));
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const disabled = sending || state.selected !== null;
  const weightSum = state.weights.reduce((a, b) => a + b, 0);
  const totals = card.options.map(o => (o.scores ?? []).reduce((s, score, i) => s + score * state.weights[i]!, 0));
  const max = Math.max(...totals);
  const leaders = card.options.filter((_, i) => totals[i] === max).map(o => o.label);

  function save(next: typeof state) {
    setState(next);
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Also works without persistence. */ }
  }

  function changeWeight(index: number, delta: number) {
    save({ ...state, weights: state.weights.map((n, i) => i === index ? Math.min(5, Math.max(0, n + delta)) : n) });
  }

  async function choose(index: number) {
    if (locked.current || state.selected !== null) return;
    locked.current = true;
    setSending(true);
    setFailed(false);
    const text = [card.question, `${t.chosen}: ${card.options[index]!.label}`];
    if (criteria.length) text.push(`${t.weights}: ${criteria.map((criterion, i) => `${criterion} = ${state.weights[i]}`).join(", ")}`);
    try {
      await sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text: text.join("\n"), mentions: [] }] });
      save({ ...state, selected: index });
    } catch {
      locked.current = false;
      setFailed(true);
    } finally { setSending(false); }
  }

  return <section aria-label={card.question} lang={card.lang} className="my-3 min-w-0 space-y-4 rounded-xl border bg-card p-4 text-card-foreground">
    <h3 className="font-semibold">{card.question}</h3>
    {card.options.some(o => o.detail) && <ul className="divide-y">
      {card.options.map(o => <li key={o.label} className="py-2"><strong>{o.label}</strong>{o.detail && <p className="m-0 text-muted-foreground">{o.detail}</p>}</li>)}
    </ul>}
    {criteria.length > 0 && <>
      <p className="text-sm text-muted-foreground">{t.range}</p>
      <div className="max-w-full overflow-x-auto"><table className="w-full text-start text-sm">
        <thead><tr><th scope="col" className="p-2 text-start">{t.criterion}</th><th scope="col">{t.weight}</th>
          {card.options.map(o => <th className="min-w-20 p-2" scope="col" key={o.label}>{o.label}</th>)}</tr></thead>
        <tbody>{criteria.map((c, i) => <tr key={c} className="border-t">
          <th scope="row" className="p-2 text-start font-normal">{c}</th>
          <td className="p-1 text-center"><div className="inline-flex items-center gap-1">
            <Button type="button" size="sm" variant="outline" aria-label={`${c} −1`}
              disabled={disabled || state.weights[i] === 0} onClick={() => changeWeight(i, -1)}>−</Button>
            <span className="w-5 tabular-nums">{state.weights[i]}</span>
            <Button type="button" size="sm" variant="outline" aria-label={`${c} +1`}
              disabled={disabled || state.weights[i] === 5} onClick={() => changeWeight(i, 1)}>+</Button>
          </div></td>
          {card.options.map(o => <td key={o.label} className="p-2 text-center tabular-nums">{o.scores![i]}</td>)}</tr>)}</tbody>
        <tfoot><tr className="border-t font-semibold"><th scope="row" colSpan={2} className="p-2 text-start">{t.total}</th>
          {totals.map((n, i) => <td key={i} className="text-center tabular-nums">{weightSum ? (n / weightSum).toLocaleString(card.lang, { maximumFractionDigits: 2 }) : "—"}</td>)}</tr></tfoot>
      </table></div>
      <p aria-live="polite" className="text-sm">{weightSum ? `${leaders.length > 1 ? t.tied : t.leading}: ${leaders.join(", ")}` : t.noWeights}</p>
    </>}
    {card.options.some(o => o.pros?.length || o.cons?.length) && <details>
      <summary className="cursor-pointer text-sm">{t.details}</summary>
      {card.options.filter(o => o.pros?.length || o.cons?.length).map(o => <div key={o.label} className="mt-2 text-sm"><strong>{o.label}</strong>
        {!!o.pros?.length && <p>{t.pros}: {o.pros.join(" · ")}</p>}
        {!!o.cons?.length && <p>{t.cons}: {o.cons.join(" · ")}</p>}</div>)}
    </details>}
    <div className="flex flex-wrap gap-2">{card.options.map((o, i) => <Button
      type="button" variant={state.selected === i ? "default" : "outline"} className="h-auto whitespace-normal" disabled={disabled}
      onClick={() => void choose(i)} key={o.label}>{state.selected === i ? t.chosen : t.choose} · {o.label}</Button>)}</div>
    {sending && <p role="status">{t.waiting}</p>}
    {failed && <p role="alert">{t.failed}</p>}
  </section>;
}
