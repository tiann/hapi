import { createContext, useContext } from 'react'

export type ChatCodeWrapScroll = {
    isFollowingTail: () => boolean
    onReflow: () => void
}

export const ChatCodeWrapScrollContext = createContext<ChatCodeWrapScroll | undefined>(undefined)

export function useChatCodeWrapScroll(): ChatCodeWrapScroll | undefined {
    return useContext(ChatCodeWrapScrollContext)
}
