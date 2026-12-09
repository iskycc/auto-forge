"use client";

import { caseSuiteConcurrencySchema } from "@autoforge/contracts";
import { useId } from "react";
import { Input } from "./ui/input";

const executionConcurrencyOverrideSchema = caseSuiteConcurrencySchema.optional();

export function parseExecutionConcurrencyOverride(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return executionConcurrencyOverrideSchema.safeParse(undefined);
  return executionConcurrencyOverrideSchema.safeParse(
    /^[0-9]+$/u.test(trimmed) ? Number(trimmed) : Number.NaN,
  );
}

export function ExecutionConcurrencyField({
  defaultConcurrency,
  value,
  invalid,
  disabled,
  onChange,
}: {
  defaultConcurrency: number;
  value: string;
  invalid: boolean;
  disabled: boolean;
  onChange?: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 content-start gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        本次执行并发
      </label>
      <Input
        id={id}
        inputMode="numeric"
        value={value}
        placeholder={`任务默认 ${defaultConcurrency}`}
        aria-invalid={invalid || undefined}
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        onChange={onChange ? (event) => onChange(event.target.value) : undefined}
      />
      <p
        id={`${id}-hint`}
        className={invalid ? "m-0 text-xs text-destructive" : "m-0 text-xs text-muted-foreground"}
      >
        {invalid ? "请输入 1～10,000 的整数。" : "留空沿用任务默认值，填写后仅本次生效。"}
      </p>
    </div>
  );
}
