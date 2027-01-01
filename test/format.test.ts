import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { it } from 'node:test'
import { cap, showPath, unifiedDiff } from '../src/main/providers/format.ts'
import { readLines } from '../src/main/providers/proc.ts'
import { dateTime } from '../src/renderer/src/lib/time.ts'

it('diffs edits, new files and deletions', () => {
  const before = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join('\n')
  const after = before.replace('l10', 'TEN').replace('l20', 'l20\nl21')
  assert.equal(
    unifiedDiff('a.ts', before, after),
    '--- a/a.ts\n+++ b/a.ts\n@@ -7,7 +7,7 @@\n l7\n l8\n l9\n-l10\n+TEN\n l11\n l12\n l13\n@@ -18,3 +18,4 @@\n l18\n l19\n l20\n+l21\n'
  )
  assert.equal(unifiedDiff('n', null, 'x\ny\n'), '--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+x\n+y\n')
  assert.equal(unifiedDiff('n', 'x\n', null), '--- a/n\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n')
  assert.equal(unifiedDiff('n', 'same', 'same'), '')
})

it('keeps the head and tail of long output', () => {
  const s = cap(`START${'x'.repeat(50_000)}END`)
  assert.ok(s.length < 20_100 && s.startsWith('START') && s.endsWith('END'))
  assert.match(s, /30008 characters hidden/)
})

it('splits lines across chunk and character boundaries', async () => {
  const s = new PassThrough()
  const lines: string[] = []
  const flush = readLines(s, (l) => lines.push(l))
  const bytes = Buffer.from('{"a":"é😀"}\r\n\n{"b":1}\n{"last":true}')
  for (const b of bytes) s.write(Buffer.from([b]))
  s.end()
  await new Promise((r) => s.on('end', r))
  flush()
  assert.deepEqual(lines, ['{"a":"é😀"}', '{"b":1}', '{"last":true}'])
})

it('shows paths relative to the project', () => {
  assert.equal(showPath('C:\\code\\app', 'C:\\code\\app\\src\\a.ts'), 'src/a.ts')
  assert.equal(showPath('C:\\code\\app', 'D:\\other\\b.ts'), 'D:\\other\\b.ts')
  assert.equal(showPath('C:\\code\\app', undefined), 'file')
})

it('stamps messages with date and time, and the year once it is another one', () => {
  const at = new Date(2026, 11, 31, 21, 25).getTime()
  const sameYear = dateTime(at, new Date(2026, 11, 31, 23).getTime())
  assert.match(sameYear, /31/)
  assert.match(sameYear, /25/)
  assert.doesNotMatch(sameYear, /2026/)
  assert.match(dateTime(at, new Date(2027, 0, 1).getTime()), /2026/)
})
