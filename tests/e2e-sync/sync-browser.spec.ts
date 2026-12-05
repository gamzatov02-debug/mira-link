import { test, expect, type Browser, type Page } from '@playwright/test';
import { command, commandPath, login, origin, snapshot } from './helpers';

async function device(browser: Browser, username: string) {
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 1000 } });
  await login(context.request, username);
  const page = await context.newPage();
  return { context, page };
}

async function synced(page: Page) {
  const current = await snapshot(page.request);
  await expect(page.locator('[data-sync-phase]')).toHaveAttribute('data-sync-phase', 'synced');
  await expect.poll(async () => Number(await page.locator('[data-sync-revision]').getAttribute('data-sync-revision')))
    .toBeGreaterThanOrEqual(current.revision);
}

async function enterGuest(page: Page) {
  await page.goto('/demo/guest/home');
  await synced(page);
  await page.getByRole('button', { name: 'Сканировать QR стола №12', exact: true }).click();
  await synced(page);
}

async function prepareOrder(page: Page) {
  await page.getByRole('navigation', { name: 'Основные функции' })
    .getByRole('button', { name: 'Меню — быстрое действие', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть: Буррата с томатами', exact: true }).click();
  await page.getByRole('button', { name: /^В корзину/ }).click();
  await synced(page);
  await page.getByRole('button', { name: 'Оформить →', exact: true }).click();
}

async function openWaiter(page: Page) {
  await page.goto('/demo/waiter');
  await synced(page);
  await page.getByRole('button', { name: 'Войти как Александр', exact: true }).click();
  await page.getByRole('button', { name: 'Начать смену', exact: true }).click();
  await page.getByRole('navigation', { name: 'Основная навигация официанта' })
    .getByRole('button', { name: /^Заказы/ }).click();
  await synced(page);
}

test('three independent browsers synchronize guest order, waiter status and admin view', async ({ browser }) => {
  const guest = await device(browser, 'guest');
  const waiter = await device(browser, 'waiter');
  const admin = await device(browser, 'admin');
  try {
    await command(admin.context.request, { type: 'reset' });
    await enterGuest(guest.page);
    await openWaiter(waiter.page);
    await admin.page.goto('/demo/admin');
    await synced(admin.page);
    await synced(guest.page);
    await prepareOrder(guest.page);
    await guest.page.getByRole('button', { name: 'Оформить заказ', exact: true }).click();
    await expect(guest.page.getByText('Заказ отправлен', { exact: true }).first()).toBeVisible();
    await expect(admin.page.getByText('Буррата с томатами × 1')).toBeVisible();
    await waiter.page.getByRole('button', { name: /^Заказ №.+стол 12/ }).first().click();
    const detail = waiter.page.getByRole('complementary', { name: 'Детали заказа' });
    await detail.getByRole('button', { name: 'Отправить в iiko', exact: true }).click();
    await expect(guest.page.getByText('Принят кухней', { exact: true }).first()).toBeVisible();
    await detail.getByRole('button', { name: 'Готово к подаче', exact: true }).click();
    await expect.poll(async () => (await snapshot(guest.context.request)).state.orders[0]?.executionStatus).toBe('ready');
    for (const page of [guest.page, waiter.page, admin.page]) {
      expect(await page.evaluate(() => localStorage.getItem('mira-link-demo-v1'))).toBeNull();
    }
    expect((await snapshot(admin.context.request)).state.orders).toHaveLength(1);
  } finally {
    await Promise.all([guest.context.close(), waiter.context.close(), admin.context.close()]);
  }
});

test('lost submission response and page reload replay the same command without a duplicate order', async ({ browser }) => {
  const guest = await device(browser, 'guest');
  const admin = await device(browser, 'admin');
  try {
    await command(admin.context.request, { type: 'reset' });
    await enterGuest(guest.page);
    await prepareOrder(guest.page);
    const commandIds: string[] = [];
    let committed = false;
    let finishFirstInterruption!: () => void;
    const firstInterruption = new Promise<void>(resolve => { finishFirstInterruption = resolve; });
    await guest.page.route(`**${commandPath}`, async route => {
      const body = route.request().postDataJSON();
      if (body.command?.type !== 'submitOrder') return route.continue();
      commandIds.push(body.commandId);
      if (!committed) {
        try {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          committed = true;
          await route.abort('failed');
        } finally {
          finishFirstInterruption();
        }
        return;
      }
      return route.abort('failed');
    });
    await guest.page.getByRole('button', { name: 'Оформить заказ', exact: true }).click();
    let interruptionTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        firstInterruption,
        new Promise<never>((_, reject) => {
          interruptionTimeout = setTimeout(() => reject(new Error('The first submission was not committed and interrupted')), 15_000);
        }),
      ]);
    } finally {
      clearTimeout(interruptionTimeout);
    }
    expect(committed).toBe(true);
    await expect.poll(async () => (await snapshot(admin.context.request)).state.orders.length).toBe(1);
    await guest.page.reload();
    await guest.page.unroute(`**${commandPath}`);
    await guest.page.reload();
    await synced(guest.page);
    await guest.page.getByRole('navigation', { name: 'Основные функции' })
      .getByRole('button', { name: 'Заказ', exact: true }).click();
    await expect(guest.page.getByText('Заказ отправлен', { exact: true }).first()).toBeVisible();
    const current = await snapshot(admin.context.request);
    expect(current.state.orders).toHaveLength(1);
    expect(current.state.guests).toHaveLength(1);
    expect(commandIds.length).toBeGreaterThan(0);
    expect(new Set(commandIds).size).toBe(1);
    expect(await guest.page.evaluate(() => localStorage.getItem('mira-link-demo-v1'))).toBeNull();
  } finally {
    await Promise.all([guest.context.close(), admin.context.close()]);
  }
});
