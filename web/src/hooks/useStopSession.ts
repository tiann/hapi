import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, type ApiClient } from '@/api/client'
import type { ForceStopOutcome } from '@hapi/protocol/schemas'
import { stopNoticeFor } from '@/components/StopNotice'
import { useOptionalToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'

/**
 * How long the agent is given after Stop before the session is made to stop.
 * A turn that is going to stop on an abort has stopped well within this.
 */
export const STOP_FORCE_AFTER_MS = 5_000
/** Past this a stop the hub has not answered is reported as failed: the hub ends a process within about half a minute. */
export const FORCE_STOP_DEADLINE_MS = 35_000

/**
 * - `stopping`: the abort is out; the agent has not stopped yet.
 * - `forcing`: the hub is ending the session's process.
 * - `stopped`: the agent stopped.
 * - `forced`: the hub ended the process; the session is offline until its next message.
 * - `detached`: the hub could only mark the session stopped here.
 * - `failed`: the hub could not be made to stop the session.
 */
export type StopPhase = 'stopping' | 'forcing' | 'stopped' | 'forced' | 'detached' | 'failed'

const PHASE_OF_OUTCOME: Record<ForceStopOutcome, StopPhase> = {
    'already-idle': 'stopped',
    aborted: 'stopped',
    killed: 'forced',
    detached: 'detached',
}

/** Whether a stop is under way: the button is spinning and does nothing. */
export function stopIsUnderWay(phase: StopPhase | null): boolean {
    return phase === 'stopping' || phase === 'forcing'
}

/** Whether the last stop of the session is over and left it as it is. What is
 * in the queue then is not on its way: the agent is free and did not take it. */
export function stopIsOver(phase: StopPhase | null): boolean {
    return phase === 'stopped' || phase === 'forced' || phase === 'detached'
}

export type UseStopSessionInput = {
    api: ApiClient | null
    sessionId: string
    /**
     * The turn the Stop button is for is still on. A session counts as stopped
     * when this is gone, whatever became of the abort request.
     */
    running: boolean
    /** The session can be picked up again once its process is ended, so the process may be ended. */
    canKill: boolean
    /** Messages parked in the queue. */
    parkedCount: number
    /** Sends what is parked: the rows' own "send now", or a resume of a session that is offline. */
    sendParked: () => Promise<void>
    /** The hub took the abort. */
    onAborted?: () => void
}

export type StopSessionState = {
    phase: StopPhase | null
    /** A stop is under way. */
    busy: boolean
    /** The last stop left rows in the queue: they are parked at once. */
    parkedAtOnce: boolean
    /** Starts a stop. The notice is up at once, before anything is asked of the hub. */
    stop: () => void
    /** Ends the session's process now, without waiting. */
    force: () => void
    /** Asks for the stop again after the hub could not make it. */
    retry: () => void
    /** Sends what is parked. */
    send: () => void
}

type Progress = {
    phase: StopPhase | null
    /**
     * A stop that could only be marked on the hub's side (`detached`) is over:
     * the turn it was about is back. Its notice stays its time.
     */
    over: boolean
}

const NO_PROGRESS: Progress = { phase: null, over: false }

/**
 * Stop the session, and say what is becoming of it in a floating notice.
 *
 * The notice is up the moment Stop is pressed. What it says follows the hub:
 * a session is stopped when the hub reports its turn as over, whatever became
 * of the abort request. An abort that could not reach the agent (its CLI
 * socket is gone, or it did not answer) has the hub end the process at once.
 * So does an agent still running five seconds on, or the user pressing "force".
 */
export function useStopSession(input: UseStopSessionInput): StopSessionState {
    const { api, sessionId, running, parkedCount } = input
    const toast = useOptionalToast()
    const { t } = useTranslation()
    // A stop belongs to the session it was asked for: the same view may be shown for another one.
    const [askedFor, setAskedFor] = useState('')
    const [progress, setProgress] = useState<Progress>(NO_PROGRESS)
    const phase = askedFor === sessionId ? progress.phase : null
    const over = askedFor === sessionId ? progress.over : false

    const attemptRef = useRef(0)
    const phaseRef = useRef<StopPhase | null>(null)
    const forcingRef = useRef(false)
    const dismissedRef = useRef(false)
    const wasRunningRef = useRef(running)
    /** The notice's own button was pressed while it was up: its going down is that, not a dismissal. */
    const pressedOnNoticeRef = useRef(false)
    // Read at call time, so that the handlers are the same objects from render to render.
    const latest = useRef(input)
    latest.current = input
    const toastRef = useRef(toast)
    toastRef.current = toast

    const noticeKey = `stop:${sessionId}`

    const publish = useCallback((next: StopPhase | null) => {
        phaseRef.current = next
        setAskedFor(sessionId)
        setProgress({ phase: next, over: false })
    }, [sessionId])

    /** Have the hub end the session's process. The request's answer ends the stop, one way or the other. */
    const beginForce = useCallback((attempt: number) => {
        if (attempt !== attemptRef.current || forcingRef.current) return
        const hub = latest.current.api
        if (!hub) {
            publish('failed')
            return
        }
        forcingRef.current = true
        publish('forcing')
        let timer: ReturnType<typeof setTimeout> | undefined
        const noAnswer = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), FORCE_STOP_DEADLINE_MS)
        })
        const settle = (stop: StopPhase | null) => {
            clearTimeout(timer)
            if (attempt !== attemptRef.current) return
            forcingRef.current = false
            publish(stop)
        }
        Promise.race([hub.forceStopSession(sessionId, { kill: latest.current.canKill }), noAnswer]).then(
            (result) => {
                const outcome: ForceStopOutcome | undefined = result?.outcome
                settle(outcome !== undefined && outcome in PHASE_OF_OUTCOME ? PHASE_OF_OUTCOME[outcome] : 'failed')
            },
            () => settle('failed'),
        )
    }, [publish, sessionId])

    const stop = useCallback(() => {
        if (stopIsUnderWay(phaseRef.current)) return
        const attempt = ++attemptRef.current
        forcingRef.current = false
        dismissedRef.current = false
        publish('stopping')
        const hub = latest.current.api
        if (!hub) {
            beginForce(attempt)
            return
        }
        hub.abortSession(sessionId).then(
            () => {
                if (attempt !== attemptRef.current) return
                latest.current.onAborted?.()
            },
            (error: unknown) => {
                if (attempt !== attemptRef.current || phaseRef.current !== 'stopping') return
                if (error instanceof ApiError && error.code === 'session_inactive') {
                    publish('stopped')
                    return
                }
                // Nothing took the abort (no CLI socket in the session, or one that did not answer):
                // ending the process is not to wait the five seconds for.
                beginForce(attempt)
            }
        )
    }, [beginForce, publish, sessionId])

    /** Ends the process now: from the notice while the agent is still running, or again after the hub could not. */
    const force = useCallback(() => {
        if (phaseRef.current === null || phaseRef.current === 'forcing') return
        // A toast takes itself down as its button is pressed. That is not the notice dismissed:
        // the user asked for the stop and is to see it through.
        pressedOnNoticeRef.current = true
        beginForce(attemptRef.current)
    }, [beginForce])

    const dismiss = useCallback(() => {
        dismissedRef.current = true
        toastRef.current?.dismissToast(noticeKey)
    }, [noticeKey])

    const send = useCallback(() => {
        dismiss()
        // The sender says why itself if it could not (a resume is the router's, and it has its own notice).
        void latest.current.sendParked().catch(() => {})
    }, [dismiss])

    // Five seconds in, an agent still running is made to stop.
    useEffect(() => {
        if (phase !== 'stopping') return
        const attempt = attemptRef.current
        const timer = setTimeout(() => beginForce(attempt), STOP_FORCE_AFTER_MS)
        return () => clearTimeout(timer)
    }, [phase, beginForce])

    // What the hub says of the session is what the notice goes by.
    useEffect(() => {
        const wasRunning = wasRunningRef.current
        wasRunningRef.current = running
        if (phase === 'stopping') {
            if (!running) publish('stopped')
            return
        }
        if (phase === 'failed' && !running) {
            // It stopped after all.
            publish('stopped')
            return
        }
        if (!stopIsOver(phase) || wasRunning || !running) return
        if (phase === 'detached') {
            // Not a new turn: the one that could not be stopped, back with its machine's answer.
            // The Stop button is back with it, and the notice stays its time to say what became of the stop.
            setProgress((prev) => (prev.phase === 'detached' && !prev.over ? { ...prev, over: true } : prev))
            return
        }
        // A notice of a session that has stopped is history once the agent works again.
        publish(null)
    }, [phase, running, publish])

    // The notice: one toast under one name, replaced in place as the stop goes on.
    const noticeKeyRef = useRef(noticeKey)
    noticeKeyRef.current = noticeKey
    const noticeT = useRef(t)
    noticeT.current = t
    const addToastRef = useRef(toast?.addToast)
    addToastRef.current = toast?.addToast
    // The session the notice is up for, if it is not this one: that one's goes down.
    const noticeUpForRef = useRef<string | null>(null)
    useEffect(() => {
        if (!addToastRef.current) return
        // A stop that fails is said even after its notice was closed: the user is to know, and can retry.
        if (phase === null || (dismissedRef.current && phase !== 'failed')) {
            toastRef.current?.dismissToast(noticeKey)
            return
        }
        if (noticeUpForRef.current !== null && noticeUpForRef.current !== noticeKey) {
            toastRef.current?.dismissToast(noticeUpForRef.current)
        }
        noticeUpForRef.current = noticeKey
        const view = stopNoticeFor({ phase, parkedCount }, { force, retry: force, send }, noticeT.current)
        addToastRef.current({
            key: noticeKey,
            title: view.title,
            body: view.body,
            sessionId: '',
            url: '',
            action: view.action,
            durationMs: view.durationMs,
        })
    }, [phase, parkedCount, noticeKey, force, send])
    // Up, and then not: closed from the toast itself, or its time up. That is the notice
    // dismissed, like from anything of its own. Known as the list is read, so that the notice
    // is not put straight back up in the same round that it went down.
    const noticeIsUp = toast?.toasts.some((item) => item.key === noticeKey) ?? false
    const wasUpRef = useRef(false)
    if (wasUpRef.current && !noticeIsUp) {
        if (pressedOnNoticeRef.current) pressedOnNoticeRef.current = false
        else dismissedRef.current = true
    }
    wasUpRef.current = noticeIsUp

    // Gone with the view of the session: the stop itself goes on in the hub, and its result is the session's state.
    useEffect(() => () => {
        attemptRef.current += 1
        toastRef.current?.dismissToast(noticeKeyRef.current)
    }, [])

    return {
        phase,
        busy: stopIsUnderWay(phase),
        // The last stop left rows in the queue, and the agent has not worked again since: they are parked at once.
        parkedAtOnce: stopIsOver(phase) && !over,
        stop,
        force,
        // The same ask: the abort had its chance.
        retry: force,
        send,
    }
}
