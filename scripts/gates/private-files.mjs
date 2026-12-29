import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const repository = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export function gateError(code) { const error = new Error(code); error.code = code; throw error; }
export async function privatePath(path, { createParent = false } = {}) {
  const target = resolve(path);
  if (target === repository || target.startsWith(`${repository}${sep}`)) gateError('private_path_required');
  if (createParent) await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const parent = await realpath(dirname(target));
  const canonical = resolve(parent, target.slice(dirname(target).length + 1));
  if (canonical === repository || canonical.startsWith(`${repository}${sep}`)) gateError('private_path_required');
  try { if ((await lstat(canonical)).isSymbolicLink()) gateError('private_symlink_rejected'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return canonical;
}
export async function readPrivateJSON(path, maximumBytes = 32 * 1024 ** 2) {
  const target = await privatePath(path), stat = await lstat(target);
  if (!stat.isFile() || stat.size > maximumBytes || (stat.mode & 0o077) !== 0) gateError('private_file_invalid');
  const bytes = await readFile(target);
  return { bytes, value: JSON.parse(bytes), path: target };
}
export async function writePrivateJSON(path, value) {
  const target = await privatePath(path, { createParent: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}
