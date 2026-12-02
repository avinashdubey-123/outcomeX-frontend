import { ethers } from "ethers"
import { useRef, useState } from "react"

import { useProviderAndSigner } from "@/hooks/auth/useProviderAndSigner"
import {
  getDisputeFees,
  getPendingQueueMessage,
  getTransactionError,
  waitForDisputeTransaction,
} from "@/hooks/dispute/transactionHelpers"
import { ADDRESSES, ERC20_ABI, NETWORK } from "@/libs/contracts"

const ORACLE_ABI = ["function disputeAnswer(bytes32 identifier, uint256 bond) external"]
const PENDING_MESSAGE =
  "The transaction was sent, but confirmation is not available yet. Check it in your wallet or explorer before sending another."

interface PendingTransaction {
  hash: string
  startBlock: number
  nonce?: number
}

export const useDisputeTransactions = () => {
  const { getProviderAndSigner } = useProviderAndSigner()
  const [isApproving, setIsApproving] = useState(false)
  const [approveTxHash, setApproveTxHash] = useState<string | null>(null)
  const [isDisputing, setIsDisputing] = useState(false)
  const [disputeTxHash, setDisputeTxHash] = useState<string | null>(null)
  const [hasPendingTransaction, setHasPendingTransaction] = useState(false)
  const [canResetPendingTransaction, setCanResetPendingTransaction] = useState(false)
  const pendingReset = useRef<(() => Promise<{ success: boolean; error?: string }>) | null>(null)
  const pendingTransactions = useRef(new Map<string, PendingTransaction>())

  const runTransaction = async (
    kind: "approval" | "dispute",
    oracleAddress: string,
    bondAmount: string,
    onStatusUpdate: (msg: string) => void,
    identifier?: string,
  ) => {
    const setBusy = kind === "approval" ? setIsApproving : setIsDisputing
    const setHash = kind === "approval" ? setApproveTxHash : setDisputeTxHash
    setBusy(true)
    setCanResetPendingTransaction(false)
    pendingReset.current = null
    let publicProvider: ethers.JsonRpcProvider | undefined
    let pending: PendingTransaction | undefined
    let storageKey: string | undefined
    try {
      if (!ethers.isAddress(oracleAddress) || oracleAddress === ethers.ZeroAddress)
        throw new Error("Oracle address is unavailable. Please refresh and try again.")
      const { provider, signer } = await getProviderAndSigner()
      if ((await provider.getNetwork()).chainId !== BigInt(NETWORK.chainId))
        throw new Error("Switch your wallet to Polygon Amoy before continuing.")
      const owner = await signer.getAddress()
      const transactionScope = `dispute_tx_${NETWORK.chainId}_${owner.toLowerCase()}_${oracleAddress.toLowerCase()}`
      // A previously broadcast dispute must be checked before spending another approval fee.
      if (
        kind === "approval" &&
        identifier &&
        (pendingTransactions.current.has(`${transactionScope}_dispute_${identifier}`) ||
          localStorage.getItem(`${transactionScope}_dispute_${identifier}`))
      )
        return { success: true, txHash: "dispute-already-sent" }
      storageKey = `dispute_tx_${NETWORK.chainId}_${owner.toLowerCase()}_${oracleAddress.toLowerCase()}_${kind}_${kind === "dispute" ? identifier : "usdc"}`
      pending = pendingTransactions.current.get(storageKey)
      const stored = localStorage.getItem(storageKey)
      if (!pending && stored) {
        const parsed = JSON.parse(stored) as PendingTransaction
        if (
          !ethers.isHexString(parsed.hash, 32) ||
          !Number.isSafeInteger(parsed.startBlock) ||
          parsed.startBlock < 0 ||
          (parsed.nonce != null && (!Number.isSafeInteger(parsed.nonce) || parsed.nonce < 0))
        )
          throw new Error(
            "Saved transaction details are invalid. Check your wallet before trying again.",
          )
        pending = parsed
      }
      if (pending) setHash(pending.hash)
      const rpcRequest = new ethers.FetchRequest(
        NETWORK.rpcUrl || "https://polygon-amoy-bor-rpc.publicnode.com",
      )
      rpcRequest.timeout = 15_000
      publicProvider = new ethers.JsonRpcProvider(rpcRequest)
      publicProvider.pollingInterval = 2000
      if ((await publicProvider.getNetwork()).chainId !== BigInt(NETWORK.chainId))
        throw new Error("The configured RPC is not connected to Polygon Amoy.")

      let tx: ethers.TransactionResponse | null
      if (pending) {
        onStatusUpdate("Checking the existing transaction...")
        const [savedTx, receipt, confirmedNonce, pendingNonce] = await Promise.all([
          publicProvider.getTransaction(pending.hash),
          publicProvider.getTransactionReceipt(pending.hash),
          publicProvider.getTransactionCount(owner, "latest"),
          publicProvider.getTransactionCount(owner, "pending"),
        ])
        tx = savedTx
        if (receipt) {
          localStorage.removeItem(storageKey)
          pendingTransactions.current.delete(storageKey)
          pending = undefined
          setHasPendingTransaction(false)
          if (receipt.status !== 1) {
            setHash(null)
            return {
              success: false,
              error: "The previous transaction reverted. You can try again.",
            }
          }
          setHash(receipt.hash)
          return { success: true, txHash: receipt.hash }
        }
        const savedNonce = tx?.nonce ?? pending.nonce
        if (savedNonce != null && confirmedNonce > savedNonce) {
          localStorage.removeItem(storageKey)
          pendingTransactions.current.delete(storageKey)
          pending = undefined
          setHash(null)
          setHasPendingTransaction(false)
          return {
            success: false,
            error: "The previous transaction was cancelled or replaced. You can try again.",
          }
        }
        if (!tx) {
          // Older records only stored a hash. A missing hash alone cannot prove cancellation.
          // Offer an explicit reset once this RPC reports no pending transactions for the wallet.
          if (confirmedNonce === pendingNonce) {
            const savedKey = storageKey
            const savedHash = pending.hash
            pendingReset.current = async () => {
              const resetProvider = new ethers.JsonRpcProvider(rpcRequest)
              try {
                const [visibleTx, minedReceipt, latestNonce, nextNonce] = await Promise.all([
                  resetProvider.getTransaction(savedHash),
                  resetProvider.getTransactionReceipt(savedHash),
                  resetProvider.getTransactionCount(owner, "latest"),
                  resetProvider.getTransactionCount(owner, "pending"),
                ])
                if (visibleTx || minedReceipt || latestNonce !== nextNonce)
                  return {
                    success: false,
                    error: "Transaction status changed. Check its status again before resetting.",
                  }
                localStorage.removeItem(savedKey)
                pendingTransactions.current.delete(savedKey)
                setHash(null)
                setHasPendingTransaction(false)
                setCanResetPendingTransaction(false)
                pendingReset.current = null
                return { success: true }
              } catch {
                return {
                  success: false,
                  error: "Could not verify the transaction. Please try again.",
                }
              } finally {
                resetProvider.destroy()
              }
            }
            setCanResetPendingTransaction(true)
          }
          setHasPendingTransaction(true)
          return {
            success: false,
            pending: true,
            txHash: pending.hash,
            error:
              confirmedNonce === pendingNonce
                ? "This saved transaction is no longer visible on the network. If you cancelled it in your wallet, reset the saved transaction to try again."
                : PENDING_MESSAGE,
          }
        }
        const previousNonce = pending.nonce
        pending.nonce = tx.nonce
        pendingTransactions.current.set(storageKey, pending)
        if (previousNonce !== tx.nonce) localStorage.setItem(storageKey, JSON.stringify(pending))
        tx = tx.replaceableTransaction(pending.startBlock)
      } else {
        const contract = new ethers.Contract(
          kind === "approval" ? ADDRESSES.USDC : oracleAddress,
          kind === "approval" ? ERC20_ABI : ORACLE_ABI,
          signer,
        )
        if (kind === "approval") {
          const allowance = (await contract.getFunction("allowance")(
            owner,
            oracleAddress,
          )) as bigint
          if (allowance >= BigInt(bondAmount)) return { success: true, txHash: "already-approved" }
        }
        const [confirmedNonce, pendingNonce] = await Promise.all([
          publicProvider.getTransactionCount(owner, "latest"),
          publicProvider.getTransactionCount(owner, "pending"),
        ])
        const queueMessage = getPendingQueueMessage(confirmedNonce, pendingNonce)
        if (queueMessage) throw new Error(queueMessage)
        const fees = getDisputeFees(await publicProvider.getFeeData())
        const startBlock = await publicProvider.getBlockNumber()
        onStatusUpdate(
          `Please confirm the ${kind === "approval" ? "USDC approval" : "dispute"} in your wallet...`,
        )
        const request =
          kind === "approval"
            ? await contract
                .getFunction("approve")
                .populateTransaction(oracleAddress, BigInt(bondAmount), {
                  gasLimit: 100_000n,
                  nonce: pendingNonce,
                  ...fees,
                })
            : await contract
                .getFunction("disputeAnswer")
                .populateTransaction(identifier, BigInt(bondAmount), {
                  gasLimit: 300_000n,
                  nonce: pendingNonce,
                  ...fees,
                })
        // Read the wallet's broadcast hash directly. JsonRpcSigner.sendTransaction can
        // otherwise poll the wallet RPC indefinitely before returning a response.
        const hash = await signer.sendUncheckedTransaction(request)
        pending = { hash, startBlock, nonce: pendingNonce }
        setHash(hash)
        // Retain the original transaction across reloads and timeouts; never blindly resubmit it.
        pendingTransactions.current.set(storageKey, pending)
        localStorage.setItem(storageKey, JSON.stringify(pending))
        tx = await publicProvider.getTransaction(hash)
        if (!tx) {
          setHasPendingTransaction(true)
          return { success: false, pending: true, txHash: hash, error: PENDING_MESSAGE }
        }
        tx = tx.replaceableTransaction(startBlock)
      }
      const confirmedNonce = await publicProvider.getTransactionCount(owner, "latest")
      const queueMessage = getPendingQueueMessage(confirmedNonce, tx.nonce)
      if (queueMessage) {
        setHasPendingTransaction(true)
        return { success: false, pending: true, txHash: pending.hash, error: queueMessage }
      }
      onStatusUpdate(
        `${kind === "approval" ? "Approval" : "Dispute"} sent. Waiting for confirmation...`,
      )
      const receipt = await waitForDisputeTransaction(tx)
      localStorage.removeItem(storageKey)
      pendingTransactions.current.delete(storageKey)
      setHash(receipt.hash)
      setHasPendingTransaction(false)
      onStatusUpdate(`✅ ${kind === "approval" ? "USDC approval" : "Dispute"} confirmed!`)
      return { success: true, txHash: receipt.hash }
    } catch (error: unknown) {
      const finalFailure =
        ethers.isError(error, "CALL_EXCEPTION") || ethers.isError(error, "TRANSACTION_REPLACED")
      if (pending && !finalFailure) {
        setHasPendingTransaction(true)
        return { success: false, pending: true, txHash: pending.hash, error: PENDING_MESSAGE }
      }
      if (storageKey && finalFailure) {
        localStorage.removeItem(storageKey)
        pendingTransactions.current.delete(storageKey)
        setHash(null)
      }
      setHasPendingTransaction(false)
      return { success: false, error: getTransactionError(error) }
    } finally {
      setBusy(false)
      publicProvider?.destroy()
    }
  }

  const approveUSDC = (
    oracleAddress: string,
    bondAmount: string,
    onStatusUpdate: (msg: string) => void,
    identifier: string,
  ) => runTransaction("approval", oracleAddress, bondAmount, onStatusUpdate, identifier)

  const submitDisputeTransaction = (
    identifier: string,
    bondAmount: string,
    onStatusUpdate: (msg: string) => void,
  ) =>
    runTransaction(
      "dispute",
      import.meta.env.VITE_ORACLE_ADDRESS || import.meta.env.VITE_UMA_ADDRESS || "",
      bondAmount,
      onStatusUpdate,
      identifier,
    )

  return {
    approveUSDC,
    isApproving,
    approveTxHash,
    submitDisputeTransaction,
    isDisputing,
    disputeTxHash,
    hasPendingTransaction,
    canResetPendingTransaction,
    resetPendingTransaction: async () =>
      pendingReset.current
        ? pendingReset.current()
        : { success: false, error: "Check the transaction status before resetting." },
  }
}
