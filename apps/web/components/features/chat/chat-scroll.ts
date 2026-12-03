/**
 * Distance from the bottom (px) within which the message list counts as
 * "at the bottom" and keeps following new tokens.
 */
export const STICK_THRESHOLD_PX = 48;

/** Whether a scroll container is close enough to the bottom to keep following. */
export function isNearBottom(
  metrics: { scrollHeight: number; scrollTop: number; clientHeight: number },
  threshold = STICK_THRESHOLD_PX,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold;
}
