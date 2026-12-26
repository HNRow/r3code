import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getNativeLocales, GTProvider, initializeGT, useLocale } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { mobilePreferencesAtom } from "../state/preferences";
import { FormattingLocaleContext } from "./formattingLocale";
import { setGlobalLocale } from "./gtInit";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// 随仓库提交的 catalog，离线安装不会去拉 GT 的 CDN。英文是源语言。
// Metro 会在启动时执行每个静态 import，所以按需 require，一次只用一种语言。
const CATALOGS: Readonly<Record<string, () => unknown>> = {
  es: () => require("./translations/es.json"),
  zh: () => require("./translations/zh.json"),
  "pt-BR": () => require("./translations/pt-BR.json"),
  fr: () => require("./translations/fr.json"),
  de: () => require("./translations/de.json"),
  ja: () => require("./translations/ja.json"),
  ko: () => require("./translations/ko.json"),
  pl: () => require("./translations/pl.json"),
  ru: () => require("./translations/ru.json"),
  sv: () => require("./translations/sv.json"),
};

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale: string) => CATALOGS[locale]?.() ?? {},
  // 本地文件不会过期。GT 默认 60 秒过期只会把同一个文件再读一遍。
  cacheExpiryTime: null,
});

export function useLanguagePreference(): string {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.language ?? DEFAULT_LOCALE)
    : DEFAULT_LOCALE;
}

/** 按已保存的语言翻译应用；“system”跟随设备。在 App 里只挂一次。 */
export function I18nProvider(props: { readonly children: ReactNode }) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  // 偏好是异步读的：先用最终语言挂载，否则会先以英文挂载，冷启动那次切换会停在英文。
  if (!AsyncResult.isSuccess(preferences)) {
    return <View className="flex-1 bg-screen" />;
  }
  const { catalogLocale, formattingLocale } = resolveLocaleSelection(
    preferences.value.language ?? DEFAULT_LOCALE,
    // 设备语言，不用 GT 的 getLocale()：它回答的是屏幕上正在显示的语言。
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  // 本地 catalog 不会先挂起，直接切换；组件外的 t() 也靠这个全局 store 读语言。
  setGlobalLocale(catalogLocale);
  return (
    <GTProvider locale={catalogLocale} fallback={<View className="flex-1 bg-screen" />}>
      <DisplayedLocale catalogLocale={catalogLocale} formattingLocale={formattingLocale}>
        {props.children}
      </DisplayedLocale>
    </GTProvider>
  );
}

/**
 * GT 在另一种语言的 catalog 加载中或失败时继续显示当前语言。
 * 日期跟随屏幕上的语言，而不是请求的语言。
 */
function DisplayedLocale(props: {
  readonly catalogLocale: string;
  readonly formattingLocale: string;
  readonly children: ReactNode;
}) {
  const displayedLocale = useLocale();
  const [formattingLocale, setFormattingLocale] = useState(props.formattingLocale);
  if (displayedLocale === props.catalogLocale && formattingLocale !== props.formattingLocale) {
    setFormattingLocale(props.formattingLocale);
  }
  return (
    <FormattingLocaleContext value={formattingLocale}>{props.children}</FormattingLocaleContext>
  );
}
