export const USAGE = [
  'Usage:',
  '  neusym-tui <workspace-dir> [--tenant <id>] [--watch] [--env-file <path>]',
  '      Opens the workspace and a private server on 127.0.0.1 (a one-time token, never printed), then the UI.',
  '  neusym-tui --url <server-url> [--token <token>] [--env-file <path>]',
  '      Attaches to a running @neusym/server. The token is read from NEUSYM_OPERATOR_TOKEN unless --token is given',
  '      (a --token on the command line is visible to other users in the process list).',
  '',
  'Options:',
  '  --tenant <id>     tenant the private server acts for (default: NEUSYM_TENANT_ID or "default")',
  '  --watch           run the private server\'s worker loop so queued tasks are picked up',
  '  --env-file <path> where environment presets are kept (default: ~/.neusym/tui/environments.json)',
  '  -h, --help        this text',
].join('\n');

export type TuiArgs =
  | { readonly kind: 'embedded'; readonly dir: string; readonly tenantId: string; readonly watch: boolean; readonly envFile?: string }
  | { readonly kind: 'remote'; readonly url: string; readonly token: string; readonly envFile?: string }
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string };

/** Reads the command line. `env` supplies `NEUSYM_OPERATOR_TOKEN` and `NEUSYM_TENANT_ID`. */
export function parseTuiArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): TuiArgs {
  let dir: string | undefined;
  let url: string | undefined;
  let token: string | undefined;
  let tenant: string | undefined;
  let envFile: string | undefined;
  let watch = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string | undefined => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return undefined;
      i++;
      return v;
    };
    if (a === '-h' || a === '--help') return { kind: 'help' };
    if (a === '--watch') watch = true;
    else if (a === '--url' || a === '--token' || a === '--tenant' || a === '--env-file') {
      const v = value();
      if (v === undefined) return { kind: 'error', message: `${a} needs a value.` };
      if (a === '--url') url = v;
      else if (a === '--token') token = v;
      else if (a === '--tenant') tenant = v;
      else envFile = v;
    } else if (a.startsWith('-')) return { kind: 'error', message: `Unknown option ${a}.` };
    else if (dir === undefined) dir = a;
    else return { kind: 'error', message: `Unexpected argument "${a}".` };
  }
  const file = envFile !== undefined ? { envFile } : {};
  if (url !== undefined && dir !== undefined) return { kind: 'error', message: 'Give either a workspace directory or --url, not both.' };
  if (url !== undefined) {
    if (!/^https?:\/\//i.test(url)) return { kind: 'error', message: '--url must start with http:// or https://.' };
    const t = (token ?? env.NEUSYM_OPERATOR_TOKEN ?? '').trim();
    if (t.length === 0) return { kind: 'error', message: 'No token: set NEUSYM_OPERATOR_TOKEN (or pass --token).' };
    return { kind: 'remote', url, token: t, ...file };
  }
  if (dir === undefined) return { kind: 'error', message: 'Give a workspace directory or --url.' };
  return { kind: 'embedded', dir, tenantId: (tenant ?? env.NEUSYM_TENANT_ID ?? 'default').trim() || 'default', watch, ...file };
}
