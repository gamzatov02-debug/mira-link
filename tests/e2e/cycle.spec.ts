import { test, expect, type Page } from '@playwright/test';
import { openWaiterWorkspace } from './waiter-helper';

const joinMessage = 'За столом уже есть активное посещение. Подтвердите присоединение.';
const dish = 'Буррата с томатами';

function guestNavigation(page: Page) {
  return page.getByRole('navigation', { name: 'Основная навигация гостя', exact: true });
}

async function enter(page: Page, registered = false) {
  await page.goto('/demo/guest/home');
  if (registered) {
    await page.getByRole('switch', { name: 'Войти как демо-пользователь Алексей', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Сканировать QR стола №12', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Текущий стол 12', exact: true })
    .or(page.getByText(joinMessage, { exact: true }))).toBeVisible();
}

async function join(page: Page) {
  await page.getByRole('button', { name: 'Подтвердить стол №12', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Текущий стол 12', exact: true })).toBeVisible();
}

async function home(page: Page) {
  await guestNavigation(page).getByRole('button', { name: 'Главная', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Основные функции', exact: true })).toBeVisible();
}

async function quickAction(page: Page, name: string) {
  await home(page);
  await page.getByRole('navigation', { name: 'Основные функции', exact: true })
    .getByRole('button', { name, exact: true }).click();
}

async function moreService(page: Page, name: string) {
  await guestNavigation(page).getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.locator('.guest-list').getByRole('button', { name, exact: true }).click();
}

async function notifications(page: Page) {
  await home(page);
  await page.locator('.guest-header').getByRole('button', { name: 'Уведомления', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Уведомления', exact: true })).toBeVisible();
}

async function order(page: Page) {
  await quickAction(page, 'Меню — быстрое действие');
  await page.getByRole('button', { name: `Открыть: ${dish}`, exact: true }).click();
  await page.getByRole('button', { name: /^В корзину/ }).click();
  await page.getByRole('button', { name: 'Оформить →', exact: true }).click();
  await page.getByRole('button', { name: 'Оформить заказ', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Мой заказ', exact: true })).toBeVisible();
  await expect(page.getByText('Заказ отправлен', { exact: true }).first()).toBeVisible();
}

async function openBill(page: Page) {
  await quickAction(page, 'Счёт');
  await expect(page.getByRole('heading', { name: 'Мой счёт', exact: true })).toBeVisible();
}

async function splitBill(page: Page, mode: 'Свои позиции' | 'Поровну' | 'Оплатить весь остаток') {
  const toggle = page.getByRole('button', { name: /^Разделить счёт/ });
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const options = page.getByRole('region', { name: 'Варианты разделения счёта', exact: true });
  await expect(options).toBeVisible();
  await options.getByRole('button', { name: mode, exact: true }).click();
}

async function bill(page: Page) {
  await openBill(page);
  await splitBill(page, 'Свои позиции');
}

async function beginOnlinePayment(page: Page) {
  await page.getByRole('radio', { name: 'Онлайн', exact: true }).click();
  await page.getByRole('button', { name: /^Оплатить \d/ }).click();
}

async function online(page: Page) {
  await beginOnlinePayment(page);
  await page.getByRole('button', { name: 'Симулировать успешную оплату', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Оплата прошла', exact: true })).toBeVisible();
}

test('Guest → Waiter → Admin, callbacks, close and additional tips', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await enter(page, true);
  const waiter = await context.newPage();
  await openWaiterWorkspace(waiter);
  const admin = await context.newPage();
  await admin.goto('/demo/admin');
  await order(page);
  await expect(waiter.getByText(`${dish} × 1`)).toBeVisible();
  await expect(admin.getByText(`${dish} × 1`)).toBeVisible();
  await waiter.getByRole('button', { name: 'Подтвердить iiko', exact: true }).click();
  await expect(page.getByText('Принят кухней', { exact: true }).first()).toBeVisible();
  await quickAction(page, 'Официант');
  await page.getByRole('button', { name: 'Позвать официанта', exact: true }).click();
  await waiter.getByRole('button', { name: 'Принять', exact: true }).click();
  await expect(page.getByText('Запрос принят', { exact: true })).toBeVisible();
  await expect(page.getByText('Сотрудник увидел ваш запрос', { exact: true })).toBeVisible();
  await bill(page);
  await online(page);
  await waiter.getByRole('button', { name: 'Подано', exact: true }).click();
  await admin.getByRole('button', { name: 'Зал и столы', exact: true }).click();
  await admin.getByRole('button', { name: 'Закрыть посещение', exact: true }).click();
  await expect(admin.getByText('Свободен', { exact: true })).toHaveCount(12);
  await moreService(page, 'Поблагодарить');
  await page.getByRole('button', { name: 'Оставить дополнительные чаевые', exact: true }).click();
  await expect(admin.getByText('Свободен', { exact: true })).toHaveCount(12);
  await admin.getByRole('button', { name: 'Чаевые', exact: true }).click();
  await expect(admin.getByText(/Основные .*Дополнительные/)).toContainText('300');
  expect(errors).toEqual([]);
});

test('active session protection and cross-tab stop list', async ({ page, context }) => {
  await enter(page);
  await order(page);
  const guest2 = await context.newPage();
  await enter(guest2);
  await expect(guest2.getByText(joinMessage, { exact: true })).toBeVisible();
  await expect(guest2.getByRole('button', { name: `Детали заказа: ${dish}`, exact: true })).toHaveCount(0);
  await join(guest2);
  await quickAction(guest2, 'Заказ');
  await expect(guest2.getByRole('button', { name: `Детали заказа: ${dish}`, exact: true })).toBeVisible();
  const admin = await context.newPage();
  await admin.goto('/demo/admin');
  await admin.getByRole('button', { name: 'Меню', exact: true }).click();
  await admin.getByRole('switch', { name: 'Стоп-лист', exact: true }).first().click();
  await quickAction(page, 'Меню — быстрое действие');
  const product = page.locator('.guest-menu-product-card').filter({
    has: page.getByRole('button', { name: `Открыть: ${dish}`, exact: true }),
  });
  const add = product.getByRole('button', { name: `Добавить: ${dish}`, exact: true });
  await expect(add).toBeVisible();
  await expect(add).toBeDisabled();
  await admin.getByRole('switch', { name: 'Стоп-лист', exact: true }).first().click();
  await expect(add).toBeEnabled();
});

test('cash remains unpaid until POS confirmation', async ({ page, context }) => {
  await enter(page);
  await order(page);
  await bill(page);
  await page.getByRole('radio', { name: 'Наличными', exact: true }).click();
  await page.getByRole('button', { name: /^Передать .* наличными$/ }).click();
  await expect(page.getByText('Ожидает подтверждения', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Не оплачен', { exact: true })).toBeVisible();
  const waiter = await context.newPage();
  await openWaiterWorkspace(waiter);
  await waiter.getByRole('button', { name: 'Подтвердить наличные в iiko', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Оплата прошла', exact: true })).toBeVisible();
});

test('failed payment and reorder after payment', async ({ page }) => {
  await enter(page, true);
  await order(page);
  await bill(page);
  await beginOnlinePayment(page);
  await page.getByRole('button', { name: 'Симулировать ошибку', exact: true }).click();
  await expect(page.getByText('Не удалось оплатить', { exact: true })).toBeVisible();
  // A failed intent releases its reserved part; select it again before retrying.
  await splitBill(page, 'Свои позиции');
  await online(page);
  await order(page);
  await openBill(page);
  await expect(page.getByText('Частично оплачен', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Платежи по счёту', exact: true })
    .getByText('Оплата подтверждена', { exact: true })).toHaveCount(1);
});

test('force close preserves debt and reset is synchronized', async ({ page, context }) => {
  await enter(page);
  await order(page);
  const admin = await context.newPage();
  await admin.goto('/demo/admin');
  await admin.getByRole('button', { name: 'Зал и столы', exact: true }).click();
  await admin.getByRole('button', { name: 'Принудительно закрыть', exact: true }).click();
  await admin.getByRole('button', { name: 'Закрыть с сохранением долга', exact: true }).click();
  await expect(admin.getByText('Свободен', { exact: true })).toHaveCount(12);
  await openBill(page);
  await expect(page.getByText('Закрыт с задолженностью', { exact: true })).toBeVisible();
  await admin.getByRole('button', { name: 'Сбросить демо', exact: true }).click();
  await admin.getByRole('button', { name: 'Подтвердить сброс', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Сканировать QR стола №12', exact: true })).toBeVisible();
});

test('booking shared with admin, mobile routes have no overflow', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await enter(page);
  await moreService(page, 'Бронь стола');
  await page.getByLabel('Дата', { exact: true }).fill('2026-10-01');
  await page.getByLabel('Время', { exact: true }).fill('19:00');
  await page.getByRole('button', { name: 'Забронировать', exact: true }).click();
  const admin = await context.newPage();
  await admin.goto('/demo/admin');
  await admin.getByRole('button', { name: 'Бронирования', exact: true }).click();
  await expect(admin.getByText('2026-10-01 · 19:00', { exact: true })).toBeVisible();
  for (const route of ['/', '/demo', '/demo/guest/home', '/demo/waiter', '/demo/admin', '/demo/full-cycle']) {
    await page.goto(route);
    await expect(page.locator('body')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), route).toBe(true);
  }
  await page.screenshot({ path: '.test-runtime/mobile.png', fullPage: true });
});

test('three guests, partial cashback and equal split', async ({ page, context }) => {
  await enter(page, true);
  await order(page);
  const second = await context.newPage();
  await enter(second);
  await join(second);
  await order(second);
  const third = await context.newPage();
  await enter(third);
  await join(third);
  await order(third);
  for (const guest of [page, second, third]) {
    await openBill(guest);
    await splitBill(guest, 'Поровну');
    await online(guest);
  }
  await expect(page.getByText('Оплачен', { exact: true })).toBeVisible();
  await home(page);
  await page.goto('/demo/guest/bonuses');
  await expect(page.getByText(/accrual/).first()).toBeVisible();
});

test('POS failure and retry; anonymous limitations', async ({ page, context }) => {
  await enter(page);
  const admin = await context.newPage();
  await admin.goto('/demo/admin');
  await admin.getByRole('button', { name: 'Интеграции', exact: true }).click();
  await admin.getByRole('switch', { name: 'Ошибка передачи новых заказов', exact: true }).click();
  await order(page);
  const waiter = await context.newPage();
  await openWaiterWorkspace(waiter);
  await waiter.getByRole('button', { name: 'Подтвердить iiko', exact: true }).click();
  await expect(page.getByText('Ошибка передачи', { exact: true }).first()).toBeVisible();
  await admin.getByRole('switch', { name: 'Ошибка передачи новых заказов', exact: true }).click();
  await waiter.getByRole('button', { name: 'Повторить передачу', exact: true }).click();
  await expect(page.getByText('Принят кухней', { exact: true }).first()).toBeVisible();
  await bill(page);
  await expect(page.getByText('Доступны после входа в профиль', { exact: true })).toBeVisible();
  await moreService(page, 'Отзывы');
  await expect(page.getByRole('dialog', { name: 'Войдите в аккаунт', exact: true })).toBeVisible();
  await expect(page.getByLabel('Отзыв', { exact: true })).toHaveCount(0);
});

test('marketing off, service on and one guest pays all', async ({ page, context }) => {
  await enter(page, true);
  await moreService(page, 'Уведомления');
  const marketing = page.getByRole('switch', { name: 'Маркетинговые уведомления', exact: true });
  await marketing.click();
  await expect(marketing).not.toBeChecked();
  const admin = await context.newPage();
  await admin.goto('/demo/admin');
  await admin.getByRole('button', { name: 'Акции', exact: true }).click();
  await admin.getByLabel('Название акции', { exact: true }).fill('Особый вечер');
  await admin.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  // Inspect the notification feed, where both marketing and service messages are rendered.
  await notifications(page);
  await expect(page.getByText(/Особый вечер/)).toHaveCount(0);
  await order(page);
  await notifications(page);
  await expect(page.getByText('Заказ отправлен на кухню', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Особый вечер/)).toHaveCount(0);
  const second = await context.newPage();
  await enter(second);
  await join(second);
  await order(second);
  await openBill(page);
  await splitBill(page, 'Оплатить весь остаток');
  await online(page);
  await openBill(second);
  await expect(second.getByText('Оплачен', { exact: true })).toBeVisible();
  await expect(second.getByRole('radio', { name: 'Онлайн', exact: true })).toHaveCount(0);
});
