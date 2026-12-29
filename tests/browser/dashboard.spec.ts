import { expect, test } from '@playwright/test';

test('saved grids, honest quality and table work at each viewport', async ({ page }) => {
  const providerRequests: string[] = [];
  page.on('request', request => { if (request.url().includes('dataforseo.com')) providerRequests.push(request.url()); });
  await page.goto('/');
  await expect(page.getByText('Synthetic preview', { exact: true })).toBeVisible();
  await expect(page.locator('.measurement-meta').filter({ hasText: 'Complete keyword grid' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Point \d+:/ })).toHaveCount(49);
  await page.getByRole('combobox', { name: 'Measurement', exact: true }).selectOption('current');
  await expect(page.locator('.measurement-meta').filter({ hasText: 'Partial keyword grid' })).toBeVisible();
  const missing = page.getByRole('button', { name: /^Point 0:/ });
  await missing.click();
  await expect(page.getByText('The request outcome could not be confirmed.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByRole('row')).toHaveCount(50);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(providerRequests).toEqual([]);
});

test('a failed refresh preserves saved results and expired login clears them', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.measurement-meta').filter({ hasText: 'Complete keyword grid' })).toBeVisible();
  await page.route('**/api/v1/**', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
  await page.getByRole('button', { name: 'Refresh saved observations', exact: true }).click();
  await expect(page.getByText('The latest refresh did not arrive.', { exact: true })).toBeVisible();
  await expect(page.locator('.measurement-meta').filter({ hasText: 'Complete keyword grid' })).toBeVisible();
  await page.unroute('**/api/v1/**');
  await page.route('**/api/v1/**', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }));
  await page.getByRole('button', { name: 'Refresh saved observations', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Sign in again' })).toBeVisible();
  await expect(page.locator('.measurement-meta').filter({ hasText: 'Complete keyword grid' })).toHaveCount(0);
});
