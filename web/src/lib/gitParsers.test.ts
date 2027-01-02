import { describe, expect, it } from 'vitest'
import { buildGitStatusFiles } from './gitParsers'

describe('buildGitStatusFiles', () => {
    it('lists a staged rename under its new path', () => {
        const status = [
            '# branch.oid 3b18e512dba79e4c8300dd08aeb37f8e728b8dad',
            '# branch.head main',
            '2 RM N... 100644 100644 100644 44444444 55555555 R090 new/name.ts\told/name.ts'
        ].join('\n')

        const files = buildGitStatusFiles(status, '2\t0\tnew/name.ts\n', '1\t1\t{old => new}/name.ts\n')

        expect(files.stagedFiles).toEqual([{
            fileName: 'name.ts',
            filePath: 'new',
            fullPath: 'new/name.ts',
            status: 'renamed',
            isStaged: true,
            linesAdded: 1,
            linesRemoved: 1,
            oldPath: 'old/name.ts'
        }])
        expect(files.unstagedFiles).toMatchObject([
            { fullPath: 'new/name.ts', status: 'modified', linesAdded: 2, linesRemoved: 0 }
        ])
    })

    // Output of git 2.56 with diff.renames=copies, object names shortened.
    it('matches staged renames and copies to their numstat record', () => {
        const status = [
            '2 R. N... 100644 100644 100644 03d03bcf ccd95644 R99 a => b\told arrow',
            '2 R. N... 100644 100644 100644 43bd30b7 f8e1ee39 R98 a/arrow => xx/e\ta/old/e',
            '2 R. N... 100644 100644 100644 59803db8 b33ceddc R96 qx\t"q\\"x"',
            '1 M. N... 100644 100644 100644 a0c8f757 b60e4497 src/orig.ts',
            '2 R. N... 100644 100644 100644 4535c713 551fae07 R97 src/up.ts\tsrc/sub/up.ts',
            '2 C. N... 100644 100644 100644 a0c8f757 f0232141 C95 src/z-copy.ts\tsrc/orig.ts'
        ].join('\n')
        const numstat = [
            '1\t0\told arrow => a => b',
            '2\t0\ta/{old => arrow => xx}/e',
            '4\t0\t"q\\"x" => qx',
            '5\t0\tsrc/orig.ts',
            '3\t0\tsrc/{sub => }/up.ts',
            '6\t0\tsrc/{orig.ts => z-copy.ts}'
        ].join('\n')

        const { stagedFiles } = buildGitStatusFiles(status, '', numstat)

        expect(stagedFiles.map((file) => [file.fullPath, file.oldPath, file.linesAdded])).toEqual([
            ['a => b', 'old arrow', 1],
            ['a/arrow => xx/e', 'a/old/e', 2],
            ['qx', '"q\\"x"', 4],
            ['src/orig.ts', undefined, 5],
            ['src/up.ts', 'src/sub/up.ts', 3],
            ['src/z-copy.ts', 'src/orig.ts', 6]
        ])
    })

    it('keeps counts of ordinary files whose names look like renames or end in a space', () => {
        const status = [
            '1 .M N... 100644 100644 100644 573541ac 573541ac a => x.txt',
            '1 .M N... 100644 100644 100644 573541ac 573541ac x.txt',
            '1 .M N... 100644 100644 100644 573541ac 573541ac y => x.txt',
            '1 .M N... 100644 100644 100644 573541ac 573541ac z '
        ].join('\n') + '\n'
        const numstat = [
            '1\t0\ta => x.txt',
            '2\t0\tx.txt',
            '3\t0\ty => x.txt',
            '4\t0\tz '
        ].join('\n') + '\n'

        const { unstagedFiles } = buildGitStatusFiles(status, numstat, '')

        expect(unstagedFiles.map((file) => [file.fullPath, file.linesAdded])).toEqual([
            ['a => x.txt', 1],
            ['x.txt', 2],
            ['y => x.txt', 3],
            ['z ', 4]
        ])
    })

    it('reads CRLF line endings', () => {
        const status = '1 .M N... 100644 100644 100644 573541ac 573541ac file.txt\r\n'

        const { unstagedFiles } = buildGitStatusFiles(status, '2\t0\tfile.txt\r\n', '')

        expect(unstagedFiles.map((file) => [file.fullPath, file.linesAdded])).toEqual([['file.txt', 2]])
    })

    it('keeps the counts of a file named __proto__', () => {
        const status = '1 .M N... 100644 100644 100644 573541ac 573541ac __proto__\n'

        const { unstagedFiles } = buildGitStatusFiles(status, '2\t1\t__proto__\n', '')

        expect(unstagedFiles.map((file) => [file.fullPath, file.linesAdded, file.linesRemoved])).toEqual([['__proto__', 2, 1]])
    })
})
