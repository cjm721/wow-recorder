import { execFile } from 'child_process';
import fs from 'fs';
import { RendererVideo } from '../main/types';
import { VideoCategory } from '../types/VideoCategory';

const WINDOWS_BATCH_SIZE = 200;
const LOOKUP_TIMEOUT_MS = 15000;

/**
 * Parse tab-delimited `<path>\t<owner>` output lines into a path->owner Map.
 */
export function parseOwnerLines(stdout: string): Map<string, string> {
  const owners = new Map<string, string>();
  const lines = stdout.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    const sep = line.indexOf('\t');
    if (sep <= 0) continue;

    const filePath = line.slice(0, sep);
    const owner = line.slice(sep + 1).trim();
    if (filePath && owner) {
      owners.set(filePath, owner);
    }
  }

  return owners;
}

function queryWindowsOwnersBatch(
  paths: string[],
): Promise<Map<string, string>> {
  if (paths.length === 0) {
    return Promise.resolve(new Map());
  }

  const script = String.raw`
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$t = [char]9
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

public static class WcrOwnerResolver {
  [DllImport("mpr.dll", CharSet = CharSet.Unicode)]
  private static extern int WNetGetConnection(string localName, StringBuilder remoteName, ref int length);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool LookupAccountSid(
    string lpSystemName,
    byte[] lpSid,
    StringBuilder lpName,
    ref int cchName,
    StringBuilder lpReferencedDomainName,
    ref int cchReferencedDomainName,
    out int peUse);

  private static readonly Dictionary<string, string> SidCache = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

  private static string ExtractUncServer(string target) {
    if (string.IsNullOrEmpty(target) || !target.StartsWith("\\\\")) return null;
    string trimmed = target.TrimStart('\\');
    int slash = trimmed.IndexOf('\\');
    if (slash > 0) {
      return "\\\\" + trimmed.Substring(0, slash);
    }
    return null;
  }

  public static string GetRemoteServer(string path) {
    if (string.IsNullOrEmpty(path)) return null;
    if (path.StartsWith("\\\\")) return ExtractUncServer(path);
    if (path.Length >= 2 && path[1] == ':') {
      string drive = path.Substring(0, 2);
      int len = 512;
      StringBuilder sb = new StringBuilder(len);
      int rc = WNetGetConnection(drive, sb, ref len);
      if (rc == 234) {
        sb = new StringBuilder(len);
        rc = WNetGetConnection(drive, sb, ref len);
      }
      if (rc == 0) {
        return ExtractUncServer(sb.ToString());
      }
    }
    return null;
  }

  private static string LookupSidOnSystem(string server, SecurityIdentifier sid) {
    byte[] sidBytes = new byte[sid.BinaryLength];
    sid.GetBinaryForm(sidBytes, 0);
    int nameLen = 256;
    int domLen = 256;
    StringBuilder name = new StringBuilder(nameLen);
    StringBuilder dom = new StringBuilder(domLen);
    int use;
    bool ok = LookupAccountSid(server, sidBytes, name, ref nameLen, dom, ref domLen, out use);
    if (!ok && Marshal.GetLastWin32Error() == 122) {
      name = new StringBuilder(nameLen);
      dom = new StringBuilder(domLen);
      ok = LookupAccountSid(server, sidBytes, name, ref nameLen, dom, ref domLen, out use);
    }
    if (!ok) return null;
    string d = dom.ToString();
    string n = name.ToString();
    if (!string.IsNullOrEmpty(d) && !string.IsNullOrEmpty(n)) return d + "\\" + n;
    return !string.IsNullOrEmpty(n) ? n : null;
  }

  private static string LookupProfileListName(string sidValue) {
    try {
      using (RegistryKey key = Registry.LocalMachine.OpenSubKey("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\" + sidValue)) {
        if (key == null) return null;
        string profilePath = key.GetValue("ProfileImagePath") as string;
        if (string.IsNullOrEmpty(profilePath)) return null;
        string leaf = Path.GetFileName(profilePath.TrimEnd('\\'));
        return string.IsNullOrEmpty(leaf) ? null : leaf;
      }
    } catch {
      return null;
    }
  }

  public static string Resolve(string path) {
    FileSecurity sec = File.GetAccessControl(path, AccessControlSections.Owner);
    SecurityIdentifier sid = sec.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
    if (sid == null) return null;

    string server = GetRemoteServer(path);
    string cacheKey = (server ?? "") + "|" + sid.Value;
    string cached;
    if (SidCache.TryGetValue(cacheKey, out cached)) {
      return cached;
    }

    string resolved = null;
    try {
      NTAccount nt = sid.Translate(typeof(NTAccount)) as NTAccount;
      if (nt != null && !string.IsNullOrEmpty(nt.Value)) {
        resolved = nt.Value;
      }
    } catch {
    }

    if (string.IsNullOrEmpty(resolved) && !string.IsNullOrEmpty(server)) {
      resolved = LookupSidOnSystem(server, sid);
    }

    if (string.IsNullOrEmpty(resolved)) {
      resolved = LookupProfileListName(sid.Value);
    }

    if (string.IsNullOrEmpty(resolved)) {
      resolved = sid.Value;
    }

    SidCache[cacheKey] = resolved;
    return resolved;
  }
}
"@
$shell = $null
$ownerCol = -1
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $p = $line.TrimEnd([char]13)
  if (-not $p) { continue }
  try {
    $owner = [WcrOwnerResolver]::Resolve($p)
    if ($owner -and $owner.StartsWith('S-1-')) {
      try {
        if ($null -eq $shell) {
          $shell = New-Object -ComObject Shell.Application
        }
        $dir = [System.IO.Path]::GetDirectoryName($p)
        $leaf = [System.IO.Path]::GetFileName($p)
        $ns = $shell.NameSpace($dir)
        if ($ns) {
          if ($ownerCol -lt 0) {
            for ($i = 0; $i -le 320; $i++) {
              if ($ns.GetDetailsOf($null, $i) -eq 'Owner') {
                $ownerCol = $i
                break
              }
            }
          }
          if ($ownerCol -ge 0) {
            $item = $ns.ParseName($leaf)
            if ($item) {
              $shellOwner = $ns.GetDetailsOf($item, $ownerCol)
              if ($shellOwner -and -not $shellOwner.StartsWith('S-1-')) {
                $owner = $shellOwner
              }
            }
          }
        }
      } catch {
      }
    }
    if ($owner) {
      [Console]::Out.WriteLine("$p$t$owner")
    }
  } catch {
  }
}
exit 0
`;

  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  return new Promise((resolve) => {
    const child = execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-NoLogo',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded,
      ],
      {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        timeout: LOOKUP_TIMEOUT_MS,
      },
      (err, stdout) => {
        if (err) {
          console.warn(
            '[FileOwner] Failed querying Windows file owners:',
            String(err),
          );
          resolve(parseOwnerLines(stdout || ''));
          return;
        }

        resolve(parseOwnerLines(stdout || ''));
      },
    );

    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.write(`${paths.join('\n')}\n`, 'utf8');
      child.stdin.end();
    }
  });
}

function resolvePosixUidName(uid: number): Promise<string> {
  return new Promise((resolve) => {
    execFile('id', ['-nu', String(uid)], { timeout: 5000 }, (err, stdout) => {
      const name = (stdout || '').trim();
      resolve(!err && name ? name : String(uid));
    });
  });
}

async function queryPosixOwners(paths: string[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  const uidNameCache = new Map<number, string>();

  await Promise.all(
    paths.map(async (filePath) => {
      try {
        const stat = await fs.promises.stat(filePath);
        let name = uidNameCache.get(stat.uid);
        if (!name) {
          name = await resolvePosixUidName(stat.uid);
          uidNameCache.set(stat.uid, name);
        }
        owners.set(filePath, name);
      } catch {
        // Ignore missing/unreadable files.
      }
    }),
  );

  return owners;
}

/**
 * Resolve the OS file owner from file permissions (Windows ACL owner with
 * remote SMB server SID translation, or POSIX UID username) for a list of
 * file paths, returning a Map of path -> owner.
 */
export async function getFileOwners(
  filePaths: string[],
): Promise<Map<string, string>> {
  const uniquePaths = Array.from(new Set(filePaths.filter(Boolean)));
  if (uniquePaths.length === 0) {
    return new Map();
  }

  if (process.platform !== 'win32') {
    return queryPosixOwners(uniquePaths);
  }

  const combined = new Map<string, string>();
  for (let i = 0; i < uniquePaths.length; i += WINDOWS_BATCH_SIZE) {
    const batch = uniquePaths.slice(i, i + WINDOWS_BATCH_SIZE);
    const batchResult = await queryWindowsOwnersBatch(batch);
    batchResult.forEach((owner, filePath) => combined.set(filePath, owner));
  }

  return combined;
}

/**
 * Populate `fileOwner` on Manual recordings from their underlying file
 * permissions so Raid/M+/Arena/BG refreshes incur zero extra I/O.
 */
export async function populateManualFileOwners(
  videos: RendererVideo[],
): Promise<void> {
  const manualVideos = videos.filter(
    (video) => video.category === VideoCategory.Manual,
  );
  if (manualVideos.length === 0) {
    return;
  }

  const owners = await getFileOwners(
    manualVideos.map((video) => video.videoSource),
  );

  manualVideos.forEach((video) => {
    const owner = owners.get(video.videoSource);
    if (owner) {
      video.fileOwner = owner;
    }
  });
}
