// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configure } from './runtime/options.js';

configure({ activitiesDataSource: 'http', apiBaseUrl: '/api' }, { storagePrefix: 'react-operator-updates' });
const { createServices } = await import('./runtime/platform');
const { OperatorUpdateService } = await import('@shared/core/base/services/operator/operator-update.service');
const { default: Operator } = await import('./Operator');

const progress = { phase: 'IDLE', percent: 0, bytesDownloaded: 0, bytesTotal: 0, message: null };
const update = { currentVersion: '1.5.0', availableVersion: '1.6.0', updateAvailable: true, progress };
let services, host, root, load, apply, rollback, reload;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  services = createServices();
  load = vi.spyOn(OperatorUpdateService.prototype, 'loadDeploymentUpdate').mockResolvedValue(update);
  apply = vi.spyOn(OperatorUpdateService.prototype, 'applyDeploymentUpdate');
  rollback = vi.spyOn(OperatorUpdateService.prototype, 'rollbackDeploymentUpdate');
  reload = vi.spyOn(services.pwa, 'reloadAfterDeploymentChange').mockResolvedValue();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  services.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<Operator services={services} panel="updates" t={key => key}/>));
const action = name => host.querySelector('[data-guide-field="operator-' + name + '-update"]');
const click = name => act(async () => action(name).click());

it('shows versions, download progress and the formatted timestamp before replacing progress with a failure', async () => {
  const operation = Promise.withResolvers();
  let report;
  apply.mockImplementation(onProgress => { report = onProgress; return operation.promise; });
  const lastUpdatedAt = '2026-07-28T18:40:00.000Z';
  load.mockResolvedValueOnce({ ...update, lastUpdatedAt });
  await render();
  expect(host.textContent).toContain(update.currentVersion);
  expect(host.textContent).toContain(update.availableVersion);
  expect(host.querySelector('small').textContent).toContain(services.i18n.formatLocalDateTime(lastUpdatedAt));
  expect(host.querySelector('progress')).toBeNull();
  expect(action('rollback')).toBeNull();
  await click('apply');
  act(() => report({ ...progress, phase: 'DOWNLOADING', percent: 25, bytesDownloaded: 1024, bytesTotal: 4096 }));
  expect(host.querySelector('progress').value).toBe(25);
  expect(host.querySelector('progress').getAttribute('aria-label')).toBe('operator.update.phase.downloading');
  expect(host.textContent).toMatch(/1 KB\s*\/\s*4 KB/);
  expect(action('apply').disabled).toBe(true);
  expect(action('refresh').disabled).toBe(true);
  await click('apply');
  expect(apply).toHaveBeenCalledOnce();
  await act(async () => operation.resolve({
    ...update, progress: { ...progress, phase: 'FAILED', message: 'operator.update.error.failed' }
  }));
  expect(host.querySelector('small')).toBeNull();
  expect(host.querySelector('progress')).toBeNull();
  expect(host.querySelector('[role=alert]').textContent).toBe('operator.update.error.failed');
  expect(action('refresh').disabled).toBe(false);
  expect(action('rollback').disabled).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

it('guards actions while loading and lets the operator refresh after a failed check', async () => {
  const check = Promise.withResolvers();
  load.mockReturnValueOnce(check.promise);
  await render();
  expect(action('refresh').disabled).toBe(true);
  expect(action('apply').disabled).toBe(true);
  await act(async () => check.reject(new Error('Update service unavailable')));
  expect(host.querySelector('[role=alert]').textContent).toContain('Update service unavailable');
  load.mockResolvedValueOnce({ ...update, updateAvailable: false });
  await click('refresh');
  expect(load).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(action('refresh').disabled).toBe(false);
  expect(action('apply')).toBeNull();
  expect(action('rollback')).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});

it('displays the actual rollback target and reloads only when the operation completes', async () => {
  const operation = Promise.withResolvers();
  load.mockResolvedValueOnce({ ...update, rollback: { targetVersion: '1.4.0' } });
  rollback.mockImplementation(report => {
    report({ ...progress, phase: 'VERIFYING_IMAGES', percent: 82 });
    return operation.promise;
  });
  await render();
  await click('rollback');
  expect(host.textContent).toContain('1.4.0');
  expect(host.textContent).not.toContain('1.6.0');
  expect(host.querySelector('progress').value).toBe(82);
  expect(host.textContent).not.toContain('0 B');
  expect(action('rollback').disabled).toBe(true);
  expect(reload).not.toHaveBeenCalled();
  await act(async () => operation.resolve({
    ...update, currentVersion: '1.4.0', progress: { ...progress, phase: 'COMPLETED', percent: 100 }
  }));
  expect(reload).toHaveBeenCalledOnce();
  expect(host.querySelector('progress').value).toBe(100);
  expect(host.querySelector('strong').textContent).toBe('1.4.0');
});

it('shows the running phase message and falls back to a safe error if a failed update has no message', async () => {
  load.mockResolvedValueOnce({ ...update, progress: { ...progress, phase: 'FAILED' } })
    .mockResolvedValueOnce({ ...update, progress: { ...progress, phase: 'DOWNLOADING', message: 'download.pending' } });
  await render();
  expect(host.querySelector('[role=alert]').textContent).toBe('operator.update.error.failed');
  await click('refresh');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('[role=status]').textContent).toContain('download.pending');
  expect(action('refresh').disabled).toBe(true);
  expect(action('apply').disabled).toBe(true);
});
