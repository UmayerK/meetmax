import { useEffect, useState } from "react"
import { t } from "@shared/i18n"
import { FAST_PROMPT_MAX, type ProjectView } from "@shared/projects"
import { api } from "@/lib/api"
import { cn } from "@/lib/utils"

/** The prompt only the fast (live answer) model reads for a project. */
export function FastPromptEditor({ project }: { project: ProjectView }) {
  // Keyed by project id: the editor is reused across projects and must never carry one's draft into another.
  return <Editor key={project.id} id={project.id} saved={project.fastPrompt ?? ""} />
}

function Editor({ id, saved }: { id: string; saved: string }) {
  const [text, setText] = useState(saved)
  const [base, setBase] = useState(saved)
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle")

  // Pick up a saved value that changed elsewhere, but never overwrite what is being typed.
  useEffect(() => {
    if (text === base) setText(saved)
    setBase(saved)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved])

  const dirty = text.trim() !== base.trim()
  const over = text.length > FAST_PROMPT_MAX

  async function save() {
    setState("saving")
    try {
      const ok = await api.invoke("projects:set-fast-prompt", id, text)
      if (!ok) throw new Error("missing")
      const clean = text.replace(/\r\n?/g, "\n").trim().slice(0, FAST_PROMPT_MAX).trim()
      setText(clean)
      setBase(clean)
      setState("saved")
    } catch {
      setState("error")
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`fast-prompt-${id}`} className="text-[12px] font-medium text-[var(--ink)]">
        {t("Prompt for the fast model")}
      </label>
      <p className="text-[11px] leading-snug text-[var(--ink-3)]">
        {t("Facts to remember and how to sound. Only the quick answers read this; meeting notes and project analysis do not.")}
      </p>
      <textarea
        id={`fast-prompt-${id}`}
        value={text}
        rows={6}
        onChange={(e) => {
          setText(e.target.value)
          setState("idle")
        }}
        placeholder={t("I am the tech lead of Atlas. Be brief and direct. Atlas ships on the 14th. Never promise dates.")}
        className="w-full resize-y rounded-md border border-[var(--hairline)] bg-transparent px-2.5 py-2 text-[12px] leading-relaxed text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)] focus:border-[var(--ink-3)]"
      />
      <div className="flex items-center justify-between gap-2">
        <span className={cn("text-[11px] tabular-nums", over ? "text-red-400" : "text-[var(--ink-3)]")}>
          {text.length} / {FAST_PROMPT_MAX}
        </span>
        <div className="flex items-center gap-2">
          {state === "saved" && !dirty && <span className="text-[11px] text-[var(--ink-3)]">{t("Saved")}</span>}
          {state === "error" && <span className="text-[11px] text-red-400">{t("Could not save")}</span>}
          <button
            type="button"
            disabled={!dirty || state === "saving"}
            onClick={() => void save()}
            className="rounded-md border border-[var(--hairline)] px-2.5 py-1 text-[11px] text-[var(--ink)] disabled:opacity-40"
          >
            {t("Save")}
          </button>
        </div>
      </div>
    </div>
  )
}
