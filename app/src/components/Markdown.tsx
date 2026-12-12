import { useMemo } from "react"
import { renderMarkdown } from "@/lib/markdown"
import { cn } from "@/lib/utils"

export function Markdown({ text, className }: { text: string; className?: string }) {
  // Models emit narrow/no-break spaces and non-breaking hyphens ("1 million", "notes‑quality");
  // the UI font draws U+202F with no width, so they read as "1million". Plain characters instead.
  const html = useMemo(() => renderMarkdown(text.replace(/[\u202f\u2009\u200a]/g, " ").replace(/\u2011/g, "-")), [text])
  return <div className={cn("md selectable text-[13px] leading-relaxed text-white/90", className)} dangerouslySetInnerHTML={{ __html: html }} />
}
