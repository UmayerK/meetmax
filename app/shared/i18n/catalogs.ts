// The interface ships in English only: the English text in the code is the key, and there is no catalog.
// `t()` still exists so a translation could be added later without touching every call site.
import type { LanguageCode } from "../types"

export const CATALOGS: Partial<Record<LanguageCode, Record<string, string>>> = {}
