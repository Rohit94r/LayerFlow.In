/**
 * Openers for an empty chat surface.
 *
 * A new chat used to be a heading and a sentence — which tells you the box is
 * a box, then leaves you staring at it. These are the questions this product is
 * actually for, and clicking one fills the composer so it can be edited rather
 * than sent blind.
 *
 * Shared between the landing screen and the empty-thread state so the two
 * cannot drift into offering different ideas of what LayerFlow is for.
 */
export const CHAT_STARTERS = [
  "Which feature is driving most of our API spend?",
  "Summarise this week's usage and flag anything unusual",
  "Draft a migration plan off the old vector store",
  "Where would caching actually pay off?",
] as const;
