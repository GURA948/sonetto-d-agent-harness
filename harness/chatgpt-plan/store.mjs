import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export function powershell(script, input) {
  const encoded = Buffer.from("$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8; "
    + script, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    input, encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  if (result.status !== 0) throw Error('Windows could not complete the local ChatGPT Plan operation.');
  return result.stdout.trim();
}

function windowsProtector() {
  function transform(operation, data) {
    const prefix = 'Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ';
    const script = prefix + '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::'
      + operation + '($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
    return Buffer.from(powershell(script, Buffer.from(data).toString('base64')), 'base64');
  }
  return { seal: data => transform('Protect', data), open: data => transform('Unprotect', data) };
}

export function localVault() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) throw Error('ChatGPT Plan requires the interactive Windows host.');
  const dir = join(process.env.LOCALAPPDATA, 'Sonetto', 'ChatGPTPlan');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  powershell(`
    $dir=[Console]::In.ReadToEnd()
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl=[IO.Directory]::GetAccessControl($dir,[Security.AccessControl.AccessControlSections]::Access)
    $acl.SetAccessRuleProtection($true,$false)
    foreach($old in @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]))) {
      $acl.RemoveAccessRuleSpecific($old)
    }
    $inherit=[Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,
      [Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
    [IO.Directory]::SetAccessControl($dir,$acl)
  `, dir);
  return new Vault(join(dir, 'accounts.sqlite'), windowsProtector());
}

export class Vault {
  constructor(path, protector) {
    this.path = path;
    this.protector = protector;
  }
  async transaction(change) {
    const db = new DatabaseSync(this.path, { timeout: 0 });
    const deadline = Date.now() + 45_000;
    try {
      for (;;) {
        try { db.exec('BEGIN IMMEDIATE'); break; }
        catch (error) {
          if ((error.errcode & 255) !== 5 || Date.now() >= deadline) throw error;
          await delay(40);
        }
      }
      db.exec('CREATE TABLE IF NOT EXISTS vault (id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL)');
      const row = db.prepare('SELECT payload FROM vault WHERE id=1').get();
      const state = row ? JSON.parse(this.protector.open(row.payload).toString('utf8'))
        : { host: 'urn:uuid:' + randomUUID(), active: null, accounts: {} };
      const before = row ? JSON.stringify(state) : null;
      const value = await change(state);
      const next = JSON.stringify(state);
      if (next !== before) db.prepare('INSERT OR REPLACE INTO vault VALUES(1,?)').run(this.protector.seal(Buffer.from(next)));
      db.exec('COMMIT');
      return value;
    } finally { db.close(); }
  }
}
