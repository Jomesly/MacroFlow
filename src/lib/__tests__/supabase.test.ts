import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_URL = process.env.SUPABASE_URL;
const ORIGINAL_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

afterEach(() => {
  vi.resetModules();
  if (ORIGINAL_URL === undefined) delete process.env.SUPABASE_URL;
  else process.env.SUPABASE_URL = ORIGINAL_URL;
  if (ORIGINAL_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = ORIGINAL_KEY;
});

describe('supabase server client lazy initialization', () => {
  it('can be imported when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are unset', async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    vi.resetModules();

    const mod = await import('../supabase');
    expect(mod.supabase).toBeDefined();
  });

  it('throws on first property access when credentials are missing (fail-closed)', async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    vi.resetModules();

    const { supabase } = await import('../supabase');
    expect(() => supabase.from('trades')).toThrow('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.');
  });

  it('initializes lazily once credentials are provided', async () => {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
    vi.resetModules();

    const { supabase } = await import('../supabase');
    expect(typeof supabase.from).toBe('function');
    expect(typeof supabase.rpc).toBe('function');
    expect(supabase.auth).toBeDefined();
  });
});
