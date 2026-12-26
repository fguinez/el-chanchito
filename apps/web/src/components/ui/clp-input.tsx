"use client";

import * as React from "react";
import { Input } from "@/components/ui/input";
import { formatClpInput, parseClpInput } from "@/lib/clp-input";

/**
 * A text field for an amount in whole pesos. Text, not type="number": a number
 * input reads "45.000" as 45. The form parses the text with parseClpInput; on
 * blur a valid amount is rewritten with its thousands separators, so what will
 * be saved is on screen.
 */
export function ClpInput({
  value,
  onValueChange,
  ...props
}: Omit<
  React.ComponentProps<typeof Input>,
  "type" | "inputMode" | "value" | "onChange" | "onBlur"
> & {
  value: string;
  onValueChange: (text: string) => void;
}) {
  return (
    <Input
      autoComplete="off"
      {...props}
      type="text"
      inputMode="numeric"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
      onBlur={() => {
        const parsed = parseClpInput(value, Number.MAX_SAFE_INTEGER);
        if (!parsed.ok) return;
        const formatted = formatClpInput(parsed.value);
        if (formatted !== value) onValueChange(formatted);
      }}
    />
  );
}
