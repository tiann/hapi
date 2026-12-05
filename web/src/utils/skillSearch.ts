export function fuzzySkillDistance(query: string, name: string): number {
    const limit = Math.max(2, Math.floor(query.length / 2))
    if (Math.abs(query.length - name.length) > limit) return Infinity

    let previous = Array.from({ length: name.length + 1 }, (_, index) => index)
    for (let queryIndex = 0; queryIndex < query.length; queryIndex++) {
        const current = [queryIndex + 1]
        for (let nameIndex = 0; nameIndex < name.length; nameIndex++) {
            current.push(Math.min(
                previous[nameIndex + 1] + 1,
                current[nameIndex] + 1,
                previous[nameIndex] + (query[queryIndex] === name[nameIndex] ? 0 : 1),
            ))
        }
        previous = current
    }
    const distance = previous[name.length]
    return distance <= limit ? distance : Infinity
}
