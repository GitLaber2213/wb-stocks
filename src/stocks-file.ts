import { open } from 'node:fs/promises';
import { TextDecoder } from 'node:util';

const MAX_FILE_AGE_MS = 60 * 60 * 1000;

export async function readStocks(path: string) {
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return { mode: 'missing' as const };

  try {
    const before = await file.stat();
    if (Date.now() - before.mtimeMs > MAX_FILE_AGE_MS) {
      return { mode: 'stale' as const };
    }

    const contents = new TextDecoder('utf-8', { fatal: true }).decode(
      await file.readFile(),
    );
    const after = await file.stat();
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
      throw new Error('Выгрузка изменилась во время чтения');
    }
    return { mode: 'file' as const, ...parseStocks(contents) };
  } finally {
    await file.close();
  }
}

export function parseStocks(contents: string) {
  const [header, ...lines] = contents.trimEnd().split(/\r?\n/);
  if (header !== 'баркод;остаток' || lines.length === 0) {
    throw new Error('Ожидается непустая выгрузка с заголовком баркод;остаток');
  }

  const stocks = new Map<string, number>();
  const rejected = new Set<string>();
  const errors: string[] = [];
  for (const [index, line] of lines.entries()) {
    const [barcode, rawAmount, ...extra] = line.split(';');
    const row = `Строка ${index + 2} (${barcode})`;
    if (!/^\d+$/.test(barcode) || extra.length) {
      errors.push(`${row}: неверный формат строки`);
      continue;
    }
    const amount = Number(rawAmount);
    if (!/^\d+$/.test(rawAmount ?? '') || !Number.isSafeInteger(amount)) {
      errors.push(`${row}: недопустимый остаток ${rawAmount ?? ''}`);
      rejected.add(barcode);
      continue;
    }
    const previous = stocks.get(barcode);
    if (previous !== undefined && previous !== amount) {
      errors.push(`${row}: конфликт остатков ${previous} и ${amount}`);
      rejected.add(barcode);
    }
    stocks.set(barcode, amount);
  }
  for (const barcode of rejected) stocks.delete(barcode);
  return { stocks, errors };
}
