import { useCallback, useEffect, useRef, useState } from 'react'
import { copyText } from '../lib/clipboard.ts'

const COPY_FEEDBACK_DURATION_MS = 2_000

/** Copy text and manage the shared copied/error feedback lifecycle, including unmount safety. */
export function useCopyFeedback() {
  const [isCopied, setIsCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const isMounted = useRef(true)

  useEffect(() => {
    isMounted.current = true
    return () => {
      isMounted.current = false
      clearTimeout(resetTimer.current)
    }
  }, [])

  const copy = useCallback(async (value: string, errorMessage: string): Promise<boolean> => {
    const copied = await copyText(value)
    if (!isMounted.current) return false

    if (!copied) {
      setCopyError(errorMessage)
      return false
    }

    setCopyError(null)
    setIsCopied(true)
    // Restart rather than stack: a second copy while the first countdown runs would otherwise be
    // cut short by the older timer, dropping the confirmation before its two seconds are up.
    clearTimeout(resetTimer.current)
    resetTimer.current = setTimeout(() => {
      if (isMounted.current) setIsCopied(false)
    }, COPY_FEEDBACK_DURATION_MS)
    return true
  }, [])

  return { copy, copyError, isCopied }
}
