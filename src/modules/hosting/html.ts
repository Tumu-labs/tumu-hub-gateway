import { parse as javascript } from 'acorn';
import { HTTPException } from 'hono/http-exception';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { DomainError } from '../../errors.ts';
import type { MatchedApp } from '../apps/model.ts';
import { assetBase } from '../apps/schema.ts';
import { version } from '../apps/values.ts';

export function pageSettings(app: MatchedApp, origins: readonly string[]) {
  const microApps = (app.microApps ?? []).map((item) => {
    const base = assetBase(item.url, origins);
    if (!base || !version.safeParse(item.version).success) {
      throw new DomainError('unavailable', 'Micro app assets are not available');
    }
    base.pathname = `${base.pathname.replace(/\/$/, '')}/${item.version}/index.html`;
    return {
      name: item.appId,
      baseroute: item.baseroute,
      url: base.href,
      iframe: item.iframe ?? false,
      destroy: item.destroy ?? false,
      locales: item.locales ?? {},
      config: item.config ?? {},
    };
  });
  const data = {
    ...app.publicEnv,
    ...app.locales,
    version: app.version,
    MICRO_APPS: microApps,
  };
  // script 是 HTML 原始文本节点，JSON 字符串中的 </script> 也会提前结束标签。
  return JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

interface Edit {
  start: number;
  end: number;
  value: string;
}

function replaceAssignments(code: string, offset: number, settings: string, module: boolean) {
  const edits: Edit[] = [];
  if (!/window\s*\.\s*YD\s*=/.test(code)) return edits;
  // 只替换顶层赋值的右侧，保留 nonce、注释和同一脚本内的其他语句。
  try {
    const program = javascript(code, {
      ecmaVersion: 'latest',
      sourceType: module ? 'module' : 'script',
    });
    for (const node of program.body) {
      if (node.type !== 'ExpressionStatement') continue;
      const assignment = node.expression;
      if (assignment.type !== 'AssignmentExpression' || assignment.operator !== '=') continue;
      const { left, right } = assignment;
      if (
        left.type === 'MemberExpression' &&
        !left.computed &&
        left.object.type === 'Identifier' &&
        left.object.name === 'window' &&
        left.property.type === 'Identifier' &&
        left.property.name === 'YD'
      ) {
        edits.push({ start: offset + right.start, end: offset + right.end, value: settings });
      }
    }
  } catch {
    // 模板脚本可能不是完整的 JavaScript，保留其原始字节。
  }
  return edits;
}

function iconHref(href: string, page: URL) {
  const path = href.trim();
  if (!path || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)|\\/i.test(path)) return;
  const directory = new URL('.', page);
  const target = URL.parse(path.replace(/^\//, ''), directory);
  if (target?.origin !== directory.origin || !target.pathname.startsWith(directory.pathname))
    return;
  return target.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
}

export function renderHtml(html: string, page: URL, settings: string, inject: boolean) {
  if (!inject && !/<(?:script|link)\b/i.test(html)) return html;
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = [
    ...parse(html, { sourceCodeLocationInfo: true }).childNodes,
  ];
  const edits: Edit[] = [];
  let initialized = false;
  let insertAt = 0;
  while (nodes.length) {
    const node = nodes.pop()!;
    if (!('tagName' in node)) {
      if (node.nodeName === '#documentType' && !insertAt)
        insertAt = node.sourceCodeLocation?.endOffset ?? 0;
      continue;
    }
    for (const child of node.childNodes) nodes.push(child);
    const loc = node.sourceCodeLocation;
    if (!loc?.startTag || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
    if (node.tagName === 'head' || (node.tagName === 'html' && !insertAt))
      insertAt = loc.startTag.endOffset;
    if (node.tagName !== 'link' && node.tagName !== 'script') continue;
    const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value;
    if (node.tagName === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('icon')) {
      const location = loc.attrs?.href;
      const href = iconHref(attr('href') ?? '', page);
      if (location && href)
        edits.push({
          start: location.startOffset,
          end: location.endOffset,
          value: `href="${href}"`,
        });
    }
    if (node.tagName === 'script' && loc.endTag && attr('src') === undefined) {
      const type = attr('type')?.trim().toLowerCase();
      if (type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type)) continue;
      const offset = loc.startTag.endOffset;
      const code = html.slice(offset, loc.endTag.startOffset);
      for (const edit of replaceAssignments(code, offset, settings, type === 'module')) {
        edits.push(edit);
        initialized = true;
      }
    }
  }
  if (inject && !initialized) {
    edits.push({
      start: insertAt,
      end: insertAt,
      value: `<script>window.YD = ${settings};</script>`,
    });
  }
  if (!edits.length) return html;
  let cursor = 0;
  let size = html.length;
  const output: string[] = [];
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    size += edit.value.length - (edit.end - edit.start);
    if (size > 8 * 1024 * 1024)
      throw new HTTPException(502, { message: 'Rendered HTML exceeds size limit' });
    output.push(html.slice(cursor, edit.start), edit.value);
    cursor = edit.end;
  }
  output.push(html.slice(cursor));
  return output.join('');
}
