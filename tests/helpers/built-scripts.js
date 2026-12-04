import { readFile } from 'node:fs/promises';

export async function referencedScriptText(html) {
  const files = [...html.matchAll(/<script\b[^>]*\bsrc="(\/assets\/inline-[a-f0-9]+\.js)"[^>]*><\/script>/g)]
    .map(match => match[1]);
  return (await Promise.all(files.map(file => readFile(new URL('../../public' + file, import.meta.url), 'utf8')))).join('\n');
}

export async function headScriptText(html) {
  return referencedScriptText(html.slice(0, html.search(/<body\b/)));
}
