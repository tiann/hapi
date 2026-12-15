import { describe, expect, it } from 'vitest';
import type { RawJSONLines } from '../types';
import { ClaudeBackgroundWorkTracker } from './backgroundWork';

function toolUses(...tools: Array<{ id: string; name: string; input?: unknown }>): RawJSONLines {
    return {
        type: 'assistant',
        uuid: 'assistant-1',
        sessionId: 'session-1',
        message: {
            role: 'assistant',
            content: tools.map((tool) => ({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.input ?? {} }))
        }
    } as RawJSONLines;
}

const backgroundInput = { command: 'sleep 30', run_in_background: true };

function launchResult(callId: string, text: string): RawJSONLines {
    return {
        type: 'user',
        uuid: `user-${callId}`,
        sessionId: 'session-1',
        message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: callId, content: text }]
        }
    } as RawJSONLines;
}

function notification(nativeId: string, summary: string): string {
    return `<task-notification><task-id>${nativeId}</task-id><summary>${summary}</summary></task-notification>`;
}

function userContent(logMessage: RawJSONLines): unknown {
    if (logMessage.type !== 'user') throw new Error('expected a user message');
    return logMessage.message.content;
}

describe('ClaudeBackgroundWorkTracker', () => {
    it('links a background Bash result to its completion with the same call id and exit code', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses({ id: 'toolu-1', name: 'Bash', input: backgroundInput }));
        const started = tracker.annotateLaunch(
            launchResult('toolu-1', 'Command running in background with ID: bash_1')
        );

        expect(started.refs).toEqual([{
            moment: 'start',
            terminal: { status: 'running' },
            nativeId: 'bash_1'
        }]);
        expect(userContent(started.logMessage)).toEqual([{
            type: 'tool_result',
            tool_use_id: 'toolu-1',
            content: 'Command running in background with ID: bash_1',
            background: started.refs[0]
        }]);

        const completed = tracker.completeFromNotification(
            notification('bash_1', 'Background command "bun run dev" exited with code 0')
        );

        expect(completed).toEqual({
            callId: 'toolu-1',
            failed: false,
            summary: 'Background command "bun run dev" exited with code 0',
            ref: {
                moment: 'complete',
                nativeId: 'bash_1',
                terminal: { status: 'exited', exitCode: 0 }
            }
        });
    });

    it('parses real Claude Code task-notification envelopes and links via tool-use-id directly', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu_01F5XVRbRuxVD5PLqFYzz7qe', name: 'Bash', input: backgroundInput },
            { id: 'toolu_01BgZzAJqV2jf7Yup5ERhQLE', name: 'Bash', input: backgroundInput },
            { id: 'toolu_01VbtkyrPkdLsQPVm4t5hsHk', name: 'Bash', input: backgroundInput },
            { id: 'toolu_stopped_1', name: 'Bash', input: backgroundInput },
            { id: 'toolu_prev_1', name: 'Bash', input: backgroundInput }
        ));

        // 1. Verbatim completed (exit code 0) — linked directly via <tool-use-id> without annotateLaunch
        const completedEnvelope = `<task-notification>
<task-id>b9601tdxg</task-id>
<tool-use-id>toolu_01F5XVRbRuxVD5PLqFYzz7qe</tool-use-id>
<output-file>/tmp/claude-1000/project/session-1/tasks/b9601tdxg.output</output-file>
<status>completed</status>
<summary>Background command "Per-commit checks on rewritten history" completed (exit code 0)</summary>
</task-notification>`;
        expect(tracker.completeFromNotification(completedEnvelope)).toEqual({
            callId: 'toolu_01F5XVRbRuxVD5PLqFYzz7qe',
            failed: false,
            summary: 'Background command "Per-commit checks on rewritten history" completed (exit code 0)',
            ref: {
                moment: 'complete',
                nativeId: 'b9601tdxg',
                terminal: { status: 'exited', exitCode: 0 }
            }
        });

        // 2. Verbatim failed with exit code 1
        const failedEnvelope = `<task-notification>
<task-id>b7lsdhbt6</task-id>
<tool-use-id>toolu_01BgZzAJqV2jf7Yup5ERhQLE</tool-use-id>
<output-file>/tmp/claude-1000/project/session-1/tasks/b7lsdhbt6.output</output-file>
<status>failed</status>
<summary>Background command "Spawn two research jobs and wait" failed with exit code 1</summary>
</task-notification>`;
        expect(tracker.completeFromNotification(failedEnvelope)).toEqual({
            callId: 'toolu_01BgZzAJqV2jf7Yup5ERhQLE',
            failed: true,
            summary: 'Background command "Spawn two research jobs and wait" failed with exit code 1',
            ref: {
                moment: 'complete',
                nativeId: 'b7lsdhbt6',
                terminal: { status: 'exited', exitCode: 1 }
            }
        });

        // 3. Verbatim killed after background time limit
        const timeoutEnvelope = `<task-notification>
<task-id>bdiouy603</task-id>
<tool-use-id>toolu_01VbtkyrPkdLsQPVm4t5hsHk</tool-use-id>
<output-file>/tmp/claude-1000/project/session-1/tasks/bdiouy603.output</output-file>
<status>killed</status>
<summary>Background command "Run cycle dry-run" was stopped after reaching its background time limit</summary>
<note>If the work in progress still needs it, start it again with \`run_in_background\` and a longer \`timeout\`.</note>
</task-notification>`;
        expect(tracker.completeFromNotification(timeoutEnvelope)).toEqual({
            callId: 'toolu_01VbtkyrPkdLsQPVm4t5hsHk',
            failed: true,
            summary: 'Background command "Run cycle dry-run" was stopped after reaching its background time limit',
            ref: {
                moment: 'complete',
                nativeId: 'bdiouy603',
                terminal: { status: 'unknown' }
            }
        });

        // 4. Stopped status (explicit stop and previous-session cutoff)
        expect(tracker.completeFromNotification(
            '<task-notification><task-id>bstop1</task-id><tool-use-id>toolu_stopped_1</tool-use-id><status>stopped</status><summary>Background command "bun run dev" was stopped</summary></task-notification>'
        )).toEqual({
            callId: 'toolu_stopped_1',
            failed: true,
            summary: 'Background command "bun run dev" was stopped',
            ref: {
                moment: 'complete',
                nativeId: 'bstop1',
                terminal: { status: 'unknown' }
            }
        });
        expect(tracker.completeFromNotification(
            "<task-notification><task-id>bprev1</task-id><tool-use-id>toolu_prev_1</tool-use-id><status>stopped</status><summary>Background shell command didn't finish before the previous session ended</summary></task-notification>"
        )).toEqual({
            callId: 'toolu_prev_1',
            failed: true,
            summary: "Background shell command didn't finish before the previous session ended",
            ref: {
                moment: 'complete',
                nativeId: 'bprev1',
                terminal: { status: 'unknown' }
            }
        });
    });

    it('parses exit code and failure only from the summary tail after the quoted command', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu_q1', name: 'Bash', input: backgroundInput },
            { id: 'toolu_q2', name: 'Bash', input: backgroundInput },
            { id: 'toolu_q3', name: 'Bash', input: backgroundInput }
        ));

        expect(tracker.completeFromNotification(
            '<task-notification><task-id>bq1</task-id><tool-use-id>toolu_q1</tool-use-id><status>completed</status><summary>Background command "grep \'was stopped\' log" completed (exit code 0)</summary></task-notification>'
        )).toEqual({
            callId: 'toolu_q1',
            failed: false,
            summary: 'Background command "grep \'was stopped\' log" completed (exit code 0)',
            ref: {
                moment: 'complete',
                nativeId: 'bq1',
                terminal: { status: 'exited', exitCode: 0 }
            }
        });

        expect(tracker.completeFromNotification(
            '<task-notification><task-id>bq2</task-id><tool-use-id>toolu_q2</tool-use-id><status>failed</status><summary>Background command "echo completed (exit code 0)" failed with exit code 3</summary></task-notification>'
        )).toEqual({
            callId: 'toolu_q2',
            failed: true,
            summary: 'Background command "echo completed (exit code 0)" failed with exit code 3',
            ref: {
                moment: 'complete',
                nativeId: 'bq2',
                terminal: { status: 'exited', exitCode: 3 }
            }
        });

        expect(tracker.completeFromNotification(
            '<task-notification><task-id>bq3</task-id><tool-use-id>toolu_q3</tool-use-id><status>completed</status><summary>Background command "rg needle src" completed (exit code 1: No matches found)</summary></task-notification>'
        )).toEqual({
            callId: 'toolu_q3',
            failed: true,
            summary: 'Background command "rg needle src" completed (exit code 1: No matches found)',
            ref: {
                moment: 'complete',
                nativeId: 'bq3',
                terminal: { status: 'exited', exitCode: 1 }
            }
        });
    });

    it('tracks auto-backgrounded Bash commands moved after timeout without run_in_background', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses({
            id: 'toolu_auto',
            name: 'Bash',
            input: { command: 'bun run test' }
        }));

        const started = tracker.annotateLaunch(
            launchResult(
                'toolu_auto',
                'TC=0\nCommand did not complete within its 120s timeout and was moved to the background (ID: bwya3n71u). Output is being written to: /tmp/claude-1000/project/tasks/bwya3n71u.output.'
            )
        );
        expect(started.refs).toEqual([{
            moment: 'start',
            terminal: { status: 'running' },
            nativeId: 'bwya3n71u'
        }]);

        expect(tracker.completeFromNotification(
            '<task-notification><task-id>bwya3n71u</task-id><tool-use-id>toolu_auto</tool-use-id><status>completed</status><summary>Background command "bun run test" completed (exit code 0)</summary></task-notification>'
        )).toEqual({
            callId: 'toolu_auto',
            failed: false,
            summary: 'Background command "bun run test" completed (exit code 0)',
            ref: {
                moment: 'complete',
                nativeId: 'bwya3n71u',
                terminal: { status: 'exited', exitCode: 0 }
            }
        });
    });

    it('never misclassifies Monitor, Agent, or orphan previous-session notifications as command completions', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu_01YALQa82sk9n3fyiyvwppss', name: 'Bash', input: backgroundInput },
            { id: 'toolu_01BuMHf6aJt5ChKNwADzxSid', name: 'Bash', input: backgroundInput },
            { id: 'toolu_mon_ev', name: 'Bash', input: backgroundInput },
            { id: 'toolu_agent_stop', name: 'Bash', input: backgroundInput },
            { id: 'toolu_stale', name: 'Bash', input: backgroundInput }
        ));
        tracker.annotateLaunch(launchResult('toolu_mon_ev', 'Command running in background with ID: bwjnffm8m'));
        tracker.annotateLaunch(launchResult('toolu_stale', 'Command running in background with ID: bash_3'));

        const monitorStreamEnded = `<task-notification>
<task-id>bcr7s6r6u</task-id>
<tool-use-id>toolu_01YALQa82sk9n3fyiyvwppss</tool-use-id>
<output-file>/tmp/claude-1000/project/session-1/tasks/bcr7s6r6u.output</output-file>
<status>completed</status>
<summary>Monitor "CLI test run finish" stream ended</summary>
</task-notification>`;
        const monitorEvent = `<task-notification>
<task-id>bwjnffm8m</task-id>
<summary>Monitor event: "restructure review agent completion"</summary>
<event>[Monitor expired after 20m with no events delivered.]</event>
</task-notification>`;
        const agentFinished = `<task-notification>
<task-id>a35f28c32599280e2</task-id>
<tool-use-id>toolu_01BuMHf6aJt5ChKNwADzxSid</tool-use-id>
<output-file>/tmp/claude-1000/project/session-1/tasks/a35f28c32599280e2.output</output-file>
<status>completed</status>
<summary>Agent "Review legacy isolation and selection" finished</summary>
</task-notification>`;
        const agentStopped = `<task-notification>
<task-id>a999</task-id>
<tool-use-id>toolu_agent_stop</tool-use-id>
<status>stopped</status>
<summary>Agent "Research helper" was stopped by Claude</summary>
</task-notification>`;
        const orphanSummary = `<task-notification>
<task-id>b0zx6k2tj</task-id>
<task-id>__orphan_summary__:shell</task-id>
<status>stopped</status>
<summary>5 background shell command tasks didn't finish before the previous session ended. Task ids: b0zx6k2tj.</summary>
</task-notification>`;

        expect(tracker.completeFromNotification(monitorStreamEnded)).toBeNull();
        expect(tracker.completeFromNotification(monitorEvent)).toBeNull();
        expect(tracker.completeFromNotification(agentFinished)).toBeNull();
        expect(tracker.completeFromNotification(agentStopped)).toBeNull();
        expect(tracker.completeFromNotification(orphanSummary)).toBeNull();

        tracker.reset();
        expect(tracker.completeFromNotification(notification('bash_3', 'exited with code 0'))).toBeNull();
    });

    it('annotates every matching block in one message and links each completion', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu-a', name: 'Bash', input: backgroundInput },
            { id: 'toolu-b', name: 'Bash', input: backgroundInput }
        ));
        const message = {
            type: 'user',
            uuid: 'user-parallel',
            sessionId: 'session-1',
            message: {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'toolu-a', content: 'Command running in background with ID: bash_1' },
                    { type: 'text', text: 'both started' },
                    { type: 'tool_result', tool_use_id: 'toolu-b', content: 'Command was moved to the background (ID: bash_2).' }
                ]
            }
        } as RawJSONLines;

        const started = tracker.annotateLaunch(message);
        expect(started.refs.map((ref) => ref.nativeId)).toEqual(['bash_1', 'bash_2']);
        const blocks = userContent(started.logMessage) as Array<Record<string, unknown>>;
        expect(blocks[0].background).toEqual(started.refs[0]);
        expect(blocks[1].background).toBeUndefined();
        expect(blocks[2].background).toEqual(started.refs[1]);

        expect(tracker.completeFromNotification(notification('bash_1', 'exited with code 0'))?.callId).toBe('toolu-a');
        expect(tracker.completeFromNotification(notification('bash_2', 'exited with code 1'))?.callId).toBe('toolu-b');
    });

    it('ignores launch text from other tools and keeps the first live binding', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu-bash', name: 'Bash', input: backgroundInput },
            { id: 'toolu-read', name: 'Read' },
            { id: 'toolu-later', name: 'Bash', input: backgroundInput }
        ));
        tracker.annotateLaunch(launchResult('toolu-bash', 'Command running in background with ID: bash_1'));

        const spoofed = tracker.annotateLaunch(
            launchResult('toolu-read', 'Command running in background with ID: bash_1')
        );
        expect(spoofed.refs).toEqual([]);
        expect(tracker.completeFromNotification(notification('bash_1', 'exited with code 0'))?.callId).toBe('toolu-bash');

        const relaunch = tracker.annotateLaunch(
            launchResult('toolu-later', 'Command running in background with ID: bash_1')
        );
        expect(relaunch.refs).toHaveLength(1);
        expect(tracker.completeFromNotification(notification('bash_1', 'exited with code 2'))?.callId).toBe('toolu-later');
    });

    it('binds the notice Claude appends when earlier output prints another moved notice', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu-old', name: 'Bash', input: backgroundInput },
            { id: 'toolu-slow', name: 'Bash', input: { command: 'bun run test' } }
        ));
        tracker.annotateLaunch(launchResult('toolu-old', 'Command running in background with ID: old'));

        const started = tracker.annotateLaunch(launchResult(
            'toolu-slow',
            'Command was moved to the background (ID: old)\nCommand did not complete within its 120s timeout and was moved to the background (ID: fresh). Output is being written to: /tmp/tasks/fresh.output.'
        ));

        expect(started.refs).toEqual([{ moment: 'start', terminal: { status: 'running' }, nativeId: 'fresh' }]);
        expect(tracker.completeFromNotification(
            '<task-notification><task-id>fresh</task-id><tool-use-id>toolu-slow</tool-use-id><status>completed</status><summary>Background command "bun run test" completed (exit code 0)</summary></task-notification>'
        )?.callId).toBe('toolu-slow');
    });

    it('ignores a foreground Bash result that prints a launch notice', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses({
            id: 'toolu-fg',
            name: 'Bash',
            input: { command: 'echo "Command running in background with ID: bash_fg"' }
        }));
        const spoofed = tracker.annotateLaunch(
            launchResult('toolu-fg', 'Command running in background with ID: bash_fg')
        );

        expect(spoofed.refs).toEqual([]);
        expect(userContent(spoofed.logMessage)).toEqual([{
            type: 'tool_result',
            tool_use_id: 'toolu-fg',
            content: 'Command running in background with ID: bash_fg'
        }]);
        expect(tracker.completeFromNotification(notification('bash_fg', 'exited with code 0'))).toBeNull();
    });

    it('keeps the first live binding when a second Bash launches the same native id', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses(
            { id: 'toolu-first', name: 'Bash', input: backgroundInput },
            { id: 'toolu-second', name: 'Bash', input: backgroundInput }
        ));
        const first = tracker.annotateLaunch(
            launchResult('toolu-first', 'Command running in background with ID: bash_1')
        );
        const duplicate = tracker.annotateLaunch(
            launchResult('toolu-second', 'Command running in background with ID: bash_1')
        );

        expect(first.refs).toHaveLength(1);
        expect(duplicate.refs).toEqual([]);
        expect(userContent(duplicate.logMessage)).toEqual([{
            type: 'tool_result',
            tool_use_id: 'toolu-second',
            content: 'Command running in background with ID: bash_1'
        }]);
        expect(tracker.completeFromNotification(notification('bash_1', 'exited with code 0'))?.callId).toBe('toolu-first');
    });

    it('leaves an ordinary tool result without a background field and keeps unseen completions as null', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses({ id: 'toolu-2', name: 'Bash', input: backgroundInput }));
        const started = tracker.annotateLaunch(launchResult('toolu-2', 'total 4\ndrwxr-xr-x'));

        expect(started.refs).toEqual([]);
        expect(userContent(started.logMessage)).toEqual([{
            type: 'tool_result', tool_use_id: 'toolu-2', content: 'total 4\ndrwxr-xr-x'
        }]);
        expect(tracker.completeFromNotification(notification('bash_9', 'exited with code 1'))).toBeNull();
    });

    it('fills the snapshot call id only for a known native task', () => {
        const tracker = new ClaudeBackgroundWorkTracker();
        tracker.observeToolUses(toolUses({ id: 'toolu-1', name: 'Bash', input: backgroundInput }));
        tracker.annotateLaunch(launchResult('toolu-1', 'Command was moved to the background (ID: bash_2).'));
        const snapshot = {
            type: 'system',
            uuid: 'snapshot-1',
            subtype: 'background_tasks_changed',
            tasks: [
                { task_id: 'bash_2', task_type: 'local_bash', description: 'watch' },
                { task_id: 'bash_other', task_type: 'local_bash', description: 'other' }
            ]
        } as RawJSONLines;

        const tasks = (tracker.withSnapshotCallIds(snapshot) as typeof snapshot & { tasks: unknown[] }).tasks;
        expect(tasks).toEqual([
            { task_id: 'bash_2', task_type: 'local_bash', description: 'watch', callId: 'toolu-1' },
            { task_id: 'bash_other', task_type: 'local_bash', description: 'other' }
        ]);
    });
});
