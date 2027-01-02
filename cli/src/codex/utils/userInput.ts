import type { SkillMetadata, UserInput } from '../appServerTypes';

function mentionNameFromPath(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? path;
}

export function buildUserInputFromMessage(
    message: string,
    skills: readonly SkillMetadata[] = []
): UserInput[] {
    const inputs: UserInput[] = [];
    const skillMatch = /^\s*\$([^\s]+)(?=\s|$)/.exec(message);
    const skill = skillMatch
        ? skills.find(candidate => candidate.enabled && candidate.name === skillMatch[1])
        : undefined;
    const inputMessage = skill && skillMatch
        ? message.slice(skillMatch[0].length)
        : message;
    if (skill) {
        inputs.push({ type: 'skill', name: skill.name, path: skill.path });
    }
    const mentionPattern = /(^|\s)@"((?:\\.|[^"\\])*)"/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = mentionPattern.exec(inputMessage)) !== null) {
        const prefix = match[1] ?? '';
        const rawPath = match[2] ?? '';
        const pathText = rawPath;
        const path = pathText.replace(/\\(["\\])/g, '$1');
        if (!path) continue;

        const atIndex = match.index + prefix.length;
        const textBeforeMention = inputMessage.slice(lastIndex, atIndex);
        if (textBeforeMention) {
            inputs.push({ type: 'text', text: textBeforeMention });
        }

        inputs.push({
            type: 'mention',
            name: mentionNameFromPath(path),
            path
        });
        lastIndex = mentionPattern.lastIndex - (rawPath.length - pathText.length);
    }

    const remainder = inputMessage.slice(lastIndex);
    if (remainder || inputs.length === 0) {
        inputs.push({ type: 'text', text: remainder });
    }

    return inputs;
}
