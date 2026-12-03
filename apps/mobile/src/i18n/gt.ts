import { t as translate } from "@generaltranslation/react-core/pure";
import { useGT as useNativeGT } from "gt-react-native";
import type { GT } from "gt-i18n";

// 全 App 统一从 react-core 取 t：它和 gt-react-native 的 provider 共用 I18nConfig、
// i18n cache 和 ConditionStore 单例（见 gtInit.ts）。msg 只从 gt-react-native 导出。
export { msg } from "gt-react-native";

export type DualT = {
  (text: string, options?: Record<string, unknown>): string;
  (text: TemplateStringsArray, ...values: ReadonlyArray<unknown>): string;
  (options: Record<string, unknown>): DualT;
};

const asTemplate = (text: string) =>
  Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray;

const dual = (tag: GT): DualT =>
  ((text: TemplateStringsArray | string, ...values: ReadonlyArray<unknown>) =>
    (tag as unknown as (s: TemplateStringsArray, ...v: ReadonlyArray<unknown>) => string)(
      typeof text === "string" ? asTemplate(text) : text,
      ...values,
    )) as DualT;

export const t = dual(translate);
export const gt = t;

/** 组件内用：和 t 一样接受两种写法，同时随语言切换重渲染。 */
export function useGT(): DualT {
  return dual(useNativeGT());
}
