import type { FeeData, TransactionReceipt, TransactionResponse } from "ethers"
import { isError } from "ethers"

export const CONFIRMATION_TIMEOUT_MS = 120_000

export function getDisputeFees(
  fees: Pick<FeeData, "maxFeePerGas" | "maxPriorityFeePerGas" | "gasPrice">,
) {
  const suggestedTip = fees.maxPriorityFeePerGas ?? 0n
  const maxPriorityFeePerGas = suggestedTip > 30_000_000_000n ? suggestedTip : 30_000_000_000n
  // Preserve the base-fee headroom when raising the tip to Amoy's minimum.
  const maxFeePerGas =
    fees.maxFeePerGas != null
      ? fees.maxFeePerGas + (maxPriorityFeePerGas - suggestedTip)
      : fees.gasPrice != null
        ? fees.gasPrice * 2n + maxPriorityFeePerGas
        : null
  if (maxFeePerGas == null || maxFeePerGas < maxPriorityFeePerGas)
    throw new Error("Could not get current network fees. Please try again.")
  return { maxFeePerGas, maxPriorityFeePerGas }
}

export function getTransactionError(error: unknown) {
  if (
    isError(error, "ACTION_REJECTED") ||
    (typeof error === "object" && error !== null && "code" in error && error.code === 4001)
  )
    return "You rejected the request in your wallet."
  if (isError(error, "INSUFFICIENT_FUNDS")) return "Insufficient POL to pay the network fee."
  if (isError(error, "CALL_EXCEPTION"))
    return "The transaction reverted. Refresh the market before trying again."
  if (isError(error, "TRANSACTION_REPLACED") && error.cancelled)
    return "The transaction was cancelled or replaced in your wallet."
  return error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Transaction failed. Please try again."
}

export async function waitForDisputeTransaction(
  tx: Pick<TransactionResponse, "wait">,
  timeout = CONFIRMATION_TIMEOUT_MS,
): Promise<TransactionReceipt> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // The outer deadline also covers RPC calls before ethers starts its own wait timer.
    const receipt = await Promise.race([
      tx.wait(1, timeout).catch((error: unknown) => {
        if (
          isError(error, "TRANSACTION_REPLACED") &&
          !error.cancelled &&
          error.receipt?.status === 1
        )
          return error.receipt
        throw error
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Confirmation is taking longer than expected.")),
          timeout,
        )
      }),
    ])
    if (!receipt || receipt.status !== 1)
      throw Object.assign(new Error("The transaction did not confirm successfully."), {
        code: "CALL_EXCEPTION",
      })
    return receipt
  } finally {
    clearTimeout(timer)
  }
}

export function getPendingQueueMessage(confirmedNonce: number, pendingNonce: number) {
  const count = pendingNonce - confirmedNonce
  if (count <= 0) return null
  return `Your wallet has ${count} earlier pending transaction${count === 1 ? "" : "s"}. Speed up or cancel the oldest pending transaction (nonce ${confirmedNonce}) in your wallet before continuing.`
}
