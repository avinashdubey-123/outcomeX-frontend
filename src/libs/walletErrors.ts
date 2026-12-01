// Wallet providers wrap errors differently; only expose messages we recognize.
export const getWalletErrorMessage = (
  error: unknown,
  fallback = "Something went wrong. Please try again.",
): string => {
  const codes: unknown[] = []
  const messages: string[] = []
  const visited = new Set<object>()
  const inspect = (value: unknown, depth = 0) => {
    if (depth > 6 || value == null) return
    if (typeof value === "string") {
      messages.push(value.toLowerCase().replaceAll("_", " "))
      return
    }
    if (typeof value !== "object" || visited.has(value)) return
    visited.add(value)
    const detail = value as Record<string, unknown>
    codes.push(detail.code)
    for (const key of ["message", "shortMessage", "reason", "error", "data", "info", "cause"]) {
      inspect(detail[key], depth + 1)
    }
  }
  inspect(error)
  const message = messages.join(" ")

  if (
    codes.some((code) => code === 4001 || code === "4001" || code === "ACTION_REJECTED") ||
    /user (denied|rejected)|rejected by user|reason="rejected"/.test(message)
  ) {
    return "Wallet request cancelled. Please approve the request in your wallet to continue."
  }
  if (/insufficient.*usdc|not enough usdc/.test(message)) {
    return "Insufficient USDC balance."
  }
  if (/insufficient.*token balance|insufficient.*shares/.test(message)) {
    return "Insufficient shares. Reduce the number of shares you want to sell."
  }
  if (codes.includes("INSUFFICIENT_FUNDS") || /insufficient funds|not enough.*gas/.test(message)) {
    return "Insufficient POL for gas fees."
  }
  if (codes.includes(-32002) || codes.includes("-32002")) {
    return "A wallet request is already pending. Open your wallet to continue."
  }
  if (/wallet not ready|magic not ready/.test(message)) {
    return "Wallet is not ready. Please reconnect and try again."
  }
  if (/browser wallet not found|metamask not found/.test(message)) {
    return "Wallet not found. Please unlock or reconnect your browser wallet."
  }
  if (/no valid authentication|account mismatch|wallet account changed/.test(message)) {
    return "Please reconnect the wallet you used to sign in."
  }
  if (/isn't live on-chain yet/.test(message)) {
    return "This market is not ready for trading yet. Please try again later."
  }
  return fallback
}
