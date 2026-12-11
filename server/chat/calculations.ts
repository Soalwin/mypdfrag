import { z } from "zod";
import { numericToken } from "./retrieval";

const value = z.string().refine((token) => token.length >= 1 && token.length <= 32);
export const calculationSchema = z.object({
  operation: z.enum(["sum", "difference", "product", "quotient", "percentage", "percent_change"]),
  operands: z.array(value).refine((operands) => operands.length >= 2 && operands.length <= 6),
  result: value,
});
export type Calculation = z.infer<typeof calculationSchema>;

function decimal(token: string) {
  const match = /^([-+]?)([$€£₹]?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?(%?)$/u.exec(token);
  if (!match) return;
  const [, sign, currency, whole, fraction = "", percent] = match;
  return {
    digits: (sign === "-" ? -1n : 1n) * BigInt(whole.replaceAll(",", "") + fraction),
    scale: 10n ** BigInt(fraction.length),
    currency,
    percent,
  };
}

function evaluate(operation: Calculation["operation"], [first, second, ...rest]: bigint[], scale: bigint) {
  switch (operation) {
    case "sum": return [rest.reduce((sum, operand) => sum + operand, first + second), scale];
    case "difference": return [first - second, scale];
    case "product": return [first * second, scale * scale];
    case "quotient": return [first, second];
    case "percentage": return [first * 100n, second];
    case "percent_change": return [(first - second) * 100n, second];
  }
}

export function checkCalculation(
  { operation, operands, result }: Calculation, available: ReadonlySet<string>, asserted: ReadonlySet<string>,
) {
  if (operation !== "sum" && operands.length !== 2) return;
  const inputs = operands.map((operand) => {
    const token = numericToken(operand);
    return available.has(token) ? decimal(token) : undefined;
  });
  const values = inputs.filter((input) => input !== undefined);
  if (values.length !== inputs.length) return;
  const percentResult = operation === "percentage" || operation === "percent_change";
  if (values.some(({ percent }) => percent)) return;
  const currencies = new Set(values.map(({ currency }) => currency).filter(Boolean));
  if (currencies.size > 1) return;

  const scale = values.reduce((largest, input) => input.scale > largest ? input.scale : largest, 1n);
  const [numerator, denominator] = evaluate(operation, values.map((input) => input.digits * (scale / input.scale)), scale);
  if (denominator === 0n) return;
  const magnitude = (number: bigint) => number < 0n ? -number : number;
  const divisor = magnitude(denominator);
  const negative = (numerator < 0n) !== (denominator < 0n);
  function matches(token: string) {
    const expected = decimal(token);
    if (!expected || expected.percent !== (percentResult ? "%" : "") ||
      (expected.currency && (percentResult || !currencies.has(expected.currency)))) return false;
    const rounded = (2n * magnitude(numerator) * expected.scale + divisor) / (2n * divisor);
    return (negative ? -rounded : rounded) === expected.digits;
  }

  const declared = numericToken(result);
  if (asserted.has(declared) && matches(declared)) return declared;
  // Match the checked arithmetic to the precision shown to the user, even if Gemini echoes a different format.
  const shown = [...asserted].filter((token) => !available.has(token) && matches(token));
  if (shown.length === 1) return shown[0];
  if (matches(declared)) return declared;
}
