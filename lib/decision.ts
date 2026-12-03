import { z } from "zod";

const label = z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/);
const line = z.string().trim().min(1).max(500);
const unique = (values: string[]) => new Set(values).size === values.length;
export const decisionSchema = z.object({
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

export type Card = z.infer<typeof decisionSchema>;


export const decisionRef = z.object({
  threadId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(300),
  index: z.number().int().min(0).max(1000),
});
export const decisionAnswer = z.object({
  selected: z.number().int().min(0).max(4),
  weights: z.array(z.number().int().min(0).max(5)).max(5),
  status: z.enum(["sending", "sent"]),
});
export const decisionSubmission = decisionRef.extend({
  card: decisionSchema, selected: decisionAnswer.shape.selected, weights: decisionAnswer.shape.weights,
}).refine(({ card, selected, weights }) => selected < card.options.length && weights.length === (card.criteria?.length ?? 0));

export function weightedScores(card: Card, weights: number[]) {
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const totals = card.options.map(o => (o.scores ?? []).reduce((sum, score, i) => sum + score * weights[i]!, 0));
  const formatted = totals.map(n => weightSum ? (n / weightSum).toLocaleString(card.lang, { maximumFractionDigits: 2 }) : "—");
  return { weightSum, totals, formatted };
}

export function decisionReply(card: Card, selected: number, weights: number[]) {
  const ru = card.lang === "ru";
  const lines = [card.question, `${ru ? "Выбрано" : "Selected"}: ${card.options[selected]!.label}`];
  if (card.criteria?.length) {
    const { formatted } = weightedScores(card, weights);
    lines.push(`${ru ? "Веса" : "Weights"}: ${card.criteria.map((c, i) => `${c} = ${weights[i]}`).join(", ")}`);
    lines.push(`${ru ? "Итоги (0–5)" : "Scores (0–5)"}: ${card.options.map((o, i) => `${o.label} = ${formatted[i]}`).join(", ")}`);
  }
  return lines.join("\n");
}
