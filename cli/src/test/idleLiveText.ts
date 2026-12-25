import { LiveTextPublisher } from '@/api/liveText'

/** A real publisher nobody watches, for session fakes that do not test live text. */
export const idleLiveText = () => new LiveTextPublisher({ ready: () => false, delta: () => {}, end: () => {} })
