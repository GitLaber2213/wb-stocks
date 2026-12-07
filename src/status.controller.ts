import { Controller, Get, Header } from '@nestjs/common';
import { SyncService } from './sync.service';

@Controller()
export class StatusController {
  constructor(private readonly sync: SyncService) {}

  @Get('api/status')
  @Header('Cache-Control', 'no-store')
  async latest() {
    return { run: await this.sync.latest() };
  }

  @Get('status')
  @Header('Content-Type', 'text/html; charset=utf-8')
  page() {
    return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Остатки Wildberries</title>
<style>
body { max-width: 760px; margin: 3rem auto; padding: 0 1rem; font: 16px system-ui; color: #242136; background: #faf9fc; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .75rem 1rem; }
dd { margin: 0; }
li { margin-block: .5rem; overflow-wrap: anywhere; }
</style>
</head>
<body>
<h1>Остатки Wildberries</h1>
<p id="message" role="status">Загружаем статус…</p>
<dl>
<dt>Начало прохода</dt><dd id="started">—</dd>
<dt>Завершение</dt><dd id="finished">—</dd>
<dt>Источник</dt><dd id="mode">—</dd>
<dt>Подтверждено WB</dt><dd id="updated">—</dd>
</dl>
<h2>Ошибки прохода</h2>
<ul id="errors"></ul>
<script>
const field = (id) => document.getElementById(id);
const date = (value) => value ? new Date(value).toLocaleString('ru-RU') : '—';
async function refresh() {
  try {
    const response = await fetch('/api/status');
    if (!response.ok) throw new Error();
    const { run } = await response.json();
    field('message').textContent = !run ? 'Проходов пока нет'
      : !run.finishedAt ? 'Проход выполняется'
      : run.errors.length ? 'Проход завершён с ошибками' : 'Проход завершён';
    field('started').textContent = date(run?.startedAt);
    field('finished').textContent = date(run?.finishedAt);
    field('mode').textContent = ({file:'Выгрузка', stale:'Файл устарел', missing:'Файл отсутствует'})[run?.mode] ?? '—';
    field('updated').textContent = run?.finishedAt ? run.updated : '—';
    const errors = run?.errors.length ? run.errors : [run?.finishedAt ? 'Ошибок нет' : '—'];
    field('errors').replaceChildren(...errors.map((error) => {
      const item = document.createElement('li');
      item.textContent = error;
      return item;
    }));
  } catch {
    field('message').textContent = 'Не удалось получить статус';
  }
  setTimeout(refresh, 5000);
}
refresh();
</script>
</body>
</html>`;
  }
}
