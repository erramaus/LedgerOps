# Isolated Electron encryption proof

Fictional test data only. This is not LedgerOps desktop storage, a production
security boundary, or an offline authorization system. The app creates an
ephemeral random key, wraps it via Electron's asynchronous `safeStorage`, checks
encrypted storage, then discards the database and wrapped key. The key is never
printed. `safeStorage` is DPAPI-backed on Windows and Keychain-backed on macOS;
same-user round trips have been tested on all three CI targets. It does not implement
offline authorization, sync, backup, signing or notarization.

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

## Encrypted backup design (not implemented)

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
