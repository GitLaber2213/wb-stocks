import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { readStocks } from './stocks-file';
import { Stock, WbClient, WbRateLimitError } from './wb.client';

const warehouseAliases = new Map([
  ['Основной', 'Основной склад'],
  ['Химки', 'Склад Химки'],
]);

@Injectable()
export class SyncService implements OnModuleDestroy {
  private readonly db = new PrismaClient();
  private readonly logger = new Logger(SyncService.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<boolean>;

  constructor(private readonly wb: WbClient) {}

  latest() {
    return this.db.syncRun.findFirst({ orderBy: { id: 'desc' } });
  }

  start() {
    const tick = () => {
      if (this.active) return;
      this.active = this.run()
        .catch((error: unknown) => {
          this.logger.error(String(error));
          return false;
        })
        .finally(() => {
          this.active = undefined;
        });
    };
    tick();
    this.timer = setInterval(tick, 60_000);
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.active;
    await this.db.$disconnect();
  }

  async run() {
    const run = await this.db.syncRun.create({ data: {} });
    const errors: string[] = [];
    let updated = 0;
    let mode: string | undefined;

    try {
      const source = await readStocks(
        process.env.STOCKS_FILE ?? 'data/stocks.csv',
      );
      mode = source.mode;
      if (source.mode === 'file') errors.push(...source.errors);
      const catalog = await this.wb.catalog();
      const byWarehouse = new Map<string, Stock[]>();

      if (source.mode === 'file' && !source.warehouses.has('')) {
        const warehouses = await this.wb.warehouses();
        for (const [label, rows] of source.warehouses) {
          const name = warehouseAliases.get(label) ?? label;
          const matches = warehouses.filter((item) => item.name === name);
          if (matches.length !== 1) {
            errors.push(`Склад «${label}»: ожидается одно совпадение в WB`);
            continue;
          }
          const id = String(matches[0].id);
          const stocks = byWarehouse.get(id) ?? [];
          byWarehouse.set(id, stocks);
          for (const [barcode, amount] of rows) {
            this.addStock(stocks, catalog.byBarcode, barcode, amount, errors);
          }
        }
      } else {
        const warehouse = await this.wb.resolveWarehouse();
        const stocks: Stock[] = [];
        byWarehouse.set(warehouse, stocks);
        if (source.mode === 'file') {
          for (const [barcode, amount] of source.warehouses.get('') ?? []) {
            this.addStock(stocks, catalog.byBarcode, barcode, amount, errors);
          }
        } else {
          for (const chrtId of catalog.sizes)
            stocks.push({ chrtId, amount: 1 });
        }
      }

      const batches: { warehouse: string; stocks: Stock[] }[] = [];
      for (const [warehouse, stocks] of byWarehouse) {
        const bySize = new Map<number, number>();
        const conflicts = new Set<number>();
        for (const { chrtId, amount } of stocks) {
          const previous = bySize.get(chrtId);
          if (
            previous !== undefined &&
            previous !== amount &&
            !conflicts.has(chrtId)
          ) {
            errors.push(
              `Склад ${warehouse}: конфликт остатков для chrtId ${chrtId}`,
            );
            conflicts.add(chrtId);
          }
          bySize.set(chrtId, amount);
        }
        const ready = Array.from(bySize, ([chrtId, amount]) => ({
          chrtId,
          amount,
        })).filter(({ chrtId }) => !conflicts.has(chrtId));
        for (let offset = 0; offset < ready.length; offset += 1000) {
          batches.push({
            warehouse,
            stocks: ready.slice(offset, offset + 1000),
          });
        }
      }

      if (!batches.length) errors.push('Нет позиций для отправки');
      for (const [index, { warehouse, stocks: batch }] of batches.entries()) {
        try {
          await this.wb.update(warehouse, batch);
          updated += batch.length;
        } catch (error) {
          const ids = batch.map(({ chrtId }) => chrtId).join(', ');
          errors.push(
            `Склад ${warehouse}, пакет chrtId [${ids}]: ${String(error)}`,
          );
          if (error instanceof WbRateLimitError) {
            const pending = batches
              .slice(index + 1)
              .reduce((sum, item) => sum + item.stocks.length, 0);
            if (pending > 0) {
              errors.push(
                `Ещё ${pending} позиций не отправлено из-за лимита WB`,
              );
            }
            break;
          }
        }
      }
    } catch (error) {
      errors.push(String(error));
    }

    await this.db.syncRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), mode, updated, errors },
    });
    this.logger.log(
      `Проход ${run.id}, режим ${mode ?? '—'}, обновлено ${updated}, ошибок ${errors.length}`,
    );
    return errors.length === 0;
  }

  private addStock(
    stocks: Stock[],
    byBarcode: Map<string, Set<number>>,
    barcode: string,
    amount: number,
    errors: string[],
  ) {
    const ids = byBarcode.get(barcode);
    if (ids?.size !== 1) {
      errors.push(
        `Баркод ${barcode}: ${ids ? 'несколько размеров WB' : 'нет в каталоге WB'}`,
      );
      return;
    }
    const [chrtId] = ids;
    stocks.push({ chrtId, amount });
  }
}
