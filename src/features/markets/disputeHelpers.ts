export function extractDisputeData(
  timelineData:
    | {
        data: {
          id: string
          action: number
          bondAmount: string | null
          response: number | null
          createdAt: string
          proposerAddress: string | null
          disputerAddress: string | null
        }[]
      }
    | undefined,
) {
  const entries = timelineData?.data ?? []

  // Find the PROPOSE entry (action=1) — this is the one the dispute must reference
  const proposeEntry = [...entries].reverse().find((r) => r.action === 1 && r.bondAmount != null)

  if (!proposeEntry || proposeEntry.bondAmount == null) return null

  // bondAmount from the API is already in micro-units (e.g. "100000000" = 100 USDC)
  const bondAmountMicro = proposeEntry.bondAmount // raw micro-USDC string
  const bondAmountUSDC = Number(bondAmountMicro) / 1_000_000 // human-readable USDC

  return {
    bondAmount: bondAmountMicro, // micro-units string — pass directly to contract
    bondAmountUSDC, // e.g. 100.0 — used for display
    proposedTimestamp: proposeEntry.createdAt, // ISO string from createdAt
    proposedResponse: proposeEntry.response, // 0 = NO, 1 = YES, or null
    // identifier is NOT in the timeline — it comes from market.oracleIdentifier
  }
}

// Keep in sync with backend ORACLE_SETTLEMENT_WINDOW_HOURS.
export const DISPUTE_WINDOW_MS = 2 * 60 * 60 * 1000

export function getDisputeWindowRemaining(proposedTimestamp?: string | null, now = Date.now()) {
  if (!proposedTimestamp) return null
  const proposedAt = Date.parse(proposedTimestamp)
  if (!Number.isFinite(proposedAt) || proposedAt > now) return null
  return Math.max(0, proposedAt + DISPUTE_WINDOW_MS - now)
}

export function getDisputeStatus(
  latestAction: number | null | undefined,
  proposedTimestamp?: string | null,
  locallyRaised = false,
  now = Date.now(),
) {
  if (latestAction === 4)
    return { canRaiseDispute: false, message: "Market settled — dispute period closed" }
  if (latestAction === 3)
    return { canRaiseDispute: false, message: "Dispute settled by admin — awaiting settlement" }
  if (latestAction === 2 || locallyRaised)
    return { canRaiseDispute: false, message: "Dispute already raised — awaiting admin resolution" }
  if (latestAction === 1) {
    const remaining = getDisputeWindowRemaining(proposedTimestamp, now)
    if (remaining === 0) return { canRaiseDispute: false, message: "Awaiting settlement" }
    if (remaining != null) return { canRaiseDispute: true, message: "" }
    return { canRaiseDispute: false, message: "Dispute timing unavailable" }
  }
  return { canRaiseDispute: false, message: latestAction == null ? "" : "Dispute not available" }
}
