import { createClient } from '@supabase/supabase-js';

type ApiRequest = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
};
type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: Record<string, unknown>) => ApiResponse;
};
type CreateCashierPayload = { name?: unknown; email?: unknown; password?: unknown };

function fail(res: ApiResponse, status: number, error: string) {
  return res.status(status).json({ error });
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed');

  const authorization = req.headers.authorization;
  const match = typeof authorization === 'string' ? authorization.match(/^Bearer\s+(.+)$/i) : null;
  if (!match) return fail(res, 401, 'unauthorized');

  let payload: CreateCashierPayload;
  try {
    payload = typeof req.body === 'string' ? JSON.parse(req.body) as CreateCashierPayload : (req.body ?? {}) as CreateCashierPayload;
  } catch {
    return fail(res, 400, 'invalid_json');
  }

  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const password = typeof payload.password === 'string' ? payload.password : '';

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    console.error('Cashier creation is not configured: missing server Supabase environment variables.');
    return fail(res, 500, 'server_not_configured');
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(match[1]);
  if (authError || !authData.user) return fail(res, 401, 'unauthorized');

  const { data: caller, error: callerError } = await supabaseAdmin
    .from('staff_accounts')
    .select('role,is_active')
    .eq('user_id', authData.user.id)
    .maybeSingle();
  if (callerError) {
    console.error('Could not verify cashier creator role:', callerError);
    return fail(res, 500, 'owner_verification_failed');
  }
  if (caller?.role !== 'owner' || caller.is_active !== true) return fail(res, 403, 'owner_required');

  if (!name) return fail(res, 400, 'name_required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'invalid_email');
  if (password.length < 6) return fail(res, 400, 'weak_password');

  const { data: created, error: createError } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (createError || !created.user) {
    const message = createError?.message.toLowerCase() ?? '';
    const duplicate = createError?.code === 'email_exists'
      || message.includes('already registered')
      || message.includes('already exists')
      || message.includes('duplicate');
    if (duplicate) return fail(res, 409, 'email_exists');
    console.error('Supabase Auth cashier creation failed:', createError);
    return fail(res, 400, 'cashier_creation_failed');
  }

  const { error: staffError } = await supabaseAdmin.from('staff_accounts').upsert({
    user_id: created.user.id,
    email,
    role: 'cashier',
    display_name: name,
    is_active: true,
  }, { onConflict: 'user_id' });

  if (staffError) {
    console.error('Could not save cashier staff account; removing newly created Auth user:', staffError);
    const { error: rollbackError } = await supabaseAdmin.auth.admin.deleteUser(created.user.id);
    if (rollbackError) console.error('Could not roll back newly created Auth user:', rollbackError);
    return fail(res, 500, 'staff_account_creation_failed');
  }

  return res.status(201).json({ success: true, user_id: created.user.id });
}
