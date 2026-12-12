import { useEffect } from "react"
import { RECOMMENDED_OPENROUTER_MODEL } from "../../shared/plans"
import { t } from "../../shared/i18n"

/** The model Meetmax recommends for an endpoint, or "" when it has no opinion (only OpenRouter has one). */
export function recommendedModelFor(baseUrl: string): string {
  return /(^|\/\/|\.)openrouter\.ai(\/|:|$)/i.test(baseUrl.trim()) ? RECOMMENDED_OPENROUTER_MODEL : ""
}

/**
 * One line under the model field on OpenRouter: "Recommended: <model> (fastest first word with the
 * best answers, thinking off)". An empty model field is pre-filled once; a model the user chose is
 * never replaced, only offered via "Use".
 */
export function ModelHint({ baseUrl, model, onPick }: { baseUrl: string; model: string; onPick: (model: string) => void }) {
  const rec = recommendedModelFor(baseUrl)
  useEffect(() => {
    if (rec && !model.trim()) onPick(rec)
    // Only when the endpoint changes to OpenRouter or the field is empty; typing never triggers a refill mid-edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec])
  if (!rec) return null
  return (
    <div className="px-1 py-1 text-[11px] text-[var(--ink-3)]">
      {t("Recommended: {model}", { model: rec })}
      {model.trim() !== rec && (
        <button type="button" className="ml-1.5 underline hover:text-white" onClick={() => onPick(rec)}>
          {t("Use")}
        </button>
      )}
    </div>
  )
}
