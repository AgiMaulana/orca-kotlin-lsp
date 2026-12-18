import { assert, test } from 'orca/testing'
import {
  decideSmartNavigation,
  isSameSymbolLocation,
  type CursorSymbolPosition
} from './navigation.ts'
import type { LocationItem } from './protocol.ts'

function loc(path: string, line: number, character: number, endCharacter = character + 5): LocationItem {
  return {
    path,
    relativePath: path.replace(/^\/tmp\/app\//, ''),
    line,
    character,
    endLine: line,
    endCharacter
  }
}

const currentFile = '/tmp/app/src/UserRepository.kt'
const cursorOnDecl: CursorSymbolPosition = {
  line: 10,
  character: 10,
  word: 'fetchUser',
  wordStart: 8,
  wordEnd: 17
}

test('isSameSymbolLocation detects cursor inside returned definition range or same word', () => {
  const selfLoc = loc(currentFile, 10, 8, 17)
  const otherLine = loc(currentFile, 24, 8, 17)
  const otherFile = loc('/tmp/app/src/UserViewModel.kt', 10, 8, 17)
  const differentWordSameLine = loc(currentFile, 10, 22, 27)

  assert.equal(isSameSymbolLocation(selfLoc, currentFile, cursorOnDecl), true)
  assert.equal(isSameSymbolLocation(otherLine, currentFile, cursorOnDecl), false)
  assert.equal(isSameSymbolLocation(otherFile, currentFile, cursorOnDecl), false)
  assert.equal(isSameSymbolLocation(differentWordSameLine, currentFile, cursorOnDecl), false)
})

test('decideSmartNavigation jumps directly to single external definition', () => {
  const target = loc('/tmp/app/src/Api.kt', 4, 12, 21)
  const decision = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [target],
    references: [loc('/tmp/app/src/Caller.kt', 20, 4, 13)]
  })

  assert.deepEqual(decision, {
    action: 'navigate',
    target,
    source: 'definitions'
  })
})

test('decideSmartNavigation peeks when multiple external definitions exist', () => {
  const def1 = loc('/tmp/app/src/Api.kt', 4, 12, 21)
  const def2 = loc('/tmp/app/src/ApiImpl.kt', 8, 12, 21)
  const decision = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [def1, def2]
  })

  assert.deepEqual(decision, {
    action: 'peek',
    tab: 'definitions',
    locations: [def1, def2]
  })
})

test('decideSmartNavigation falls back to single usage when definition is self or empty', () => {
  const usage = loc('/tmp/app/src/UserViewModel.kt', 42, 16, 25)

  // Case 1: kotlin-lsp returns the declaration itself
  const fromSelfDef = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [loc(currentFile, 10, 8, 17)],
    references: [usage]
  })
  assert.deepEqual(fromSelfDef, {
    action: 'navigate',
    target: usage,
    source: 'references'
  })

  // Case 2: kotlin-lsp returns empty definitions
  const fromEmptyDef = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [],
    references: [usage]
  })
  assert.deepEqual(fromEmptyDef, {
    action: 'navigate',
    target: usage,
    source: 'references'
  })
})

test('decideSmartNavigation shows usages peek list when multiple usages exist and no external definition', () => {
  const usage1 = loc('/tmp/app/src/UserViewModel.kt', 42, 16, 25)
  const usage2 = loc('/tmp/app/src/ProfileScreen.kt', 18, 8, 17)

  const decision = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [loc(currentFile, 10, 8, 17)],
    references: [usage1, usage2]
  })

  assert.deepEqual(decision, {
    action: 'peek',
    tab: 'references',
    locations: [usage1, usage2]
  })
})

test('decideSmartNavigation falls back to callers when both definitions and references are empty', () => {
  const caller = loc('/tmp/app/src/MainActivity.kt', 15, 8, 17)
  const singleCaller = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [],
    references: [],
    callers: [caller]
  })
  assert.deepEqual(singleCaller, {
    action: 'navigate',
    target: caller,
    source: 'callers'
  })

  const caller2 = loc('/tmp/app/src/SettingsActivity.kt', 30, 8, 17)
  const multiCallers = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [],
    references: [],
    callers: [caller, caller2]
  })
  assert.deepEqual(multiCallers, {
    action: 'peek',
    tab: 'callers',
    locations: [caller, caller2]
  })
})

test('decideSmartNavigation returns none when nothing is found', () => {
  const decision = decideSmartNavigation({
    currentPath: currentFile,
    pos: cursorOnDecl,
    definitions: [loc(currentFile, 10, 8, 17)],
    references: [],
    callers: []
  })
  assert.deepEqual(decision, { action: 'none' })
})
