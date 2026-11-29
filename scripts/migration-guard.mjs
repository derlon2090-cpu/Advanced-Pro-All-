import { readdir, readFile } from 'node:fs/promises';

const migrationDirectory = new URL('../supabase/migrations/', import.meta.url);

export function destructiveMigrationLines(sql) {
  // Keep function bodies visible. Remove comments and quoted literals while preserving line numbers.
  const tokens = sql.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"/g, token => {
    const placeholder = token.startsWith("'") || token.startsWith('"') ? '_' : '';
    return placeholder + token.replace(/[^\r\n]/g, ' ');
  });
  return Array.from(tokens.matchAll(/\bdrop\s+(?:table|column)\b/gi), match =>
    tokens.slice(0, match.index).split('\n').length);
}

export async function validateMigrations(directory = migrationDirectory) {
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  const blocked = [];
  for (const file of files) {
    const lines = destructiveMigrationLines(await readFile(new URL(file, directory), 'utf8'));
    blocked.push(...lines.map(line => file + ':' + line));
  }
  if (blocked.length) throw new Error('Destructive migration (DROP TABLE or DROP COLUMN): ' + blocked.join(', '));
}
