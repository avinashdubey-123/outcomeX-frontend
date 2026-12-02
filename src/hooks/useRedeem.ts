// src/hooks/useRedeem.ts

import { ethers } from "ethers"
import { useRef, useState } from "react"
import { useSelector } from "react-redux"
import { toast } from "sonner"

import type { RootState } from "@/app/store"
import { LOGIN_METHODS } from "@/features/auth/authTypes/loginMethodsTypes"
import { getActiveInjectedProvider } from "@/features/auth/lib/injectedProvider"
import { useMagic } from "@/features/auth/lib/magic"
import { waitForDisputeTransaction as waitForTransaction } from "@/hooks/dispute/transactionHelpers"
import { ADDRESSES, CTF_REDEEM_ABI, NETWORK } from "@/libs/contracts"
import type { Position } from "@/mocks/mockPortfolio"
// ── ABI — only what we need from ConditionalTokens ───────────────────────────

// ── Constants ─────────────────────────────────────────────────────────────────
// parentCollectionId is always bytes32(0) for top-level Polymarket markets
// const PARENT_COLLECTION_ID = ethers.ZeroHash   // "0x000...000" (32 bytes)

// indexSets: which positions to redeem
// 1 = YES (binary 01), 2 = NO (binary 10), [1,2] = both
const INDEX_SET_YES = 1n
const INDEX_SET_NO = 0n

// ── Types ─────────────────────────────────────────────────────────────────────
export type RedeemState = "idle" | "waiting-signature" | "redeeming" | "done" | "error"

// ── Hook ─────────────────────────────────────────────────────────────────────
export const useRedeem = () => {
  const { magic } = useMagic()
  const loginMethod = useSelector((s: RootState) => s.auth.loginMethod)
  const address = useSelector((s: RootState) => s.auth.publicAddress)

  const [redeemState, setRedeemState] = useState<RedeemState>("idle")
  const [redeemError, setRedeemError] = useState<string | null>(null)
  const [redeemingId, setRedeemingId] = useState<string | null>(null)
  const busy = useRef(false)
  const pendingTransactions = useRef(new Map<string, { hash: string; startBlock: number }>())
  // Optimistic local tracking — avoids needing a backend "mark as redeemed" call
  const [redeemedIds, setRedeemedIds] = useState<Set<string>>(new Set())

  // ── get signer (same pattern as useTrade) ────────────────────────────────
  const getSigner = async (): Promise<ethers.JsonRpcSigner> => {
    let provider: ethers.BrowserProvider

    if (loginMethod === LOGIN_METHODS.MetaMask) {
      const p = getActiveInjectedProvider()
      if (!p) throw new Error("Browser wallet not found")
      provider = new ethers.BrowserProvider(p)
    } else {
      if (!magic?.rpcProvider) throw new Error("Magic not ready")
      provider = new ethers.BrowserProvider(magic.rpcProvider as ethers.Eip1193Provider)
    }

    return provider.getSigner()
  }

  // ── main redeem function ──────────────────────────────────────────────────
  const redeem = async (position: Position) => {
    if (busy.current) return

    if (!address) {
      toast.error("Wallet not connected")
      return
    }

    // guard — should not be callable in these states but be safe
    if (!position.isResolved || position.isRedeemed || redeemedIds.has(position.id)) {
      toast.error("Position is not redeemable")
      return
    }

    if (position.winningOutcome !== position.side) {
      toast.error("This was a losing position — nothing to redeem")
      return
    }

    busy.current = true
    setRedeemingId(position.id)
    setRedeemState("waiting-signature")
    setRedeemError(null)

    let publicProvider: ethers.JsonRpcProvider | undefined
    const pendingKey = `${address.toLowerCase()}:${position.id}`
    try {
      const signer = await getSigner()
      if ((await signer.provider.getNetwork()).chainId !== BigInt(NETWORK.chainId))
        throw new Error("Switch your wallet to Polygon Amoy before redeeming.")

      const rpcRequest = new ethers.FetchRequest(
        NETWORK.rpcUrl || "https://polygon-amoy-bor-rpc.publicnode.com",
      )
      rpcRequest.timeout = 15_000
      const provider = new ethers.JsonRpcProvider(rpcRequest)
      publicProvider = provider
      provider.pollingInterval = 2000
      if ((await provider.getNetwork()).chainId !== BigInt(NETWORK.chainId))
        throw new Error("The configured RPC is not connected to Polygon Amoy.")

      let pending = pendingTransactions.current.get(pendingKey)
      if (!pending) {
        const indexSet = position.side === "YES" ? INDEX_SET_YES : INDEX_SET_NO
        const ctf = new ethers.Contract(ADDRESSES.ConditionalTokens, CTF_REDEEM_ABI, signer)
        const request = await ctf
          .getFunction("redeemPositions")
          .populateTransaction(position.collateralToken, position.conditionId, [indexSet])
        const startBlock = await provider.getBlockNumber()
        // Let the wallet estimate gas and fees. Read the broadcast hash directly:
        // sendTransaction can otherwise poll the wallet RPC indefinitely.
        const hash = await signer.sendUncheckedTransaction(request)
        pending = { hash, startBlock }
        pendingTransactions.current.set(pendingKey, pending)
      }
      setRedeemState("redeeming")

      const { hash, startBlock } = pending
      await waitForTransaction({
        wait: async (confirmations, timeout = 120_000) => {
          const deadline = Date.now() + timeout
          // The public RPC may take a moment to see the wallet's broadcast.
          while (Date.now() < deadline) {
            const tx = await provider.getTransaction(hash)
            if (tx)
              return tx
                .replaceableTransaction(startBlock)
                .wait(confirmations, Math.max(1, deadline - Date.now()))
            await new Promise((resolve) => setTimeout(resolve, 1000))
          }
          throw new Error("Confirmation is taking longer than expected.")
        },
      })
      pendingTransactions.current.delete(pendingKey)

      setRedeemState("done")

      // Optimistic update — mark this position as redeemed locally so the button disappears
      // TODO: also call backend API to persist this when the endpoint is available
      setRedeemedIds((prev) => new Set(prev).add(position.id))

      toast.success(`Redeemed! USDC sent to your wallet.`)
    } catch (err: unknown) {
      if (ethers.isError(err, "CALL_EXCEPTION") || ethers.isError(err, "TRANSACTION_REPLACED"))
        pendingTransactions.current.delete(pendingKey)
      const msg = pendingTransactions.current.has(pendingKey)
        ? "Redeem was sent but confirmation is unavailable. Check your wallet; clicking Redeem again will check the existing transaction."
        : err instanceof Error
          ? err.message
          : "Redeem failed"
      const short = msg.split("(")[0]?.trim()
      setRedeemState("error")
      setRedeemError(short || null)
      toast.error(short)
      console.error("Redeem error:", err)
    } finally {
      setRedeemingId(null)
      busy.current = false
      publicProvider?.destroy()
    }
  }

  return {
    redeem,
    redeemState,
    redeemError,
    redeemingId,
    redeemedIds, // Set<string> of position IDs successfully redeemed this session
    isRedeeming: redeemState === "redeeming" || redeemState === "waiting-signature",
  }
}
