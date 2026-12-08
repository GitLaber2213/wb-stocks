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
  const columns = header.split(';');
  const warehouseColumn = columns.indexOf('склад');
  const barcodeColumn = columns.indexOf('баркод');
  const amountColumn = columns.indexOf('остаток');
  if (
    barcodeColumn < 0 ||
    amountColumn < 0 ||
    columns.length !== (warehouseColumn < 0 ? 2 : 3) ||
    lines.length === 0
  ) {
    throw new Error(
      'Ожидается непустая выгрузка с колонками баркод, остаток и необязательной колонкой склад',
    );
  }

  const warehouses = new Map<string, Map<string, number>>();
  const rejected = new Map<string, Set<string>>();
  const errors: string[] = [];
  for (const [index, line] of lines.entries()) {
    const fields = line.split(';');
    const barcode = fields[barcodeColumn];
    const rawAmount = fields[amountColumn];
    const warehouse =
      warehouseColumn < 0 ? '' : (fields[warehouseColumn] ?? '').trim();
    const row = `Строка ${index + 2} (${barcode})`;
    if (
      !/^\d+$/.test(barcode) ||
      fields.length !== columns.length ||
      (warehouseColumn >= 0 && !warehouse)
    ) {
      errors.push(`${row}: неверный формат строки`);
      continue;
    }
    const stocks = warehouses.get(warehouse) ?? new Map<string, number>();
    const invalid = rejected.get(warehouse) ?? new Set<string>();
    warehouses.set(warehouse, stocks);
    rejected.set(warehouse, invalid);
    const amount = Number(rawAmount);
    if (!/^\d+$/.test(rawAmount ?? '') || !Number.isSafeInteger(amount)) {
      errors.push(`${row}: недопустимый остаток ${rawAmount ?? ''}`);
      invalid.add(barcode);
      continue;
    }
    const previous = stocks.get(barcode);
    if (previous !== undefined && previous !== amount) {
      errors.push(`${row}: конфликт остатков ${previous} и ${amount}`);
      invalid.add(barcode);
    }
    stocks.set(barcode, amount);
  }
  for (const [warehouse, barcodes] of rejected) {
    for (const barcode of barcodes) warehouses.get(warehouse)?.delete(barcode);
  }
  return { warehouses, errors };
}
