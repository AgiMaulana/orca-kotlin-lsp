import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, test } from 'orca/testing'
import {
  applyTextEditsToString,
  buildRefactorPreview,
  buildSafeDeleteWorkspaceEdit,
  classifyUsageForSafeDelete,
  executeWorkspaceEdit,
  expandDeclarationDeletionRange,
  findDeclarationSymbol,
  isValidKotlinIdentifier,
  undoWorkspaceEdit
} from './refactor.ts'

test('isValidKotlinIdentifier validates identifiers, keywords, and backticks', () => {
  assert.equal(isValidKotlinIdentifier('welcome').valid, true)
  assert.equal(isValidKotlinIdentifier('_helper2').valid, true)
  assert.equal(isValidKotlinIdentifier('`fun`').valid, true)
  assert.equal(isValidKotlinIdentifier('').valid, false)
  assert.equal(isValidKotlinIdentifier('123abc').valid, false)
  assert.equal(isValidKotlinIdentifier('fun').valid, false)
  assert.equal(isValidKotlinIdentifier('my-name').valid, false)
})

test('applyTextEditsToString applies multiple edits in reverse order cleanly', () => {
  const source = [
    'fun welcome(): String {',
    '    return "hi"',
    '}',
    'fun main() {',
    '    println(welcome())',
    '}'
  ].join('\n')

  const result = applyTextEditsToString(source, [
    { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 11 } }, newText: 'greet' },
    { range: { start: { line: 4, character: 12 }, end: { line: 4, character: 19 } }, newText: 'greet' }
  ])

  assert.ok(result.includes('fun greet(): String {'))
  assert.ok(result.includes('println(greet())'))
})

test('executeWorkspaceEdit applies multi-file edits + file rename and undoWorkspaceEdit restores exact state', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-kt-refactor-'))
  try {
    const fooPath = path.join(tmp, 'Foo.kt')
    const callerPath = path.join(tmp, 'Caller.kt')
    const barPath = path.join(tmp, 'Bar.kt')

    const origFoo = 'class Foo {\n    fun run() = Unit\n}\n'
    const origCaller = 'fun test() {\n    Foo().run()\n}\n'
    fs.writeFileSync(fooPath, origFoo, 'utf8')
    fs.writeFileSync(callerPath, origCaller, 'utf8')

    const edit = {
      documentChanges: [
        {
          textDocument: { uri: pathToFileURL(fooPath).href },
          edits: [
            { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, newText: 'Bar' }
          ]
        },
        {
          textDocument: { uri: pathToFileURL(callerPath).href },
          edits: [
            { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 7 } }, newText: 'Bar' }
          ]
        },
        {
          kind: 'rename' as const,
          oldUri: pathToFileURL(fooPath).href,
          newUri: pathToFileURL(barPath).href
        }
      ]
    }

    const preview = buildRefactorPreview(tmp, edit)
    assert.equal(preview.totalEdits, 2)
    assert.equal(preview.fileOps.length, 1)
    assert.equal(preview.fileOps[0].kind, 'rename')

    const applied = executeWorkspaceEdit(edit, 'Rename Foo to Bar')
    assert.equal(applied.totalEdits, 2)
    assert.equal(fs.existsSync(fooPath), false)
    assert.equal(fs.existsSync(barPath), true)
    assert.equal(fs.readFileSync(barPath, 'utf8'), 'class Bar {\n    fun run() = Unit\n}\n')
    assert.equal(fs.readFileSync(callerPath, 'utf8'), 'fun test() {\n    Bar().run()\n}\n')

    undoWorkspaceEdit(applied.undo)
    assert.equal(fs.existsSync(fooPath), true)
    assert.equal(fs.existsSync(barPath), false)
    assert.equal(fs.readFileSync(fooPath, 'utf8'), origFoo)
    assert.equal(fs.readFileSync(callerPath, 'utf8'), origCaller)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('expandDeclarationDeletionRange includes leading annotations and KDoc cleanly', () => {
  const source = [
    'package com.example',
    '',
    '/** Says welcome */',
    '@GetMapping("/")',
    'fun welcome(): String {',
    '    return "welcome"',
    '}',
    '',
    'fun keepMe() = Unit'
  ].join('\n')

  const symbol = findDeclarationSymbol(
    [
      {
        name: 'welcome',
        kind: 12,
        range: { start: { line: 4, character: 0 }, end: { line: 6, character: 1 } },
        selectionRange: { start: { line: 4, character: 4 }, end: { line: 4, character: 11 } }
      }
    ],
    4,
    6
  )
  assert.ok(symbol)
  assert.equal(symbol.name, 'welcome')

  const delRange = expandDeclarationDeletionRange(source, symbol.range)
  const after = applyTextEditsToString(source, [{ range: delRange, newText: '' }])
  assert.equal(after, 'package com.example\n\nfun keepMe() = Unit')
})

test('classifyUsageForSafeDelete distinguishes imports, standalone calls, and embedded expressions', () => {
  const source = [
    'import com.example.welcome',
    '',
    'fun main() {',
    '    welcome()',
    '    val msg = welcome() + "!"',
    '}'
  ].join('\n')

  const importUsage = classifyUsageForSafeDelete(
    source,
    { path: '/tmp/Main.kt', relativePath: 'Main.kt', line: 0, character: 19, endLine: 0, endCharacter: 26 },
    0
  )
  assert.equal(importUsage.kind, 'import')
  assert.equal(importUsage.safeToAutoDelete, true)

  const stmtUsage = classifyUsageForSafeDelete(
    source,
    { path: '/tmp/Main.kt', relativePath: 'Main.kt', line: 3, character: 4, endLine: 3, endCharacter: 11 },
    1
  )
  assert.equal(stmtUsage.kind, 'statement')
  assert.equal(stmtUsage.safeToAutoDelete, true)

  const exprUsage = classifyUsageForSafeDelete(
    source,
    { path: '/tmp/Main.kt', relativePath: 'Main.kt', line: 4, character: 14, endLine: 4, endCharacter: 21 },
    2
  )
  assert.equal(exprUsage.kind, 'expression')
  assert.equal(exprUsage.safeToAutoDelete, false)

  // Deleting declaration + selected usages produces clean workspace edit
  const wsEdit = buildSafeDeleteWorkspaceEdit({
    declarationPath: '/tmp/Welcome.kt',
    declarationRange: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
    usages: [importUsage, stmtUsage, exprUsage],
    mode: 'declarationAndUsages',
    selectedUsageIds: [importUsage.id, stmtUsage.id]
  })
  const mainEdits = wsEdit.changes?.['file:///tmp/Main.kt'] || []
  assert.equal(mainEdits.length, 2)
  const updatedMain = applyTextEditsToString(source, mainEdits)
  assert.equal(updatedMain, '\nfun main() {\n    val msg = welcome() + "!"\n}')
})
