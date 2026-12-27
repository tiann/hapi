// Linux, Node 22+, util-linux unshare, iproute2, and either Bun or an absolute HAPI_EXE.
// HAPI_DCL_PATH="$(command -v dcl)" node e2e/dcl-models.cjs [--global-default]
// No fallback to the host network. Exiting namespace PID 1 also kills detached runners/workers.
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn, spawnSync } = require('node:child_process')
const { randomUUID, randomBytes } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')

const root = path.resolve(__dirname, '..')
const host = '127.0.0.1'
const dcl = process.env.HAPI_DCL_PATH
const exe = process.env.HAPI_EXE
const systemPath = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

class TestFailure extends Error {}

function check(ok, message) {
    if (!ok) throw new TestFailure(message)
}

function isolate() {
    check(process.platform === 'linux' && process.getuid() !== 0, 'Run as a regular Linux user')
    const bun = process.env.BUN || process.env.PATH.split(':').map(dir => path.join(dir, 'bun'))
        .find(file => path.isAbsolute(file) && fs.existsSync(file))
    for (const file of [dcl, exe || bun]) {
        check(file && path.isAbsolute(file), 'Need absolute HAPI_DCL_PATH and HAPI_EXE or Bun')
        fs.accessSync(file, fs.constants.X_OK)
    }
    const temp = path.join(root, 'temp')
    fs.mkdirSync(temp, { recursive: true })
    const base = fs.mkdtempSync(path.join(temp, 'dcl-e2e-'))
    try {
        const home = path.join(base, 'home')
        const work = path.join(home, 'work')
        const data = path.join(base, 'data')
        for (const dir of [work, `${data}/config`, `${base}/hapi`, `${base}/tmp`]) {
            fs.mkdirSync(dir, { recursive: true })
        }
        const run = spawnSync('unshare', [
            '--map-root-user', '--net', '--pid', '--mount-proc', '--fork', '--kill-child',
            process.execPath, __filename, '--isolated', fs.readlinkSync('/proc/self/ns/net')
        ], {
            cwd: work, stdio: ['ignore', 'inherit', 'inherit'], timeout: 180_000, killSignal: 'SIGKILL',
            env: {
                PATH: exe ? systemPath : `${path.dirname(bun)}:${systemPath}`,
                HOME: home, TMPDIR: `${base}/tmp`, HAPI_HOME: `${base}/hapi`, LANG: 'C.UTF-8',
                GIT_CEILING_DIRECTORIES: home,
                DEEPSEEK_CODE_DATA_DIR: data, HAPI_DCL_PATH: dcl,
                ...(exe ? { HAPI_EXE: exe } : { BUN: bun }),
                ...(process.argv.includes('--global-default') ? { GLOBAL_DEFAULT: '1' } : {}),
                ...(process.argv.includes('--defaults-only') ? { DEFAULTS_ONLY: '1' } : {})
            }
        })
        check(run.status === 0, 'Isolated test failed (requires user, PID and network namespaces)')
    } finally {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    }
}

// With neither a global preference nor a model override, default must omit the wire field.
// --global-default separately checks DCL's application of its own configured preference.
const globalEffort = process.env.GLOBAL_DEFAULT ? 'medium' : undefined
const defaults = { id: 'baseline', wire: globalEffort, mode: 'auto', levels: { low: 'low', medium: 'medium' } }
const first = { id: 'alpha', effort: 'high', wire: 'large', mode: 'ask', levels: { medium: 'medium', high: 'large' } }
// Global medium resolves to low here; distinguish both the logical level and the wire alias.
const second = { id: 'beta', effort: 'minimal', wire: 'tiny', mode: 'accept-edits', levels: { minimal: 'tiny', low: 'small' } }
const disabled = { id: 'plain', mode: second.mode, levels: {} }
const selections = [defaults, first, second, disabled]
const modes = ['ask', 'accept-edits', 'plan', 'auto', 'dont-ask', 'bypass']
const qualified = selection => `fixture::${selection.id}`

function configure(port) {
    const models = selections.map(({ id, levels }) => ({
        id, name: `Fixture ${id}`, enabled: true, supports_text: true, supports_streaming: true,
        supports_tools: true, supports_vision: false, reasoning: id !== disabled.id,
        thinking_level_map: id === disabled.id ? undefined : levels
    }))
    fs.writeFileSync(`${process.env.DEEPSEEK_CODE_DATA_DIR}/config/config.json`, JSON.stringify({
        model: qualified(defaults), effort: globalEffort,
        providers: [{
            id: 'fixture', name: 'Fixture', provider_type: 'openai', api_key: 'fixture-only',
            enabled: true, is_default: true, settings: {}, supports_web_search: false,
            base_url: `http://${host}:${port}/v1`, models
        }]
    }), { mode: 0o600 })
}

// Inspect the SDK worker for this exact thread while its HTTP request is still open.
// A different thread's warm worker or the app-server itself must not count.
function worker(thread) {
    const matches = []
    for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        try {
            if (fs.readlinkSync(`/proc/${pid}/exe`) !== fs.realpathSync(dcl)) continue
            const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
            const arg = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined
            if (arg('--input-format') !== 'stream-json' || arg('--data-dir') !== process.env.DEEPSEEK_CODE_DATA_DIR) continue
            if ((arg('--session-id') ?? arg('--resume')) !== thread) continue
            const parent = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^PPid:\s+(\d+)$/m)
            matches.push({ pid, server: Number(parent?.[1]), mode: arg('--permission-mode'), sandbox: arg('--sandbox') })
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error
        }
    }
    check(matches.length === 1, 'Expected exactly one DCL worker for this thread')
    return matches[0]
}

const probes = new Map()
let fixtureFailure
async function complete(req, res) {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const { model, messages, stream, reasoning_effort } = JSON.parse(body)
    const user = JSON.stringify(messages.findLast(message => message.role === 'user')?.content) || ''
    const probe = stream && [...probes.values()].find(item => user.includes(item.text))
    if (probe) {
        check(!probe.observed, 'Duplicate streamed request for probe')
        if (probe.previousReply) {
            check(messages.some(message => message.role === 'assistant' && JSON.stringify(message.content)?.includes(probe.previousReply)),
                'Cold resume lost prior provider history')
        }
        probe.observed = { model, reasoning_effort, reply: probe.reply, ...worker(probe.thread) }
    }
    const content = probe ? probe.reply : 'fixture'
    const common = { id: `chatcmpl-${randomUUID()}`, model, created: Math.floor(Date.now() / 1000) }
    if (!stream) {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            ...common, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
        }))
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [[{ role: 'assistant', content }, null], [{}, 'stop']]) {
        const choices = [{ index: 0, delta, finish_reason }]
        res.write(`data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', choices })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, host, () => resolve(server.address().port))
    })
}

let url, jwt, childFailure
function start(pkg, ...args) {
    const command = exe ? (pkg === 'hub' ? ['hub', ...args] : args) : [path.join(root, pkg, 'src/index.ts'), ...args]
    const child = spawn(exe || process.env.BUN, command, { stdio: 'ignore' })
    child.on('error', () => { childFailure = `${pkg} failed to launch` })
    child.on('exit', () => { childFailure = `${pkg} exited early` })
}

async function wait(label, poll) {
    const deadline = Date.now() + 25_000
    do {
        if (fixtureFailure) throw fixtureFailure
        check(!childFailure, childFailure)
        const result = await poll()
        if (result) return result
        await delay(120)
    } while (Date.now() < deadline)
    throw new TestFailure(`Timeout: ${label}`)
}

async function api(route, body, expectedError) {
    const response = await fetch(`${url}/api${route}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(35_000),
        headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
        body: JSON.stringify(body)
    })
    // Runner and root publish their identity before registering RPC handlers.
    // Only discovery is idempotent; never retry a spawn, update or message.
    if (!body && route.endsWith('/dcl-models') && response.status === 503
        && (await response.json()).code === 'rpc_target_missing') return null
    if (expectedError) {
        check(response.status === expectedError, `${route}: expected HTTP ${expectedError}, got ${response.status}`)
        return response.json()
    }
    check(response.ok, `${route}: HTTP ${response.status}`)
    return response.json()
}

async function catalog(route) {
    const { success, models, permissionModes } = await wait('DCL catalog RPC', () => api(`${route}/dcl-models`))
    check(success && Array.isArray(models), 'Missing DCL catalog')
    check(Array.isArray(permissionModes) && permissionModes.length === modes.length, 'Missing native DCL modes')
    for (const id of modes) {
        const mode = permissionModes.find(item => item.id === id)
        check(mode?.isDefault === (id === 'auto'), `Missing mode or incorrect default: ${id}`)
        check(mode.displayName?.trim() && mode.description?.trim(), `Missing native mode labels: ${id}`)
    }
    for (const selection of selections) {
        const entry = models.find(model => model.id === qualified(selection))
        check(entry?.displayName.includes(`Fixture ${selection.id}`), `Missing ${selection.id} display name`)
        check(entry.isDefault === (selection === defaults), `Incorrect default for ${selection.id}`)
        const levels = entry.supportedReasoningEfforts ?? []
        const expected = Object.keys(selection.levels)
        check(Array.isArray(levels) && levels.length === expected.length && expected.every(level => levels.includes(level)),
            `Wrong effort choices for ${selection.id}`)
        const resolved = !globalEffort || selection === disabled ? 'default' : selection === second ? 'low' : globalEffort
        check(entry.defaultReasoningEffort === resolved, `Wrong default effort for ${selection.id}: expected ${resolved}`)
    }
}

async function create(machine, selection) {
    const result = await api(`${machine}/spawn`, {
        directory: process.cwd(), agent: 'dcl', permissionMode: selection?.mode,
        ...(selection ? { model: qualified(selection), modelReasoningEffort: selection.effort } : {})
    })
    check(result.type === 'success' && result.sessionId, 'DCL spawn failed')
    const route = `/sessions/${encodeURIComponent(result.sessionId)}`
    const thread = await wait('DCL thread', async () => {
        const { session } = await api(route)
        return session.active && session.metadata?.flavor === 'dcl' && session.metadata.dclSessionId
    })
    return { route, thread, sessionId: result.sessionId }
}

async function turn({ route, thread }, expected, label, previousReply) {
    const probe = { thread, previousReply, text: `probe-${randomUUID()}`, reply: `ack-${randomUUID()}` }
    probes.set(probe.text, probe)
    await api(`${route}/messages`, { text: probe.text, localId: randomUUID() })
    const actual = await wait(`${label} provider request`, () => probe.observed)
    check(actual.model === expected.id, `${label}: incorrect wire model`)
    check(actual.reasoning_effort === expected.wire, `${label}: expected reasoning_effort=${expected.wire}, got ${actual.reasoning_effort ?? 'unset'}`)
    check(actual.mode === expected.mode, `${label}: incorrect worker --permission-mode`)
    check(actual.sandbox === undefined, `${label}: native permission mode changed the sandbox`)
    await wait(`${label} reply and idle`, async () => {
        const { messages } = await api(`${route}/messages`)
        if (!JSON.stringify(messages).includes(probe.reply)) return false
        const { session } = await api(route)
        return session.active && session.thinking === false && session.metadata.dclSessionId === thread
            && session.permissionMode === expected.mode && session.model === qualified(expected)
            && (expected.effort === undefined || session.modelReasoningEffort === expected.effort)
    })
    console.log(`${label}: ${expected.id}, ${expected.wire ?? 'unset'}, ${expected.mode} OK`)
    return actual
}

async function coldResume(selected, previous) {
    // Stop only the app-server parenting the observed worker, inside the private PID namespace.
    // HAPI releases the binding before publishing inactive. Resume without resending any settings.
    const { server } = previous
    check(server > 1 && fs.readlinkSync(`/proc/${server}/exe`) === fs.realpathSync(dcl)
        && fs.readFileSync(`/proc/${server}/cmdline`, 'utf8').split('\0').includes('app-server'), 'Unexpected worker parent')
    process.kill(server, 'SIGTERM')
    await wait('cold DCL shutdown', async () => !fs.existsSync(`/proc/${server}`) && !(await api(selected.route)).session.active)
    const resumed = await api(`${selected.route}/resume`, {})
    check(resumed.type === 'success' && resumed.sessionId === selected.sessionId, 'Resume replaced the HAPI session')
    await wait('same resumed DCL thread', async () => {
        const { session } = await api(selected.route)
        return session.active && session.metadata?.dclSessionId === selected.thread
    })
    const next = await turn(selected, second, 'cold resume', previous.reply)
    check(next.server !== server && next.pid !== previous.pid, 'Expected fresh app-server and worker')
}

async function main() {
    check(process.pid === 1 && fs.readlinkSync('/proc/self/ns/net') !== process.argv[3], 'Namespace isolation failed')
    check(spawnSync('ip', ['link', 'set', 'lo', 'up']).status === 0, 'Cannot enable loopback')
    // sysfs may still describe the parent namespace. Query this process's interfaces instead.
    check(Object.keys(require('node:os').networkInterfaces()).join() === 'lo', 'Expected loopback only')
    const mock = http.createServer((req, res) => complete(req, res).catch(error => {
        fixtureFailure = error
        res.destroy()
    }))
    configure(await listen(mock))
    const reserve = http.createServer()
    const port = await listen(reserve)
    await new Promise(resolve => reserve.close(resolve))
    url = `http://${host}:${port}`
    const accessToken = randomBytes(32).toString('hex')
    Object.assign(process.env, { HAPI_API_URL: url, HAPI_LISTEN_PORT: String(port), HAPI_LISTEN_HOST: host, CLI_API_TOKEN: accessToken })
    start('hub')
    await wait('Hub health', () => fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false))
    jwt = (await api('/auth', { accessToken })).token
    check(jwt, 'Missing Hub token')
    start('cli', 'runner', 'start-sync')
    const id = await wait('Runner', async () => (await api('/machines')).machines[0]?.id)
    const machine = `/machines/${encodeURIComponent(id)}`
    await catalog(machine)
    if (process.env.DEFAULTS_ONLY) {
        await turn(await create(machine), defaults, 'baseline defaults')
        return
    }
    const selected = await create(machine, first)
    const initial = await turn(selected, first, 'explicit launch')
    await catalog(selected.route)
    const untouched = await create(machine)
    check(untouched.thread !== selected.thread, 'Expected independent threads')
    const effort = (modelReasoningEffort, status) => api(`${selected.route}/model-reasoning-effort`, { modelReasoningEffort }, status)
    const model = selection => api(`${selected.route}/model`, { model: qualified(selection) })
    await effort('minimal', 409)
    await turn(selected, first, 'rejected unsupported effort leaves settings unchanged')
    await api(`${selected.route}/permission-mode`, { mode: second.mode })
    const changed = await turn(selected, { ...first, mode: second.mode }, 'native mode change')
    check(changed.pid !== initial.pid, 'DCL reused the old worker after mode change')
    await effort(null)
    await turn(selected, { ...first, mode: second.mode, effort: globalEffort ?? null, wire: globalEffort }, 'reset to default')
    await effort(first.effort)
    await model(disabled)
    await effort('high', 409)
    await turn(selected, disabled, 'reasoning disabled')
    await model(second)
    await effort(second.effort)
    await turn(selected, second, 'minimal with preserved mode')
    await turn(untouched, defaults, 'omitted model and effort')
    await effort(null)
    await turn(selected, { ...second, effort: undefined, wire: globalEffort ? 'small' : undefined }, 'reset to resolved model default')
    await effort(second.effort)
    await turn(untouched, defaults, 'existing default thread')
    await turn(await create(machine), defaults, 'fresh default thread')
    await coldResume(selected, await turn(selected, second, 'existing explicit thread'))
    if (fixtureFailure) throw fixtureFailure
}

// Never dump child output, headers, response bodies, arbitrary errors or raw argv.
if (process.argv[2] === '--isolated') {
    main().then(() => process.exit(0), error => {
        console.error(error instanceof TestFailure ? error.message : 'Unexpected fixture or transport failure')
        process.exit(1)
    })
} else {
    isolate()
}
