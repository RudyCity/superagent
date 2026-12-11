# PROMPT: Tambah Jalur Subagent → Minta Izin ke Parent (`request_parent_approval`)

> Dokumen prompt implementasi. Copy seluruh isi dokumen ini ke agent coder
> (prompt baru / sesi baru), atau implementasikan langsung dari dokumen ini.
> Tanggal: 2026-12-11

## Konteks Insiden

Subagent researcher `w6m4oea` (CPU analyst) dan `4f5c98j` (GPU/disk analyst)
gagal memverifikasi `package.json`, `vitest.config.*`, `tsconfig*.json`, dan
tidak bisa menjalankan shell (`git ls-files`, `nvidia-smi`, `df -h`) karena:

1. `fileScope` yang ditegakkan host jauh lebih sempit dari tugasnya
   (scope task board team `t4`/`t5` yang mereka claim otomatis).
2. Toolset `researcher` tidak punya shell/write.
3. Tidak ada jalur interaktif subagent → parent untuk minta izin di tengah jalan.
   Mereka hanya bisa lapor "blocked" di laporan akhir.

Hasilnya parent harus verifikasi ulang sendiri. Tugas ini menutup celah itu.

## Tujuan

Tambahkan jalur resmi: subagent yang terblokir `fileScope`/toolset dapat
meminta persetujuan parent (main agent) secara sinkron, dengan audit trail,
fail-closed, dan tanpa melemahkan enforcement yang ada.

## Bukan Tujuan (Non-Goals)

- JANGAN ubah atau pakai ulang `superagent_request_project_access`
  (`src/core/mcp/tools/projectTools.ts:169,479`). Itu jalur klien MCP
  eksternal → approval manusia di Tray, dan secara eksplisit "NEVER grants
  project privileges, including in Full YOLO". Jalur baru ini terpisah:
  subagent in-process → parent agent.
- JANGAN longgarkan `registeredFileToolGate` (permanent host file policy)
  untuk tool lain. Satu-satunya pengecualian yang diizinkan: tool request
  baru itu sendiri (preseden: allowlist di
  `src/core/tools/registeredFileToolGate.ts:246`).
- JANGAN auto-grant write/shell. Semua grant harus eksplisit dari parent.

## Kondisi Kode Saat Ini (Wajib Verifikasi Dulu Sebelum Edit)

Baca dan konfirmasi nomor baris berikut masih akurat; laporkan jika bergeser:

1. `src/core/agent/ToolExecutor.ts:309-321` — gate permanent host file policy
   (`registeredFileToolGate`), hard-block tanpa eskalasi. Bypass hanya via YOLO.
2. `src/core/agent/ToolExecutor.ts:323-341` — enforcement `fileScope`:
   `validateToolCallAgainstFileScope()` → jika `!allowed`, langsung push
   ToolResult error dan `continue`. Tidak ada jalur minta izin.
3. `src/core/agent/ToolExecutor.ts:391-500` — `ask_question` via
   `agent.onQuestion(...)` adalah jalur ke USER, bukan ke parent. Untuk
   subagent, jalur ini tidak terhubung ke parent.
4. `src/core/agent/ToolExecutor.ts:613-661` — `onPermission` juga user-facing.
5. `src/core/agent.ts:100-101` — `fileScope` dideklarasikan immutable
   (`readonly string[]`) untuk delegated subagents.
6. `src/core/agent/fileScopeGuard.ts` — `isPathInScope()`,
   `validateToolCallAgainstFileScope()`, `validateShellCommandString()`
   (menolak `-enc`, `$()`, backtick, env var tak terverifikasi).
7. Temukan sendiri situs spawn subagent (handler `invoke_subagent`):
   di mana instance `Agent` anak dibuat, bagaimana `fileScope` disuntikkan,
   dan apakah ada referensi ke parent agent. Ini titik integrasi utama.
8. `src/core/team/teamStore.ts` + `teamScopeLock.ts` — task team punya
   `fileScope` sendiri dan lock konflik antar-task. Grant baru tidak boleh
   diam-diam melanggar lock task lain.

## Desain yang Diminta

### 1. Tool baru khusus subagent: `request_parent_approval`

Hanya tersedia untuk agent yang punya parent (delegationDepth > 0).
Tidak tersedia untuk main agent.

Schema argumen (batch array, ikuti konvensi tool lain):

- `reason: string` — kenapa izin dibutuhkan (wajib, untuk audit)
- `requestedPaths: string[]` — path/pattern persis yang diminta (read)
- `requestedTools: string[]` — nama tool yang diminta diaktifkan
  (mis. `run_command` untuk researcher)
- `requestedShellPatterns: string[]` — prefix perintah persis,
  mis. `nvidia-smi --query-gpu`, `git ls-files`. Wildcard lebar dilarang.
- `riskTier: "read" | "shell" | "write"` — wajib dinyatakan jujur oleh peminta

Return value:

```ts
{
  decision: "approved" | "denied" | "timeout";
  grantedPaths: string[];
  grantedTools: string[];
  grantedShellPatterns: string[];
  requestId: string;
}
```

### 2. Kanal subagent → parent

- Tambahkan callback opsional di `Agent`, mis.
  `onParentApprovalRequest?: (req) => Promise<ApprovalDecision>`,
  disuntikkan saat spawn dari parent.
- Parent menerimanya sebagai prompt persetujuan (reuse mekanisme
  `onQuestion`/`onPermission` yang sudah ada di sisi parent bila memungkinkan,
  tapi keputusan akhir ada di parent agent, bukan user langsung).
- Subagent PAUSE menunggu keputusan, dengan timeout eksplisit
  (default usulan 120 detik, bisa dikonfigurasi). Timeout/abort = DENIED
  (fail-closed).
- Mode `wait: true`: parent sedang menunggu → tampilkan prompt segera.
  Mode background: request masuk antrean notifikasi parent; subagent tetap
  pause sampai timeout. Jangan pernah auto-approve karena parent sibuk.
- Maksimal 3 request per subagent (rate limit + dedupe request identik).
  Request ke-4 langsung denied dengan pesan jelas.

### 3. Enforcement di ToolExecutor

- Tool `request_parent_approval` sendiri harus lolos gate
  `registeredFileToolGate` dan cek `fileScope` (tidak membawa path file),
  tapi TIDAK boleh membuka akses file apa pun secara langsung.
- Saat `fileScope` check gagal (`ToolExecutor.ts:330-340`), perluas pesan
  error dengan hint terstruktur: nama tool request + `requestId` contoh,
  supaya model subagent tahu langkah berikutnya. Jangan auto-retry diam-diam:
  setelah approved, model subagent yang mengulang panggilan aslinya
  (audit trail jelas siapa memanggil apa, kapan).
- Setelah approved, gabungkan grant ke effective scope agent anak.
  Karena `fileScope` asli immutable (`agent.ts:101`), simpan grant di field
  terpisah, mis. `grantedFileScope`/`grantedTools`, dan buat
  `validateToolCallAgainstFileScope` memeriksa union
  (scope asli ∪ grant). Scope asli TIDAK boleh dimutasi.
- Shell pattern yang di-grant tetap harus lolos
  `validateShellCommandString()` dari `fileScopeGuard.ts` pada setiap
  pemanggilan. Grant bukan cek kosong.

### 4. Sisi parent

- Parent menerima request berisi: identitas subagent (id, role/typeName,
  delegationDepth), task asalnya, `reason`, path/tool/shell yang diminta,
  dan riskTier.
- Parent wajib bisa: approve penuh, approve sebagian (subset path/tool),
  atau deny — dengan alasan yang tercatat.
- Jika subagent berasal dari team task, parent/lead juga harus memeriksa
  `teamScopeLock` sebelum approve path yang konflik dengan task lain;
  jika konflik, deny atau eskalasikan ke lead, jangan langgar lock diam-diam.

## Invariant Keamanan (Wajib, Tidak Bisa Ditawar)

1. Default DENY: tidak ada callback parent, timeout, abort, atau error
   handler → denied.
2. Subagent tidak bisa approve untuk dirinya sendiri, untuk sibling,
   atau untuk parent. Tidak ada rantai eskalasi.
3. Grant dibatasi persis pada yang diminta dan disetujui: path/pattern
   eksplisit, tool eksplisit, shell prefix eksplisit. Tidak ada wildcard
   `**` baru tanpa persetujuan eksplisit parent.
4. Grant hanya berlaku untuk sesi subagent itu (tidak persisten, tidak
   diwariskan ke subagent turunannya kecuali diminta ulang).
5. Semua request + keputusan tercatat di audit log (ikuti pola
   `appendToolsErrorLog` / `emitViolation` yang sudah ada di ToolExecutor).
6. Jalur MCP/Tray (`superagent_request_project_access`) tidak berubah
   perilakunya sama sekali.

## Edge Cases yang Harus Ditangani

- Parent sudah selesai/abort saat request masuk → denied + pesan jelas.
- Subagent di-spawn tanpa parent callback (mis. headless job) → tool
  request tidak tersedia; perilaku lama (blocked + lapor di akhir) tetap.
- Request path di luar workspace root → langsung denied, jangan diteruskan
  ke parent sebagai opsi approve.
- Request `.env`/model-config/secret → tetap tunduk pada gate sensitif
  yang ada (`isSensitiveEnvFileAccess`, `isModelConfigAccess`); approval
  parent TIDAK boleh melewati gate tersebut.
- Dua subagent paralel meminta path yang sama → dedupe di sisi parent,
  keputusan konsisten.
- Model subagent menyalahgunakan tool request untuk spam → rate limit
  3x + audit; request berlebih = denied.

## Langkah Implementasi

1. Pre-flight: `git status` — jangan sentuh file yang sedang dimodifikasi
   agent lain. Kerjakan di worktree terisolasi bila perlu.
2. Baca semua file di bagian "Kondisi Kode Saat Ini" + situs spawn
   `invoke_subagent`; tulis ringkasan integrasi sebelum edit.
3. Definisikan tipe request/decision + tool `request_parent_approval`
   (registrasi tool, schema, deskripsi untuk model).
4. Tambahkan `onParentApprovalRequest` ke `Agent`; suntikkan dari parent
   saat spawn subagent.
5. Ubah `ToolExecutor`: pengecualian gate untuk tool request, hint pada
   pesan blocked, union effective scope, audit log.
6. Ubah `fileScopeGuard` bila perlu agar memeriksa union scope+grant
   tanpa memutasi scope asli.
7. Tambahkan prompt persetujuan di sisi parent (approve/partial/deny).
8. Update system prompt subagent: kapan dan bagaimana meminta izin,
   larangan spam request, kewajiban menyebut reason + riskTier jujur.
9. Jika subagent dari team task: integrasikan cek `teamScopeLock`.

## Test yang Wajib Ada

- Unit: scope asli tidak termutasi setelah grant; union scope bekerja.
- Unit: request tanpa parent callback → denied; timeout → denied;
  abort → denied.
- Unit: grant sebagian (subset) hanya membuka subset yang disetujui.
- Unit: shell pattern di luar grant tetap ditolak
  `validateShellCommandString`; `-enc`/`$()` tetap ditolak walau di-grant.
- Unit: rate limit 3 request; request ke-4 denied.
- Unit: path di luar workspace / `.env` / model-config tetap denied
  walau parent approve.
- Integrasi: spawn researcher dengan scope sempit → coba baca
  `package.json` → alur request → parent approve → baca berhasil;
  parent deny → tetap blocked; parent tidak menjawab → timeout → blocked.
- Regresi: test `fileScopeGuard`, `ToolExecutor`, dan
  `tests/cliYoloPermanentFileGate.test.ts` tetap hijau;
  perilaku `superagent_request_project_access` tidak berubah.

## Kriteria Selesai

- [ ] Skenario insiden `w6m4oea`/`4f5c98j` bisa diselesaikan tanpa spawn ulang:
      subagent meminta, parent menyetujui, pekerjaan lanjut.
- [ ] Semua invariant keamanan di atas terbukti oleh test.
- [ ] Tidak ada perubahan perilaku untuk main agent dan jalur MCP/Tray.
- [ ] Audit log mencatat setiap request + keputusan.
- [ ] Keputusan desain (sinkron vs antrean, retry manual vs otomatis)
      dinyatakan eksplisit beserta alasannya di deskripsi perubahan.

## Verifikasi

- Jalankan test terarah untuk modul yang disentuh
  (bukan full suite di primary tree — lihat peringatan AGENTS.md soal
  `vitest --isolate off`; gunakan worktree/TMPDIR terisolasi bila perlu).
- `git status` sebelum dan sesudah; pastikan hanya file tugas ini berubah.
- Laporkan: file berubah (file:line), output test mentah, dan sisa risiko.
