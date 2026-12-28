import { create } from 'zustand'
import type { Feedback } from '../api/types'

interface FeedbackState {
  /** What is being written, or null. */
  open: Feedback['type'] | null
  write(type: Feedback['type']): void
  close(): void
}

export const useFeedback = create<FeedbackState>((set) => ({
  open: null,
  write: (type) => set({ open: type }),
  close: () => set({ open: null })
}))
