import fs from 'node:fs'
import path from 'node:path'

/**
 * Finds a full JDK containing `bin/jlink`.
 *
 * JetBrains' bundled `kotlin-lsp` JBR omits `jlink`, which causes Android Gradle Plugin's
 * `JdkImageTransform` (`compile*JavaWithJavac`) to fail during Gradle import unless
 * `JAVA_HOME` / `org.gradle.java.home` points to a full JDK.
 */
export function detectFullJdk(preferredPath?: string): string | null {
  const candidates: string[] = []

  if (preferredPath && preferredPath.trim()) {
    candidates.push(preferredPath.trim())
  }
  if (process.env.JAVA_HOME) {
    candidates.push(process.env.JAVA_HOME)
  }

  if (process.platform === 'darwin') {
    candidates.push(
      '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
      '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
      '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
      '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
      '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
      '/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home'
    )
    const jvmDir = '/Library/Java/JavaVirtualMachines'
    if (fs.existsSync(jvmDir)) {
      try {
        for (const entry of fs.readdirSync(jvmDir)) {
          candidates.push(path.join(jvmDir, entry, 'Contents/Home'))
        }
      } catch {
        // ignore unreadable system dir
      }
    }
  } else if (process.platform === 'linux') {
    candidates.push(
      '/usr/lib/jvm/java-21-openjdk-amd64',
      '/usr/lib/jvm/java-21-openjdk-arm64',
      '/usr/lib/jvm/java-17-openjdk-amd64',
      '/usr/lib/jvm/java-17-openjdk-arm64',
      '/usr/lib/jvm/default-java'
    )
  }

  for (const dir of candidates) {
    if (hasJlink(dir)) {
      return dir
    }
  }

  return null
}

export function hasJlink(jdkHome: string): boolean {
  if (!jdkHome) return false
  const exe = process.platform === 'win32' ? 'jlink.exe' : 'jlink'
  try {
    return fs.existsSync(path.join(jdkHome, 'bin', exe))
  } catch {
    return false
  }
}

export function detectKotlinLspBinary(preferredPath?: string): string | null {
  const candidates: string[] = []
  if (preferredPath && preferredPath.trim()) {
    candidates.push(preferredPath.trim())
  }
  if (process.env.KOTLIN_LSP_BIN) {
    candidates.push(process.env.KOTLIN_LSP_BIN)
  }

  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/kotlin-lsp', '/usr/local/bin/kotlin-lsp')
  } else {
    candidates.push('/usr/local/bin/kotlin-lsp', '/usr/bin/kotlin-lsp')
  }

  for (const bin of candidates) {
    try {
      if (fs.existsSync(bin)) return bin
    } catch {
      // continue
    }
  }

  // Fallback to PATH lookup
  const pathDirs = (process.env.PATH || '').split(path.delimiter)
  const names = process.platform === 'win32' ? ['kotlin-lsp.exe', 'kotlin-lsp.cmd'] : ['kotlin-lsp']
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = path.join(dir, name)
      try {
        if (fs.existsSync(full)) return full
      } catch {
        // continue
      }
    }
  }

  return null
}
