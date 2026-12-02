import { useEffect, useState } from "react"

// Refresh eligibility while a market or dispute page stays open.
export function useDisputeClock() {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [])
  return now
}
