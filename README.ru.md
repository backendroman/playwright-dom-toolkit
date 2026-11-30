[English](./README.md) | [Русский](./README.ru.md)

# playwright-dom-toolkit

Глубокая проверка **видимости элементов и отсев honeypot-ловушек** плюс устойчивые хелперы для **форм Angular Material** (`mat-select`, autocomplete, `mat-datepicker`, `mat-error`) в Playwright.

## Зачем это нужно?

Встроенный `locator.isVisible()` в Playwright не отлавливает многие реальные проблемы вёрстки и поля-ловушки:
- Элементы, скрытые через каскадный `opacity < 0.05` у родителя, `transform: scale(0)`, `clip-path: inset(100%)`, контейнер с `overflow: hidden`, отрицательный `text-indent` или атрибут `inert`.
- Скрытые поля-приманки (`tabindex="-1"`, `aria-hidden="true"`, характерные `name`), которые стоят в DOM раньше настоящего поля.
- Кастомные чекбоксы и радиокнопки, у которых нативный `<input>` скрыт (`opacity: 0`) внутри видимого `<label>` или `mat-checkbox`.
- Оверлеи Angular Material (`.cdk-overlay-pane`), навигация по `mat-datepicker` (`multi-year` → `year` → `month` → `day`) и маскированные поля, которые сбрасывают значение на `blur`.

`playwright-dom-toolkit` разделён на два чистых модуля: `playwright-dom-toolkit/visibility` и `playwright-dom-toolkit/material`.

## Возможности

- **Stage A — проверка видимости и скоринг (`playwright-dom-toolkit/visibility`)**:
  - `assessElementVisibility(locator)` проверяет CSS-видимость, каскадный `opacity`, `DOMMatrix`, `clip-path`, обрезку `overflow` у предков, `pointer-events`, выход за экран и оценивает кандидатов по наличию `<label>`, привязок фреймворка и признаков приманки.
  - `findBestVisibleLocator(page, selector)` / `pickBestVisibleLocator(page, selector)` выбирают лучший реальный контрол вместо слепого `.first()`.
- **Stage B — hit-test и визуальная готовность (`playwright-dom-toolkit/visibility`)**:
  - `diagnoseHitTest(locator)` проверяет через `document.elementFromPoint`, что клик по центру элемента не перехвачен оверлеем, спиннером или баннером.
  - `isControlVisuallyReady(locator, opts?)` отсекает схлопнутые или не прогрузившие i18n-текст кнопки и поля.
- **Хелперы для Angular Material (`playwright-dom-toolkit/material`)**:
  - `pickMatSelect` и `readMatSelectOptions`: режимы `strict`, `first`, `random`, перечисление ключевых слов через запятую (OR), `skipIfAlreadySelected`, фильтрация disabled/placeholder-опций и поддержка нативного `<select>`.
  - `pickAutocomplete` и `matchDialCode`: поиск в выпадающих списках, `<input matAutocomplete>` и подбор телефонного кода (`+974`, `974`, `Qatar (+974)`).
  - `fillDate`: автоопределение формата даты (`DD/MM/YYYY`, `MM/DD/YYYY`, `YYYY-MM-DD` и др.), навигация по `mat-datepicker` для `readonly`-полей и сверка модели календаря.
  - `fillVerified`, `readMatErrors`, `assertNoUnfilledRequiredFields`: посимвольный ввод, проверка с нормализацией (`trim`, `upper`, `lower`, `digits`) и ретраем, сбор `mat-error`.

## Архитектура

```mermaid
flowchart TD
    Selector["Селектор(ы) кандидатов"] --> StageA["Stage A: assessElementVisibility()\nCSS, overflow, scale, label, decoy-скоринг"]
    StageA --> Best["Лучший по скору Locator"]
    Best --> StageB["Stage B: diagnoseHitTest()\nelementFromPoint и ожидание оверлея"]
    StageB --> Material["Material-хелперы\npickMatSelect / pickAutocomplete / fillDate / fillVerified"]
```

## Установка

```bash
npm install -D playwright-dom-toolkit playwright
```

## Быстрый старт

### 1. Выбор настоящего поля вместо DOM-приманки и hit-test

```ts
import {
  findBestVisibleLocator,
  diagnoseHitTest,
} from 'playwright-dom-toolkit/visibility';

const emailInput = await findBestVisibleLocator(page, 'input[name="email"]');
if (emailInput) {
  const hit = await diagnoseHitTest(emailInput);
  if (!hit.ok) {
    console.warn(`Элемент перекрыт: ${hit.blocker} (${hit.reason})`);
  }
}
```

### 2. Заполнение форм Angular Material

```ts
import {
  fillVerified,
  pickMatSelect,
  pickAutocomplete,
  matchDialCode,
  fillDate,
  assertNoUnfilledRequiredFields,
} from 'playwright-dom-toolkit/material';

await pickMatSelect(page, 'mat-select[formcontrolname="role"]', 'Admin');
await pickAutocomplete(page, 'mat-select[formcontrolname="country"]', 'Netherlands');
await matchDialCode(page, 'mat-select[formcontrolname="dialCode"]', '+31');
await fillDate(page, 'Start Date', '2026-06-15');
await fillVerified(page, page.locator('input[formcontrolname="taxId"]'), 'nl99881', {
  normalize: 'upper',
});
await assertNoUnfilledRequiredFields(page, { scope: 'form#member' });
```

## Справочник API

| Экспорт | Подмодуль | Описание |
| :--- | :--- | :--- |
| `assessElementVisibility(locator)` | `/visibility` | Stage A CSS/геометрическая проверка и скоринг кандидата |
| `diagnoseHitTest(locator)` | `/visibility` | Stage B проверка `elementFromPoint` (`{ ok, reason, blocker }`) |
| `findBestVisibleLocator(page, sel)` | `/visibility` | Возвращает лучший видимый локатор или `null` |
| `isControlVisuallyReady(locator, opts?)` | `/visibility` | Проверка минимальных размеров и наличия текста/`aria-label` |
| `resolveVisible(page, selectors, ms)` | `/material` | Перебирает резервные селекторы и ждёт лучший видимый элемент |
| `fillVerified(page, locator, value, opts?)` | `/material` | Вводит текст, вызывает blur, нормализует и проверяет значение с 1 ретраем |
| `pickMatSelect(page, sel, pattern, opts?)` | `/material` | Выбирает опцию `mat-option` / `<select>` в режиме `strict`/`first`/`random` |
| `readMatSelectOptions(page, sel, opts?)` | `/material` | Читает список всех/доступных опций без изменения выбора |
| `pickAutocomplete(page, sel, pattern, opts?)` | `/material` | Вводит запрос в поиск `mat-select` или `<input matAutocomplete>` |
| `matchDialCode(page, sel, raw, opts?)` | `/material` | Подбирает телефонный код (`+31` / `31`) в select/autocomplete/input |
| `fillDate(page, labelOrSel, isoDate, opts?)` | `/material` | Выбирает дату через `mat-datepicker` или вводит в нужном формате |
| `readMatErrors(page)` | `/material` | Собирает видимые тексты `mat-error` без дубликатов |
| `assertNoUnfilledRequiredFields(page, opts?)` | `/material` | Проверяет заполненность видимых обязательных полей |

## Проверка и сборка

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Лицензия

[MIT](./LICENSE)
