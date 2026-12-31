// Settings read back from storage.
import { getSettings, saveSettings } from '../src/storage';

test('project codes show until switched off, also for settings saved before there was a choice', async () => {
    const store: Record<string, unknown> = { settings: { workspace: 'https://waffle.zebu.work' } };
    vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ ...store }), set: async (v: object) => void Object.assign(store, v) } } });

    expect((await getSettings()).showCodes).toBe(true);
    await saveSettings({ showCodes: false });
    expect((await getSettings()).showCodes).toBe(false);
    vi.unstubAllGlobals();
});

test('uninvoiced hours and budgets show until switched off', async () => {
    const store: Record<string, unknown> = { settings: { workspace: 'https://waffle.zebu.work' } };
    vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ ...store }), set: async (v: object) => void Object.assign(store, v) } } });

    expect(await getSettings()).toMatchObject({ showUninvoiced: true, showAmounts: false, showBudgets: true });
    await saveSettings({ showUninvoiced: false, showBudgets: false });
    expect(await getSettings()).toMatchObject({ showUninvoiced: false, showBudgets: false });
    vi.unstubAllGlobals();
});
