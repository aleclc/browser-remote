import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import {
  UPLOAD_PATH_BLOCKED_CODE,
  loadLocalFilesForUpload,
  validateUploadFilePath,
} from '@browser-remote/hub';
import { readFdBounded } from '../packages/hub/src/file-loader.js';

function expectBlocked(fn: () => unknown, pattern?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  const err = caught as Error & { code?: string };
  expect(err.code).toBe(UPLOAD_PATH_BLOCKED_CODE);
  if (pattern) {
    expect(err.message).toMatch(pattern);
  }
}

describe('Upload File Loader Security Hardening', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'brem-upload-sec-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
    delete process.env.BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS;
  });

  it('allows legitimate normal visible files, middle-dot names, empty files, relative paths, and valid symlinks', () => {
    const imgPath = join(workDir, 'Screenshot 2026-01-15 at 10.00.00.png');
    const cjkPath = join(workDir, '报告 v1.2.3.pdf');
    const emptyPath = join(workDir, 'empty.txt');
    const pubCertPath = join(workDir, 'server.crt');
    const pubKeyPath = join(workDir, 'id_rsa.pub');

    writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));
    writeFileSync(cjkPath, Buffer.from('%PDF-1.7'));
    writeFileSync(emptyPath, Buffer.alloc(0));
    writeFileSync(pubCertPath, 'PUBLIC-CERT');
    writeFileSync(pubKeyPath, 'ssh-rsa AAAA');

    const linkPath = join(workDir, 'alias-photo.png');
    symlinkSync(imgPath, linkPath);

    const res = loadLocalFilesForUpload([imgPath, cjkPath, emptyPath, pubCertPath, pubKeyPath, linkPath]);
    expect(res.resolvedPaths).toHaveLength(6);
    expect(res.resolvedPaths[0]).toBe(realpathSync(imgPath));
    // Valid symlink resolves to canonical realpath
    expect(res.resolvedPaths[5]).toBe(realpathSync(imgPath));
    expect(res.uploadedFiles).toHaveLength(6);
    expect(res.uploadedFiles[0]).toMatchObject({
      name: 'Screenshot 2026-01-15 at 10.00.00.png',
      mimeType: 'image/png',
      size: 4,
    });
    expect(res.uploadedFiles[2]).toMatchObject({
      name: 'empty.txt',
      mimeType: 'text/plain',
      base64: '',
      size: 0,
    });

    // Relative path to a visible file works cleanly
    const relPath = relative(process.cwd(), imgPath);
    const relRes = loadLocalFilesForUpload([relPath]);
    expect(relRes.resolvedPaths).toEqual([realpathSync(imgPath)]);
    expect(relRes.uploadedFiles).toHaveLength(1);
  });

  it('blocks dot-prefixed hidden files and hidden directories (including non-existent paths without existence oracle)', () => {
    const dotEnv = join(workDir, '.env');
    const dotEnvLocal = join(workDir, '.env.local');
    const dsStore = join(workDir, '.DS_Store');
    const appleDouble = join(workDir, '._photo.png');
    const doubleDotFile = join(workDir, '..hidden.txt');
    const hiddenDir = join(workDir, '.ssh');
    const nestedHiddenDir = join(workDir, 'project', '.git');
    const deepHiddenFile = join(nestedHiddenDir, 'config');

    mkdirSync(hiddenDir, { recursive: true });
    mkdirSync(nestedHiddenDir, { recursive: true });
    writeFileSync(dotEnv, 'SECRET=1');
    writeFileSync(dotEnvLocal, 'SECRET=2');
    writeFileSync(dsStore, 'ds');
    writeFileSync(appleDouble, 'ad');
    writeFileSync(doubleDotFile, 'dd');
    writeFileSync(join(hiddenDir, 'id_rsa'), 'PRIVATE');
    writeFileSync(join(hiddenDir, 'notes.txt'), 'notes');
    writeFileSync(deepHiddenFile, '[core]');

    for (const blocked of [
      dotEnv,
      dotEnvLocal,
      dsStore,
      appleDouble,
      doubleDotFile,
      join(hiddenDir, 'id_rsa'),
      join(hiddenDir, 'notes.txt'),
      deepHiddenFile,
      // Non-existent hidden paths must STILL throw UPLOAD_PATH_BLOCKED (no existence oracle)
      join(workDir, '.nonexistent-secret'),
      join(workDir, '.aws', 'credentials'),
      '~/.ssh/id_rsa',
      '~/.browser-remote/auth.json',
      '~/.zshrc',
      // Traversal into dot-file
      join(workDir, 'project', '..', '.env'),
    ]) {
      expectBlocked(() => loadLocalFilesForUpload([blocked]), /hidden dot-prefixed/i);
    }
  });

  it('blocks symlink escapes to dot-files, dot-directories, sensitive system paths, Hub state files, and private keys', () => {
    const visibleFile = join(workDir, 'public.txt');
    const dotEnv = join(workDir, '.env');
    const hiddenDir = join(workDir, '.secret-dir');
    const hiddenChild = join(hiddenDir, 'normal.txt');
    const pemFile = join(workDir, 'tls.pem');
    const fakeHubDir = join(workDir, 'custom-hub-home');
    const fakeAuthJson = join(fakeHubDir, 'auth.json');

    mkdirSync(hiddenDir, { recursive: true });
    mkdirSync(fakeHubDir, { recursive: true });
    writeFileSync(visibleFile, 'hello');
    writeFileSync(dotEnv, 'API_KEY=123');
    writeFileSync(hiddenChild, 'top-secret');
    writeFileSync(pemFile, '-----BEGIN PRIVATE KEY-----');
    writeFileSync(fakeAuthJson, '{"apiToken":"secret"}');

    // 1. Visible symlink -> .env
    const symToDotFile = join(workDir, 'innocent-report.txt');
    symlinkSync(dotEnv, symToDotFile);
    expectBlocked(() => loadLocalFilesForUpload([symToDotFile]), /hidden dot-prefixed/i);

    // 2. Visible symlink -> file inside hidden .secret-dir
    const symToHiddenChild = join(workDir, 'export.txt');
    symlinkSync(hiddenChild, symToHiddenChild);
    expectBlocked(() => loadLocalFilesForUpload([symToHiddenChild]), /hidden dot-prefixed/i);

    // 3. Chained symlinks -> .env
    const hop1 = join(workDir, 'hop1.txt');
    const hop2 = join(workDir, 'hop2.txt');
    symlinkSync(dotEnv, hop2);
    symlinkSync(hop2, hop1);
    expectBlocked(() => loadLocalFilesForUpload([hop1]), /hidden dot-prefixed/i);

    // 4. Symlink inside hidden dir -> visible file (lexical hidden dir blocked before stat)
    const symInHiddenDir = join(hiddenDir, 'link-to-public.txt');
    symlinkSync(visibleFile, symInHiddenDir);
    expectBlocked(() => loadLocalFilesForUpload([symInHiddenDir]), /hidden dot-prefixed/i);

    // 5. Visible symlink -> .pem private key
    const symToPem = join(workDir, 'notes.txt');
    symlinkSync(pemFile, symToPem);
    expectBlocked(() => loadLocalFilesForUpload([symToPem]), /sensitive key\/credential/i);

    // 6. Visible symlink -> Hub auth.json in custom non-dot hubHomeDir
    const symToAuth = join(workDir, 'profile.json');
    symlinkSync(fakeAuthJson, symToAuth);
    expectBlocked(
      () => loadLocalFilesForUpload([symToAuth], { hubHomeDir: fakeHubDir }),
      /internal state file/i,
    );

    // 7. Visible symlink -> /etc/hosts (POSIX)
    if (process.platform !== 'win32') {
      const symToEtc = join(workDir, 'hosts-copy.txt');
      symlinkSync('/etc/hosts', symToEtc);
      expectBlocked(() => loadLocalFilesForUpload([symToEtc]), /system|\/private/i);
    }

    // 8. Broken / dangling symlink -> normal missing file gives "not found",
    //    while dangling symlink -> hidden dot-file gives UPLOAD_PATH_BLOCKED (no existence oracle)
    const dangling = join(workDir, 'broken-link.txt');
    symlinkSync(join(workDir, 'does-not-exist.txt'), dangling);
    expect(() => loadLocalFilesForUpload([dangling])).toThrow(/Upload file not found/i);

    const danglingToDot = join(workDir, 'broken-to-env.txt');
    symlinkSync(join(workDir, '.missing-env'), danglingToDot);
    expectBlocked(() => loadLocalFilesForUpload([danglingToDot]), /hidden dot-prefixed/i);

    // 9. Symlinked directory -> hidden dir: BOTH existing and missing children return UPLOAD_PATH_BLOCKED
    const dirLinkToHidden = join(workDir, 'visible-link-dir');
    symlinkSync(hiddenDir, dirLinkToHidden);
    expectBlocked(() => loadLocalFilesForUpload([join(dirLinkToHidden, 'normal.txt')]), /hidden dot-prefixed/i);
    expectBlocked(() => loadLocalFilesForUpload([join(dirLinkToHidden, 'missing-probe.txt')]), /hidden dot-prefixed/i);

    // 10. Symlink loop (ELOOP) -> cleanly blocked
    const loopA = join(workDir, 'loop-a.txt');
    const loopB = join(workDir, 'loop-b.txt');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expectBlocked(() => loadLocalFilesForUpload([loopA]), /symlink loop/i);

    // 11. macOS /Volumes/<boot>/Users/.../Library missing file existence oracle -> UPLOAD_PATH_BLOCKED
    if (process.platform === 'darwin') {
      expectBlocked(
        () =>
          loadLocalFilesForUpload([
            '/Volumes/Macintosh HD/Users/alice/Library/Keychains/definitely-missing-probe',
          ]),
        /user Library/i,
      );
    }
  });

  it('blocks sensitive macOS, Linux, and Windows system/user directories without false positives on sibling or cloud-drive paths', () => {
    // macOS (darwin) policy checks
    const darwinOpts = { platform: 'darwin' as const, homeDir: '/Users/alice' };
    for (const blocked of [
      '/etc/passwd',
      '/ETC/PASSWD',
      '/private/etc/hosts',
      '/Private/Var/db/dslocal/nodes/Default/users/alice.plist',
      '/var/log/system.log',
      '/var/db/test',
      '/System/Library/CoreServices/SystemVersion.plist',
      '/System/Volumes/Data/Users/alice/Desktop/photo.png',
      '/Library/Keychains/System.keychain',
      '/dev/zero',
      '/cores/core.123',
      '~/Library/Keychains/login.keychain-db',
      '/Users/alice/library/Application Support/Google/Chrome/Default/Cookies',
      '/Users/alice/Library/Messages/chat.db',
      '/Users/alice/Library/Preferences/com.apple.finder.plist',
      '/Users/alice/Library/Mobile Documents/iCloud~com~agilebits~onepassword/vault.data',
      '/Users/otheruser/Library/Keychains/login.keychain-db',
      '/Users/alice/Library/CloudStorage/GoogleDrive/.env',
      '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/.DS_Store',
      '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/private.pem',
    ]) {
      expectBlocked(() => validateUploadFilePath(blocked, darwinOpts));
    }

    // Allowed macOS paths (no false positives)
    for (const allowed of [
      '/Users/alice/Desktop/photo.png',
      '/Users/alice/Downloads/report.pdf',
      '/Users/alice/LibraryBooks/novel.pdf',
      '/etcetera/file.txt',
      '/tmp/screenshot.webp',
      '/private/tmp/screenshot.webp',
      '/var/tmp/export.csv',
      '/var/folders/bc/abc/T/avatar.png',
      '/private/var/folders/bc/abc/T/avatar.png',
      '/Users/alice/Library/CloudStorage/GoogleDrive-alice/My Drive/slides.pdf',
      '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/resume.pdf',
    ]) {
      expect(() => validateUploadFilePath(allowed, darwinOpts)).not.toThrow();
    }

    // Linux policy checks
    const linuxOpts = { platform: 'linux' as const, homeDir: '/home/alice' };
    expectBlocked(() => validateUploadFilePath('/etc/shadow', linuxOpts));
    expectBlocked(() => validateUploadFilePath('/proc/self/environ', linuxOpts));
    expectBlocked(() => validateUploadFilePath('/home/alice/.ssh/id_rsa', linuxOpts));
    expectBlocked(() => validateUploadFilePath('/var/log/auth.log', linuxOpts));
    expect(() => validateUploadFilePath('/var/www/site/logo.png', linuxOpts)).not.toThrow();
    expect(() => validateUploadFilePath('/home/alice/Documents/invoice.pdf', linuxOpts)).not.toThrow();

    // Windows policy checks (including root-relative, alternate drive, other user AppData, ADS, leading-space UNC)
    const winOpts = { platform: 'win32' as const, homeDir: 'C:\\Users\\alice' };
    expectBlocked(() => validateUploadFilePath('C:\\Windows\\System32\\drivers\\etc\\hosts', winOpts));
    expectBlocked(() => validateUploadFilePath('\\Windows\\System32\\drivers\\etc\\hosts', winOpts));
    expectBlocked(() => validateUploadFilePath('/Windows/System32/drivers/etc/hosts', winOpts));
    expectBlocked(() => validateUploadFilePath('D:\\ProgramData\\secret.txt', winOpts));
    expectBlocked(() => validateUploadFilePath('C:\\Users\\alice\\AppData\\Roaming\\secret.txt', winOpts));
    expectBlocked(() => validateUploadFilePath('C:\\Users\\otheruser\\AppData\\Roaming\\secret.txt', winOpts));
    expectBlocked(() => validateUploadFilePath('D:\\Users\\alice\\AppData\\Roaming\\secret.txt', winOpts));
    expectBlocked(() => validateUploadFilePath('C:\\Users\\alice\\.ssh\\id_rsa', winOpts));
    expectBlocked(() => validateUploadFilePath('\\\\evil-server\\share\\file.txt', winOpts));
    expectBlocked(() => validateUploadFilePath('  \\\\evil-server\\share\\file.txt', winOpts));
    expectBlocked(() => validateUploadFilePath('C:\\Users\\alice\\Desktop\\server.pem:$DATA', winOpts));
    expectBlocked(() => validateUploadFilePath('C:\\Users\\alice\\Desktop\\file.txt:Zone.Identifier', winOpts));
    expect(() => validateUploadFilePath('C:\\Users\\alice\\AppData\\Local\\Temp\\ok.png', winOpts)).not.toThrow();
    expect(() => validateUploadFilePath('C:\\Users\\alice\\Desktop\\photo.png', winOpts)).not.toThrow();
  });

  it('blocks sensitive credential basenames, key extensions, vault bundles, dotenv variants, and Hub state files (including atomic temp writes)', () => {
    const darwinOpts = {
      platform: 'darwin' as const,
      homeDir: '/Users/alice',
      hubHomeDir: '/tmp/custom-brem-home',
    };

    for (const blocked of [
      '/Users/alice/Downloads/id_rsa',
      '/Users/alice/Downloads/id_ed25519',
      '/Users/alice/Downloads/id_ed25519_sk',
      '/Users/alice/Downloads/id_ecdsa_sk',
      '/Users/alice/Downloads/authorized_keys',
      '/Users/alice/Downloads/known_hosts',
      '/Users/alice/Downloads/_netrc',
      '/Users/alice/Downloads/htpasswd',
      '/Users/alice/Downloads/key4.db',
      '/Users/alice/Downloads/cookies.sqlite',
      '/Users/alice/Downloads/server.pem',
      '/Users/alice/Downloads/SERVER.PEM',
      '/Users/alice/Downloads/private.key',
      '/Users/alice/Downloads/cert.p12',
      '/Users/alice/Downloads/cert.pfx',
      '/Users/alice/Downloads/store.jks',
      '/Users/alice/Downloads/vault.kdbx',
      '/Users/alice/Downloads/login.keychain-db',
      '/Users/alice/Downloads/putty.ppk',
      '/Users/alice/Downloads/vpn.ovpn',
      '/Users/alice/Downloads/AuthKey.p8',
      '/Users/alice/Downloads/production.env',
      '/Users/alice/Documents/app.env.local',
      '/Users/alice/Documents/service.env.production',
      '/Users/alice/Dropbox/1Password.opvault/default/profile.js',
      '/Users/alice/Dropbox/1Password.agilekeychain/data/default/encryptionKeys.js',
      '/tmp/custom-brem-home/auth.json',
      '/tmp/custom-brem-home/trusted-profiles.json',
      '/tmp/custom-brem-home/hub.json',
      '/tmp/custom-brem-home/hub.sock',
      '/tmp/custom-brem-home/auth.json.1234.tmp',
      '/tmp/custom-brem-home/trusted-profiles.json.5678.tmp',
      '/tmp/custom-brem-home/hub.json.9999.tmp',
    ]) {
      expectBlocked(() => validateUploadFilePath(blocked, darwinOpts));
    }

    // Sibling normal file inside non-hidden hubHomeDir still allowed
    expect(() => validateUploadFilePath('/tmp/custom-brem-home/avatar.png', darwinOpts)).not.toThrow();
  });

  it('blocks macOS Finder/chflags UF_HIDDEN files, folders, hidden symlinks, and missing probes inside hidden folders', () => {
    if (process.platform !== 'darwin') return;

    const visibleFile = join(workDir, 'normal.txt');
    const hiddenFlagFile = join(workDir, 'secret-flag.txt');
    const hiddenFlagDir = join(workDir, 'SecretHiddenFolder');
    const insideHiddenFlagDir = join(hiddenFlagDir, 'notes.txt');
    const visibleSymToHiddenFlag = join(workDir, 'alias-to-hidden-flag.txt');
    const hiddenFlagSymToVisible = join(workDir, 'hidden-symlink.txt');

    mkdirSync(hiddenFlagDir, { recursive: true });
    writeFileSync(visibleFile, 'visible');
    writeFileSync(hiddenFlagFile, 'secret-file');
    writeFileSync(insideHiddenFlagDir, 'secret-in-folder');
    symlinkSync(hiddenFlagFile, visibleSymToHiddenFlag);
    symlinkSync(visibleFile, hiddenFlagSymToVisible);

    execFileSync('chflags', ['hidden', hiddenFlagFile]);
    execFileSync('chflags', ['hidden', hiddenFlagDir]);
    execFileSync('chflags', ['-h', 'hidden', hiddenFlagSymToVisible]);

    // Visible file in tmpdir (/var/folders/.../T -> /private/var/folders/...) still succeeds
    expect(loadLocalFilesForUpload([visibleFile]).resolvedPaths).toEqual([realpathSync(visibleFile)]);

    // All UF_HIDDEN variants are blocked
    expectBlocked(() => loadLocalFilesForUpload([hiddenFlagFile]), /UF_HIDDEN/i);
    expectBlocked(() => loadLocalFilesForUpload([insideHiddenFlagDir]), /UF_HIDDEN/i);
    expectBlocked(() => loadLocalFilesForUpload([visibleSymToHiddenFlag]), /UF_HIDDEN/i);
    expectBlocked(() => loadLocalFilesForUpload([hiddenFlagSymToVisible]), /UF_HIDDEN/i);
    // Missing file inside UF_HIDDEN folder also blocked (no existence oracle)
    expectBlocked(
      () => loadLocalFilesForUpload([join(hiddenFlagDir, 'missing-probe.txt')]),
      /UF_HIDDEN/i,
    );
  });

  it('enforces input syntax, atomicity, file count, inline size budget, L2 large-file path validation, and rejects directories/FIFOs without hanging', () => {
    const validFile = join(workDir, 'ok.txt');
    const dotFile = join(workDir, '.env');
    writeFileSync(validFile, '1234567890'); // 10 bytes
    writeFileSync(dotFile, 'SECRET=1');

    // Empty array & malformed paths
    expect(() => loadLocalFilesForUpload([])).toThrow(/at least one/i);
    expectBlocked(() => loadLocalFilesForUpload(['']));
    expectBlocked(() => loadLocalFilesForUpload(['   ']));
    expectBlocked(() => loadLocalFilesForUpload([`${validFile}\0.png`]), /NUL byte/i);
    expectBlocked(() => loadLocalFilesForUpload([`file://${validFile}`]), /file:\/\//i);

    // Atomicity: mixing valid + blocked file rejects entire upload
    expectBlocked(() => loadLocalFilesForUpload([validFile, dotFile]));

    // Max file count limit
    expectBlocked(
      () => loadLocalFilesForUpload([validFile, validFile, validFile], { maxFiles: 2 }),
      /too many files/i,
    );

    // Combined inline size budget
    expectBlocked(
      () =>
        loadLocalFilesForUpload([validFile, validFile], {
          maxInlineBytesPerFile: 10,
          maxTotalInlineBytes: 15,
        }),
      /combined inline file size/i,
    );

    // Large file (> maxInlineBytesPerFile): skips inline bytes (for L2 CDP) while still returning validated realPath
    const largeRes = loadLocalFilesForUpload([validFile], { maxInlineBytesPerFile: 5 });
    expect(largeRes.resolvedPaths).toEqual([realpathSync(validFile)]);
    expect(largeRes.uploadedFiles).toEqual([]);
    // Explicit includeInlineBytes: false (L2 CDP mode) skips inline budget checks while still blocking hidden files
    const l2MultiRes = loadLocalFilesForUpload([validFile, validFile], {
      includeInlineBytes: false,
      maxInlineBytesPerFile: 5,
      maxTotalInlineBytes: 5,
    });
    expect(l2MultiRes.resolvedPaths).toEqual([realpathSync(validFile), realpathSync(validFile)]);
    expect(l2MultiRes.uploadedFiles).toEqual([]);
    expectBlocked(() =>
      loadLocalFilesForUpload([dotFile], { includeInlineBytes: false, maxInlineBytesPerFile: 1 }),
    );
    // Large hidden file is STILL blocked even when > maxInlineBytesPerFile
    expectBlocked(() => loadLocalFilesForUpload([dotFile], { maxInlineBytesPerFile: 1 }));

    // Directory rejected
    expect(() => loadLocalFilesForUpload([workDir])).toThrow(/not a regular file/i);

    // Named pipe (FIFO) on POSIX rejected immediately without hanging openSync
    if (process.platform !== 'win32') {
      const fifoPath = join(workDir, 'test-pipe.txt');
      execFileSync('mkfifo', [fifoPath]);
      expect(() => loadLocalFilesForUpload([fifoPath])).toThrow(/not a regular file/i);
    }
  });

  it('enforces optional allowedRoots and BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS without weakening hidden/sensitive deny rules', () => {
    const allowedDir = join(workDir, 'uploads');
    const outsideDir = join(workDir, 'outside');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const insideOk = join(allowedDir, 'doc.txt');
    const insideDot = join(allowedDir, '.env');
    const insidePem = join(allowedDir, 'secret.pem');
    const outsideOk = join(outsideDir, 'other.txt');
    const escapeLink = join(allowedDir, 'escape.txt');

    writeFileSync(insideOk, 'ok');
    writeFileSync(insideDot, 'secret');
    writeFileSync(insidePem, 'key');
    writeFileSync(outsideOk, 'outside');
    symlinkSync(outsideOk, escapeLink);

    // Allowed file inside allowedRoots succeeds
    const okRes = loadLocalFilesForUpload([insideOk], { allowedRoots: [allowedDir] });
    expect(okRes.resolvedPaths).toEqual([realpathSync(insideOk)]);

    // Outside file (both existing and non-existent) blocked
    expectBlocked(() => loadLocalFilesForUpload([outsideOk], { allowedRoots: [allowedDir] }), /outside configured allowed/i);
    expectBlocked(
      () => loadLocalFilesForUpload([join(outsideDir, 'missing.txt')], { allowedRoots: [allowedDir] }),
      /outside configured allowed/i,
    );

    // Symlink inside allowedRoots pointing outside is blocked
    expectBlocked(() => loadLocalFilesForUpload([escapeLink], { allowedRoots: [allowedDir] }), /outside configured allowed/i);

    // Hidden dot-file and .pem INSIDE allowedRoots are STILL blocked
    expectBlocked(() => loadLocalFilesForUpload([insideDot], { allowedRoots: [allowedDir] }), /hidden dot-prefixed/i);
    expectBlocked(() => loadLocalFilesForUpload([insidePem], { allowedRoots: [allowedDir] }), /sensitive key\/credential/i);

    // Env var BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS works end-to-end
    process.env.BROWSER_REMOTE_UPLOAD_ALLOWED_ROOTS = [allowedDir, join(workDir, 'extra')].join(delimiter);
    expect(loadLocalFilesForUpload([insideOk]).resolvedPaths).toEqual([realpathSync(insideOk)]);
    expectBlocked(() => loadLocalFilesForUpload([outsideOk]), /outside configured allowed/i);
  });

  it('supports allowSkipInlineOnLimit for L2-preferred auto uploads (all-or-nothing inline hydration while preserving all security checks)', () => {
    const smallVideo = join(workDir, 'clip.mp4');
    const mediumVideo = join(workDir, 'clip2.mp4');
    const largeVideo = join(workDir, 'full-movie.mp4');
    const dotEnv = join(workDir, '.env');
    const symToDot = join(workDir, 'safe-looking.mp4');

    writeFileSync(smallVideo, '12345678'); // 8 bytes
    writeFileSync(mediumVideo, '1234567890'); // 10 bytes
    writeFileSync(largeVideo, '0123456789abcdef0123456789abcdef'); // 32 bytes
    writeFileSync(dotEnv, 'SECRET=1');
    symlinkSync(dotEnv, symToDot);

    // 1. Within both per-file and total budgets -> hydrates full inline payload (with video/mp4 MIME)
    const smallRes = loadLocalFilesForUpload([smallVideo], {
      allowSkipInlineOnLimit: true,
      maxInlineBytesPerFile: 16,
      maxTotalInlineBytes: 16,
    });
    expect(smallRes.resolvedPaths).toEqual([realpathSync(smallVideo)]);
    expect(smallRes.uploadedFiles).toHaveLength(1);
    expect(smallRes.uploadedFiles[0]).toMatchObject({
      name: 'clip.mp4',
      mimeType: 'video/mp4',
      size: 8,
    });

    // 2. Single file exceeding per-file cap -> skips inline bytes cleanly without throwing
    const largeRes = loadLocalFilesForUpload([largeVideo], {
      allowSkipInlineOnLimit: true,
      maxInlineBytesPerFile: 16,
      maxTotalInlineBytes: 64,
    });
    expect(largeRes.resolvedPaths).toEqual([realpathSync(largeVideo)]);
    expect(largeRes.uploadedFiles).toEqual([]);

    // 3. Mixed [small, large] -> all-or-nothing! Must NOT return partial uploadedFiles (prevents silent file drop on L1 fallback)
    const mixedRes = loadLocalFilesForUpload([smallVideo, largeVideo], {
      allowSkipInlineOnLimit: true,
      maxInlineBytesPerFile: 16,
      maxTotalInlineBytes: 64,
    });
    expect(mixedRes.resolvedPaths).toEqual([realpathSync(smallVideo), realpathSync(largeVideo)]);
    expect(mixedRes.uploadedFiles).toEqual([]);

    // 4. Combined batch exceeding maxTotalInlineBytes (each <= per-file cap) -> skips inline bytes cleanly instead of throwing
    const combinedRes = loadLocalFilesForUpload([smallVideo, mediumVideo], {
      allowSkipInlineOnLimit: true,
      maxInlineBytesPerFile: 16,
      maxTotalInlineBytes: 15,
    });
    expect(combinedRes.resolvedPaths).toEqual([realpathSync(smallVideo), realpathSync(mediumVideo)]);
    expect(combinedRes.uploadedFiles).toEqual([]);

    // 5. Security checks STILL run unconditionally even when allowSkipInlineOnLimit is true
    expectBlocked(
      () =>
        loadLocalFilesForUpload([largeVideo, dotEnv], {
          allowSkipInlineOnLimit: true,
          maxInlineBytesPerFile: 16,
        }),
      /hidden dot-prefixed/i,
    );
    expectBlocked(
      () =>
        loadLocalFilesForUpload([symToDot], {
          allowSkipInlineOnLimit: true,
          maxInlineBytesPerFile: 1,
        }),
      /hidden dot-prefixed/i,
    );
    expect(() =>
      loadLocalFilesForUpload([workDir], {
        allowSkipInlineOnLimit: true,
        maxInlineBytesPerFile: 1,
      }),
    ).toThrow(/not a regular file/i);

    // 6. Strict mode (allowSkipInlineOnLimit: false) on mixed [small, large] is ALSO all-or-nothing
    //    (does not waste memory hydrating smallFile or return partial uploadedFiles)
    const strictMixedRes = loadLocalFilesForUpload([smallVideo, largeVideo], {
      allowSkipInlineOnLimit: false,
      maxInlineBytesPerFile: 16,
      maxTotalInlineBytes: 64,
    });
    expect(strictMixedRes.resolvedPaths).toEqual([
      realpathSync(smallVideo),
      realpathSync(largeVideo),
    ]);
    expect(strictMixedRes.uploadedFiles).toEqual([]);

    // 7. Bounded fd read overflow (e.g., concurrent file growth between fstatSync and readSync)
    //    returns null when returnNullOnOverflow=true and throws UPLOAD_PATH_BLOCKED when false.
    const emptyFile = join(workDir, 'empty.txt');
    writeFileSync(emptyFile, '');
    const openRo = (p: string) => openSync(p, constants.O_RDONLY);

    const fdLargeA = openRo(largeVideo);
    try {
      expect(readFdBounded(fdLargeA, 16, true)).toBeNull();
    } finally {
      closeSync(fdLargeA);
    }

    const fdLargeB = openRo(largeVideo);
    try {
      expectBlocked(() => readFdBounded(fdLargeB, 16, false), /exceeded limit during read/i);
    } finally {
      closeSync(fdLargeB);
    }

    const fdEmpty = openRo(emptyFile);
    try {
      expect(readFdBounded(fdEmpty, 0, true)?.length).toBe(0);
    } finally {
      closeSync(fdEmpty);
    }

    const fdNeg = openRo(smallVideo);
    try {
      expect(readFdBounded(fdNeg, -1, true)).toBeNull();
      expectBlocked(() => readFdBounded(fdNeg, -1, false), /exceeded limit during read/i);
    } finally {
      closeSync(fdNeg);
    }
  });
});
