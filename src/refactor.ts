import fs from 'node:fs'
import path from 'node:path'
import {
  safeUriToPath,
  type LspDocumentChange,
  type LspDocumentSymbolTree,
  type LspRange,
  type LspTextEdit,
  type LspWorkspaceEdit
} from './lsp/client.ts'
import type {
  LocationItem,
  RefactorFileChangePreview,
  RefactorFileOpPreview,
  RefactorPreview,
  SafeDeleteUsageItem
} from './protocol.ts'

const KOTLIN_HARD_KEYWORDS = new Set([
  'as',
  'break',
  'class',
  'continue',
  'do',
  'else',
  'false',
  'for',
  'fun',
  'if',
  'in',
  'interface',
  'is',
  'null',
  'object',
  'package',
  'return',
  'super',
  'this',
  'throw',
  'true',
  'try',
  'typealias',
  'typeof',
  'val',
  'var',
  'when',
  'while'
])

export function isValidKotlinIdentifier(name: string): { valid: boolean; reason?: string } {
  const trimmed = name.trim()
  if (!trimmed) {
    return { valid: false, reason: 'Name cannot be empty' }
  }
  if (/^`[^`\r\n]+`$/.test(trimmed)) {
    return { valid: true }
  }
  if (KOTLIN_HARD_KEYWORDS.has(trimmed)) {
    return { valid: false, reason: `"${trimmed}" is a Kotlin keyword (wrap in backticks to force)` }
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    return {
      valid: false,
      reason: 'Must start with a letter or underscore and contain only letters, digits, or underscores'
    }
  }
  return { valid: true }
}

/**
 * Computes line start offsets for a string supporting both LF and CRLF line endings.
 */
export function computeLineStarts(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1)
    }
  }
  return starts
}

export function positionToOffset(text: string, lineStarts: number[], line: number, character: number): number {
  if (line <= 0) {
    return Math.max(0, Math.min(character, text.length))
  }
  if (line >= lineStarts.length) {
    return text.length
  }
  const lineStart = lineStarts[line]
  const nextLineStart = line + 1 < lineStarts.length ? lineStarts[line + 1] : text.length
  let lineEnd = nextLineStart
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, character), lineEnd))
}

export function applyTextEditsToString(content: string, edits: LspTextEdit[]): string {
  if (edits.length === 0) return content
  const lineStarts = computeLineStarts(content)

  const resolved = edits
    .map((edit, index) => ({
      index,
      start: positionToOffset(content, lineStarts, edit.range.start.line, edit.range.start.character),
      end: positionToOffset(content, lineStarts, edit.range.end.line, edit.range.end.character),
      newText: edit.newText
    }))
    .sort((a, b) => {
      if (b.start !== a.start) return b.start - a.start
      if (b.end !== a.end) return b.end - a.end
      return b.index - a.index
    })

  let out = content
  let lastAppliedStart = Number.POSITIVE_INFINITY
  for (const edit of resolved) {
    const start = Math.min(edit.start, edit.end)
    const end = Math.max(edit.start, edit.end)
    // Skip overlapping edits that would corrupt already-applied later offsets
    if (end > lastAppliedStart) continue
    out = out.slice(0, start) + edit.newText + out.slice(end)
    lastAppliedStart = start
  }
  return out
}

export interface NormalizedWorkspaceEdit {
  editsByPath: Map<string, LspTextEdit[]>
  fileOps: Array<
    | { kind: 'create'; path: string; overwrite?: boolean; ignoreIfExists?: boolean }
    | { kind: 'rename'; oldPath: string; newPath: string; overwrite?: boolean; ignoreIfExists?: boolean }
    | { kind: 'delete'; path: string; recursive?: boolean; ignoreIfNotExists?: boolean }
  >
}

export function normalizeWorkspaceEdit(edit: LspWorkspaceEdit | null | undefined): NormalizedWorkspaceEdit {
  const editsByPath = new Map<string, LspTextEdit[]>()
  const fileOps: NormalizedWorkspaceEdit['fileOps'] = []

  if (!edit) return { editsByPath, fileOps }

  const addEdits = (filePath: string, edits: LspTextEdit[]) => {
    if (edits.length === 0) return
    const existing = editsByPath.get(filePath)
    if (existing) {
      existing.push(...edits)
    } else {
      editsByPath.set(filePath, [...edits])
    }
  }

  if (Array.isArray(edit.documentChanges) && edit.documentChanges.length > 0) {
    for (const change of edit.documentChanges as LspDocumentChange[]) {
      if ('kind' in change) {
        if (change.kind === 'create') {
          fileOps.push({
            kind: 'create',
            path: safeUriToPath(change.uri),
            overwrite: change.options?.overwrite,
            ignoreIfExists: change.options?.ignoreIfExists
          })
        } else if (change.kind === 'rename') {
          fileOps.push({
            kind: 'rename',
            oldPath: safeUriToPath(change.oldUri),
            newPath: safeUriToPath(change.newUri),
            overwrite: change.options?.overwrite,
            ignoreIfExists: change.options?.ignoreIfExists
          })
        } else if (change.kind === 'delete') {
          fileOps.push({
            kind: 'delete',
            path: safeUriToPath(change.uri),
            recursive: change.options?.recursive,
            ignoreIfNotExists: change.options?.ignoreIfNotExists
          })
        }
      } else if (change.textDocument?.uri && Array.isArray(change.edits)) {
        addEdits(safeUriToPath(change.textDocument.uri), change.edits)
      }
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      if (Array.isArray(edits)) {
        addEdits(safeUriToPath(uri), edits)
      }
    }
  }

  return { editsByPath, fileOps }
}

function toRelative(workspaceRoot: string, absPath: string): string {
  const rel = path.relative(workspaceRoot, absPath)
  return rel && !rel.startsWith('..') ? rel : absPath
}

function readFileText(filePath: string, overrides?: Map<string, string>): string {
  if (overrides?.has(filePath)) return overrides.get(filePath)!
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

export function buildRefactorPreview(
  workspaceRoot: string,
  edit: LspWorkspaceEdit | null | undefined,
  textOverrides?: Map<string, string>
): RefactorPreview {
  const normalized = normalizeWorkspaceEdit(edit)
  const files: RefactorFileChangePreview[] = []
  let totalEdits = 0

  for (const [filePath, edits] of normalized.editsByPath.entries()) {
    const content = readFileText(filePath, textOverrides)
    const lines = content.split(/\r?\n/)
    const occurrences = edits
      .slice()
      .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character)
      .map((e) => {
        const lineText = lines[e.range.start.line] ?? ''
        const singleLine = e.range.start.line === e.range.end.line
        const afterLine = singleLine
          ? lineText.slice(0, e.range.start.character) + e.newText + lineText.slice(e.range.end.character)
          : `${lineText.slice(0, e.range.start.character)}${e.newText}`
        return {
          line: e.range.start.line,
          character: e.range.start.character,
          endLine: e.range.end.line,
          endCharacter: e.range.end.character,
          before: lineText.trim().slice(0, 160),
          after: afterLine.trim().slice(0, 160)
        }
      })
    totalEdits += occurrences.length
    files.push({
      path: filePath,
      relativePath: toRelative(workspaceRoot, filePath),
      editCount: occurrences.length,
      occurrences
    })
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))

  const fileOps: RefactorFileOpPreview[] = normalized.fileOps.map((op) => {
    if (op.kind === 'rename') {
      return {
        kind: 'rename',
        path: op.oldPath,
        relativePath: toRelative(workspaceRoot, op.oldPath),
        newPath: op.newPath,
        newRelativePath: toRelative(workspaceRoot, op.newPath)
      }
    }
    return {
      kind: op.kind,
      path: op.path,
      relativePath: toRelative(workspaceRoot, op.path)
    }
  })

  return {
    files,
    fileOps,
    totalEdits,
    affectedFiles: files.length + fileOps.filter((op) => op.kind !== 'rename').length
  }
}

export interface RefactorUndoSnapshot {
  description: string
  files: Array<{ path: string; existed: boolean; content?: string }>
  renames: Array<{ oldPath: string; newPath: string }>
}

export interface AppliedFileUpdate {
  path: string
  text?: string
  deleted?: boolean
  renamedTo?: string
}

export interface ExecuteWorkspaceEditResult {
  updatedFiles: AppliedFileUpdate[]
  totalEdits: number
  affectedFiles: number
  undo: RefactorUndoSnapshot
}

export function executeWorkspaceEdit(
  edit: LspWorkspaceEdit,
  description: string,
  textOverrides?: Map<string, string>
): ExecuteWorkspaceEditResult {
  const normalized = normalizeWorkspaceEdit(edit)
  const undoFiles = new Map<string, { path: string; existed: boolean; content?: string }>()
  const renames: Array<{ oldPath: string; newPath: string }> = []
  const updatedFiles: AppliedFileUpdate[] = []
  let totalEdits = 0

  const recordOriginal = (filePath: string) => {
    if (undoFiles.has(filePath)) return
    if (fs.existsSync(filePath)) {
      undoFiles.set(filePath, {
        path: filePath,
        existed: true,
        content: fs.readFileSync(filePath, 'utf8')
      })
    } else {
      undoFiles.set(filePath, { path: filePath, existed: false })
    }
  }

  // 1. Apply text edits first (before any file renames so paths match original URIs)
  for (const [filePath, edits] of normalized.editsByPath.entries()) {
    if (edits.length === 0) continue
    recordOriginal(filePath)
    const original = textOverrides?.has(filePath)
      ? textOverrides.get(filePath)!
      : fs.existsSync(filePath)
        ? fs.readFileSync(filePath, 'utf8')
        : ''
    const nextText = applyTextEditsToString(original, edits)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, nextText, 'utf8')
    totalEdits += edits.length
    updatedFiles.push({ path: filePath, text: nextText })
  }

  // 2. Apply file resource operations (create / rename / delete)
  for (const op of normalized.fileOps) {
    if (op.kind === 'create') {
      if (fs.existsSync(op.path) && op.ignoreIfExists && !op.overwrite) continue
      recordOriginal(op.path)
      fs.mkdirSync(path.dirname(op.path), { recursive: true })
      fs.writeFileSync(op.path, '', 'utf8')
      updatedFiles.push({ path: op.path, text: '' })
    } else if (op.kind === 'rename') {
      if (!fs.existsSync(op.oldPath)) continue
      recordOriginal(op.oldPath)
      recordOriginal(op.newPath)
      fs.mkdirSync(path.dirname(op.newPath), { recursive: true })
      fs.renameSync(op.oldPath, op.newPath)
      renames.push({ oldPath: op.oldPath, newPath: op.newPath })
      // Update any prior text entry to note the rename
      const prior = updatedFiles.find((u) => u.path === op.oldPath)
      if (prior) {
        prior.renamedTo = op.newPath
      } else {
        updatedFiles.push({
          path: op.oldPath,
          renamedTo: op.newPath,
          text: fs.readFileSync(op.newPath, 'utf8')
        })
      }
    } else if (op.kind === 'delete') {
      if (!fs.existsSync(op.path)) continue
      recordOriginal(op.path)
      fs.rmSync(op.path, { recursive: Boolean(op.recursive), force: true })
      updatedFiles.push({ path: op.path, deleted: true })
    }
  }

  const affectedPathSet = new Set(updatedFiles.map((u) => u.renamedTo || u.path))
  return {
    updatedFiles,
    totalEdits,
    affectedFiles: affectedPathSet.size,
    undo: {
      description,
      files: [...undoFiles.values()],
      renames
    }
  }
}

export function undoWorkspaceEdit(snapshot: RefactorUndoSnapshot): AppliedFileUpdate[] {
  const restored: AppliedFileUpdate[] = []

  // Reverse file renames first
  for (let i = snapshot.renames.length - 1; i >= 0; i--) {
    const { oldPath, newPath } = snapshot.renames[i]
    if (fs.existsSync(newPath)) {
      fs.mkdirSync(path.dirname(oldPath), { recursive: true })
      fs.renameSync(newPath, oldPath)
      restored.push({ path: newPath, renamedTo: oldPath })
    }
  }

  // Restore original file contents / delete newly created files
  for (const file of snapshot.files) {
    if (file.existed && file.content !== undefined) {
      fs.mkdirSync(path.dirname(file.path), { recursive: true })
      fs.writeFileSync(file.path, file.content, 'utf8')
      restored.push({ path: file.path, text: file.content })
    } else if (!file.existed && fs.existsSync(file.path)) {
      fs.rmSync(file.path, { force: true })
      restored.push({ path: file.path, deleted: true })
    }
  }

  return restored
}

// ============================================================================
// Safe Delete Analysis (Android Studio / IntelliJ Safe Delete + Delete Usages)
// ============================================================================

function positionInRange(line: number, character: number, range: LspRange): boolean {
  if (line < range.start.line || line > range.end.line) return false
  if (line === range.start.line && character < range.start.character) return false
  if (line === range.end.line && character > range.end.character) return false
  return true
}

function rangeSpanScore(range: LspRange): number {
  return (range.end.line - range.start.line) * 10000 + (range.end.character - range.start.character)
}

/**
 * Finds the innermost document symbol whose selectionRange (or range) covers (line, character).
 */
export function findDeclarationSymbol(
  tree: LspDocumentSymbolTree[],
  line: number,
  character: number
): LspDocumentSymbolTree | null {
  let bestSelectionMatch: LspDocumentSymbolTree | null = null
  let bestRangeMatch: LspDocumentSymbolTree | null = null

  const visit = (nodes: LspDocumentSymbolTree[]) => {
    for (const node of nodes) {
      if (positionInRange(line, character, node.selectionRange)) {
        if (
          !bestSelectionMatch ||
          rangeSpanScore(node.selectionRange) <= rangeSpanScore(bestSelectionMatch.selectionRange)
        ) {
          bestSelectionMatch = node
        }
      } else if (positionInRange(line, character, node.range)) {
        if (!bestRangeMatch || rangeSpanScore(node.range) <= rangeSpanScore(bestRangeMatch.range)) {
          bestRangeMatch = node
        }
      }
      if (node.children && node.children.length > 0) {
        visit(node.children)
      }
    }
  }

  visit(tree)
  return bestSelectionMatch || bestRangeMatch
}

/**
 * Expands a declaration range to include immediately attached leading annotations, KDoc,
 * and full-line indentation + trailing newline so deletion leaves clean Kotlin code.
 */
export function expandDeclarationDeletionRange(content: string, declRange: LspRange): LspRange {
  const lines = content.split(/\r?\n/)
  let startLine = Math.max(0, Math.min(declRange.start.line, lines.length - 1))
  let endLine = Math.max(startLine, Math.min(declRange.end.line, lines.length - 1))

  const lineBefore = lines[startLine].slice(0, declRange.start.character)
  const lineAfter = lines[endLine].slice(declRange.end.character)

  // If the declaration is inline (e.g., parameter inside `fun foo(a: Int, b: Int)`),
  // don't expand to whole lines; instead consume adjacent comma if present.
  if (lineBefore.trim().length > 0 || lineAfter.trim().length > 0) {
    let startChar = declRange.start.character
    let endChar = declRange.end.character
    if (startLine === endLine) {
      const trailing = lines[endLine].slice(endChar)
      const trailingComma = trailing.match(/^\s*,\s*/)
      if (trailingComma) {
        endChar += trailingComma[0].length
      } else {
        const leading = lines[startLine].slice(0, startChar)
        const leadingComma = leading.match(/,\s*$/)
        if (leadingComma) {
          startChar -= leadingComma[0].length
        }
      }
    }
    return {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar }
    }
  }

  // Walk upward to include immediately preceding annotations and KDoc blocks
  let cursor = startLine - 1
  while (cursor >= 0) {
    const trimmed = lines[cursor].trim()
    if (trimmed.startsWith('@')) {
      startLine = cursor
      cursor--
      continue
    }
    if (trimmed.endsWith('*/')) {
      let docCursor = cursor
      let foundStart = false
      while (docCursor >= 0) {
        if (lines[docCursor].trim().startsWith('/*')) {
          foundStart = true
          break
        }
        docCursor--
      }
      if (foundStart) {
        startLine = docCursor
        cursor = docCursor - 1
        continue
      }
    }
    break
  }

  // Consume trailing newline (and one redundant blank line if both sides would be blank)
  if (endLine + 1 < lines.length) {
    let nextLine = endLine + 1
    if (
      startLine > 0 &&
      lines[startLine - 1].trim() === '' &&
      lines[nextLine].trim() === '' &&
      nextLine + 1 < lines.length
    ) {
      nextLine++
    }
    return {
      start: { line: startLine, character: 0 },
      end: { line: nextLine, character: 0 }
    }
  }

  // Declaration is at the very end of the file
  if (startLine > 0) {
    return {
      start: { line: startLine - 1, character: lines[startLine - 1].length },
      end: { line: endLine, character: lines[endLine].length }
    }
  }
  return {
    start: { line: 0, character: 0 },
    end: { line: endLine, character: lines[endLine].length }
  }
}

/**
 * Fallback declaration range when documentSymbol doesn't return an entry (e.g., local val/var).
 */
export function fallbackDeclarationRange(content: string, line: number): LspRange {
  const lines = content.split(/\r?\n/)
  const safeLine = Math.max(0, Math.min(line, lines.length - 1))
  return expandDeclarationDeletionRange(content, {
    start: { line: safeLine, character: 0 },
    end: { line: safeLine, character: lines[safeLine].length }
  })
}

function fullLineDeletionRange(lines: string[], startLine: number, endLine: number): LspRange {
  if (endLine + 1 < lines.length) {
    return {
      start: { line: startLine, character: 0 },
      end: { line: endLine + 1, character: 0 }
    }
  }
  if (startLine > 0) {
    return {
      start: { line: startLine - 1, character: lines[startLine - 1].length },
      end: { line: endLine, character: lines[endLine].length }
    }
  }
  return {
    start: { line: 0, character: 0 },
    end: { line: endLine, character: lines[endLine].length }
  }
}

/**
 * Finds the end line of a call statement if parentheses/braces open on startLine and close later.
 */
function findBalancedStatementEndLine(lines: string[], startLine: number): number {
  let parenDepth = 0
  let braceDepth = 0
  let inString = false
  let escaped = false
  const maxScan = Math.min(lines.length - 1, startLine + 25)

  for (let l = startLine; l <= maxScan; l++) {
    const text = lines[l]
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\' && inString) {
        escaped = true
        continue
      }
      if (ch === '"') {
        inString = !inString
        continue
      }
      if (inString) continue
      if (ch === '/' && text[i + 1] === '/') break
      if (ch === '(') parenDepth++
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if (ch === '{') braceDepth++
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    }
    if (parenDepth === 0 && braceDepth === 0) {
      return l
    }
  }
  return startLine
}

/**
 * Classifies a usage location for Safe Delete so the UI can show whether it's an import,
 * a standalone call statement (safe to auto-delete), or an embedded expression (review recommended).
 */
export function classifyUsageForSafeDelete(
  content: string,
  loc: LocationItem,
  index: number
): SafeDeleteUsageItem {
  const lines = content.split(/\r?\n/)
  const lineIdx = Math.max(0, Math.min(loc.line, lines.length - 1))
  const rawLine = lines[lineIdx] ?? ''
  const trimmed = rawLine.trim()

  // 1. Import line
  if (/^import\s+/.test(trimmed)) {
    return {
      id: `usage-${index}`,
      path: loc.path,
      relativePath: loc.relativePath,
      line: loc.line,
      character: loc.character,
      kind: 'import',
      safeToAutoDelete: true,
      deleteRange: fullLineDeletionRange(lines, lineIdx, lineIdx),
      preview: trimmed.slice(0, 160)
    }
  }

  // 2. Standalone call statement (e.g. `foo()`, `obj.foo(1, 2)`, `this?.foo()`)
  const isAssignmentOrControl =
    /^(val|var|return|if|else|when|for|while|throw|class|interface|object|fun|override|private|public|internal|protected|const|typealias)\b/.test(
      trimmed
    ) || /(^|[^=!<>])=([^=]|$)/.test(trimmed)

  const looksLikeCallStatement =
    !isAssignmentOrControl &&
    /^[A-Za-z_][A-Za-z0-9_?.]*\s*(\(|<|\{)/.test(trimmed)

  if (looksLikeCallStatement) {
    const endLine = findBalancedStatementEndLine(lines, lineIdx)
    return {
      id: `usage-${index}`,
      path: loc.path,
      relativePath: loc.relativePath,
      line: loc.line,
      character: loc.character,
      kind: 'statement',
      safeToAutoDelete: true,
      deleteRange: fullLineDeletionRange(lines, lineIdx, endLine),
      preview:
        endLine > lineIdx
          ? `${trimmed.slice(0, 140)} … (+${endLine - lineIdx} lines)`
          : trimmed.slice(0, 160)
    }
  }

  // 3. Embedded expression / type reference / assignment
  const endLine = findBalancedStatementEndLine(lines, lineIdx)
  return {
    id: `usage-${index}`,
    path: loc.path,
    relativePath: loc.relativePath,
    line: loc.line,
    character: loc.character,
    kind: 'expression',
    safeToAutoDelete: false,
    deleteRange: fullLineDeletionRange(lines, lineIdx, endLine),
    preview: trimmed.slice(0, 160)
  }
}

export function buildSafeDeleteWorkspaceEdit(params: {
  declarationPath: string
  declarationRange: LspRange
  usages: SafeDeleteUsageItem[]
  mode: 'declarationOnly' | 'declarationAndUsages'
  selectedUsageIds?: string[]
}): LspWorkspaceEdit {
  const editsByPath = new Map<string, LspTextEdit[]>()

  const pushEdit = (filePath: string, range: LspRange) => {
    const list = editsByPath.get(filePath) || []
    list.push({ range, newText: '' })
    editsByPath.set(filePath, list)
  }

  pushEdit(params.declarationPath, params.declarationRange)

  if (params.mode === 'declarationAndUsages') {
    const selectedSet = params.selectedUsageIds ? new Set(params.selectedUsageIds) : null
    for (const usage of params.usages) {
      if (selectedSet && !selectedSet.has(usage.id)) continue
      pushEdit(usage.path, usage.deleteRange)
    }
  }

  const changes: Record<string, LspTextEdit[]> = {}
  for (const [filePath, edits] of editsByPath.entries()) {
    // Use file:// URIs via URL-like format matching normalizeWorkspaceEdit
    const uri = filePath.startsWith('file://') ? filePath : `file://${encodeURI(filePath)}`
    changes[uri] = edits
  }

  return { changes }
}
