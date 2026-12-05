import { getGT } from "@generaltranslation/react-core/pure";
import { useGT as useNativeGT } from "gt-react";
import type { GT } from "gt-i18n";

export type DualT = {
  (text: string, options?: Record<string, unknown>): string;
  (text: TemplateStringsArray, ...values: ReadonlyArray<unknown>): string;
  (options: Record<string, unknown>): DualT;
};

const asTemplate = (text: string) =>
  Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray;

const callTag = (tag: GT, text: TemplateStringsArray, values: ReadonlyArray<unknown>) =>
  (tag as unknown as (s: TemplateStringsArray, ...v: ReadonlyArray<unknown>) => string)(
    text,
    ...values,
  );

// Before GT finishes initializing, plain `t` calls still render an approximation of the
// English source instead of throwing.
const fallbackText = (text: TemplateStringsArray, values: ReadonlyArray<unknown>) => {
  const parts = [...text];
  return parts.reduce((acc, part, index) => {
    const value = values[index];
    const rendered =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? String(Object.values(value as Record<string, unknown>)[0] ?? "")
        : String(value ?? "");
    return acc + part + rendered;
  }, "");
};

const dual = (resolve: () => GT | undefined): DualT =>
  ((text: TemplateStringsArray | string, ...values: ReadonlyArray<unknown>) => {
    const template = typeof text === "string" ? asTemplate(text) : text;
    const tag = resolve();
    if (tag === undefined) return fallbackText(template, values);
    try {
      return callTag(tag, template, values);
    } catch {
      return fallbackText(template, values);
    }
  }) as DualT;

// getGT resolves after GT's catalog loads; calls before that render the English source.
let readyTag: GT | undefined;
void getGT().then(
  (tag) => {
    readyTag = tag;
  },
  () => {
    readyTag = undefined;
  },
);
export const t = dual(() => readyTag);

/** 组件内用：和 t 一样接受两种写法，同时随语言切换重渲染。 */
export function useGT(): DualT {
  const tag = useNativeGT();
  return dual(() => tag);
}
