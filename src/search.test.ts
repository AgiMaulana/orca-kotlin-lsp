import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPreserveCase,
  computeReplacement,
  findMatches,
  findNearestMatchIndex,
  stepMatchIndex
} from './search.ts'

test('findMatches performs case-insensitive and case-sensitive literal search', () => {
  const doc = 'val Foo = foo + FOO'
  const ci = findMatches(doc, 'foo', { matchCase: false, wholeWord: false, regex: false })
  assert.equal(ci.error, null)
  assert.deepEqual(ci.matches, [
    { from: 4, to: 7 },
    { from: 10, to: 13 },
    { from: 16, to: 19 }
  ])

  const cs = findMatches(doc, 'foo', { matchCase: true, wholeWord: false, regex: false })
  assert.deepEqual(cs.matches, [{ from: 10, to: 13 }])
})

test('findMatches respects wholeWord boundaries', () => {
  const doc = 'fun foo() = foobar + barfoo + foo'
  const res = findMatches(doc, 'foo', { matchCase: true, wholeWord: true, regex: false })
  assert.deepEqual(res.matches, [
    { from: 4, to: 7 },
    { from: 30, to: 33 }
  ])
})

test('findMatches supports regex and reports invalid patterns safely', () => {
  const doc = 'item1 item22 item333'
  const res = findMatches(doc, 'item\\d{2,}', { matchCase: false, wholeWord: false, regex: true })
  assert.equal(res.error, null)
  assert.deepEqual(res.matches, [
    { from: 6, to: 12 },
    { from: 13, to: 20 }
  ])

  const bad = findMatches(doc, '[unclosed', { matchCase: false, wholeWord: false, regex: true })
  assert.equal(bad.matches.length, 0)
  assert.ok(bad.error && bad.error.length > 0)
})

test('findMatches restricts matches to selection scope', () => {
  const doc = 'val a = foo\nval b = foo\nval c = foo'
  const res = findMatches(doc, 'foo', {
    matchCase: true,
    wholeWord: false,
    regex: false,
    scope: { from: 12, to: 23 }
  })
  assert.deepEqual(res.matches, [{ from: 20, to: 23 }])
})

test('applyPreserveCase and computeReplacement handle casing and regex capture groups', () => {
  assert.equal(applyPreserveCase('FOO', 'bar'), 'BAR')
  assert.equal(applyPreserveCase('foo', 'BAR'), 'bar')
  assert.equal(applyPreserveCase('Foo', 'bar'), 'Bar')
  assert.equal(applyPreserveCase('FooBar', 'bazQux'), 'BazQux')

  const regexReplaced = computeReplacement('user_42', 'user_(\\d+)', 'id=$1', {
    matchCase: true,
    regex: true,
    preserveCase: false
  })
  assert.equal(regexReplaced, 'id=42')
})

test('findNearestMatchIndex and stepMatchIndex wrap cleanly', () => {
  const matches = [
    { from: 2, to: 5 },
    { from: 10, to: 13 },
    { from: 20, to: 23 }
  ]
  assert.equal(findNearestMatchIndex(matches, 0), 0)
  assert.equal(findNearestMatchIndex(matches, 6), 1)
  assert.equal(findNearestMatchIndex(matches, 25), 0)
  assert.equal(stepMatchIndex(3, 2, 1), 0)
  assert.equal(stepMatchIndex(3, 0, -1), 2)
  assert.equal(stepMatchIndex(0, -1, 1), -1)
})
