'use strict';

const fs = require('node:fs');
const path = require('node:path');

const distDir = path.resolve(__dirname, '..', 'dist');
const vendorDir = path.join(distDir, 'vendor');

const BUILTIN_OBJECT_PROPS = new Set([
  'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf',
  'propertyIsEnumerable', 'toLocaleString', 'constructor',
]);
const BUILTIN_FUNCTION_PROPS = new Set([
  ...BUILTIN_OBJECT_PROPS,
  'call', 'apply', 'bind', 'length', 'name', 'prototype',
]);

/**
 * 轻量 JS 词法扫描器（零依赖）：
 * 跳过注释、字符串、模板字符串文本段（保留 ${...} 内部 token）和正则字面量。
 * 输出扁平 token 流，包含 { type, value, line, index }。
 */
function tokenize(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  // 模板字符串嵌套栈：记录每一层 `${` 开启时的花括号深度
  const tplStack = [];
  let braceDepth = 0;

  const REGEX_PREV_KEYWORDS = new Set([
    'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void',
    'delete', 'new', 'do', 'else', 'yield', 'await', 'of',
  ]);
  const REGEX_PREV_PUNCT = new Set([
    '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~',
    '+', '-', '*', '/', '%', '<', '>', '=>', '&&', '||', '??', '?.',
    '==', '!=', '===', '!==', '<=', '>=', '+=', '-=', '*=', '/=',
  ]);

  function canStartRegex() {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') return REGEX_PREV_PUNCT.has(prev.value);
    return false;
  }

  function skipTemplateSegment() {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (source[i + 1] === '\n') line++;
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        return 'end';
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        braceDepth++;
        tplStack.push(braceDepth);
        tokens.push({ type: 'punct', value: '${', line, index: i - 2 });
        return 'expr';
      }
      if (ch === '\n') line++;
      i++;
    }
    return 'eof';
  }

  while (i < len) {
    const ch = source[i];

    // 空白
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }

    // 单行注释
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // 多行注释
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    // 字符串
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      const startIdx = i;
      i++;
      let str = '';
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line++;
          str += source[i] + (source[i + 1] || '');
          i += 2;
          continue;
        }
        if (source[i] === '\n') line++;
        str += source[i];
        i++;
      }
      i++; // 闭合引号
      tokens.push({ type: 'string', value: str, line: startLine, index: startIdx });
      continue;
    }

    // 模板字符串
    if (ch === '`') {
      const startLine = line;
      const startIdx = i;
      i++;
      tokens.push({ type: 'template', value: '`', line: startLine, index: startIdx });
      skipTemplateSegment();
      continue;
    }

    // 正则字面量
    if (ch === '/' && canStartRegex()) {
      const startLine = line;
      const startIdx = i;
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') {
          inClass = true;
          i++;
          continue;
        }
        if (c === ']') {
          inClass = false;
          i++;
          continue;
        }
        if (c === '/' && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(source[i])) i++;
          break;
        }
        if (c === '\n') {
          line++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'regex', value: '/.../', line: startLine, index: startIdx });
      continue;
    }

    // 数字
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
      const startLine = line;
      const startIdx = i;
      while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) i++;
      tokens.push({ type: 'number', value: source.slice(startIdx, i), line: startLine, index: startIdx });
      continue;
    }

    // 标识符
    if (/[A-Za-z_$]/.test(ch)) {
      const startLine = line;
      const startIdx = i;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ type: 'ident', value: source.slice(startIdx, i), line: startLine, index: startIdx });
      continue;
    }

    // 花括号与模板表达式闭合
    if (ch === '{') {
      braceDepth++;
      tokens.push({ type: 'punct', value: '{', line, index: i });
      i++;
      continue;
    }
    if (ch === '}') {
      if (tplStack.length > 0 && tplStack[tplStack.length - 1] === braceDepth) {
        tplStack.pop();
        braceDepth--;
        tokens.push({ type: 'punct', value: '}$', line, index: i });
        i++;
        skipTemplateSegment();
        continue;
      }
      braceDepth--;
      tokens.push({ type: 'punct', value: '}', line, index: i });
      i++;
      continue;
    }

    // 多字符标点
    const three = source.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...' || three === '>>>') {
      tokens.push({ type: 'punct', value: three, line, index: i });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (['?.', '??', '&&', '||', '=>', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '++', '--'].includes(two)) {
      tokens.push({ type: 'punct', value: two, line, index: i });
      i += 2;
      continue;
    }

    // 单字符标点
    tokens.push({ type: 'punct', value: ch, line, index: i });
    i++;
  }

  return tokens;
}

/**
 * 从对象字面量起始 `{` 的 token 下标解析其顶层属性键。
 */
function parseObjectLiteralKeys(tokens, openBraceIdx) {
  const keys = new Set();
  if (!tokens[openBraceIdx] || tokens[openBraceIdx].value !== '{') return keys;

  let i = openBraceIdx + 1;
  let depth = 0;
  let expectKey = true;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) {
      depth++;
      i++;
      continue;
    }
    if (t.type === 'punct' && (t.value === '}' || t.value === ')' || t.value === ']')) {
      if (depth === 0 && t.value === '}') break;
      depth--;
      i++;
      continue;
    }

    if (depth === 0) {
      if (t.type === 'punct' && t.value === ',') {
        expectKey = true;
        i++;
        continue;
      }
      if (expectKey) {
        // 跳过 getter/setter/async 修饰符
        if (t.type === 'ident' && (t.value === 'get' || t.value === 'set' || t.value === 'async')) {
          const next = tokens[i + 1];
          if (next && (next.type === 'ident' || next.type === 'string') && next.value !== ':' && next.value !== ',' && next.value !== '}') {
            keys.add(next.value);
            expectKey = false;
            i += 2;
            continue;
          }
        }
        // 展开语法 ...obj
        if (t.type === 'punct' && t.value === '...') {
          expectKey = false;
          i++;
          continue;
        }
        if (t.type === 'ident' || t.type === 'string') {
          keys.add(t.value);
          expectKey = false;
          i++;
          continue;
        }
        expectKey = false;
      }
    }
    i++;
  }
  return keys;
}

/**
 * 查找指定标识符被赋值为对象字面量 `{ ... }` 的所有键（支持 const/let/var x = { ... } 与 x.prop = ...）。
 */
function resolveIdentifierObjectKeys(tokens, identName, beforeIdx = tokens.length) {
  const keys = new Set();
  for (let i = 0; i < beforeIdx; i++) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === identName) {
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const next2 = tokens[i + 2];
      // const/let/var ident = { ... } 或 ident = { ... }
      if (next && next.type === 'punct' && next.value === '=' && next2 && next2.type === 'punct' && next2.value === '{') {
        if (!prev || prev.value !== '.') {
          for (const k of parseObjectLiteralKeys(tokens, i + 2)) keys.add(k);
        }
      }
      // ident.prop = ...
      if (next && next.type === 'punct' && next.value === '.' &&
          next2 && next2.type === 'ident' &&
          tokens[i + 3] && tokens[i + 3].type === 'punct' && tokens[i + 3].value === '=') {
        if (!prev || prev.value !== '.') {
          keys.add(next2.value);
        }
      }
    }
  }
  return keys;
}

/**
 * 跳过一对匹配的括号/花括号，返回闭合 token 的下标。
 */
function findMatchingClose(tokens, openIdx) {
  const openVal = tokens[openIdx]?.value;
  const closeVal = openVal === '(' ? ')' : openVal === '{' ? '}' : openVal === '[' ? ']' : null;
  if (!closeVal) return -1;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].type === 'punct' && tokens[i].value === openVal) depth++;
    else if (tokens[i].type === 'punct' && tokens[i].value === closeVal) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 解析 factory 函数体内的顶层 `return { ... }` 或 `return ident;`。
 */
function parseFactoryReturnKeys(tokens, factoryName) {
  let bodyOpen = -1;
  // 1) function factory(...) { ... }
  for (let i = 0; i < tokens.length - 3; i++) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'function' &&
        tokens[i + 1].type === 'ident' && tokens[i + 1].value === factoryName &&
        tokens[i + 2].value === '(') {
      const closeParen = findMatchingClose(tokens, i + 2);
      if (closeParen !== -1 && tokens[closeParen + 1]?.value === '{') {
        bodyOpen = closeParen + 1;
        break;
      }
    }
  }
  // 2) UMD IIFE：(function (root, factory) { ... })(globalThis, function (...) { ... })
  if (bodyOpen === -1) {
    const UMD_ROOTS = new Set(['globalThis', 'this', 'window', 'self']);
    for (let i = 1; i < tokens.length - 2; i++) {
      if (tokens[i - 1].type === 'ident' && UMD_ROOTS.has(tokens[i - 1].value) &&
          tokens[i].type === 'punct' && tokens[i].value === ',' &&
          tokens[i + 1].type === 'ident' && tokens[i + 1].value === 'function') {
        const parenIdx = tokens[i + 2]?.value === '(' ? i + 2 : (tokens[i + 3]?.value === '(' ? i + 3 : -1);
        if (parenIdx !== -1) {
          const closeParen = findMatchingClose(tokens, parenIdx);
          if (closeParen !== -1 && tokens[closeParen + 1]?.value === '{') {
            bodyOpen = closeParen + 1;
            break;
          }
        }
      }
    }
  }
  if (bodyOpen === -1) return new Set();

  const bodyClose = findMatchingClose(tokens, bodyOpen);
  if (bodyClose === -1) return new Set();

  // 在 factory 顶层（depth === 0）找最后一个 return 语句
  const keys = new Set();
  let depth = 0;
  let lastReturnIdx = -1;
  for (let i = bodyOpen + 1; i < bodyClose; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === '{') depth++;
    else if (t.type === 'punct' && t.value === '}') depth--;
    else if (depth === 0 && t.type === 'ident' && t.value === 'return') {
      lastReturnIdx = i;
    }
  }
  if (lastReturnIdx !== -1) {
    const next = tokens[lastReturnIdx + 1];
    if (next && next.type === 'punct' && next.value === '{') {
      for (const k of parseObjectLiteralKeys(tokens, lastReturnIdx + 1)) keys.add(k);
    } else if (next && next.type === 'ident') {
      for (const k of resolveIdentifierObjectKeys(tokens, next.value, lastReturnIdx)) keys.add(k);
    }
  }
  return keys;
}

/**
 * 扫描单个文件导出的 Wuying* 全局命名空间及成员集合。
 */
function extractExports(fileName, tokens) {
  const exported = new Map(); // ns -> { file, kind: 'object'|'function', keys: Set<string>, line }
  const GLOBAL_HOSTS = new Set(['window', 'root', 'globalThis', 'self', 'g']);

  for (let i = 0; i < tokens.length - 3; i++) {
    const host = tokens[i];
    const dot = tokens[i + 1];
    const ns = tokens[i + 2];
    const eq = tokens[i + 3];

    if (host.type === 'ident' && GLOBAL_HOSTS.has(host.value) &&
        dot.type === 'punct' && dot.value === '.' &&
        ns.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(ns.value) &&
        eq.type === 'punct' && eq.value === '=') {
      const rhs = tokens[i + 4];
      if (!rhs) continue;

      let kind = 'object';
      let keys = new Set();

      if (rhs.type === 'punct' && rhs.value === '{') {
        keys = parseObjectLiteralKeys(tokens, i + 4);
      } else if (rhs.type === 'ident' && rhs.value === 'function') {
        kind = 'function';
      } else if (rhs.type === 'ident') {
        const afterRhs = tokens[i + 5];
        if (afterRhs && afterRhs.type === 'punct' && afterRhs.value === '(') {
          // factory(...)
          keys = parseFactoryReturnKeys(tokens, rhs.value);
        } else {
          // api / rules / projects 等标识符：可能是对象字面量，也可能是 const x = factory(...)
          keys = resolveIdentifierObjectKeys(tokens, rhs.value, tokens.length);
          if (keys.size === 0) {
            for (let j = 0; j < i; j++) {
              if (tokens[j].type === 'ident' && tokens[j].value === rhs.value &&
                  tokens[j + 1]?.value === '=' &&
                  tokens[j + 2]?.type === 'ident' &&
                  tokens[j + 3]?.value === '(') {
                keys = parseFactoryReturnKeys(tokens, tokens[j + 2].value);
                if (keys.size > 0) break;
              }
            }
          }
        }
      }

      if (!exported.has(ns.value)) {
        exported.set(ns.value, { file: fileName, kind, keys, line: ns.line });
      } else {
        const entry = exported.get(ns.value);
        for (const k of keys) entry.keys.add(k);
      }
    }
  }

  // 同时识别 Object.assign(WuyingXxx / alias, { ... }) 动态扩展的成员
  const localAliases = new Map(); // alias -> WuyingXxx
  for (let i = 0; i < tokens.length - 4; i++) {
    if (tokens[i].type === 'ident' && tokens[i + 1]?.value === '=') {
      const r1 = tokens[i + 2], r2 = tokens[i + 3], r3 = tokens[i + 4];
      if (r1?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(r1.value)) {
        localAliases.set(tokens[i].value, r1.value);
      } else if (r1?.type === 'ident' && GLOBAL_HOSTS.has(r1.value) &&
                 r2?.value === '.' && r3?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(r3.value)) {
        localAliases.set(tokens[i].value, r3.value);
      }
    }
  }
  for (let i = 0; i < tokens.length - 6; i++) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'Object' &&
        tokens[i + 1]?.value === '.' &&
        tokens[i + 2]?.type === 'ident' && tokens[i + 2].value === 'assign' &&
        tokens[i + 3]?.value === '(') {
      let targetNs = null;
      let commaIdx = -1;
      const a1 = tokens[i + 4], a2 = tokens[i + 5], a3 = tokens[i + 6];
      if (a1?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(a1.value)) {
        targetNs = a1.value;
        commaIdx = i + 5;
      } else if (a1?.type === 'ident' && localAliases.has(a1.value)) {
        targetNs = localAliases.get(a1.value);
        commaIdx = i + 5;
      } else if (a1?.type === 'ident' && GLOBAL_HOSTS.has(a1.value) &&
                 a2?.value === '.' && a3?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(a3.value)) {
        targetNs = a3.value;
        commaIdx = i + 7;
      }
      if (targetNs && tokens[commaIdx]?.value === ',' && tokens[commaIdx + 1]?.value === '{') {
        const extraKeys = parseObjectLiteralKeys(tokens, commaIdx + 1);
        if (!exported.has(targetNs)) {
          exported.set(targetNs, { file: fileName, kind: 'object', keys: extraKeys, line: tokens[i].line, isAugment: true });
        } else {
          for (const k of extraKeys) exported.get(targetNs).keys.add(k);
        }
      }
    }
  }

  return exported;
}

/**
 * 扫描单个文件中对所有 Wuying* 命名空间的成员访问（支持直接调用、可选链、解构、局部别名）。
 */
function extractReferences(fileName, tokens) {
  const refs = []; // { file, line, ns, prop, expr }
  const GLOBAL_HOSTS = new Set(['window', 'root', 'globalThis', 'self', 'g', 'winRef', 'win']);

  // 1) 收集文件内简单别名：const/let/var alias = [host?.]WuyingXxx
  //    以及无参 getter 别名：const fn = () => [host?.]WuyingXxx
  //    仅当该标识符在文件内所有赋值都指向同一个 Wuying* 时才启用，避免跨函数同名变量误报。
  const aliasCandidates = new Map(); // alias -> Set<ns>
  const aliasTotalAssignments = new Map(); // alias -> total assignment count
  const aliasMatchedAssignments = new Map(); // alias -> matched Wuying* assignment count
  const getterCandidates = new Map(); // fnName -> Set<ns>

  for (let i = 0; i < tokens.length - 2; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (t.type === 'ident' && next.type === 'punct' && next.value === '=') {
      const prev = tokens[i - 1];
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      aliasTotalAssignments.set(t.value, (aliasTotalAssignments.get(t.value) || 0) + 1);

      // 匹配 = () => [host?.]WuyingXxx
      if (tokens[i + 2]?.value === '(' && tokens[i + 3]?.value === ')' && tokens[i + 4]?.value === '=>') {
        const g1 = tokens[i + 5], g2 = tokens[i + 6], g3 = tokens[i + 7];
        let gNs = null;
        let gAfterIdx = -1;
        if (g1?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(g1.value)) {
          gNs = g1.value;
          gAfterIdx = i + 6;
        } else if (g1?.type === 'ident' && GLOBAL_HOSTS.has(g1.value) &&
                   g2?.type === 'punct' && (g2.value === '.' || g2.value === '?.') &&
                   g3?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(g3.value)) {
          gNs = g3.value;
          gAfterIdx = i + 8;
        }
        const gAfter = tokens[gAfterIdx];
        if (gNs && (!gAfter || (gAfter.type === 'punct' && [';', ',', ')', '}'].includes(gAfter.value)))) {
          if (!getterCandidates.has(t.value)) getterCandidates.set(t.value, new Set());
          getterCandidates.get(t.value).add(gNs);
          aliasMatchedAssignments.set(t.value, (aliasMatchedAssignments.get(t.value) || 0) + 1);
          continue;
        }
      }

      // 匹配 = WuyingXxx 或 = host.WuyingXxx 或 = host?.WuyingXxx
      const rhs1 = tokens[i + 2];
      const rhs2 = tokens[i + 3];
      const rhs3 = tokens[i + 4];
      let targetNs = null;
      let afterIdx = -1;
      if (rhs1?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(rhs1.value)) {
        targetNs = rhs1.value;
        afterIdx = i + 3;
      } else if (rhs1?.type === 'ident' && GLOBAL_HOSTS.has(rhs1.value) &&
                 rhs2?.type === 'punct' && (rhs2.value === '.' || rhs2.value === '?.') &&
                 rhs3?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(rhs3.value)) {
        targetNs = rhs3.value;
        afterIdx = i + 5;
      }
      // 确保后面不是成员访问（如 const x = window.WuyingXxx.foo），而是语句结束/逗号/逻辑短路
      const after = tokens[afterIdx];
      if (targetNs && (!after || (after.type === 'punct' && (after.value === ';' || after.value === ',' || after.value === ')' || after.value === '}')))) {
        if (!aliasCandidates.has(t.value)) aliasCandidates.set(t.value, new Set());
        aliasCandidates.get(t.value).add(targetNs);
        aliasMatchedAssignments.set(t.value, (aliasMatchedAssignments.get(t.value) || 0) + 1);
      }
    }
  }

  // 只保留整个文件内所有赋值均指向同一个 Wuying* 的别名与 getter
  const safeAliases = new Map();
  for (const [alias, nsSet] of aliasCandidates.entries()) {
    if (nsSet.size === 1 && aliasMatchedAssignments.get(alias) === aliasTotalAssignments.get(alias)) {
      safeAliases.set(alias, Array.from(nsSet)[0]);
    }
  }
  const safeGetters = new Map();
  for (const [fnName, nsSet] of getterCandidates.entries()) {
    if (nsSet.size === 1 && aliasMatchedAssignments.get(fnName) === aliasTotalAssignments.get(fnName)) {
      safeGetters.set(fnName, Array.from(nsSet)[0]);
    }
  }

  // 2) 扫描直接访问、解构和别名访问
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // 2a) 直接访问：[host?.]WuyingXxx(.|?.)prop
    if (t.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(t.value)) {
      const next = tokens[i + 1];
      const prop = tokens[i + 2];
      if (next && next.type === 'punct' && (next.value === '.' || next.value === '?.') &&
          prop && prop.type === 'ident') {
        // 排除赋值左值（例如 window.WuyingXxx.foo = ... 属于动态挂属性）
        const afterProp = tokens[i + 3];
        if (afterProp && afterProp.type === 'punct' && afterProp.value === '=') continue;
        refs.push({
          file: fileName,
          line: prop.line,
          ns: t.value,
          prop: prop.value,
          expr: `${t.value}${next.value}${prop.value}`,
        });
      }
    }

    // 2b) 解构：const { a, b: c } = [host?.]WuyingXxx
    if (t.type === 'punct' && t.value === '{') {
      const closeIdx = findMatchingClose(tokens, i);
      if (closeIdx !== -1 && tokens[closeIdx + 1]?.value === '=') {
        const rhs1 = tokens[closeIdx + 2];
        const rhs2 = tokens[closeIdx + 3];
        const rhs3 = tokens[closeIdx + 4];
        let targetNs = null;
        let afterIdx = -1;
        if (rhs1?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(rhs1.value)) {
          targetNs = rhs1.value;
          afterIdx = closeIdx + 3;
        } else if (rhs1?.type === 'ident' && GLOBAL_HOSTS.has(rhs1.value) &&
                   rhs2?.type === 'punct' && (rhs2.value === '.' || rhs2.value === '?.') &&
                   rhs3?.type === 'ident' && /^Wuying[A-Za-z0-9_]+$/.test(rhs3.value)) {
          targetNs = rhs3.value;
          afterIdx = closeIdx + 5;
        }
        const after = tokens[afterIdx];
        if (targetNs && (!after || (after.type === 'punct' && [';', ',', ')', '}', '||', '??'].includes(after.value)))) {
          const keys = parseObjectLiteralKeys(tokens, i);
          for (const k of keys) {
            refs.push({
              file: fileName,
              line: t.line,
              ns: targetNs,
              prop: k,
              expr: `{ ${k} } = ${targetNs}`,
            });
          }
        }
      }
    }

    // 2c) 安全别名访问：alias(.|?.)prop
    if (t.type === 'ident' && safeAliases.has(t.value)) {
      const prev = tokens[i - 1];
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      // 排除对象字面量键（alias: ...）或函数参数定义
      const next = tokens[i + 1];
      const prop = tokens[i + 2];
      if (next && next.type === 'punct' && (next.value === '.' || next.value === '?.') &&
          prop && prop.type === 'ident') {
        const afterProp = tokens[i + 3];
        if (afterProp && afterProp.type === 'punct' && afterProp.value === '=') continue;
        const ns = safeAliases.get(t.value);
        refs.push({
          file: fileName,
          line: prop.line,
          ns,
          prop: prop.value,
          expr: `${t.value}${next.value}${prop.value} (alias of ${ns})`,
        });
      }
    }

    // 2d) 安全 getter 访问：fn()(.|?.)prop
    if (t.type === 'ident' && safeGetters.has(t.value)) {
      const prev = tokens[i - 1];
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
      if (tokens[i + 1]?.value === '(' && tokens[i + 2]?.value === ')' &&
          tokens[i + 3]?.type === 'punct' && (tokens[i + 3].value === '.' || tokens[i + 3].value === '?.') &&
          tokens[i + 4]?.type === 'ident') {
        const afterProp = tokens[i + 5];
        if (afterProp && afterProp.type === 'punct' && afterProp.value === '=') continue;
        const ns = safeGetters.get(t.value);
        refs.push({
          file: fileName,
          line: tokens[i + 4].line,
          ns,
          prop: tokens[i + 4].value,
          expr: `${t.value}()${tokens[i + 3].value}${tokens[i + 4].value} (getter of ${ns})`,
        });
      }
    }
  }

  return refs;
}

/**
 * 扫描 dist/vendor/*.js 中声明的外部 Wuying* 全局变量（如 WuyingModelEngine / WuyingOpenDrawing），
 * 仅标记为外部打包模块，不做静态键完整性强校验。
 */
function scanVendorNamespaces() {
  const vendorNs = new Set();
  if (!fs.existsSync(vendorDir)) return vendorNs;
  for (const name of fs.readdirSync(vendorDir)) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(vendorDir, name), 'utf8');
    const re = /\b(?:var|let|const|window\.)\s*(Wuying[A-Za-z0-9_]+)\b/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      vendorNs.add(m[1]);
    }
  }
  return vendorNs;
}

function main() {
  const files = fs.readdirSync(distDir)
    .filter((f) => f.endsWith('.js'))
    .sort();

  const allExports = new Map();
  const tokenizedFiles = [];

  for (const file of files) {
    const source = fs.readFileSync(path.join(distDir, file), 'utf8');
    const tokens = tokenize(source);
    tokenizedFiles.push({ file, tokens });

    const fileExports = extractExports(file, tokens);
    for (const [ns, info] of fileExports.entries()) {
      if (!allExports.has(ns)) {
        allExports.set(ns, info);
      } else {
        const existing = allExports.get(ns);
        if (existing.isAugment && !info.isAugment) {
          existing.file = info.file;
          existing.kind = info.kind;
          existing.line = info.line;
          existing.isAugment = false;
        }
        for (const k of info.keys) existing.keys.add(k);
      }
    }
  }

  const vendorNamespaces = scanVendorNamespaces();
  const errors = [];
  const warnings = [];
  let totalRefs = 0;

  for (const { file, tokens } of tokenizedFiles) {
    const refs = extractReferences(file, tokens);
    totalRefs += refs.length;

    for (const ref of refs) {
      if (vendorNamespaces.has(ref.ns)) continue;

      const target = allExports.get(ref.ns);
      if (!target) {
        warnings.push({
          ...ref,
          reason: `目标命名空间 ${ref.ns} 未在 dist/*.js 中定义（可能是可选/已移除模块）`,
        });
        continue;
      }

      if (target.kind === 'function') {
        if (!BUILTIN_FUNCTION_PROPS.has(ref.prop) && !target.keys.has(ref.prop)) {
          errors.push({
            ...ref,
            targetFile: target.file,
            reason: `${ref.ns}（${target.file}）导出为函数，不包含属性 ${ref.prop}`,
          });
        }
        continue;
      }

      if (!BUILTIN_OBJECT_PROPS.has(ref.prop) && !target.keys.has(ref.prop)) {
        errors.push({
          ...ref,
          targetFile: target.file,
          reason: `${ref.ns}（${target.file}）未导出成员 "${ref.prop}"`,
        });
      }
    }
  }

  console.log(`[check-static] 扫描 dist/*.js 共 ${files.length} 个文件，发现 ${allExports.size} 个命名空间导出，检查 ${totalRefs} 处成员引用。`);

  if (warnings.length > 0) {
    console.log(`\n[WARN] 未定义命名空间引用 (${warnings.length} 处)：`);
    for (const w of warnings) {
      console.log(`  - dist/${w.file}:${w.line}  ${w.expr}  -> ${w.reason}`);
    }
  }

  if (errors.length > 0) {
    console.error(`\n[FAIL] 发现 ${errors.length} 处断链/未导出成员引用：`);
    for (const e of errors) {
      console.error(`  - dist/${e.file}:${e.line}  ${e.expr}  -> ${e.reason}`);
    }
    process.exit(1);
  }

  console.log('[PASS] 所有已定义命名空间的成员引用均有效。');
}

main();
