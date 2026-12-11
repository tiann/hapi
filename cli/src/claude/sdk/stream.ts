/**
 * Stream implementation for handling async message streams
 * Provides an async iterable interface for processing SDK messages
 */

export const DEFAULT_STREAM_HIGH_WATER_MARK = 512
export const DEFAULT_STREAM_LOW_WATER_MARK = 128

export interface StreamOptions {
    onReturn?: () => void
    onPause?: () => void
    onResume?: () => void
    highWaterMark?: number
    lowWaterMark?: number
}

/**
 * Generic async stream implementation
 * Handles O(1) head-cursor queuing, backpressure callbacks, error propagation, and proper cleanup
 */
export class Stream<T> implements AsyncIterableIterator<T> {
    private queue: Array<T | undefined> = []
    private head = 0
    private readResolve?: (value: IteratorResult<T>) => void
    private readReject?: (error: Error) => void
    private isDone = false
    private terminalError?: Error
    private started = false
    private paused = false

    private readonly returned?: () => void
    private readonly onPause?: () => void
    private readonly onResume?: () => void
    private readonly highWaterMark: number
    private readonly lowWaterMark: number

    constructor(returnedOrOptions?: (() => void) | StreamOptions) {
        if (typeof returnedOrOptions === 'function') {
            this.returned = returnedOrOptions
            this.highWaterMark = DEFAULT_STREAM_HIGH_WATER_MARK
            this.lowWaterMark = DEFAULT_STREAM_LOW_WATER_MARK
        } else {
            this.returned = returnedOrOptions?.onReturn
            this.onPause = returnedOrOptions?.onPause
            this.onResume = returnedOrOptions?.onResume
            this.highWaterMark = returnedOrOptions?.highWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK
            this.lowWaterMark = returnedOrOptions?.lowWaterMark ?? DEFAULT_STREAM_LOW_WATER_MARK
        }
    }

    /** Number of buffered items awaiting consumption. */
    get queuedCount(): number {
        return this.queue.length - this.head
    }

    /** Whether backpressure pause is currently active. */
    get isPaused(): boolean {
        return this.paused
    }

    private maybeResume(): void {
        if (this.paused && this.queuedCount <= this.lowWaterMark) {
            this.paused = false
            this.onResume?.()
        }
    }

    /**
     * Implements async iterable protocol
     */
    [Symbol.asyncIterator](): AsyncIterableIterator<T> {
        if (this.started) {
            throw new Error('Stream can only be iterated once')
        }
        this.started = true
        return this
    }

    /**
     * Gets the next value from the stream
     */
    async next(): Promise<IteratorResult<T>> {
        if (this.terminalError) {
            return Promise.reject(this.terminalError)
        }

        // Return queued items first via O(1) head cursor
        if (this.head < this.queue.length) {
            const value = this.queue[this.head] as T
            this.queue[this.head] = undefined
            this.head += 1

            if (this.head === this.queue.length) {
                this.queue = []
                this.head = 0
            } else if (this.head >= 64 && this.head * 2 >= this.queue.length) {
                this.queue = this.queue.slice(this.head)
                this.head = 0
            }

            this.maybeResume()

            return Promise.resolve({
                done: false,
                value
            })
        }

        // Check terminal states
        if (this.isDone) {
            return Promise.resolve({ done: true, value: undefined })
        }

        // Wait for new data
        return new Promise((resolve, reject) => {
            this.readResolve = resolve
            this.readReject = reject
        })
    }

    /**
     * Adds a value to the stream
     */
    enqueue(value: T): void {
        if (this.isDone || this.terminalError) {
            return
        }

        if (this.readResolve) {
            // Direct delivery to waiting consumer
            const resolve = this.readResolve
            this.readResolve = undefined
            this.readReject = undefined
            resolve({ done: false, value })
        } else {
            // Queue for later consumption
            this.queue.push(value)
            if (!this.paused && this.queuedCount >= this.highWaterMark) {
                this.paused = true
                this.onPause?.()
            }
        }
    }

    /**
     * Marks the stream as complete
     */
    done(): void {
        if (this.isDone || this.terminalError) {
            return
        }

        this.isDone = true
        if (this.readResolve) {
            const resolve = this.readResolve
            this.readResolve = undefined
            this.readReject = undefined
            resolve({ done: true, value: undefined })
        }
    }

    /**
     * Propagates an error through the stream
     */
    error(error: Error): void {
        if (this.isDone || this.terminalError) {
            return
        }

        this.terminalError = error
        this.queue = []
        this.head = 0
        this.maybeResume()
        if (this.readReject) {
            const reject = this.readReject
            this.readResolve = undefined
            this.readReject = undefined
            reject(error)
        }
    }

    /**
     * Implements async iterator cleanup
     */
    async return(): Promise<IteratorResult<T>> {
        this.isDone = true
        this.queue = []
        this.head = 0
        this.maybeResume()
        if (this.returned) {
            this.returned()
        }
        return Promise.resolve({ done: true, value: undefined })
    }

    get hasTerminalError(): boolean {
        return this.terminalError !== undefined
    }
}
