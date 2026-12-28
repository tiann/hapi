import { CodexRoundDuration } from '../utils/roundDuration';
import { CodexGenerationLedger } from '../utils/codexGenerationLedger';
import { createHash } from 'node:crypto';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata } from '@/api/types';
import { normalizeSessionDisplayTitle } from '@/agent/sessionDisplayRename';
import {
    ensureGeneratedImagePersisted,
    registerGeneratedImageFromPath,
    resolveGeneratedImage,
} from '@/modules/common/generatedImages';
import { AppServerEventConverter } from '../utils/appServerEventConverter';
import { record, string } from './gateway';
import { codexPlanProposalId } from './plan';
import { CodexCompactionSummaryLookup } from '../utils/codexCompactionSummary';
import { asyncQuestionReplies, asyncQuestionsForItem } from './asyncQuestions';

export function inputText(input: unknown): string {
    if (!Array.isArray(input)) return '';
    return input.map(part => {
        const value = record(part);
        return string(value.text) ?? (value.type === 'mention' ? `@"${value.path}"` : value.type === 'skill' ? `$${value.name}`
            : value.type === 'localImage' ? `[Image: ${value.path}]` : value.type === 'image' ? '[Image]' : '');
    }).filter(Boolean).join('\n');
}

/** Hub-visible text for a native userMessage item: the exact display text
 *  `sendUserMessage` commits, so an empty result emits no hub row at all. */
export function userMessageDisplayText(item: Record<string, unknown>): string {
    const text = inputText(item.content);
    const replies = asyncQuestionReplies(text);
    return replies.length ? replies.map(reply => [reply.question, reply.answer].filter(Boolean).join('\n')).join('\n\n') : text;
}

function requestedTitle(item: Record<string, unknown>): string | undefined {
    if (item.type !== 'mcpToolCall' || item.server !== 'hapi' || item.tool !== 'change_title') return;
    return normalizeSessionDisplayTitle(string(record(item.arguments).title)) ?? undefined;
}

function successfulTitle(item: Record<string, unknown>, pending?: string): string | undefined {
    if (item.type !== 'mcpToolCall' || (item.status !== undefined && item.status !== 'completed')
        || item.error != null || item.result == null) return;
    const result = record(item.result);
    if ('Err' in result || result.isError === true || record(result.Ok).isError === true) return;
    return requestedTitle(item) ?? pending;
}

function metadataHasDisplayTitle(metadata: { name?: string; summary?: { text: string } } | null | undefined): boolean {
    return Boolean(metadata?.name?.trim() || metadata?.summary?.text?.trim());
}

/** Native turn timestamps are Unix seconds; agent-run events use milliseconds. */
function turnTimestamp(value: unknown): number | undefined {
    return typeof value === 'number' && value > 0 && Number.isSafeInteger(value * 1000) ? value * 1000 : undefined;
}

const IMAGE_LOOKUP_CONCURRENCY = 16;

/** Canonical V2 stream only. Stable message IDs also deduplicate snapshot replay at the hub. */
export class SharedCodexProjection {
    private converter = new AppServerEventConverter();
    private readonly roundDuration = new CodexRoundDuration();
    private readonly generation = new CodexGenerationLedger();
    private readonly emitted = new Set<string>();
    // Images sent before their snapshot reached disk (item key -> image ID).
    // A later refresh retries persistence and then sends the legacy migration.
    private readonly unpersistedImages = new Map<string, string>();
    private readonly turns = new Map<string, string>();
    private readonly firstUserByTurn = new Map<string, string>();
    private readonly historyPoints = new Set<string>();
    private historyUpdateQueued = false;
    private readonly turnModels = new Map<string, string>();
    // Unlike transcript emission, title side effects survive reset/replay.
    private readonly pendingTitles = new Map<string, string>();
    private readonly completedTitles = new Set<string>();
    private titleRevision = 0;
    private latestChildTurnId?: string;
    private readonly supersededChildTurns = new Set<string>();
    private readonly terminalChildTurns = new Map<string, string>();
    private readonly compactionSummaries: CodexCompactionSummaryLookup;
    private summaryThread?: { id: string | undefined; path: string | undefined };
    constructor(private readonly session: ApiSessionClient, readonly threadId: string,
        private readonly committed: (id: string, content?: unknown, turnPrompt?: string) => Promise<void | Array<{ id: string; input: unknown }>>,
        private readonly parentThreadId?: string, private readonly readSummaryThread?: () => Promise<unknown>,
        private readonly observeItem?: (threadId: string, item: unknown) => void) {
        this.compactionSummaries = new CodexCompactionSummaryLookup(threadId);
        if (!parentThreadId) {
            const metadata = session.getMetadata();
            for (const [id, turn] of Object.entries(metadata?.conversationHistoryTurns ?? {})) {
                this.turns.set(id, turn);
                if (!this.firstUserByTurn.has(turn)) this.firstUserByTurn.set(turn, id);
            }
            for (const [id, enabled] of Object.entries(metadata?.conversationHistoryPoints ?? {})) {
                if (enabled) this.historyPoints.add(id);
            }
        }
    }

    turnFor(id: string): string | undefined { return this.turns.get(id); }
    // Transport replay clears emission state, not child ordering: queued native
    // events can drain before the replacement snapshot arrives. Reverted native
    // history uses a new projection/view instead of this reconnect path.
    reset(): void { this.converter = new AppServerEventConverter(); this.emitted.clear(); this.generation.reset(); }

    /**
     * Hub-only reconnect variant: replay final history with stable IDs, but
     * the native turn keeps running without a new turn/started, so the
     * active round's ledger identity, baseline and windows must survive.
     * Only an app-server reconnect may drop the ledger (reset), because the
     * resumed turn re-announces itself and re-measures from its own start.
     */
    resetAfterHubReconnect(): void { this.converter = new AppServerEventConverter(); this.emitted.clear(); }

    private hasUnpublishedHistory(metadata: Metadata | null): boolean {
        for (const [id, turn] of this.turns) {
            if (metadata?.conversationHistoryTurns?.[id] !== turn) return true;
        }
        for (const id of this.historyPoints) {
            if (metadata?.conversationHistoryPoints?.[id] !== true) return true;
        }
        return false;
    }

    private publishHistoryMetadata(knownUnpublished = false): void {
        if (this.historyUpdateQueued || (!knownUnpublished && !this.hasUnpublishedHistory(this.session.getMetadata()))) return;

        // Fold new mappings into one updater while it is waiting for the metadata lock.
        this.historyUpdateQueued = true;
        let started = false;
        this.session.updateMetadata(current => {
            if (!started) {
                this.historyUpdateQueued = false;
                started = true;
            }
            if (!this.hasUnpublishedHistory(current)) return current;
            return {
                ...current,
                conversationHistoryTurns: { ...current.conversationHistoryTurns, ...Object.fromEntries(this.turns) },
                conversationHistoryPoints: {
                    ...current.conversationHistoryPoints,
                    ...Object.fromEntries([...this.historyPoints].map(id => [id, true as const]))
                }
            };
        }, { skipUnchanged: true });
    }

    private setSummaryThread(thread: unknown): void {
        const { id, path } = record(thread);
        this.summaryThread = { id: string(id), path: string(path) };
    }

    private send(body: Record<string, unknown>, key: string, options?: { legacyGeneratedImageId?: string }): void {
        if (this.emitted.has(key)) return;
        this.emitted.add(key);
        const id = `codex:${this.threadId}:${key}`;
        const payload = this.parentThreadId && !String(body.type).startsWith('agent-run-') ? {
            type: 'agent-run-trace', agentId: this.threadId, cardId: `codex-agent:${this.threadId}`, message: { ...body, id }, id,
            scope: { role: 'child', threadId: this.threadId, parentThreadId: this.parentThreadId }, scope_role: 'child'
        } : { ...body, id };
        if (options?.legacyGeneratedImageId) {
            this.session.sendAgentMessage(payload, id, options);
        } else {
            this.session.sendAgentMessage(payload, id);
        }
    }

    private async prefetchHistoryImageIds(
        turns: unknown[],
        stored: string[] | undefined,
    ): Promise<Map<string, string | null | undefined>> {
        const results = new Map<string, string | null | undefined>();
        if (typeof this.session.getStoredGeneratedImageId !== 'function') return results;
        const converter = new AppServerEventConverter();
        const localIds = new Set<string>();
        for (const value of turns) {
            const turn = record(value);
            if (!Array.isArray(turn.items)) continue;
            if (stored?.includes(string(turn.id) ?? '')) continue;
            const turnId = string(turn.id);
            for (const item of turn.items) {
                if (asyncQuestionsForItem(this.threadId, item).length > 0) continue;
                const itemRecord = record(item);
                const itemId = string(itemRecord.id);
                const phases: Array<'item/started' | 'item/completed'> = ['item/started'];
                if (turn.status !== 'inProgress' || itemRecord.status === 'completed' || itemRecord.type === 'userMessage') {
                    phases.push('item/completed');
                }
                for (const method of phases) {
                    const events = converter.handleNotification(method, { threadId: this.threadId, turnId: turn.id, item });
                    for (const event of events) {
                        if ((event.type === 'generated_image' && typeof event.saved_path === 'string')
                            || (event.type === 'viewed_image' && typeof event.path === 'string')) {
                            const callId = string(event.call_id);
                            const key = `${turnId ?? 'thread'}:${itemId ?? callId ?? createHash('sha256').update(JSON.stringify(event)).digest('hex')}:${event.type}`;
                            if (!this.emitted.has(key) || this.unpersistedImages.has(key)) {
                                localIds.add(`codex:${this.threadId}:${key}`);
                            }
                        }
                    }
                }
            }
        }
        const pending = [...localIds];
        let index = 0;
        const workerCount = Math.min(IMAGE_LOOKUP_CONCURRENCY, pending.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
            while (index < pending.length) {
                const localId = pending[index++];
                results.set(localId, await this.session.getStoredGeneratedImageId(localId));
            }
        }));
        return results;
    }

    private async projectPathImage(
        args: {
            path: string;
            key: string;
            fileName?: string | null;
            source?: Record<string, unknown>;
            fromHistory: boolean;
            prefetchedImageIds?: Map<string, string | null | undefined>;
        },
        send: (body: Record<string, unknown>, key: string, options?: { legacyGeneratedImageId?: string }) => void,
    ): Promise<void> {
        const unpersistedId = this.unpersistedImages.get(args.key);
        if (this.emitted.has(args.key) && !unpersistedId) return;
        const sessionId = this.session.sessionId;
        const legacyId = createHash('sha256').update(`${this.threadId}:${args.key}`).digest('hex');
        const localId = `codex:${this.threadId}:${args.key}`;
        const storedId = args.prefetchedImageIds?.has(localId)
            ? args.prefetchedImageIds.get(localId)
            : await this.session.getStoredGeneratedImageId(localId);
        // The hub never rebinds a published content-addressed ID, so changed
        // source bytes could only waste cache space other images still need.
        const publishedId = storedId && storedId !== legacyId ? storedId : unpersistedId;
        // Replay walks oldest first, and its sources are still readable. Another
        // snapshot may be the last copy of its image, so do not evict it.
        const keepExisting = storedId ? storedId !== legacyId : storedId === undefined && args.fromHistory;
        const image = (publishedId ? await resolveGeneratedImage(publishedId, sessionId) : null)
            ?? await registerGeneratedImageFromPath({
                path: args.path,
                id: legacyId,
                fileName: args.fileName,
                sessionId,
                contentAddressed: true,
                expectedId: publishedId,
                keepExisting,
            });
        if (!image) return;
        const shouldMigrate = image.id !== legacyId;
        // Only retry on later refreshes when a legacy or unconfirmed row still
        // needs migration; an already-published row deferred by a full cache
        // must not trigger hub lookups and disk scans on every prompt refresh.
        const needsLegacyRepair = shouldMigrate && storedId !== image.id;
        const persisted = shouldMigrate && await ensureGeneratedImagePersisted(image.id, sessionId, keepExisting);
        if (needsLegacyRepair && !persisted) {
            this.unpersistedImages.set(args.key, image.id);
            if (this.emitted.has(args.key)) return;
        } else if (this.unpersistedImages.delete(args.key)) {
            this.emitted.delete(args.key);
        }
        send(
            {
                type: 'generated-image',
                imageId: image.id,
                fileName: image.fileName,
                mimeType: image.mimeType,
                ...(args.source ? { source: args.source } : {}),
            },
            args.key,
            shouldMigrate && persisted ? { legacyGeneratedImageId: legacyId } : undefined,
        );
    }

    private projectChildLifecycle(method: 'turn/started' | 'turn/completed', turn: Record<string, unknown>, turnId: string | undefined, fromHistory: boolean): void {
        // Recovery is a watermark: queued older turns cannot replace it,
        // and a terminal snapshot cannot be reopened by its delayed start.
        // Native completion remains eligible to enrich the recovered turn.
        if (turnId && this.supersededChildTurns.has(turnId)) return;
        const startedAt = turnTimestamp(turn.startedAt);
        const completedAt = turnTimestamp(turn.completedAt);
        const terminalStatus = turnId ? this.terminalChildTurns.get(turnId) : undefined;
        const delayedStart = method === 'turn/started' && terminalStatus !== undefined;
        if (delayedStart && !fromHistory && startedAt === undefined && completedAt === undefined) return;
        if (turnId) this.latestChildTurnId = turnId;
        const status = method === 'turn/started' ? terminalStatus ?? 'running' : turn.status === 'completed' ? 'completed' : 'failed';
        if (turnId && method === 'turn/completed') this.terminalChildTurns.set(turnId, status);
        // Snapshot recovery must not consume a queued native completion's
        // ID: that later event may add native timing or result details.
        // Repeated snapshots deduplicate, but newly available native timing
        // must append a correction rather than return the hub's older row.
        const revision = fromHistory ? `:${JSON.stringify([status, startedAt ?? null, completedAt ?? null])}` : '';
        const key = `${fromHistory ? 'history:' : ''}lifecycle:${turnId}:${method}${revision}`;
        this.send({ ...(turnId ? { turn_id: turnId } : {}), type: 'agent-run-update', agentId: this.threadId, cardId: `codex-agent:${this.threadId}`, agentTurnId: turnId,
            status, startedAt: startedAt ?? (fromHistory ? null : undefined),
            // Older snapshots may lack timing. Explicit null restores
            // status without substituting the time of history import.
            ...(completedAt !== undefined ? { completedAt } : fromHistory && !delayedStart ? { completedAt: null } : {})
        }, key);
    }

    private applyDisplayRename(title: string, revision: number): void {
        this.session.updateMetadata(metadata => {
            if (revision !== this.titleRevision || metadata.titleLocked) return metadata;
            const normalized = normalizeSessionDisplayTitle(title);
            if (!normalized || metadata.name?.trim() === normalized) return metadata;
            return { ...metadata, name: normalized };
        });
    }

    async notification(method: string, params: unknown, modelAtReceipt?: string, receivedAt = Date.now()): Promise<void> {
        const p = record(params);
        const item = record(p.item);
        if (!this.parentThreadId && p.threadId === this.threadId && string(item.id)) {
            const key = `${string(p.turnId) ?? 'thread'}:${item.id}`;
            if (!this.completedTitles.has(key)) {
                const title = requestedTitle(item);
                if (method === 'item/started' && title) this.pendingTitles.set(key, title);
                if (method === 'item/completed') {
                    const completedTitle = successfulTitle(item, this.pendingTitles.get(key));
                    this.pendingTitles.delete(key);
                    if (completedTitle) {
                        this.completedTitles.add(key);
                        const revision = ++this.titleRevision;
                        this.applyDisplayRename(completedTitle, revision);
                    }
                }
            }
        }
        await this.project(method, params, modelAtReceipt, false, receivedAt);
        if (p.threadId === this.threadId && !this.parentThreadId) {
            const turn = record(p.turn);
            const turnId = string(turn.id);
            if (method === 'turn/started') {
                this.roundDuration.start(turnId, receivedAt);
                this.generation.startTurn(turnId, receivedAt);
            }
            if (method === 'turn/completed') {
                const completed = turn.status === 'completed';
                const duration = this.roundDuration.finish(turnId, receivedAt, completed);
                const generation = this.generation.settle(turnId, receivedAt, completed);
                if (duration) {
                    // Only measured fields ride along: a steered turn without a
                    // token baseline carries segments without the whole-turn pair.
                    const { generationMs, generationOutputTokens, segments } = generation ?? {};
                    this.send({
                        ...duration,
                        ...(generationMs !== undefined && generationOutputTokens !== undefined
                            ? { generationMs, generationOutputTokens } : {}),
                        ...(segments ? { segments } : {})
                    }, `duration:${turnId}`);
                }
            }
        }
    }

    private async project(
        method: string,
        params: unknown,
        modelAtReceipt?: string,
        fromHistory = false,
        receivedAt = Date.now(),
        prefetchedImageIds?: Map<string, string | null | undefined>,
    ): Promise<void> {
        if (method.startsWith('codex/event/')) return;
        const p = record(params);
        const item = record(p.item);
        const turnId = string(p.turnId) ?? string(record(p.turn).id);
        const send = (body: Record<string, unknown>, key: string, options?: { legacyGeneratedImageId?: string }) => this.send({
            ...body, ...(turnId ? { turn_id: turnId } : {})
        }, key, options);
        const asyncQuestions = asyncQuestionsForItem(this.threadId, item);
        if (asyncQuestions.length) {
            if (method === 'item/completed') {
                for (const question of asyncQuestions) {
                    send({ type: 'tool-call', name: 'request_user_input', callId: question.id, input: question.input }, question.id);
                }
                this.observeItem?.(this.threadId, item);
            }
            return;
        }
        if (method === 'item/completed') this.observeItem?.(this.threadId, item);
        // Settings may already describe the next turn by the time queued
        // notifications are projected. Never attribute usage to that model.
        if (turnId && method === 'turn/started' && modelAtReceipt && !this.turnModels.has(turnId)) {
            this.turnModels.set(turnId, modelAtReceipt);
        }
        if (turnId && method === 'model/rerouted' && string(p.toModel)) {
            this.turnModels.set(turnId, string(p.toModel)!);
        }
        const itemId = string(item.id) ?? string(p.itemId);
        if (!this.parentThreadId && (method === 'item/started' || method === 'item/completed') && item.type === 'userMessage') {
            const id = string(item.clientId ?? item.clientUserMessageId) ?? (itemId ? `codex:${this.threadId}:user:${itemId}` : undefined);
            if (id) {
                const prompt = turnId ? this.firstUserByTurn.get(turnId) : undefined;
                const aliases = await this.committed(id, item.content, prompt);
                const currentMetadata = this.session.getMetadata();
                let needsPublish = false;
                const members = aliases ?? [{ id, input: item.content }];
                // One item can carry several queued messages; together they are the prompt or a steer.
                const steer = prompt !== undefined && !members.some((member) => member.id === prompt);
                for (const member of members) {
                    if (turnId) {
                        if (!this.firstUserByTurn.has(turnId)) this.firstUserByTurn.set(turnId, member.id);
                        const isHistoryPoint = this.firstUserByTurn.get(turnId) === member.id;
                        if (isHistoryPoint) this.historyPoints.add(member.id);
                        this.turns.set(member.id, turnId);
                        if (currentMetadata?.conversationHistoryTurns?.[member.id] !== turnId
                            || (isHistoryPoint && currentMetadata?.conversationHistoryPoints?.[member.id] !== true)) {
                            needsPublish = true;
                        }
                        if (steer && !fromHistory) this.generation.noteSteer(turnId, member.id, receivedAt);
                    }
                    const text = inputText(member.input);
                    const replies = asyncQuestionReplies(text);
                    const displayText = replies.length ? replies.map(reply => [reply.question, reply.answer].filter(Boolean).join('\n')).join('\n\n') : text;
                    if (displayText) this.session.sendUserMessage(displayText, undefined, member.id, ...(steer ? [{ steered: true }] : []));
                }
                if (!fromHistory || needsPublish) this.publishHistoryMetadata(needsPublish);
            }
        }
        if (this.parentThreadId && (method === 'turn/started' || method === 'turn/completed')) {
            this.projectChildLifecycle(method, record(p.turn), turnId, fromHistory);
        }
        const events = this.converter.handleNotification(method, params);
        // Only a live root-turn feed reaches the generation ledger: history
        // replays re-project old items, and child threads summarize nowhere.
        const liveRound = !fromHistory && !this.parentThreadId;
        for (const event of events) {
            if (liveRound) this.observeGenerationEvent(event, receivedAt);
            const callId = string(event.call_id);
            const key = `${turnId ?? 'thread'}:${itemId ?? callId ?? createHash('sha256').update(JSON.stringify(event)).digest('hex')}:${event.type}`;
            if (event.type === 'agent_message') send({ type: 'message', message: event.message }, key);
            else if (event.type === 'agent_reasoning') send({ type: 'reasoning', message: event.text }, key);
            else if (event.type === 'exec_command_begin' && callId) {
                send({ type: 'tool-call', name: 'CodexBash', callId, input: event }, key);
            } else if (event.type === 'exec_command_end' && callId) {
                const failed = ['failed', 'cancelled', 'canceled', 'declined', 'interrupted'].includes(String(event.status))
                    || (typeof event.exit_code === 'number' && event.exit_code !== 0)
                    || Boolean(event.error);
                send({ type: 'tool-call-result', callId, output: { ...event, stdout: event.output }, is_error: failed }, key);
            } else if (event.type === 'patch_apply_begin' && callId) {
                send({ type: 'tool-call', name: 'CodexPatch', callId, input: { changes: event.changes, auto_approved: event.auto_approved } }, key);
            } else if (event.type === 'patch_apply_end' && callId) {
                send({ type: 'tool-call-result', callId, output: { stdout: event.stdout, stderr: event.stderr, success: event.success } }, key);
            } else if (event.type === 'mcp_tool_call_begin' && callId) {
                const invocation = record(event.invocation);
                send({ type: 'tool-call', name: `mcp__${invocation.server}__${invocation.tool}`, callId, input: invocation.arguments ?? {} }, key);
            } else if (event.type === 'mcp_tool_call_end' && callId) {
                const result = record(event.result);
                send({ type: 'tool-call-result', callId, output: result.Ok ?? result.Err ?? event.result, is_error: 'Err' in result }, key);
            } else if (event.type === 'codex_tool_call_begin' && callId) {
                send({ type: 'tool-call', name: event.name, callId, input: event.input ?? event.arguments }, key);
            } else if (event.type === 'codex_tool_call_end' && callId) {
                send({ type: 'tool-call-result', callId, output: event.output, is_error: event.is_error }, key);
            } else if (event.type === 'compaction_started') {
                // History replay re-projects every completed item's start;
                // a finished compaction must not announce a live status.
                if (fromHistory) continue;
                if (this.parentThreadId) {
                    send({ type: 'compaction_started', statusText: '📦 Compaction started' }, key);
                } else {
                    // Status UI listens on session events; an agent message
                    // would render as a normal assistant bubble instead.
                    // Dedup is in-memory only (this.emitted set).
                    if (this.emitted.has(key)) continue;
                    this.emitted.add(key);
                    this.session.sendSessionEvent({ type: 'message', message: '📦 Compaction started' });
                }
            } else if (event.type === 'context_compacted') {
                if (!fromHistory && this.readSummaryThread) {
                    try { this.setSummaryThread(await this.readSummaryThread()); } catch { this.summaryThread = undefined; }
                }
                const compact = turnId && itemId ? await this.compactionSummaries.find(this.summaryThread, turnId, itemId, fromHistory ? { attempts: 1 } : undefined) : null;
                if (compact) {
                    // A distinct durable ID can enrich a previously stored boundary.
                    // Clients fold it back into that exact compaction's original position.
                    send({ type: 'compact-summary', ...compact, summary: compact.summary ?? '', compactionId: `codex:${this.threadId}:${key}` }, `${key}:summary`);
                } else {
                    send({ ...event, flavor: 'codex', scope: { role: 'parent', threadId: this.threadId }, scope_role: 'parent', thread_id: this.threadId }, key);
                }
            } else if (event.type === 'token_count' || event.type.startsWith('thread_goal_')) {
                const model = event.type === 'token_count' && turnId ? this.turnModels.get(turnId) : undefined;
                send({ ...event, ...(model ? { model } : {}), flavor: 'codex', scope: { role: 'parent', threadId: this.threadId }, scope_role: 'parent', thread_id: this.threadId }, key);
            } else if (event.type === 'proposed_plan' && turnId && itemId) {
                const planId = codexPlanProposalId(this.threadId, turnId, itemId);
                send({ type: 'tool-call', name: 'ExitPlanMode', callId: planId, input: { plan: event.plan } }, key);
                // A proposal is durable content, not a native approval request.
                send({ type: 'tool-call-result', callId: planId, output: null }, `${key}:result`);
            } else if (event.type === 'plan_update') {
                const callId = turnId ? `codex-plan-state:${turnId}` : 'codex-plan-state';
                send({ type: 'tool-call', name: 'update_plan', callId, input: { plan: event.plan, source: 'codex' } }, key);
                send({ type: 'tool-call-result', callId, output: { plan: event.plan, source: 'codex', status: 'updated' } }, `${key}:result`);
            } else if (event.type === 'generated_image' && typeof event.saved_path === 'string') {
                await this.projectPathImage(
                    { path: event.saved_path, key, fileName: string(event.file_name), fromHistory, prefetchedImageIds },
                    send,
                );
            } else if (event.type === 'viewed_image' && typeof event.path === 'string') {
                await this.projectPathImage(
                    {
                        path: event.path,
                        key,
                        fromHistory,
                        prefetchedImageIds,
                        source: { ingress: 'tool_result', flavor: 'codex', toolName: 'view_image', ...(callId ? { toolCallId: callId } : {}) },
                    },
                    send,
                );
            } else if (event.type === 'task_failed') {
                // A status-only snapshot should not add a generic error before
                // the queued native completion supplies the actual failure.
                if (fromHistory && !event.error && !event.message) continue;
                const message = `Codex error: ${event.error ?? event.message ?? 'Turn failed'}`;
                // Native error and turn/completed differ in converter metadata,
                // but identical rendered child failures are one transcript row.
                const errorKey = this.parentThreadId
                    ? `error:${turnId ?? 'thread'}:${createHash('sha256').update(message).digest('hex')}` : key;
                send({ type: 'message', message }, errorKey);
            }
        }
        if (item.type === 'collabAgentToolCall') {
            const states = record(item.agentsStates);
            for (const [agentId, state] of Object.entries(states)) {
                const status = string(record(state).status) ?? 'running';
                send({ type: 'agent-run-update', agentId, cardId: `codex-agent:${agentId}`,
                    status: status === 'completed' ? 'completed' : status === 'errored' ? 'failed' : 'running',
                    summary: record(state).message, input: item, scope: { role: 'child', threadId: agentId, parentThreadId: this.threadId }, scope_role: 'child', thread_id: agentId
                }, `agent:${agentId}:${itemId}:${method}:${JSON.stringify(state)}`);
            }
        }
    }

    /**
     * Feeds one converted live event into the generation ledger: tool item
     * lifecycles become excluded windows (Codex's own durations win), and
     * token usage updates the thread-cumulative output total.
     */
    private observeGenerationEvent(event: Record<string, unknown>, receivedAt: number): void {
        const callId = string(event.call_id);
        const positiveInt = (value: unknown): number | null => {
            const parsed = typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
            return parsed !== null && parsed > 0 ? parsed : null;
        };
        switch (event.type) {
            case 'exec_command_begin':
            case 'mcp_tool_call_begin':
            case 'patch_apply_begin':
            case 'codex_tool_call_begin':
                if (callId) this.generation.beginTool(callId, positiveInt(event.started_at_ms) ?? receivedAt);
                return;
            case 'exec_command_end':
            case 'mcp_tool_call_end':
            case 'patch_apply_end':
            case 'codex_tool_call_end':
                if (callId) this.generation.endTool(callId, positiveInt(event.completed_at_ms) ?? receivedAt,
                    typeof event.duration_ms === 'number' ? event.duration_ms : undefined);
                return;
            case 'token_count': {
                const info = record(event.info);
                const total = record(info.total ?? info.totalTokenUsage ?? info.total_token_usage);
                const raw: unknown = total.outputTokens ?? total.output_tokens;
                const output = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
                if (output !== null) this.generation.noteTokenUsage(output);
                return;
            }
        }
    }

    /** The host's approval hooks: a wait for the user is not generation time. */
    beginUserWait(startedAt: number): (endedAt: number) => void {
        return this.generation.beginUserWait(startedAt);
    }

    /**
     * Seeds a thread this process created (thread/start) to zero cumulative
     * usage, making its first turn measurable. Call exactly once right
     * after the thread is created and before any turn: resumed and forked
     * threads must not be seeded, because their totals arrive through the
     * app-server's attach-time usage replay and already include inherited
     * history.
     */
    seedFreshUsage(): void {
        this.generation.noteTokenUsage(0);
    }

    async history(thread: unknown, replayChildLifecycle = true): Promise<void> {
        if (record(thread).id === this.threadId) this.setSummaryThread(thread);
        const turns = record(thread).turns;
        if (!Array.isArray(turns)) return;
        const legacy = this.session.getMetadata()?.codexLegacyTurns;
        // Until bind captures the legacy turns, any replay (e.g. a hub reconnect) would re-insert them (#2086).
        if (legacy && !legacy[this.parentThreadId ?? this.threadId]) return;
        try { await this.projectHistory(turns, legacy?.[this.threadId], replayChildLifecycle); }
        finally { this.publishHistoryMetadata(); }
    }

    private async projectHistory(turns: unknown[], stored: string[] | undefined, replayChildLifecycle: boolean): Promise<void> {
        const titleRevision = this.titleRevision;
        let latestTitle: string | undefined;
        const prefetchedImageIds = await this.prefetchHistoryImageIds(turns, stored);
        for (const value of turns) {
            const turn = record(value);
            if (!Array.isArray(turn.items)) continue;
            // The legacy launcher already stored this turn without stable ids (#2086).
            if (stored?.includes(string(turn.id) ?? '')) continue;
            for (const item of turn.items) {
                const params = { threadId: this.threadId, turnId: turn.id, item };
                const titleKey = `${string(turn.id) ?? 'thread'}:${record(item).id}`;
                const pendingTitle = requestedTitle(record(item));
                if (!this.parentThreadId && string(record(item).id) && pendingTitle && !this.completedTitles.has(titleKey)) {
                    this.pendingTitles.set(titleKey, pendingTitle);
                }
                await this.project('item/started', params, undefined, true, undefined, prefetchedImageIds);
                // Active snapshots can contain partial assistant text. Do not
                // settle it under the final stable id and suppress completion.
                if (turn.status !== 'inProgress' || record(item).status === 'completed' || record(item).type === 'userMessage'
                    || asyncQuestionsForItem(this.threadId, item).length > 0) {
                    if (!this.parentThreadId) {
                        const title = successfulTitle(record(item));
                        if (title && string(record(item).id)) {
                            latestTitle = title;
                            this.completedTitles.add(titleKey);
                        }
                        this.pendingTitles.delete(titleKey);
                    }
                    await this.project('item/completed', params, undefined, true, undefined, prefetchedImageIds);
                }
            }
        }
        // Trace replay creates an agent card even when its engine is unloaded.
        // Restore the latest active/terminal state without overriding newer live events.
        if (replayChildLifecycle && this.parentThreadId) {
            const last = record(turns.at(-1));
            const lastId = string(last.id);
            // A snapshot containing the observed turn is at least as recent as
            // that turn's start. An absent ID means newer work has already arrived.
            const includesCurrent = !this.latestChildTurnId || turns.some(turn => record(turn).id === this.latestChildTurnId);
            // Do not re-emit lifecycle updates for a legacy turn already skipped above (#2086).
            if (includesCurrent && lastId && !stored?.includes(lastId) && ['inProgress', 'completed', 'failed', 'interrupted'].includes(String(last.status))) {
                for (const previous of turns.slice(0, -1)) {
                    const id = string(record(previous).id);
                    if (id) this.supersededChildTurns.add(id);
                }
                await this.project(last.status === 'inProgress' ? 'turn/started' : 'turn/completed',
                    { threadId: this.threadId, turn: last }, undefined, true);
            }
        }
        // Repair sessions created while remote title projection was missing.
        // Recheck inside the metadata lock: live updates may still be queued,
        // and a replay must never replace an existing or newer display title.
        if (latestTitle && titleRevision === this.titleRevision && !metadataHasDisplayTitle(this.session.getMetadata())) {
            const title = latestTitle;
            this.session.updateMetadata(metadata => {
                if (titleRevision !== this.titleRevision || metadataHasDisplayTitle(metadata)) {
                    return metadata;
                }
                const normalized = normalizeSessionDisplayTitle(title);
                if (!normalized) return metadata;
                return { ...metadata, name: normalized };
            });
        }
    }
}
