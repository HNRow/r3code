import { vi } from "vite-plus/test";
import { initializeI18nConfig as initializeGtConfig } from "gt-i18n/internal";

// 单元测试里没有启动 GT 的翻译管线；这里用等价的轻量实现，返回英文原文。
// 支持 t`...` / msg("...") 两种写法。
// ICU 的单复数/选择分支，测试里只取英文分支
function closeBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function readBranches(body: string): Map<string, string> {
  const branches = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i]!)) i++;
    const start = i;
    while (i < body.length && !/[\s{]/.test(body[i]!)) i++;
    if (start === i) break;
    const name = body.slice(start, i);
    while (i < body.length && /\s/.test(body[i]!)) i++;
    if (body[i] !== "{") continue;
    const end = closeBrace(body, i);
    if (end < 0) break;
    branches.set(name, body.slice(i + 1, end));
    i = end + 1;
  }
  return branches;
}

function resolveIcu(message: string, variables: Record<string, unknown>): string {
  let text = message;
  const pattern = /\{(\w+),\s*(plural|selectordinal|select)\s*,/;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const end = closeBrace(text, match.index);
    if (end < 0) break;
    const branches = readBranches(text.slice(match.index + match[0].length, end));
    const value = variables[match[1]!];
    const branch =
      branches.get(`=${String(value)}`) ??
      (match[2] === "select"
        ? branches.get(String(value))
        : Number(value) === 1
          ? branches.get("one")
          : branches.get("other")) ??
      branches.get("other") ??
      "";
    text = text.slice(0, match.index) + branch + text.slice(end + 1);
  }
  return text;
}

function decodeBase64(value: string): string {
  if (typeof atob === "function") {
    return new TextDecoder().decode(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)));
  }
  return Buffer.from(value, "base64").toString("utf8");
}

// m()/useMessages() 在真实运行时会把编译后的 "<source>:<base64>" 解回原文
function decodeEncoded(
  message: string,
): { source: string; options: Record<string, unknown> } | null {
  const separator = message.lastIndexOf(":");
  if (separator < 0) return null;
  try {
    const options = JSON.parse(decodeBase64(message.slice(separator + 1))) as Record<
      string,
      unknown
    >;
    return {
      source: typeof options.$_source === "string" ? options.$_source : message.slice(0, separator),
      options,
    };
  } catch {
    return null;
  }
}

type MockMsg = {
  readonly tree: string;
  readonly values: Record<string, unknown>;
  readonly formats: Record<string, unknown>;
  readonly $_hash: string;
  readonly context?: string;
  readonly maxChars?: number;
  readonly requiresReview?: boolean;
};

const isMockMsg = (value: unknown): value is MockMsg =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { tree?: unknown }).tree === "string" &&
  typeof (value as { $_hash?: unknown }).$_hash === "string";

const renderValue = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? String(Object.values(value as Record<string, unknown>)[0] ?? "")
    : String(value ?? "");

const renderMockMsg = (message: MockMsg, overrides?: Record<string, unknown>): string => {
  const variables = { ...message.values, ...overrides };
  return message.tree.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in variables ? renderValue(variables[key]) : match,
  );
};

const msg = (first: unknown, ...holes: ReadonlyArray<unknown>): unknown => {
  if (typeof first === "string") return first;
  if (Array.isArray(first))
    return buildTemplate(first as unknown as TemplateStringsArray, holes, {});
  const options = (first ?? {}) as Record<string, unknown>;
  return (strings: TemplateStringsArray, ...nested: ReadonlyArray<unknown>) =>
    buildTemplate(strings, nested, options);
};

const buildTemplate = (
  strings: TemplateStringsArray,
  holes: ReadonlyArray<unknown>,
  options: Record<string, unknown>,
): unknown => {
  const context = typeof options.context === "string" ? options.context : undefined;
  const maxChars = typeof options.maxChars === "number" ? options.maxChars : undefined;
  const requiresReview =
    typeof options.requiresReview === "boolean" ? options.requiresReview : undefined;
  if (
    holes.length === 0 &&
    context === undefined &&
    maxChars === undefined &&
    requiresReview !== true
  ) {
    return strings[0];
  }
  const values: Record<string, unknown> = {};
  let tree = strings[0] ?? "";
  for (let index = 0; index < holes.length; index++) {
    values[String(index)] = holes[index];
    tree += `{${index}}` + (strings[index + 1] ?? "");
  }
  return {
    tree,
    values,
    formats: {},
    $_hash: `mock:${tree}`,
    ...(context === undefined ? {} : { context }),
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(requiresReview === undefined ? {} : { requiresReview }),
  } satisfies MockMsg;
};

function identity(message: unknown, ...values: ReadonlyArray<unknown>): string {
  if (isMockMsg(message)) {
    const overrides =
      values[0] !== null && typeof values[0] === "object" && !Array.isArray(values[0])
        ? (values[0] as Record<string, unknown>)
        : undefined;
    return renderMockMsg(message, overrides);
  }
  if (typeof message === "string") {
    const decoded = decodeEncoded(message);
    if (decoded) {
      return identity(decoded.source, {
        ...decoded.options,
        ...(values[0] as Record<string, unknown> | undefined),
      });
    }
    const variables =
      values[0] !== null && typeof values[0] === "object" && !Array.isArray(values[0])
        ? (values[0] as Record<string, unknown>)
        : {};
    return resolveIcu(message, variables)
      .replace(/\{(\w+)\}/g, (match, key: string) =>
        variables[key] === undefined ? match : String(variables[key]),
      )
      .replace(/''/g, "'");
  }
  if (!Array.isArray(message)) {
    const options = message as Record<string, unknown>;
    void options;
    return ((text: TemplateStringsArray | string, ...inner: ReadonlyArray<unknown>) =>
      identity(text, ...inner)) as unknown as string;
  }
  const parts = message as ReadonlyArray<string>;
  const render = renderValue;
  return parts.reduce((text, part, index) => text + part + render(values[index]), "");
}

const firstValue = (variables: unknown) =>
  variables !== null && typeof variables === "object"
    ? String(Object.values(variables as Record<string, unknown>)[0] ?? "")
    : String(variables);
const plural = (variables: unknown, cases: Record<string, unknown>) => {
  const count = firstValue(variables);
  return identity(cases[`=${count}`] ?? (Number(count) === 1 ? cases.one : cases.other) ?? "");
};
const select = (variables: unknown, cases: Record<string, unknown>) =>
  identity(cases[firstValue(variables)] ?? cases.other ?? "");
const part = identity;
const isMsg = (value: unknown): value is string => typeof value === "string" || isMockMsg(value);

vi.mock("gt-react", () => ({
  GTProvider: (props: { readonly children?: unknown }) => props.children,
  initializeGT: (params?: Parameters<typeof initializeGtConfig>[0]) =>
    initializeGtConfig(params ?? { defaultLocale: "en" }),
  initializeGTSPA: async () => {},
  getCurrentMessages: () => identity,
  mFallback: identity,
  plural,
  select,
  part,
  isMsg,
  Select: (props: { readonly children?: unknown }) => props.children,
  getTranslationsSnapshot: async () => ({}),
  msg,
  mSource: identity,
  decodeMsg: identity,
  getMessages: async () => identity,
  setLocale: async () => {},
  onLocaleChange: () => () => {},
  n: identity,
  num: identity,
  ordinal: identity,
  t: identity,
  T: (props: { readonly children?: unknown }) => props.children,
  Branch: (props: { readonly children?: unknown }) => props.children,
  Plural: (props: { readonly children?: unknown }) => props.children,
  Num: (props: { readonly children?: unknown }) => props.children,
  Currency: (props: { readonly children?: unknown }) => props.children,
  DateTime: (props: { readonly children?: unknown }) => props.children,
  RelativeTime: (props: { readonly children?: unknown }) => props.children,
  Derive: (props: { readonly children?: unknown }) => props.children,
  useLocale: () => "en-US",
  useDefaultLocale: () => "en-US",
  getLocale: () => "en-US",
  useTranslations: () => ({}),
  Var: (props: { readonly children?: unknown }) => props.children,
  useGT: () => identity,
  useMessages: () => identity,
  decodeOptions: (message: string) => {
    const separator = message.lastIndexOf(":");
    if (separator < 0) return undefined;
    try {
      const decoded = JSON.parse(
        Buffer.from(message.slice(separator + 1), "base64").toString("utf8"),
      ) as Record<string, unknown>;
      if (typeof decoded.$_source !== "string") decoded.$_source = message.slice(0, separator);
      return decoded;
    } catch {
      return undefined;
    }
  },
  gtFallback: (message: string, options?: Record<string, unknown>) => identity(message, options),
  getReactI18nCache: () => ({ lookupTranslation: () => undefined }),
}));

vi.mock("@generaltranslation/react-core/pure", () => ({
  initializeI18nConfig: (params?: Parameters<typeof initializeGtConfig>[0]) =>
    initializeGtConfig(params ?? { defaultLocale: "en" }),
  setI18nStore: () => undefined,
  setReactI18nCache: () => undefined,
  t: identity,
  msg,
  mSource: identity,
  getGT: async () => identity,
  getMessages: async () => identity,
  decodeMsg: (message: unknown) => message,
}));

vi.mock("gt-i18n", () => ({
  t: identity,
  msg,
  m: identity,
  mSource: identity,
  mFallback: identity,
  part,
  plural,
  select,
  isMsg,
  n: identity,
  num: identity,
  ordinal: identity,
  getLocale: () => "en-US",
  setLocale: async () => {},
  onLocaleChange: () => () => {},
  decodeMsg: (message: unknown) => message,
  decodeOptions: () => undefined,
}));
