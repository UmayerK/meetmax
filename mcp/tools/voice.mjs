// The user's voice profile, for agents drafting text the user will say or send.
// Off unless the user turned on Settings > Voice > "Let agents read the profile": with it off the
// bridge returns { shared: false } and no profile text, so this tool can only say that it is off.

const statusOf = (err) => err?.status ?? err?.statusCode

export const NOT_SHARED =
  "The user's voice profile is not available to agents. In Meetmax, Settings > Voice, both \"Match my voice\" and \"Let agents read the profile\" must be on."

export const voiceProfileTool = {
  name: "meetmax_voice_profile",
  title: "How the user talks",
  description:
    "Returns the user's Meetmax voice profile: a short description of their word choice, sentence length, formality and habits, learned from what they said in meetings or written by them. Use it to phrase drafts (replies, messages, talking points) the way the user would say them. Available only when the user chose to share it with agents; otherwise the tool says so and returns nothing else.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args = {}, ctx) {
    let res
    try {
      res = await ctx.bridge.get("/voice")
    } catch (err) {
      if (statusOf(err) === 503) return { text: "Voice matching is not available in this build of Meetmax.", shared: false }
      throw err
    }
    if (!res?.shared || typeof res.profile !== "string" || !res.profile.trim()) return { text: NOT_SHARED, shared: false }
    return { text: `How the user talks (from Meetmax):\n${res.profile.trim()}`, shared: true }
  }
}
