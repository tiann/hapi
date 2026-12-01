import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { drainChildStdout } from './run'

describe('runner child stdout drain', () => {
    it('lets a child that writes far past the pipe buffer exit', async () => {
        const child = spawn(process.execPath, ['-e', "process.stdout.write('x'.repeat(600_000))"], {
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        drainChildStdout(child)

        const exitCode = await new Promise<number | null>((resolve, reject) => {
            const timer = setTimeout(() => {
                child.kill()
                child.stdout?.destroy()
                child.stderr?.destroy()
                reject(new Error('child did not exit within 3000ms; its stdout pipe was full'))
            }, 3000)
            child.once('exit', (code) => {
                clearTimeout(timer)
                resolve(code)
            })
            child.once('error', (error) => {
                clearTimeout(timer)
                reject(error)
            })
        })
        expect(exitCode).toBe(0)
    }, 10_000)
})
