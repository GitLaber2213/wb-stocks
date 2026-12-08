import { Injectable, Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';

type CatalogPage = {
  cards: { sizes: { chrtID: number; skus: string[] }[] }[];
  cursor: { updatedAt?: string; nmID?: number; total: number };
};

export type Stock = { chrtId: number; amount: number };

const MAX_MARKETPLACE_ATTEMPTS = 5;

export class WbRateLimitError extends Error {
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message);
  }
}

@Injectable()
export class WbClient {
  private readonly logger = new Logger(WbClient.name);
  private nextMarketplaceRequest = 0;
  private blockedUntil = 0;

  async catalog() {
    const sizes = new Set<number>();
    const byBarcode = new Map<string, Set<number>>();
    const limit = 100;
    let cursor: { updatedAt?: string; nmID?: number } = {};
    for (;;) {
      const body = await this.request(
        process.env.WB_CONTENT_URL ?? 'https://content-api.essentq.ru',
        '/content/v2/get/cards/list',
        'POST',
        {
          settings: {
            sort: { ascending: true },
            cursor: { ...cursor, limit },
            filter: { withPhoto: -1 },
          },
        },
        200,
      );
      const page = JSON.parse(body) as CatalogPage;
      for (const card of page.cards) {
        for (const size of card.sizes) {
          if (!Number.isSafeInteger(size.chrtID) || size.chrtID <= 0) {
            throw new Error('Некорректный chrtID в каталоге WB');
          }
          sizes.add(size.chrtID);
          for (const barcode of size.skus) {
            const ids = byBarcode.get(barcode) ?? new Set<number>();
            ids.add(size.chrtID);
            byBarcode.set(barcode, ids);
          }
        }
      }

      const { updatedAt, nmID, total } = page.cursor;
      if (total < limit) return { sizes, byBarcode };
      if (
        !updatedAt ||
        !nmID ||
        (cursor.updatedAt === updatedAt && cursor.nmID === nmID)
      ) {
        throw new Error('Курсор каталога WB не продвинулся');
      }
      cursor = { updatedAt, nmID };
      await delay(Math.max(1000, this.requestInterval()));
    }
  }

  async resolveWarehouse() {
    const configured = process.env.WB_WAREHOUSE_ID?.trim();
    if (configured) {
      if (!/^[1-9]\d*$/.test(configured)) {
        throw new Error('Укажите числовой WB_WAREHOUSE_ID');
      }
      return configured;
    }

    const warehouses = await this.warehouses();
    if (warehouses.length !== 1) {
      const options = warehouses.map(({ id, name }) => `${name} (ID ${id})`);
      throw new Error(`Укажите WB_WAREHOUSE_ID: ${options.join(', ')}`);
    }
    return String(warehouses[0].id);
  }

  async warehouses() {
    const body = await this.marketplaceRequest(
      '/api/v3/warehouses',
      'GET',
      undefined,
      200,
    );
    const warehouses = JSON.parse(body) as { id: number; name: string }[];
    if (
      !Array.isArray(warehouses) ||
      warehouses.some(
        (warehouse) =>
          !warehouse ||
          !Number.isSafeInteger(warehouse.id) ||
          warehouse.id <= 0,
      )
    ) {
      throw new Error('WB вернул некорректный список складов');
    }
    if (warehouses.length === 0) {
      throw new Error('WB не вернул ни одного склада');
    }
    return warehouses;
  }

  async update(warehouse: string, stocks: Stock[]) {
    await this.marketplaceRequest(
      `/api/v3/stocks/${warehouse}`,
      'PUT',
      { stocks },
      204,
    );
  }

  private async marketplaceRequest(
    path: string,
    method: 'GET' | 'PUT',
    payload: object | undefined,
    expectedStatus: number,
  ) {
    for (let attempt = 1; ; attempt++) {
      await this.waitForMarketplaceSlot();
      try {
        return await this.request(
          process.env.WB_MARKETPLACE_URL ??
            'https://marketplace-api.essentq.ru',
          path,
          method,
          payload,
          expectedStatus,
        );
      } catch (error) {
        if (!(error instanceof WbRateLimitError)) throw error;
        const now = Date.now();
        const backoff = 5_000 * 2 ** (attempt - 1);
        this.blockedUntil = Math.max(error.retryAt, now + backoff) + 250;
        if (attempt >= MAX_MARKETPLACE_ATTEMPTS) throw error;
        this.logger.warn(
          `WB 429 ${path}. Попытка ${attempt + 1}/${MAX_MARKETPLACE_ATTEMPTS} через ${Math.ceil((this.blockedUntil - now) / 1000)} с`,
        );
      }
    }
  }

  private async waitForMarketplaceSlot() {
    const interval = this.requestInterval();
    for (;;) {
      const wait =
        Math.max(this.nextMarketplaceRequest, this.blockedUntil) - Date.now();
      if (wait <= 0) break;
      await delay(Math.min(wait, 60_000));
    }
    this.nextMarketplaceRequest = Date.now() + interval;
  }

  private requestInterval() {
    const interval = Number(process.env.WB_REQUEST_INTERVAL_MS ?? 2000);
    if (!Number.isInteger(interval) || interval < 200 || interval > 60_000) {
      throw new Error(
        'WB_REQUEST_INTERVAL_MS должен быть целым числом от 200 до 60000',
      );
    }
    return interval;
  }

  private async request(
    baseUrl: string,
    path: string,
    method: string,
    payload: object | undefined,
    expectedStatus: number,
  ) {
    const token = process.env.WB_TOKEN;
    if (!token) throw new Error('Укажите WB_TOKEN');
    const url = new URL(path, baseUrl);
    const headers = {
      Authorization: token,
      'Content-Type': 'application/json',
    };
    const redact = (value: string) => value.replaceAll(token, '[REDACTED]');

    this.logger.log(
      redact(
        JSON.stringify({
          method,
          url: url.href,
          headers: { ...headers, Authorization: '[REDACTED]' },
          body: payload,
        }),
      ),
    );
    let response: Response;
    let body: string;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      body = await response.text();
    } catch (error) {
      const message = redact(String(error));
      this.logger.error(`${method} ${url.pathname}: ${message}`);
      throw new Error(message);
    }
    this.logger.log(
      redact(
        JSON.stringify({
          method,
          url: url.href,
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body,
        }),
      ),
    );
    if (response.status === 429) {
      const raw =
        response.headers.get('X-Ratelimit-Retry') ??
        response.headers.get('Retry-After');
      const now = Date.now();
      const retryAt = raw?.trim()
        ? Number.isFinite(Number(raw))
          ? now + Number(raw) * 1000
          : Date.parse(raw)
        : NaN;
      throw new WbRateLimitError(
        redact(`WB 429 ${path}: ${body}`),
        Number.isFinite(retryAt) ? retryAt : now,
      );
    }
    if (response.status !== expectedStatus) {
      throw new Error(redact(`WB ${response.status} ${path}: ${body}`));
    }
    return body;
  }
}
