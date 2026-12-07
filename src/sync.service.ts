import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { readStocks } from './stocks-file';
import { Stock, WbClient, WbRateLimitError } from './wb.client';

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
      const warehouse = await this.wb.resolveWarehouse();
      const catalog = await this.wb.catalog();
      const stocks: Stock[] = [];

      if (source.mode === 'file') {
        const bySize = new Map<number, number>();
        const conflicts = new Set<number>();
        for (const [barcode, amount] of source.stocks) {
          const ids = catalog.byBarcode.get(barcode);
          if (ids?.size !== 1) {
            errors.push(
              `Баркод ${barcode}: ${ids ? 'несколько размеров WB' : 'нет в каталоге WB'}`,
            );
            continue;
          }
          const [chrtId] = ids;
          const previous = bySize.get(chrtId);
          if (previous !== undefined && previous !== amount) {
            errors.push(
              `Баркод ${barcode}: конфликт остатков для chrtId ${chrtId}`,
            );
            conflicts.add(chrtId);
          }
          bySize.set(chrtId, amount);
        }
        for (const [chrtId, amount] of bySize) {
          if (!conflicts.has(chrtId)) stocks.push({ chrtId, amount });
        }
      } else {
        for (const chrtId of catalog.sizes) stocks.push({ chrtId, amount: 1 });
      }

      if (!stocks.length) errors.push('Нет позиций для отправки');
      for (let offset = 0; offset < stocks.length; offset += 1000) {
        const batch = stocks.slice(offset, offset + 1000);
        try {
          await this.wb.update(warehouse, batch);
          updated += batch.length;
        } catch (error) {
          const ids = batch.map(({ chrtId }) => chrtId).join(', ');
          errors.push(`Пакет chrtId [${ids}]: ${String(error)}`);
          if (error instanceof WbRateLimitError) {
            const pending = stocks.length - offset - batch.length;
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
}
