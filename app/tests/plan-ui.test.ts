import { describe, expect, it, vi } from "vitest"

// The plan screens import the renderer's IPC bridge, which only exists inside Electron; the helpers under
// test are pure, so the bridge and the hooks built on it are stubbed out.
vi.mock("@/lib/api", () => ({ api: { invoke: async () => undefined, on: () => () => {}, send: () => {}, platform: "test" } }))
vi.mock("@/lib/hooks", () => ({ usePlanView: () => [null, () => {}] }))
vi.mock("@/lib/utils", () => ({ cn: (...parts: unknown[]) => parts.filter(Boolean).join(" ") }))

// Loaded through a variable: this project typechecks tests without JSX, so a .tsx module must not be
// resolved by tsc here; vitest transforms it at run time all the same.
interface PlanHelpers {
  formatMinutes: (min: number) => string
  digitsOnly: (text: string) => string
  planOffer: (plan: "pro" | "unlimited") => string
  warnDismissKey: (periodEnd: number | undefined) => string
}
const planSection = "../src/windows/PlanSection.tsx"
const { digitsOnly, formatMinutes, planOffer, warnDismissKey } = (await import(/* @vite-ignore */ planSection)) as PlanHelpers

describe("formatMinutes", () => {
  it("writes hours and minutes", () => {
    expect(formatMinutes(292)).toBe("4 h 52 min")
    expect(formatMinutes(61)).toBe("1 h 1 min")
  })

  it("drops the zero part", () => {
    expect(formatMinutes(60)).toBe("1 h")
    expect(formatMinutes(1800)).toBe("30 h")
    expect(formatMinutes(45)).toBe("45 min")
    expect(formatMinutes(0)).toBe("0 min")
  })

  it("never shows a negative, fractional or missing number", () => {
    expect(formatMinutes(-12)).toBe("0 min")
    expect(formatMinutes(59.9)).toBe("59 min")
    expect(formatMinutes(Number.NaN)).toBe("0 min")
    expect(formatMinutes(Number.POSITIVE_INFINITY)).toBe("0 min")
  })
})

describe("digitsOnly", () => {
  it("keeps the digits of a card typed with spaces or dashes", () => {
    expect(digitsOnly("4242 4242 4242 4242")).toBe("4242424242424242")
    expect(digitsOnly("4000-0000-0000-0002")).toBe("4000000000000002")
    expect(digitsOnly(" 4000 0000\t0000 0341 ")).toBe("4000000000000341")
  })

  it("returns nothing for text without digits", () => {
    expect(digitsOnly("")).toBe("")
    expect(digitsOnly("card")).toBe("")
  })
})

describe("plan offers", () => {
  it("take prices and hours from the plan rules", () => {
    expect(planOffer("pro")).toBe("Pro — $15/mo, 30 h")
    expect(planOffer("unlimited")).toBe("Unlimited — $30/mo")
  })

  it("keep the warning dismissal per billing period", () => {
    expect(warnDismissKey(1_700_000_000_000)).not.toBe(warnDismissKey(1_702_600_000_000))
  })
})
