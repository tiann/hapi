import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import {
    createServer as createHttpServer,
    request as createHttpRequest,
    type IncomingMessage,
    type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The Playwright web server owns this origin; the fixture server below mirrors it under a second
// origin so a test can control the page origin (same-origin reads, or HTTPS for mixed content).
const VITE_HOST = '127.0.0.1'
const VITE_PORT = 5173

export type FixtureRequestHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => boolean

export type FixtureServer = {
    origin: string
    /** Paths the browser asked for, in order: `METHOD /path?query`. */
    requests: string[]
    close: () => Promise<void>
}

export function hasOpenSsl(): boolean {
    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' })
        return true
    } catch {
        return false
    }
}

// A throwaway certificate for `127.0.0.1`, valid for one day and thrown away with the server, so no
// key material ever lives in the repository.
async function selfSignedCertificate(): Promise<{ key: Buffer; cert: Buffer }> {
    const directory = await mkdtemp(join(tmpdir(), 'hapi-e2e-tls-'))
    const keyPath = join(directory, 'key.pem')
    const certPath = join(directory, 'cert.pem')
    try {
        execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
            '-keyout', keyPath, '-out', certPath,
            '-subj', '/CN=127.0.0.1',
            '-addext', 'subjectAltName=IP:127.0.0.1',
        ], { stdio: 'ignore' })
        return { key: await readFile(keyPath), cert: await readFile(certPath) }
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}

// Serves the app from its own origin by proxying the Vite dev server, so a test can exercise
// behaviour that depends on the page origin (same-origin fetch bodies, HTTPS mixed content) without
// changing the shared Playwright web server. `handle` gets the first chance at every request.
export async function startFixtureServer(options: {
    tls?: boolean
    handle?: FixtureRequestHandler
} = {}): Promise<FixtureServer> {
    const requests: string[] = []
    const handler = (request: IncomingMessage, response: ServerResponse) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        requests.push(`${request.method ?? 'GET'} ${url.pathname}${url.search}`)
        if (options.handle?.(request, response, url)) return
        const upstream = createHttpRequest({
            host: VITE_HOST,
            port: VITE_PORT,
            path: request.url,
            method: request.method,
            headers: { ...request.headers, host: `${VITE_HOST}:${VITE_PORT}` },
        }, (upstreamResponse) => {
            response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
            upstreamResponse.pipe(response)
        })
        upstream.on('error', () => {
            if (!response.headersSent) response.writeHead(502)
            response.end()
        })
        request.pipe(upstream)
    }

    const server = options.tls
        ? createHttpsServer(await selfSignedCertificate(), handler)
        : createHttpServer(handler)
    // The Vite client opens an HMR socket this server does not proxy; closing the upgrade keeps it
    // from filling the console with connection resets.
    server.on('upgrade', (_request, socket) => socket.destroy())
    await new Promise<void>((resolve) => server.listen(0, VITE_HOST, resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected a TCP address')

    return {
        origin: `${options.tls ? 'https' : 'http'}://${VITE_HOST}:${address.port}`,
        requests,
        close: () => new Promise<void>((resolve, reject) => {
            server.close((error: Error | null | undefined) => (error ? reject(error) : resolve()))
        }),
    }
}
