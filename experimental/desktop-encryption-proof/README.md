# Isolated Electron encryption proof

Fictional test data only. This is not LedgerOps desktop storage, a production
security boundary, or an offline authorization system. The app creates an
ephemeral random key, wraps it via Electron's asynchronous `safeStorage`, checks
encrypted storage, then discards the database and wrapped key. The key is never
printed. `safeStorage` is DPAPI-backed on Windows and Keychain-backed on macOS;
same-user round trips have been tested on all three CI targets. It does not implement
offline authorization, sync, production backup, signing or notarization.

The pinned binding is SQLite3MultipleCiphers, configured in SQLCipher v4
compatibility mode. It is not Zetetic SQLCipher; interoperation with that
engine has not been tested. Files are scanned for a fictional marker in an
isolated temporary directory; absence of a marker is not a security audit.
SQLite temporary storage is configured as memory-only.

The lock file pins dependencies. From this directory use Node 24 and:

```
npm ci --no-audit --no-fund
npx electron-packager . LedgerOpsEncryptionProof --platform=darwin --arch=arm64 --out=../proof-output
node run-packaged.cjs /absolute/path/to/LedgerOpsEncryptionProof.app/Contents/MacOS/LedgerOpsEncryptionProof /absolute/path/to/result.json
```

For Intel macOS use `--arch=x64` on an Intel Mac. The runner requires the
application architecture to match the host Node process. `.github/workflows`
contains a proposed repository workflow to be placed at
`.github/workflows/desktop-encryption-proof.yml`, with this proof placed in
`experimental/desktop-encryption-proof`. It runs only on pushes affecting those
paths on `verify/migration-diagnostic`, not on main. This avoids GitHub's
requirement that manual-dispatch workflows exist on the default branch. The
workflow is restricted to that branch and has run in GitHub Actions.

The workflow transfers **only** fictional encrypted database files in
short-lived CI artifacts. The exchange tests deliberately derive a publicly
known fixture-only key locally on every runner: it is not secret and must never
protect real data. No key or wrapped-key file is included in artifacts. Normal
encryption/OS key-storage checks use separate random keys and disposable data.
Artifact content remains accessible to repository users who can download it.
The Electron app packages are not `.dmg` installers and are not signed or
notarized. macOS Keychain same-user access passed on the hosted runners;
a timeout or unavailable provider fails the test.

Windows x64, macOS ARM64 and macOS x64 were tested by executing packaged
applications in normal Electron mode, including same-user key wrapping,
corrupt-key rejection and synthetic fixture exchange across all three targets.
The same-user test does not establish protection against a different user or
malicious code in the same context. Official SQLCipher interoperability remains
untested.

Step 3W did not execute either Windows or macOS under separate OS accounts.
Windows has other local accounts, but this session has no authorized credentials
or elevated account-management access; no existing accounts were modified.
There is no local macOS runner. A future isolation test must run the same
packaged application as two genuinely distinct OS users, prove the second user
can read the ciphertext bytes, and then require its key-unwrapping attempt to
fail. It must not infer cryptographic isolation from file permissions alone.

## Fictional closed-database backup proof

The local Windows proof checkpoints the WAL, closes the only database
connection, and copies the encrypted file to a new temporary file. It checks
integrity and expected content with the database key before creating a
non-overwriting backup link. It then tests missing and incorrect keys,
header-corrupted and truncated copies, restore and reopen, and a simulated
exception before publication. It scans the resulting files for fictional
markers and checks that ordinary SQLite cannot read the backup.

This is a test of a quiescent, single-process database only, not a backup
implementation for real data. The backup uses the original database key, not
an independent recovery key. It does not coordinate concurrent processes, test
power loss or process termination, flush files and directory metadata, prevent
stale temporary files after a crash, cover attachments, authenticate a backup
manifest, or guarantee filesystem durability. The exception test is not a
crash test. The changed backup checks have not run on macOS. Never copy a live
SQLite database while ignoring its WAL.

SQLite3MultipleCiphers' maintainer warns that a binding's ordinary backup API
does not automatically configure an encrypted destination. Do not use a
plaintext intermediate or assume an ordinary SQLite backup is encrypted.
Its temporary tables are not encrypted; the proof uses memory-only temporary
storage and only checks for its fictional marker, not every possible disclosure.
Memory-only settings do not address swap, crash dumps, or compromised processes.

References: [SQLite3MultipleCiphers overview](https://utelle.github.io/SQLite3MultipleCiphers/),
[backup API discussion](https://github.com/m4heshd/better-sqlite3-multiple-ciphers/issues/46),
and [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage).

## Recovery design (not implemented)

Generate a distinct random backup data-encryption key and wrap it with a
separately generated, high-entropy user-held recovery secret using a vetted
authenticated key-wrapping scheme. Store the wrapped key and versioned,
authenticated metadata with the encrypted backup; display the recovery secret
once and require offline storage independent of the computer. Do not use a
DPAPI- or Keychain-only wrapper as the sole recovery mechanism. Define a
user-confirmed recovery-key rotation and backup-retention process. A
human-chosen passphrase would need a separately reviewed memory-hard KDF and
rate-limiting strategy; do not treat it as equivalent to a random secret.

On a replacement computer, require fresh online authentication, device
authorization and company permissions before offering restore. Validate the
backup's authenticated metadata, decrypt and validate into a new isolated
location, rewrap keys for the new OS user, and publish only after a successful
integrity check. Lost recovery material can make unsynced data permanently
unrecoverable; a recovery key also grants access to the backup and must never
be logged, uploaded in plaintext or exposed to the renderer. The exact protocol,
key lifecycle, misuse resistance and threat model require independent review.

Use the chosen encrypted SQLite engine's supported consistent snapshot or
encrypted export facility; verify the destination is encrypted with a
separately recoverable key and contains no unencrypted data. Include versioned,
authenticated metadata and encrypted attachments. Write to a new temporary
destination, flush and close, validate a restore and integrity, then atomically
publish it without overwriting the only good backup. Account explicitly for
WAL and platform-specific crash consistency. Protect the backup key with a
separate user-held recovery mechanism; a DPAPI/Keychain-only wrapper cannot be
assumed recoverable on another machine. Test interruption, corruption, missing
or incorrect recovery keys, restore after machine loss, version compatibility
and reauthorization before access. If recovery keys and unsynced data are both
lost, the data cannot be recovered.

## Distribution review (not legal advice)

The binding and Electron declare MIT licenses; retain their notices and audit
all bundled native and transitive components. SQLite describes its own
deliverable code as public domain. Review the exact SQLite3MultipleCiphers
release's third-party notices and crypto implementations, packaged Electron
licenses, installer dependencies and applicable export rules. The proof's
SQLCipher-compatible format is a separate implementation and is not a
commercial Zetetic SQLCipher binary; if that vendor's binaries are later used,
their commercial agreement must be assessed separately.

SQLCipher v4 compatibility uses AES-256-CBC and per-page HMAC. The
SQLite3MultipleCiphers documentation discourages its legacy compatibility mode
for newly created databases; this proof uses it only for format experiments.
Compatibility with Zetetic SQLCipher itself has not been tested. Electron's
native binding must match the target architecture and Electron ABI, with
trusted, verified binaries or a reproducible native build; Windows builds may
require Visual Studio C++ tools. A final license, binary provenance and export
review remains necessary.
