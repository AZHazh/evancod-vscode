/**
 * 仅供进展观察的有限 shell 语法识别器，不参与权限、安全检查或结果缓存。
 * 不执行命令；不认识的语法、选项、展开和脚本一律返回 undefined。
 */
export interface ShellObservation {
  kind: 'read' | 'verification'
  targets: string[]
  numbered: boolean
  range?: string
}

const MAX_COMMAND_CHARS = 4096
const OPERATORS = new Set(['|', '&&', ';'])

function tokenize(command: string): string[] | undefined {
  if (command.length > MAX_COMMAND_CHARS || /[\r\n\0]/.test(command)) return undefined
  const tokens: string[] = []
  let word = ''
  let started = false
  let quote = ''
  const flush = () => {
    if (started) tokens.push(word)
    word = ''
    started = false
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = ''
      else word += ch
    } else if (ch === '\\' && i + 1 < command.length) {
      // 仅支持 POSIX shell 的转义；Windows 命令无法确定语义时保持未知。
      const next = command[++i]
      if (quote === '"' && !['$', '`', '"', '\\'].includes(next)) word += '\\'
      word += next
      started = true
    } else if (ch === '$' || ch === '`') {
      return undefined
    } else if (quote === '"') {
      if (ch === '"') quote = ''
      else word += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      flush()
    } else if (ch === '|' || ch === '&' || ch === ';') {
      flush()
      if (ch === '&' && command[i + 1] === '&') {
        tokens.push('&&')
        i++
      } else if (ch === '&' || command[i + 1] === ch) {
        return undefined
      } else tokens.push(ch)
    } else if ('<>(){}#'.includes(ch) || ch === '>') {
      return undefined
    } else {
      word += ch
      started = true
    }
  }
  if (quote) return undefined
  flush()
  return tokens
}

function readCommand(words: string[], piped: boolean): ShellObservation | undefined {
  const [name, ...args] = words
  const result: ShellObservation = { kind: 'read', targets: [], numbered: false }
  if (name === 'cat') {
    for (const arg of args) {
      if (arg === '-n' || arg === '--number') result.numbered = true
      else if (arg === '--') continue
      else if (arg.startsWith('-')) return undefined
      else result.targets.push(arg)
    }
  } else if (name === 'head' || name === 'tail') {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === '-n' || arg === '-c') {
        if (!/^\d+$/.test(args[++i] || '')) return undefined
      } else if (/^-\d+$/.test(arg) || arg === '--') continue
      else if (arg.startsWith('-')) return undefined
      else result.targets.push(arg)
    }
  } else if (name === 'sed') {
    if (args[0] !== '-n' || !/^\d+(,\d+)?p$/.test(args[1] || '')) return undefined
    result.targets = args.slice(2)
    if (result.targets.some(arg => arg.startsWith('-'))) return undefined
    result.range = `lines:${args[1]}`
  } else if (name === 'grep' || name === 'rg') {
    let hasPattern = false
    let listsFiles = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === '--') {
        if (!hasPattern && name !== 'rg') return undefined
        result.targets.push(...args.slice(i + 1))
        break
      }
      if (['-e', '--regexp', '-g', '--glob', '-A', '-B', '-C', '-m', '--max-count'].includes(arg)) {
        if (args[++i] === undefined) return undefined
        if (arg === '-e' || arg === '--regexp') hasPattern = true
      } else if (arg === '--files') {
        if (name !== 'rg') return undefined
        hasPattern = true
        listsFiles = true
      } else if (/^-[nriIEvcloFHhwsS]+$/.test(arg)) {
        if (arg.includes('n')) result.numbered = true
        if (/[lco]/.test(arg)) listsFiles = true
      } else if (/^-[ABCm]\d+$/.test(arg)) continue
      else if (['--hidden', '--no-ignore', '--line-number', '--fixed-strings', '--ignore-case'].includes(arg)) {
        if (arg === '--line-number') result.numbered = true
      } else if (arg.startsWith('-')) return undefined
      else if (!hasPattern) hasPattern = true
      else result.targets.push(arg)
    }
    if (!hasPattern) return undefined
    if (listsFiles) result.numbered = false
    if (!result.targets.length && !piped) result.targets.push('.')
  } else if (name === 'ls' || name === 'wc') {
    for (const arg of args) {
      if ((name === 'ls' ? /^-[aldhR1]+$/ : /^-[lwc]+$/).test(arg) || arg === '--') continue
      if (arg.startsWith('-')) return undefined
      result.targets.push(arg)
    }
    if (name === 'ls' && !result.targets.length) result.targets.push('.')
  } else if (name === 'pwd' && !args.length) result.targets.push('.')
  else return undefined

  if (!result.targets.length && !piped) return undefined
  if (result.targets.some(target => !target || /[?*[\]~=]/.test(target))) return undefined
  return result
}

export function observeShellCommand(command: string): ShellObservation | undefined {
  const tokens = tokenize(command)
  if (!tokens?.length) return undefined
  // 只识别常见的一次性验证入口，不执行/分析 package scripts，也不推断其只读。
  if (tokens.length <= 3 && !tokens.some(token => OPERATORS.has(token)) &&
    ((tokens[0] === 'npm' && tokens[1] === 'test' && tokens.length === 2) ||
      (['npm', 'pnpm', 'yarn'].includes(tokens[0]) && tokens[1] === 'run' &&
        ['test', 'lint', 'compile', 'build', 'typecheck', 'check'].includes(tokens[2])))) {
    return { kind: 'verification', targets: [], numbered: false }
  }

  const targets = new Set<string>()
  let words: string[] = []
  let piped = false
  let numbered = false
  let range: string | undefined
  let commandCount = 0
  const consume = (): boolean => {
    if (!words.length) return false
    const observation = readCommand(words, piped)
    if (!observation) return false
    observation.targets.forEach(target => targets.add(target))
    numbered ||= observation.numbered
    range = commandCount === 0 ? observation.range : undefined
    commandCount++
    words = []
    return true
  }
  for (const token of tokens) {
    if (OPERATORS.has(token)) {
      if (!consume()) return undefined
      piped = token === '|'
    } else words.push(token)
  }
  if (!consume() || !targets.size) return undefined
  return { kind: 'read', targets: [...targets], numbered, range }
}
